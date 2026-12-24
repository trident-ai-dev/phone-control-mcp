import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { generateKeyPairSync, sign } from "node:crypto";
import { ChatGPTPlanClient, OPENAI_RESPONSES_URL } from "../src/vision/chatgpt-plan-client.mjs";

const clientId = "app_EMoamEEZ73f0CkXaXp7hrann";
const scopes = [
  "openid", "profile", "email", "offline_access", "api.connectors.read", "api.connectors.invoke"
];

function b64(value) { return Buffer.from(value).toString("base64url"); }

function createIdToken({ nonce, privateKey, kid = "test-key" }) {
  const header = b64(JSON.stringify({ alg: "RS256", typ: "JWT", kid }));
  const claims = b64(JSON.stringify({
    iss: "https://auth.openai.com",
    aud: clientId,
    sub: "test-account-subject",
    name: "PCM Test",
    email: "pcm-test@example.invalid",
    "https://api.openai.com/auth": {
      chatgpt_account_id: "test-chatgpt-account",
      chatgpt_plan_type: "free"
    },
    ...(nonce ? { nonce } : {}),
    exp: Math.floor(Date.now() / 1000) + 3600
  }));
  const input = `${header}.${claims}`;
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url")}`;
}

async function temporaryDirectory() {
  return fs.mkdtemp(path.join(os.tmpdir(), "pcm-codex-"));
}

function savedAuth(extra = {}) {
  return {
    version: 1,
    clientId,
    accessToken: "test-access-token",
    refreshToken: "test-refresh-token",
    expiresAt: Date.now() + 3600_000,
    scopes,
    identity: { email: "pcm-test@example.invalid", accountId: "test-chatgpt-account", planType: "free" },
    ...extra
  };
}

test("Codex OAuth sign-in uses the Codex CLI client, PKCE scopes, flags and loopback callback", async t => {
  const storageDir = await temporaryDirectory();
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  let authorizationUrl;
  let oauthTokenRequest;
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "test-key", use: "sig", alg: "RS256" };
  const fetchImpl = async (url, options = {}) => {
    if (String(url) === "https://auth.openai.com/.well-known/openid-configuration") {
      return Response.json({
        issuer: "https://auth.openai.com",
        authorization_endpoint: "https://auth.openai.com/api/accounts/authorize",
        token_endpoint: "https://auth.openai.com/api/accounts/oauth/token",
        jwks_uri: "https://auth.openai.com/.well-known/jwks.json"
      });
    }
    if (String(url) === "https://auth.openai.com/.well-known/jwks.json") return Response.json({ keys: [jwk] });
    if (String(url) === "https://auth.openai.com/oauth/token") {
      oauthTokenRequest = new URLSearchParams(options.body);
      return Response.json({
        access_token: "test-access-token",
        refresh_token: "test-refresh-token",
        id_token: createIdToken({ privateKey }),
        expires_in: 3600,
        token_type: "Bearer",
        scope: scopes.join(" ")
      });
    }
    throw new Error("Unexpected URL: " + url);
  };
  const client = new ChatGPTPlanClient({
    fetchImpl,
    storageDir,
    openBrowser: async url => { authorizationUrl = new URL(url); return true; }
  });
  t.after(async () => {
    if (client.pendingLogin?.server) await new Promise(resolve => client.pendingLogin.server.close(resolve));
    await fs.rm(storageDir, { recursive: true, force: true });
  });

  const pending = await client.startSignIn();
  assert.equal(pending.status, "authorization_pending");
  assert.equal(pending.browserOpened, true);
  assert.equal(authorizationUrl.origin, "https://auth.openai.com");
  assert.equal(authorizationUrl.pathname, "/oauth/authorize");
  assert.equal(authorizationUrl.searchParams.get("client_id"), clientId);
  assert.equal(authorizationUrl.searchParams.get("response_type"), "code");
  assert.equal(authorizationUrl.searchParams.get("scope").split(" ").sort().join(" "), scopes.slice().sort().join(" "));
  assert.equal(authorizationUrl.searchParams.get("id_token_add_organizations"), "true");
  assert.equal(authorizationUrl.searchParams.get("codex_cli_simplified_flow"), "true");
  assert.equal(authorizationUrl.searchParams.get("originator"), "codex_cli_rs");
  assert.equal(authorizationUrl.searchParams.has("resource"), false);
  assert.equal(authorizationUrl.searchParams.has("chatgpt.tokens.use.direct"), false);
  assert.equal(authorizationUrl.searchParams.get("code_challenge_method"), "S256");
  assert.equal(authorizationUrl.searchParams.get("code_challenge").length, 43);
  const redirect = new URL(authorizationUrl.searchParams.get("redirect_uri"));
  assert.equal(redirect.hostname, "localhost");
  assert.equal(redirect.port, "1455");
  assert.equal(redirect.pathname, "/auth/callback");

  const callbackUrl = new URL(`http://127.0.0.1:${redirect.port}/auth/callback`);
  callbackUrl.searchParams.set("code", "one-time-authorization-code");
  callbackUrl.searchParams.set("state", authorizationUrl.searchParams.get("state"));
  const callback = await fetch(callbackUrl);
  assert.equal(callback.status, 200);
  assert.match(await callback.text(), /Codex connected/);
  assert.equal(oauthTokenRequest.get("grant_type"), "authorization_code");
  assert.equal(oauthTokenRequest.get("client_id"), clientId);
  assert.equal(oauthTokenRequest.get("code_verifier").length, 43);
  assert.equal(oauthTokenRequest.get("redirect_uri"), redirect.href);
  assert.equal(oauthTokenRequest.get("resource"), null);

  const status = await client.status();
  assert.equal(status.connected, true);
  assert.equal(status.codexEnabled, true);
  assert.equal(status.sharingEnabled, true);
  assert.equal(status.status, "connected");
  assert.equal(status.account.email, "pcm-test@example.invalid");
  assert.equal(status.account.accountId, "test-chatgpt-account");
  const saved = JSON.parse(await fs.readFile(path.join(storageDir, "codex-auth.json"), "utf8"));
  assert.equal(saved.accessToken, "test-access-token");
  assert.equal(saved.refreshToken, "test-refresh-token");
  assert.equal(saved.clientId, clientId);
  assert.deepEqual(saved.scopes.sort(), scopes.slice().sort());
});

test("Codex model discovery reads the account model catalogue and caches it", async t => {
  const storageDir = await temporaryDirectory();
  t.after(() => fs.rm(storageDir, { recursive: true, force: true }));
  await fs.writeFile(path.join(storageDir, "codex-auth.json"), JSON.stringify(savedAuth()), { mode: 0o600 });
  let requests = 0;
  const client = new ChatGPTPlanClient({
    storageDir,
    fetchImpl: async (url, options = {}) => {
      assert.equal(String(url), "https://chatgpt.com/backend-api/codex/models?client_version=0.179.0");
      assert.equal(options.headers.authorization, "Bearer test-access-token");
      assert.equal(options.headers["ChatGPT-Account-ID"], "test-chatgpt-account");
      assert.match(options.headers["user-agent"], /^codex_cli_rs\/0\.179\.0/);
      requests++;
      return Response.json({ models: [
        { slug: "gpt-test-fast", display_name: "GPT Test Fast", visibility: "list" },
        { slug: "hidden-model", display_name: "Hidden Model", visibility: "hidden" },
        { slug: "gpt-test-reasoning", display_name: "GPT Test Reasoning", visibility: "list" }
      ] });
    }
  });
  const [models, concurrentModels] = await Promise.all([
    client.listModels(),
    client.listModels()
  ]);
  assert.deepEqual(models.map(model => model.slug), ["gpt-test-fast", "gpt-test-reasoning"]);
  assert.deepEqual(concurrentModels, models);
  assert.deepEqual(await client.listModels(), models);
  assert.equal(requests, 1);
});


test("Codex defaults to GPT-6-Luna and never substitutes GPT-5.6-Luna", async t => {
  const storageDir = await temporaryDirectory();
  t.after(() => fs.rm(storageDir, { recursive: true, force: true }));
  await fs.writeFile(path.join(storageDir, "codex-auth.json"), JSON.stringify(savedAuth()), { mode: 0o600 });
  const client = new ChatGPTPlanClient({
    storageDir,
    fetchImpl: async url => {
      assert.match(String(url), /\/models\?/);
      return Response.json({ models: [
        { slug: "gpt-6-luna", display_name: "GPT-6-Luna", visibility: "list" },
        { slug: "gpt-5.6-luna", display_name: "GPT-5.6-Luna", visibility: "list" }
      ] });
    }
  });
  assert.equal(await client.resolveModel(), "gpt-6-luna");
  await assert.rejects(
    client.resolveModel("gpt-5.6-luna"),
    error => error.code === "CODEX_MODEL_PINNED"
  );
  const status = await client.status();
  assert.equal(status.selectedModel, "gpt-6-luna");
});

test("expired Codex access token is refreshed and rotated credentials are persisted", async t => {
  const storageDir = await temporaryDirectory();
  t.after(() => fs.rm(storageDir, { recursive: true, force: true }));
  const authFile = path.join(storageDir, "codex-auth.json");
  await fs.writeFile(authFile, JSON.stringify(savedAuth({
    accessToken: "old-access-token",
    refreshToken: "old-refresh-token",
    expiresAt: Date.now() - 1000
  })), { mode: 0o600 });
  let refreshRequest;
  const client = new ChatGPTPlanClient({
    storageDir,
    fetchImpl: async (url, options = {}) => {
      if (String(url) === "https://auth.openai.com/.well-known/openid-configuration") {
        return Response.json({
          issuer: "https://auth.openai.com",
          jwks_uri: "https://auth.openai.com/.well-known/jwks.json"
        });
      }
      if (String(url) === "https://auth.openai.com/oauth/token") {
        refreshRequest = new URLSearchParams(options.body);
        return Response.json({
          access_token: "new-access-token",
          refresh_token: "new-refresh-token",
          expires_in: 3600,
          token_type: "Bearer"
        });
      }
      throw new Error("Unexpected URL: " + url);
    }
  });
  assert.equal(await client.getAccessToken(), "new-access-token");
  assert.equal(refreshRequest.get("grant_type"), "refresh_token");
  assert.equal(refreshRequest.get("refresh_token"), "old-refresh-token");
  assert.equal(refreshRequest.get("resource"), null);
  const saved = JSON.parse(await fs.readFile(authFile, "utf8"));
  assert.equal(saved.accessToken, "new-access-token");
  assert.equal(saved.refreshToken, "new-refresh-token");
  assert.equal(saved.expiresAt > Date.now(), true);
  assert.equal(saved.scopes.includes("api.connectors.invoke"), true);
});

test("Codex Responses API sends text and screenshot input to the Codex backend and parses SSE", async t => {
  const storageDir = await temporaryDirectory();
  t.after(() => fs.rm(storageDir, { recursive: true, force: true }));
  await fs.writeFile(path.join(storageDir, "codex-auth.json"), JSON.stringify(savedAuth()), { mode: 0o600 });
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (String(url).startsWith("https://chatgpt.com/backend-api/codex/models")) {
      return Response.json({ models: [
        { slug: "gpt-6-luna", display_name: "GPT Test Vision", visibility: "list" }
      ] });
    }
    if (String(url) === OPENAI_RESPONSES_URL) {
      const body = JSON.parse(options.body);
      assert.equal(body.store, false);
      assert.equal(body.stream, true);
      assert.equal(body.reasoning.effort, "low");
      assert.equal(body.max_output_tokens, 256);
      assert.equal(body.text.format.type, "json_object");
      assert.equal(body.model, "gpt-6-luna");
      assert.equal(body.input[0].content[0].type, "input_text");
      assert.equal(body.input[0].content[1].type, "input_image");
      assert.match(body.input[0].content[1].image_url, /^data:image\/jpeg;base64,/);
      assert.equal(options.headers.originator, "codex_cli_rs");
      assert.equal(options.headers["ChatGPT-Account-ID"], "test-chatgpt-account");
      const events = [
        { type: "response.created", response: { id: "resp_test" } },
        { type: "response.output_text.delta", delta: '{"screen_summary":"Home screen"}' },
        { type: "response.completed", response: {
          id: "resp_test", model: "gpt-6-luna",
          usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 }
        } }
      ];
      const stream = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    throw new Error("Unexpected URL: " + url);
  };
  const client = new ChatGPTPlanClient({ storageDir, fetchImpl });
  const result = await client.createResponse({
    model: "gpt-6-luna",
    input: [{ role: "user", content: [
      { type: "input_text", text: "Analyze this screen" },
      { type: "input_image", image_url: "data:image/jpeg;base64,AAAA" }
    ] }]
  });
  assert.equal(result.text, '{"screen_summary":"Home screen"}');
  assert.equal(result.model, "gpt-6-luna");
  assert.equal(result.usage.total_tokens, 120);
  assert.equal(result.totalMs >= result.firstTokenMs, true);
  assert.equal(calls.filter(call => call.url === OPENAI_RESPONSES_URL).length, 1);
});

test("Codex inference is blocked when the OAuth scopes do not grant connector access", async t => {
  const storageDir = await temporaryDirectory();
  t.after(() => fs.rm(storageDir, { recursive: true, force: true }));
  await fs.writeFile(path.join(storageDir, "codex-auth.json"), JSON.stringify(savedAuth({
    scopes: ["openid", "profile", "offline_access"]
  })), { mode: 0o600 });
  const client = new ChatGPTPlanClient({ storageDir, fetchImpl: async () => { throw new Error("must not call upstream"); } });
  await assert.rejects(client.listModels(), error => error.code === "CODEX_USAGE_DISABLED");
});
