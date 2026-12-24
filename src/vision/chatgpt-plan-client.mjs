import {
  createHash,
  createPublicKey,
  randomBytes,
  randomUUID,
  verify as verifySignature
} from "node:crypto";
import { createServer } from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";

const ISSUER = "https://auth.openai.com";
const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const CODEX_AUTHORIZE_URL = `${ISSUER}/oauth/authorize`;
const CODEX_TOKEN_URL = `${ISSUER}/oauth/token`;
const CODEX_API_BASE = "https://chatgpt.com/backend-api/codex";
const MODELS_URL = `${CODEX_API_BASE}/models`;
const RESPONSES_URL = `${CODEX_API_BASE}/responses`;
const CODEX_ORIGINATOR = "codex_cli_rs";
const CODEX_VERSION = process.env.PHONE_CONTROL_CODEX_VERSION || "0.179.0";
const DEFAULT_CODEX_MODEL = "gpt-6-luna";
const CALLBACK_PATH = "/auth/callback";
const REQUIRED_SCOPES = [
  "openid", "profile", "email", "offline_access", "api.connectors.read", "api.connectors.invoke"
];
const SHARING_SCOPE = "api.connectors.invoke";
const DEFAULT_TIMEOUT_MS = 300000;
const MAX_RESPONSE_CHARS = 4 * 1024 * 1024;

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

function parseJwt(token) {
  if (typeof token !== "string") throw new Error("Invalid ID token");
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Invalid ID token");
  try {
    return {
      header: JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")),
      claims: JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")),
      signingInput: Buffer.from(parts[0] + "." + parts[1]),
      signature: Buffer.from(parts[2], "base64url")
    };
  } catch {
    throw new Error("Invalid ID token");
  }
}

function responseError(status, payload, requestId) {
  const detail = payload?.error?.message || payload?.error_description || payload?.detail
    || payload?.message || payload?.error || `OpenAI returned HTTP ${status}`;
  const error = new Error(String(detail).slice(0, 500));
  error.code = payload?.error?.code || payload?.code || `OPENAI_HTTP_${status}`;
  error.status = status;
  if (requestId) error.requestId = requestId;
  return error;
}

async function readJson(response) {
  const text = await response.text();
  try { return text ? JSON.parse(text) : {}; }
  catch { throw new Error("OpenAI returned an invalid JSON response"); }
}

function tokenFields(data, { fallbackScopes = REQUIRED_SCOPES, requireRefresh = false } = {}) {
  const scopes = typeof data?.scope === "string" && data.scope.trim()
    ? data.scope.split(/\s+/).filter(Boolean) : [...fallbackScopes];
  if (typeof data?.access_token !== "string" || !data.access_token
      || (requireRefresh && (typeof data.refresh_token !== "string" || !data.refresh_token))) {
    throw new Error("OpenAI returned incomplete Codex authorization credentials");
  }
  let jwtExpiry = 0;
  try { jwtExpiry = Number(parseJwt(data.access_token).claims?.exp) * 1000; } catch { /* opaque tokens use expires_in */ }
  const expiresIn = Number(data.expires_in);
  const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0
    ? Date.now() + expiresIn * 1000
    : (Number.isFinite(jwtExpiry) && jwtExpiry > Date.now() ? jwtExpiry : Date.now() + 3600_000);
  return {
    scopes,
    accessToken: data.access_token,
    refreshToken: typeof data.refresh_token === "string" && data.refresh_token ? data.refresh_token : undefined,
    expiresAt,
    tokenType: typeof data.token_type === "string" ? data.token_type : "Bearer",
    ...(typeof data.earliest_refresh_at === "string" || typeof data.earliest_refresh_at === "number"
      ? { earliestRefreshAt: data.earliest_refresh_at } : {})
  };
}

function safeIdentity(claims) {
  const auth = claims?.["https://api.openai.com/auth"];
  const profile = claims?.["https://api.openai.com/profile"];
  return {
    ...(typeof claims.name === "string" ? { name: claims.name.slice(0, 120) } : {}),
    ...(typeof claims.email === "string" ? { email: claims.email.slice(0, 254) }
      : typeof profile?.email === "string" ? { email: profile.email.slice(0, 254) } : {}),
    ...(typeof auth?.chatgpt_account_id === "string" ? { accountId: auth.chatgpt_account_id }
      : typeof claims.account_id === "string" ? { accountId: claims.account_id } : {}),
    ...(typeof auth?.chatgpt_plan_type === "string" ? { planType: auth.chatgpt_plan_type }
      : typeof claims.plan === "string" ? { planType: claims.plan } : {})
  };
}

function launchBrowser(url) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn("termux-open-url", [url], { stdio: "ignore", detached: true });
    } catch {
      resolve(false);
      return;
    }
    child.once("error", () => resolve(false));
    child.once("spawn", () => {
      child.unref();
      resolve(true);
    });
  });
}

export class ChatGPTPlanClient {
  constructor({
    fetchImpl = globalThis.fetch,
    storageDir = path.join(os.homedir(), ".config", "phone-control-mcp"),
    timeoutMs = DEFAULT_TIMEOUT_MS,
    redirectPort = Number(process.env.PHONE_CONTROL_CODEX_REDIRECT_PORT)
      || Number(process.env.PHONE_CONTROL_CHATGPT_REDIRECT_PORT) || 1455,
    openBrowser = launchBrowser
  } = {}) {
    if (typeof fetchImpl !== "function") throw new Error("Node.js fetch() is required");
    this.fetchImpl = fetchImpl;
    this.storageDir = storageDir;
    this.authFile = path.join(storageDir, "codex-auth.json");
    this.hostFile = path.join(storageDir, "chatgpt-host.json");
    this.timeoutMs = Math.max(5000, Math.min(300000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
    this.redirectPort = Number.isInteger(Number(redirectPort)) && [1455, 1457].includes(Number(redirectPort))
      ? Number(redirectPort) : 1455;
    this.registrationFile = path.join(storageDir, "chatgpt-registration.json");
    this.openBrowser = openBrowser;
    this.lastAuthError = null;
    this.pendingLogin = null;
    this.refreshPromise = null;
    this.discoveryPromise = null;
    this.jwksCache = null;
    this.modelCache = null;
    this.modelListPromise = null;
    this.lastResponse = { state: "not_tested" };
    this.authCache = undefined;
    this.prewarmPromise = null;
    this.cacheKey = randomUUID();
  }

  async ensureStorage() {
    await fs.mkdir(this.storageDir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.storageDir, 0o700);
  }

  async readAuth() {
    if (this.authCache !== undefined) return this.authCache;
    try {
      const stat = await fs.stat(this.authFile);
      if (!stat.isFile()) throw new Error("ChatGPT credential path is not a file");
      const saved = JSON.parse(await fs.readFile(this.authFile, "utf8"));
      if (!saved || saved.version !== 1 || typeof saved.clientId !== "string"
          || typeof saved.accessToken !== "string" || typeof saved.refreshToken !== "string"
          || !Number.isFinite(saved.expiresAt) || !Array.isArray(saved.scopes)) {
        throw new Error("Saved ChatGPT authorization is incomplete");
      }
      this.authCache = saved;
      return saved;
    } catch (error) {
      if (error.code === "ENOENT") {
        this.authCache = null;
        return null;
      }
      throw new Error("Saved ChatGPT authorization could not be read: " + error.message);
    }
  }

  async atomicWrite(filename, value) {
    await this.ensureStorage();
    const temp = path.join(this.storageDir, `.tmp-${process.pid}-${randomUUID()}`);
    const handle = await fs.open(temp, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(value, null, 2), "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await fs.rename(temp, filename);
      await fs.chmod(filename, 0o600);
      if (filename === this.authFile) this.authCache = value;
    } finally {
      await fs.rm(temp, { force: true });
    }
  }

  async readRegistration() {
    try {
      const value = JSON.parse(await fs.readFile(this.registrationFile, "utf8"));
      if (value?.version === 1 && typeof value.clientId === "string"
          && Number.isInteger(value.redirectPort) && value.redirectPort > 0 && value.redirectPort <= 65535) return value;
      throw new Error("Saved ChatGPT app registration is invalid");
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw new Error("Saved ChatGPT app registration could not be read");
    }
  }

  async hostId() {
    await this.ensureStorage();
    try {
      const saved = JSON.parse(await fs.readFile(this.hostFile, "utf8"));
      if (saved?.version === 1 && typeof saved.id === "string" && saved.id.startsWith("urn:uuid:")) {
        return saved.id;
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw new Error("The saved ChatGPT host identity is unreadable");
    }
    const id = `urn:uuid:${randomUUID()}`;
    await this.atomicWrite(this.hostFile, { version: 1, id });
    return id;
  }

  async discovery() {
    if (!this.discoveryPromise) {
      this.discoveryPromise = (async () => {
        const response = await this.fetchImpl(`${ISSUER}/.well-known/openid-configuration`, {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(15000)
        });
        const data = await readJson(response);
        if (!response.ok || data.issuer !== ISSUER) {
          throw new Error("OpenAI sign-in discovery could not be verified");
        }
        if (typeof data.jwks_uri !== "string" || new URL(data.jwks_uri).origin !== ISSUER) {
          throw new Error("OpenAI sign-in discovery contained an unexpected signing-key endpoint");
        }
        return data;
      })().catch(error => {
        this.discoveryPromise = null;
        throw error;
      });
    }
    return this.discoveryPromise;
  }

  async verifyIdentity(idToken, clientId, nonce, receivedAt) {
    const { header, claims, signingInput, signature } = parseJwt(idToken);
    if (header.alg !== "RS256" || typeof header.kid !== "string") {
      throw new Error("OpenAI returned an unsupported ID-token signature");
    }
    const discovery = await this.discovery();
    let jwks = this.jwksCache;
    if (!jwks || jwks.expiresAt <= Date.now()) {
      const response = await this.fetchImpl(discovery.jwks_uri, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(15000)
      });
      const data = await readJson(response);
      if (!response.ok || !Array.isArray(data.keys)) throw new Error("OpenAI signing keys are temporarily unavailable");
      jwks = { keys: data.keys, expiresAt: Date.now() + 30 * 60 * 1000 };
      this.jwksCache = jwks;
    }
    const jwk = jwks.keys.find(key => key.kid === header.kid && key.kty === "RSA" && (!key.use || key.use === "sig"));
    if (!jwk) {
      this.jwksCache = null;
      throw new Error("The OpenAI ID-token signing key was not found");
    }
    const publicKey = createPublicKey({ key: jwk, format: "jwk" });
    if (!verifySignature("RSA-SHA256", signingInput, publicKey, signature)) {
      throw new Error("The OpenAI ID-token signature is invalid");
    }
    const now = Math.floor((receivedAt || Date.now()) / 1000);
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== ISSUER || !audience.includes(clientId)
        || !Number.isFinite(claims.exp) || claims.exp <= now
        || (claims.nbf !== undefined && claims.nbf > now + 5)
        || (nonce !== undefined && claims.nonce !== nonce) || typeof claims.sub !== "string" || !claims.sub) {
      throw new Error("The OpenAI sign-in identity or nonce did not validate");
    }
    return { subject: claims.sub, identity: safeIdentity(claims) };
  }

  async startSignIn({ reconsent = false } = {}) {
    if (this.pendingLogin) throw new Error("A Codex sign-in is already waiting for browser approval");
    const saved = await this.readAuth();
    const discovery = await this.discovery();
    const verifier = base64url(randomBytes(32));
    const challenge = base64url(createHash("sha256").update(verifier).digest());
    const state = base64url(randomBytes(32));
    const preferredPort = this.redirectPort;
    let server = createServer((request, response) => {
      void this.handleCallback(request, response);
    });
    const listen = target => new Promise((resolve, reject) => {
      const onError = error => reject(error);
      server.once("error", onError);
      server.listen(target, "127.0.0.1", () => {
        server.removeListener("error", onError);
        resolve();
      });
    });
    let port = preferredPort;
    try {
      await listen(port);
    } catch (error) {
      if (error.code !== "EADDRINUSE" || port !== 1455) throw error;
      server = createServer((request, response) => { void this.handleCallback(request, response); });
      port = 1457;
      await listen(port);
    }
    const redirectUri = `http://localhost:${port}${CALLBACK_PATH}`;
    const params = new URLSearchParams({
      client_id: CODEX_CLIENT_ID,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: REQUIRED_SCOPES.join(" "),
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
      id_token_add_organizations: "true",
      codex_cli_simplified_flow: "true",
      originator: CODEX_ORIGINATOR
    });
    this.pendingLogin = {
      server, state, verifier, redirectUri,
      clientId: CODEX_CLIENT_ID,
      previousSubject: saved?.subject || null,
      saved, discovery, redirectPort: port, timer: null
    };
    this.lastAuthError = null;
    this.pendingLogin.timer = setTimeout(() => {
      if (this.pendingLogin?.server === server) {
        this.lastAuthError = { code: "CODEX_AUTH_TIMEOUT", message: "Codex sign-in timed out. Start phone_chatgpt_connect again." };
        this.pendingLogin = null;
        server.close();
      }
    }, 10 * 60 * 1000);
    this.pendingLogin.timer.unref?.();
    const authorizationUrl = `${CODEX_AUTHORIZE_URL}?${params.toString()}`;
    const browserOpened = await this.openBrowser(authorizationUrl).catch(() => false);
    return {
      status: "authorization_pending",
      authorizationUrl,
      redirectUri,
      browserOpened: browserOpened === true,
      instructions: browserOpened
        ? "Complete Codex sign-in in Chrome. Then call phone_chatgpt_status."
        : "Open authorizationUrl in Chrome. After approval, call phone_chatgpt_status."
    };
  }

  async handleCallback(request, response) {
    const pending = this.pendingLogin;
    if (!pending) {
      response.writeHead(410, { "content-type": "text/plain; charset=utf-8" });
      response.end("No ChatGPT sign-in is waiting.");
      return;
    }
    const url = new URL(request.url || "/", pending.redirectUri);
    if (url.pathname !== CALLBACK_PATH) {
      response.writeHead(404);
      response.end("Not found");
      return;
    }
    const html = (title, body) => `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><main style="font:16px system-ui;max-width:36rem;margin:15vh auto;padding:1rem;text-align:center"><h2>${title}</h2><p>${body}</p><p>You can close this tab and return to Phone Control MCP.</p></main>`;
    try {
      if (url.searchParams.get("state") !== pending.state) throw new Error("The Codex sign-in state did not match");
      const oauthError = url.searchParams.get("error");
      if (oauthError) {
        const description = url.searchParams.get("error_description") || oauthError;
        throw new Error(`Codex authorization was not completed: ${description.slice(0, 180)}`);
      }
      const code = url.searchParams.get("code");
      const callbackClientId = url.searchParams.get("client_id");
      const clientId = pending.clientId;
      if (!code || (callbackClientId && callbackClientId !== CODEX_CLIENT_ID)) {
        throw new Error("Codex did not return a valid authorization code");
      }

      const tokenResponse = await this.fetchImpl(CODEX_TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: clientId,
          code,
          code_verifier: pending.verifier,
          redirect_uri: pending.redirectUri
        }),
        signal: AbortSignal.timeout(30000)
      });
      const tokens = await readJson(tokenResponse);
      if (!tokenResponse.ok) throw responseError(tokenResponse.status, tokens, tokenResponse.headers.get("x-request-id"));
      if (typeof tokens.id_token !== "string" || !tokens.id_token) {
        throw new Error("Codex did not return an identity token");
      }
      const granted = tokenFields(tokens);
      const scopes = granted.scopes;
      const verified = await this.verifyIdentity(tokens.id_token, clientId, undefined);
      if (pending.previousSubject && verified.subject !== pending.previousSubject) {
        throw new Error("The signed-in Codex account did not match the previously selected account");
      }
      let accessIdentity = {};
      try { accessIdentity = safeIdentity(parseJwt(granted.accessToken).claims); } catch { /* ID token remains the identity source */ }
      const identity = {
        ...verified.identity,
        ...(verified.identity.accountId || !accessIdentity.accountId ? {} : { accountId: accessIdentity.accountId }),
        ...(verified.identity.planType || !accessIdentity.planType ? {} : { planType: accessIdentity.planType })
      };
      const record = {
        version: 1,
        clientId,
        redirectPort: pending.redirectPort,
        subject: verified.subject,
        identity,
        idToken: tokens.id_token,
        accessToken: granted.accessToken,
        refreshToken: granted.refreshToken,
        expiresAt: granted.expiresAt,
        tokenType: granted.tokenType,
        ...(granted.earliestRefreshAt !== undefined ? { earliestRefreshAt: granted.earliestRefreshAt } : {}),
        scopes,
        savedAt: new Date().toISOString()
      };
      await this.atomicWrite(this.authFile, record);
      this.lastAuthError = null;
      const codexEnabled = scopes.includes("api.connectors.read") && scopes.includes("api.connectors.invoke");
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      response.end(html("Codex connected", codexEnabled
        ? "Codex sign-in is connected to Phone Control MCP."
        : "Identity received, but Codex request permissions were not returned by OpenAI."));
    } catch (error) {
      this.lastAuthError = { code: error.code || "CODEX_AUTH_FAILED", message: String(error.message || "Codex sign-in failed").slice(0, 300) };
      response.writeHead(400, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      response.end(html("Codex connection not completed", error.message.slice(0, 300)));
    } finally {
      const active = this.pendingLogin;
      if (active?.timer) clearTimeout(active.timer);
      this.pendingLogin = null;
      if (active?.server) setTimeout(() => active.server.close(), 100).unref?.();
    }
  }

  async finishPendingRefresh(saved) {
    if (!saved.pendingRefresh) return saved;
    const pending = saved.pendingRefresh;
    const identity = await this.verifyIdentity(pending.idToken, saved.clientId, undefined, pending.receivedAt);
    if (identity.subject !== saved.subject) throw new Error("The refreshed ChatGPT identity did not match the saved account");
    const next = { ...saved, idToken: pending.idToken, identity, savedAt: new Date().toISOString() };
    delete next.pendingRefresh;
    await this.atomicWrite(this.authFile, next);
    return next;
  }

  async refreshAccessToken(saved) {
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = (async () => {
      await this.discovery();
      const response = await this.fetchImpl(CODEX_TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: saved.clientId,
          refresh_token: saved.refreshToken
        }),
        signal: AbortSignal.timeout(30000)
      });
      const fresh = await readJson(response);
      if (!response.ok) throw responseError(response.status, fresh, response.headers.get("x-request-id"));
      const fields = tokenFields({
        ...fresh,
        scope: typeof fresh.scope === "string" ? fresh.scope : saved.scopes.join(" ")
      }, { fallbackScopes: saved.scopes });
      let next = {
        ...saved,
        accessToken: fields.accessToken,
        refreshToken: fields.refreshToken || saved.refreshToken,
        expiresAt: fields.expiresAt,
        tokenType: fields.tokenType,
        ...(fields.earliestRefreshAt !== undefined ? { earliestRefreshAt: fields.earliestRefreshAt } : {}),
        scopes: fields.scopes,
        savedAt: new Date().toISOString()
      };
      if (fresh.id_token !== undefined && (typeof fresh.id_token !== "string" || !fresh.id_token)) {
        throw new Error("OpenAI returned an invalid refreshed identity");
      }
      if (typeof fresh.id_token === "string") {
        // Checkpoint token rotation before network-based identity verification. A restart
        // can finish verification without losing the only newly issued refresh token.
        next.pendingRefresh = { idToken: fresh.id_token, receivedAt: Date.now() };
        await this.atomicWrite(this.authFile, next);
        next = await this.finishPendingRefresh(next);
      } else {
        await this.atomicWrite(this.authFile, next);
      }
      return next;
    })().finally(() => { this.refreshPromise = null; });
    return this.refreshPromise;
  }

  async getAccessToken() {
    let saved = await this.readAuth();
    if (!saved) {
      const error = new Error("Connect Codex first with phone_chatgpt_connect");
      error.code = "CODEX_SIGN_IN_REQUIRED";
      throw error;
    }
    if (!saved.scopes.includes("api.connectors.read") || !saved.scopes.includes("api.connectors.invoke")) {
      const error = new Error("Codex request permissions were not granted to this connection. Reconnect through Codex sign-in.");
      error.code = "CODEX_USAGE_DISABLED";
      throw error;
    }
    if (saved.pendingRefresh) saved = await this.finishPendingRefresh(saved);
    if (saved.expiresAt <= Date.now() + 60000) {
      const earliest = saved.earliestRefreshAt;
      const earliestMs = typeof earliest === "number" ? (earliest < 10_000_000_000 ? earliest * 1000 : earliest)
        : typeof earliest === "string" ? Date.parse(earliest) : 0;
      if (earliestMs > Date.now()) {
        if (saved.expiresAt <= Date.now()) {
          const error = new Error("ChatGPT token rotation is not available yet; retry shortly");
          error.code = "CHATGPT_REFRESH_NOT_READY";
          throw error;
        }
      } else {
        try { saved = await this.refreshAccessToken(saved); }
        catch (error) {
          error.code = error.code || "CHATGPT_TOKEN_REFRESH_FAILED";
          throw error;
        }
      }
    }
    return saved.accessToken;
  }

  async status() {
    if (this.pendingLogin) return { connected: false, sharingEnabled: false, codexEnabled: false, status: "authorization_pending" };
    const saved = await this.readAuth();
    if (!saved) return {
      connected: false, sharingEnabled: false, codexEnabled: false, status: "disconnected",
      ...(this.lastAuthError ? { error: this.lastAuthError } : {})
    };
    const sharingEnabled = saved.scopes.includes("api.connectors.read") && saved.scopes.includes("api.connectors.invoke");
    return {
      connected: true,
      sharingEnabled,
      codexEnabled: sharingEnabled,
      status: sharingEnabled ? "connected" : "codex_permissions_missing",
      account: saved.identity || {},
      tokenExpiresAt: new Date(saved.expiresAt).toISOString(),
      needsRefresh: saved.expiresAt <= Date.now() + 60000,
      availableScopes: saved.scopes.filter(scope => REQUIRED_SCOPES.includes(scope)),
      selectedModel: DEFAULT_CODEX_MODEL,
      ...(this.lastAuthError ? { error: this.lastAuthError } : {})
    };
  }

  async codexHeaders(accessToken, accept) {
    const saved = await this.readAuth();
    const headers = {
      authorization: `Bearer ${accessToken}`,
      accept,
      "user-agent": `${CODEX_ORIGINATOR}/${CODEX_VERSION} (${process.platform} ${os.release()}; ${process.arch}) Termux`,
      version: CODEX_VERSION,
      "openai-beta": "responses=experimental"
    };
    if (saved?.identity?.accountId) headers["ChatGPT-Account-ID"] = saved.identity.accountId;
    if (accept === "text/event-stream") {
      headers.connection = "Keep-Alive";
      headers["content-type"] = "application/json";
      headers.originator = CODEX_ORIGINATOR;
    }
    return headers;
  }

  async listModels({ force = false } = {}) {
    if (!force && this.modelCache && this.modelCache.expiresAt > Date.now()) return this.modelCache.models;
    if (this.modelListPromise) return this.modelListPromise;
    this.modelListPromise = (async () => {
      const accessToken = await this.getAccessToken();
      const modelUrl = new URL(MODELS_URL);
      modelUrl.searchParams.set("client_version", CODEX_VERSION);
      const response = await this.fetchImpl(modelUrl, {
        headers: await this.codexHeaders(accessToken, "application/json"),
        signal: AbortSignal.timeout(this.timeoutMs)
      });
      const data = await readJson(response);
      if (!response.ok) throw responseError(response.status, data, response.headers.get("x-request-id"));
      const source = Array.isArray(data.models) ? data.models : Array.isArray(data.data) ? data.data : [];
      if (!source.length) throw new Error("Codex returned an empty or unexpected model catalogue");
      const models = source.filter(model => model && (!model.visibility || model.visibility === "list")
        && typeof (model.slug || model.id || model.name) === "string")
        .map(model => ({
          slug: model.slug || model.id || model.name,
          displayName: typeof model.display_name === "string" ? model.display_name
            : typeof model.name === "string" ? model.name : (model.slug || model.id)
        })).filter(model => model.slug.length <= 200 && model.displayName.length <= 200);
      this.modelCache = { models, expiresAt: Date.now() + 5 * 60 * 1000 };
      return models;
    })().finally(() => { this.modelListPromise = null; });
    return this.modelListPromise;
  }

  async resolveModel(preferred) {
    const models = await this.listModels();
    if (!models.length) throw new Error("No models are currently available to this ChatGPT connection");
    if (preferred && preferred !== DEFAULT_CODEX_MODEL) {
      const error = new Error(`Phone Control MCP is pinned to ${DEFAULT_CODEX_MODEL}; ${preferred} is not permitted.`);
      error.code = "CODEX_MODEL_PINNED";
      throw error;
    }
    const match = models.find(model => model.slug === DEFAULT_CODEX_MODEL);
    if (!match) {
      const error = new Error(`The pinned model ${DEFAULT_CODEX_MODEL} is not available to this ChatGPT account`);
      error.code = "CODEX_PINNED_MODEL_UNAVAILABLE";
      throw error;
    }
    return match.slug;
  }

  async warmUp() {
    if (this.prewarmPromise) return this.prewarmPromise;
    this.prewarmPromise = (async () => {
      const token = await this.getAccessToken();
      if (!token) throw new Error("Codex access token is unavailable");
      const model = await this.resolveModel(DEFAULT_CODEX_MODEL);
      return { ready: true, model, catalogueCached: true };
    })().finally(() => { this.prewarmPromise = null; });
    return this.prewarmPromise;
  }

  async createResponse({
    input, instructions, model, signal, onDelta,
    reasoningEffort = "low", maxOutputTokens = 256
  } = {}) {
    if (!Array.isArray(input) || !input.length) throw new Error("Responses input must be a non-empty message list");
    if (!["none", "low", "medium", "high", "xhigh", "max"].includes(reasoningEffort)) {
      throw new Error("Unsupported Codex reasoning effort");
    }
    if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 16 || maxOutputTokens > 32768) {
      throw new Error("Codex maxOutputTokens must be an integer from 16 to 32768");
    }
    const selectedModel = await this.resolveModel(model);
    const accessToken = await this.getAccessToken();
    const startedAt = performance.now();
    const requestSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)])
      : AbortSignal.timeout(this.timeoutMs);
    const response = await this.fetchImpl(RESPONSES_URL, {
      method: "POST",
      headers: await this.codexHeaders(accessToken, "text/event-stream"),
      body: JSON.stringify({
        model: selectedModel,
        input,
        ...(instructions ? { instructions } : {}),
        reasoning: { effort: reasoningEffort },
        max_output_tokens: maxOutputTokens,
        text: { format: { type: "json_object" } },
        store: false,
        prompt_cache_key: this.cacheKey,
        stream: true
      }),
      signal: requestSignal
    });
    if (!response.ok) {
      const data = await readJson(response);
      throw responseError(response.status, data, response.headers.get("x-request-id"));
    }
    if (!response.body) throw new Error("ChatGPT returned an empty streaming response");
    let buffer = "";
    let text = "";
    let usage = null;
    let servedModel = selectedModel;
    let completed = false;
    let firstTokenMs = null;
    const decoder = new TextDecoder();
    const processFrame = frame => {
      const dataLines = frame.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart());
      if (!dataLines.length) return false;
      const raw = dataLines.join("\n");
      if (raw === "[DONE]") return completed;
      let event;
      try { event = JSON.parse(raw); } catch { throw new Error("ChatGPT returned an invalid streaming event"); }
      if (event.type === "response.output_text.delta" && typeof event.delta === "string") {
        if (firstTokenMs === null) firstTokenMs = Math.round(performance.now() - startedAt);
        text += event.delta;
        if (text.length > MAX_RESPONSE_CHARS) throw new Error("The ChatGPT response exceeded the size limit");
        onDelta?.(event.delta);
      } else if (event.type === "response.completed") {
        completed = true;
        usage = event.response?.usage || null;
        servedModel = event.response?.model || servedModel;
      } else if (event.type === "response.failed" || event.type === "error") {
        const detail = event.type === "response.failed" ? event.response?.error : event.error || event;
        throw responseError(Number(detail?.status) || 502, { error: detail?.message || detail?.code || "ChatGPT response failed" }, response.headers.get("x-request-id"));
      } else if (event.type === "response.incomplete") {
        const reason = event.response?.incomplete_details?.reason || "unspecified";
        const error = new Error("Codex response incomplete: " + reason);
        error.code = "CODEX_RESPONSE_INCOMPLETE";
        error.incompleteReason = reason;
        error.usage = event.response?.usage || null;
        error.elapsedMs = Math.round(performance.now() - startedAt);
        error.firstTokenMs = firstTokenMs;
        throw error;
      }
      return completed;
    };
    for await (const chunk of response.body) {
      requestSignal.throwIfAborted();
      buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, "\n");
      let boundary;
      while ((boundary = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        if (processFrame(frame)) break;
      }
      if (completed) break;
    }
    buffer += decoder.decode();
    if (!completed && buffer.trim()) processFrame(buffer);
    if (!completed) throw new Error("The ChatGPT response stream ended before response.completed");
    if (!text.trim()) throw new Error("ChatGPT completed without returning output text");
    const result = {
      text,
      model: servedModel,
      usage,
      requestId: response.headers.get("x-request-id") || null,
      firstTokenMs,
      totalMs: Math.round(performance.now() - startedAt)
    };
    this.lastResponse = { state: "available", ...result, text: undefined, checkedAt: new Date().toISOString() };
    return result;
  }
}

export const OPENAI_RESPONSES_URL = RESPONSES_URL;
