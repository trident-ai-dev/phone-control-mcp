import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const DEFAULT_VISION_CONFIG_FILE = path.join(
  os.homedir(), ".config", "phone-control-mcp", "vision-provider.json"
);
export const GEMINI_OPENAI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";
const MAX_MODELS = 200;

function normalizeBaseUrl(value, fallback) {
  let url;
  try { url = new URL(value || fallback); }
  catch { throw Object.assign(new Error("Enter a valid absolute provider base URL"), { code: "VISION_CONFIG_INVALID" }); }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password
      || url.search || url.hash) {
    throw Object.assign(new Error("Provider base URL must be an HTTP(S) URL without credentials or query parameters"), {
      code: "VISION_CONFIG_INVALID"
    });
  }
  return url.toString().replace(/\/+$/, "");
}

function completionEndpoint(baseUrl) {
  if (/\/chat\/completions$/i.test(baseUrl)) return baseUrl;
  return baseUrl + "/chat/completions";
}

function normalizeModelName(value) {
  return String(value || "").replace(/^models\//, "").trim().slice(0, 256);
}

function visionModels(items, { gemini = false } = {}) {
  const candidates = items.map(item => {
    const id = normalizeModelName(item?.id || item?.name);
    if (!id) return null;
    const name = id.toLowerCase();
    const methods = item.supportedGenerationMethods;
    const supportsLive = gemini && Array.isArray(methods) && methods.includes("bidiGenerateContent");
    if (/(?:embed|embedding|tts|text-to-speech|image-generation|veo|lyria|robotics)/i.test(name)
        || (/(?:live|audio)/i.test(name) && !supportsLive)) return null;
    if (gemini) {
      if (Array.isArray(methods) && !methods.some(method =>
        ["generateContent", "bidiGenerateContent"].includes(method))) return null;
      if (!/^gemini-/i.test(id)) return null;
    } else if (Array.isArray(item.modalities)
        && !item.modalities.some(modality => /image|vision/i.test(String(modality)))) {
      return null;
    }
    return {
      id,
      displayName: String(item.displayName || item.name || id).slice(0, 180),
      ...(gemini ? { supportsLive } : {})
    };
  }).filter(Boolean);
  const unique = new Map(candidates.map(item => [item.id, item]));
  return [...unique.values()].slice(0, MAX_MODELS);
}

export async function listVisionModels({
  provider = "gemini",
  baseUrl = "",
  apiKey,
  fetchImpl = globalThis.fetch,
  timeoutMs = 12000
} = {}) {
  if (typeof fetchImpl !== "function") throw new Error("This Node.js runtime does not provide fetch()");
  const gemini = provider === "gemini";
  if (!gemini && provider !== "openai-compatible") {
    throw Object.assign(new Error("Choose Gemini or an OpenAI-compatible provider"), { code: "VISION_PROVIDER_UNSUPPORTED" });
  }
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!key) throw Object.assign(new Error("Paste an API key before fetching models"), { code: "VISION_API_KEY_REQUIRED" });

  let url;
  let headers;
  if (gemini) {
    url = "https://generativelanguage.googleapis.com/v1beta/models";
    headers = { accept: "application/json", "x-goog-api-key": key };
  } else {
    const base = normalizeBaseUrl(baseUrl, "");
    url = base.replace(/\/chat\/completions$/i, "") + "/models";
    headers = { accept: "application/json", authorization: "Bearer " + key };
  }
  let response;
  try {
    response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs), cache: "no-store" });
  } catch (error) {
    throw Object.assign(new Error("Could not reach the selected model provider: " + String(error.message || error).slice(0, 180)), {
      code: "VISION_MODEL_DISCOVERY_FAILED"
    });
  }
  let data;
  try { data = await response.json(); }
  catch { throw Object.assign(new Error("The provider returned an invalid model catalogue"), { code: "VISION_INVALID_RESPONSE" }); }
  if (!response.ok) {
    throw Object.assign(new Error(String(data?.error?.message || data?.error || `Model discovery returned HTTP ${response.status}`).slice(0, 240)), {
      code: "VISION_MODEL_DISCOVERY_FAILED",
      status: response.status
    });
  }
  const entries = gemini ? data.models : data.data || data.models;
  if (!Array.isArray(entries)) {
    throw Object.assign(new Error("The provider response did not contain a model list"), { code: "VISION_INVALID_RESPONSE" });
  }
  const models = visionModels(entries, { gemini });
  if (!models.length) {
    throw Object.assign(new Error("No image-capable Gemini/OpenAI-compatible models were found"), { code: "VISION_NO_VISION_MODELS" });
  }
  return models;
}

export async function readVisionProviderConfig(file = DEFAULT_VISION_CONFIG_FILE) {
  try {
    const parsed = JSON.parse(await fs.readFile(file, "utf8"));
    if (parsed?.mode === "codex") return { mode: "codex" };
    if (parsed?.mode !== "api") throw new Error("Saved vision provider mode is invalid");
    const gemini = parsed.provider === "gemini";
    const baseUrl = normalizeBaseUrl(parsed.baseUrl, gemini ? GEMINI_OPENAI_BASE_URL : "");
    const apiKey = typeof parsed.apiKey === "string" ? parsed.apiKey.trim() : "";
    const model = normalizeModelName(parsed.model);
    if (!apiKey || !model) throw new Error("Saved vision provider configuration is incomplete");
    return {
      mode: "api",
      provider: gemini ? "Google Gemini" : String(parsed.providerName || "OpenAI-compatible provider").slice(0, 100),
      providerType: gemini ? "gemini" : "openai-compatible",
      baseUrl,
      endpoint: completionEndpoint(baseUrl),
      apiKey,
      model,
      liveMode: gemini && parsed.liveMode === true
    };
  } catch (error) {
    if (error.code === "ENOENT") return null;
    if (error instanceof SyntaxError) throw new Error("Saved vision provider configuration is invalid JSON");
    throw error;
  }
}

export async function saveVisionProviderConfig(config, file = DEFAULT_VISION_CONFIG_FILE) {
  if (config?.mode === "codex") {
    const output = JSON.stringify({ mode: "codex", updatedAt: new Date().toISOString() });
    await writeConfig(file, output);
    return { mode: "codex" };
  }
  if (config?.mode !== "api") throw Object.assign(new Error("Choose Codex sign-in or an API provider"), { code: "VISION_CONFIG_INVALID" });
  const gemini = config.provider === "gemini";
  const provider = gemini ? "gemini" : "openai-compatible";
  const baseUrl = normalizeBaseUrl(config.baseUrl, gemini ? GEMINI_OPENAI_BASE_URL : "");
  const apiKey = typeof config.apiKey === "string" ? config.apiKey.trim() : "";
  const model = normalizeModelName(config.model);
  if (!apiKey || apiKey.length > 4096) throw Object.assign(new Error("Paste a valid API key"), { code: "VISION_API_KEY_REQUIRED" });
  if (!model) throw Object.assign(new Error("Select a model from the fetched model list"), { code: "VISION_MODEL_REQUIRED" });
  if (gemini && new URL(baseUrl).origin !== "https://generativelanguage.googleapis.com") {
    throw Object.assign(new Error("Gemini uses its official Google API endpoint"), { code: "VISION_CONFIG_INVALID" });
  }
  const saved = {
    mode: "api",
    provider,
    providerName: gemini ? "Google Gemini" : String(config.providerName || "OpenAI-compatible provider").trim().slice(0, 100),
    baseUrl,
    apiKey,
    model,
    liveMode: gemini && config.liveMode === true,
    updatedAt: new Date().toISOString()
  };
  await writeConfig(file, JSON.stringify(saved));
  return { mode: "api", provider: saved.providerName, model, liveMode: saved.liveMode };
}

async function writeConfig(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + ".tmp-" + process.pid;
  const handle = await fs.open(temporary, "w", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(temporary, file);
  await fs.chmod(file, 0o600);
}

export { completionEndpoint };
