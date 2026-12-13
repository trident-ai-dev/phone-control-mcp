import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { PhoneControlError } from "../adb/adb-client.mjs";

export const NVIDIA_VISION_MODEL = "nvidia/nemotron-3.5-super-vl-120b-a12b";
export const NVIDIA_CHAT_COMPLETIONS_URL = "https://integrate.api.nvidia.com/v1/chat/completions";

// No credentials are bundled or discovered from another application by default.
// Users may set NVIDIA_API_KEY or explicitly list their own JSON secret files.
const DEFAULT_SECRET_FILES = [];
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 16 * 1024 * 1024;
const MAX_IMAGE_EDGE = 8192;
const DEFAULT_TIMEOUT_MS = 90000;
const MAX_PREVIEW_EDGE = 512;
const JPEG_QUALITY = 5; // FFmpeg fallback quality.

function parseJsonObjectSetting(name, fallback = {}) {
  const raw = process.env[name];
  if (!raw?.trim()) return fallback;
  let value;
  try { value = JSON.parse(raw); }
  catch { throw new PhoneControlError("VISION_CONFIG_INVALID", `${name} must contain valid JSON`); }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new PhoneControlError("VISION_CONFIG_INVALID", `${name} must contain a JSON object`);
  }
  return value;
}

function parseBooleanSetting(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  const normalized = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new PhoneControlError("VISION_CONFIG_INVALID", "PHONE_CONTROL_VISION_STREAM must be true or false");
}

function normalizeVisionEndpoint(value) {
  let parsed;
  try { parsed = new URL(value); }
  catch { throw new PhoneControlError("VISION_CONFIG_INVALID", "Vision API URL must be a valid absolute HTTP(S) URL"); }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new PhoneControlError("VISION_CONFIG_INVALID", "Vision API URL must use HTTP or HTTPS and must not embed credentials");
  }
  return parsed.toString();
}

function safeEndpointForStatus(value) {
  try {
    const parsed = new URL(value);
    return `${parsed.origin}${parsed.pathname}`;
  } catch { return "configured-endpoint"; }
}

function validateExtraHeaders(value) {
  const result = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return result;
  for (const [name, raw] of Object.entries(value)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || typeof raw !== "string"
        || /[\r\n]/.test(raw) || ["host", "content-length", "connection", "transfer-encoding"].includes(name.toLowerCase())) {
      throw new PhoneControlError("VISION_CONFIG_INVALID", "Custom vision headers contain an invalid or restricted header");
    }
    result[name] = raw;
  }
  return result;
}

function validateExtraBody(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result = { ...value };
  // The MCP owns the selected model, prompt, image and stream mode.
  for (const reserved of ["model", "messages", "stream"]) delete result[reserved];
  return result;
}

function messageContentText(value) {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.map(part => typeof part === "string" ? part
    : (typeof part?.text === "string" ? part.text : "")).join("");
}

const NATIVE_IMAGE_ENCODER = fileURLToPath(new URL("../../build/png-to-jpeg", import.meta.url));
const NATIVE_IMAGE_ADDON_PATH = fileURLToPath(new URL("../../build/png-to-jpeg.node", import.meta.url));
const require = createRequire(import.meta.url);
let nativeImageAddon = null;
try { nativeImageAddon = require(NATIVE_IMAGE_ADDON_PATH); } catch { /* Build once with npm run build:vision. */ }

export function normalizeImagePreview(image, mimeType = "image/png") {
  const input = Buffer.from(image);
  try {
    // The in-process and CLI encoders are PNG-only. JPEG/WebP must go through
    // FFmpeg rather than being misrouted into libpng. A copied Buffer also
    // makes Uint8Array inputs safe for the Node-API binding.
    if (mimeType === "image/png" && typeof nativeImageAddon?.pngToJpeg === "function") {
      return nativeImageAddon.pngToJpeg(input, MAX_PREVIEW_EDGE, 72);
    }
    if (mimeType === "image/png") {
      const native = spawnSync(NATIVE_IMAGE_ENCODER, [
        String(MAX_PREVIEW_EDGE), "72"
      ], {
        input,
        encoding: null,
        maxBuffer: 16 * 1024 * 1024,
        timeout: 15000
      });
      if (!native.error && native.status === 0 && Buffer.isBuffer(native.stdout)
          && native.stdout.length >= 4
          && native.stdout[0] === 0xff && native.stdout[1] === 0xd8) {
        const jpeg = Buffer.from(native.stdout);
        native.stdout.fill(0);
        return jpeg;
      }
      native.stdout?.fill?.(0);
      if (native.error && native.error.code !== "ENOENT") {
        throw new PhoneControlError("IMAGE_PREPROCESSING_FAILED",
          `Native screenshot encoder failed: ${native.error.message}`);
      }
    }

    const fallback = spawnSync("ffmpeg", [
      "-hide_banner", "-loglevel", "error",
      "-f", "image2pipe", "-i", "pipe:0",
      "-frames:v", "1",
      "-vf", `scale=${MAX_PREVIEW_EDGE}:${MAX_PREVIEW_EDGE}:force_original_aspect_ratio=decrease:flags=fast_bilinear`,
      "-q:v", String(JPEG_QUALITY),
      "-threads", "1",
      "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1"
    ], {
      input,
      encoding: null,
      maxBuffer: 16 * 1024 * 1024,
      timeout: 15000
    });
    if (fallback.error || fallback.status !== 0 || !Buffer.isBuffer(fallback.stdout)
        || fallback.stdout.length < 4
        || fallback.stdout[0] !== 0xff || fallback.stdout[1] !== 0xd8) {
      fallback.stdout?.fill?.(0);
      throw new PhoneControlError("IMAGE_PREPROCESSING_FAILED",
        "Could not convert the captured screenshot to a JPEG preview",
        { exitCode: fallback.status, stderr: safeString(fallback.stderr?.toString("utf8"), 300) });
    }
    const jpeg = Buffer.from(fallback.stdout);
    fallback.stdout.fill(0);
    return jpeg;
  } finally {
    input.fill(0);
  }
}

function readImageDimensions(buffer, mimeType) {
  if (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) return null;
  if (!Buffer.isBuffer(buffer)) {
    buffer = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  }
  if (mimeType === "image/png" && buffer.length >= 24
      && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (mimeType === "image/jpeg" && buffer.length >= 4
      && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) { offset++; continue; }
      while (buffer[offset] === 0xff) offset++;
      const marker = buffer[offset++];
      if (marker === 0xd9 || marker === 0xda) break;
      if (offset + 2 > buffer.length) break;
      const segmentLength = buffer.readUInt16BE(offset);
      if (segmentLength < 2 || offset + segmentLength > buffer.length) break;
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
        const height = buffer.readUInt16BE(offset + 3);
        const width = buffer.readUInt16BE(offset + 5);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      offset += segmentLength;
    }
  }
  if (mimeType === "image/webp" && buffer.length >= 25
      && buffer.toString("ascii", 0, 4) === "RIFF"
      && buffer.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buffer.toString("ascii", 12, 16);
    if (chunk === "VP8X" && buffer.length >= 30) {
      return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) };
    }
    if (chunk === "VP8 " && buffer.length >= 30) {
      for (let i = 20; i + 7 < Math.min(buffer.length, 40); i++) {
        if (buffer[i] === 0x9d && buffer[i + 1] === 0x01 && buffer[i + 2] === 0x2a) {
          const width = buffer.readUInt16LE(i + 3) & 0x3fff;
          const height = buffer.readUInt16LE(i + 5) & 0x3fff;
          return width > 0 && height > 0 ? { width, height } : null;
        }
      }
    }
    if (chunk === "VP8L" && buffer.length >= 25 && buffer[20] === 0x2f) {
      const b1 = buffer[21], b2 = buffer[22], b3 = buffer[23], b4 = buffer[24];
      return {
        width: 1 + b1 + ((b2 & 0x3f) << 8),
        height: 1 + ((b2 & 0xc0) >> 6) + (b3 << 2) + ((b4 & 0x0f) << 10)
      };
    }
  }
  return null;
}

function mapPreviewBoundsToSource(analysis, sourceDimensions, previewDimensions) {
  if (!analysis || typeof analysis !== "object") return analysis;
  const scaleX = sourceDimensions && previewDimensions
    ? sourceDimensions.width / 1000 : 1;
  const scaleY = sourceDimensions && previewDimensions
    ? sourceDimensions.height / 1000 : 1;
  const compactControls = Array.isArray(analysis.controls) ? analysis.controls : [];
  const existingControls = Array.isArray(analysis.interactive_elements) ? analysis.interactive_elements : [];
  const interactiveElements = [...existingControls, ...compactControls.map(control => {
    const values = Array.isArray(control?.bounds) ? control.bounds : null;
    const bounds = values?.length === 4
      ? { left: values[0], top: values[1], right: values[2], bottom: values[3] }
      : control?.bounds;
    return { label: safeString(control?.label, 64), type: "control", state: "unknown", bounds };
  })].slice(0, 4).map(element => {
    const bounds = element?.bounds;
    if (!bounds || !["left", "top", "right", "bottom"].every(key => Number.isFinite(Number(bounds[key])))) {
      return element;
    }
    return {
      ...element,
      bounds: {
        left: Math.round(Math.max(0, Math.min(1000, Number(bounds.left))) * scaleX),
        top: Math.round(Math.max(0, Math.min(1000, Number(bounds.top))) * scaleY),
        right: Math.round(Math.max(0, Math.min(1000, Number(bounds.right))) * scaleX),
        bottom: Math.round(Math.max(0, Math.min(1000, Number(bounds.bottom))) * scaleY)
      }
    };
  });
  return {
    ...analysis,
    screen_summary: analysis.screen_summary || analysis.summary || "",
    app_name: analysis.app_name ?? analysis.app ?? null,
    screen_type: analysis.screen_type || "unknown",
    visible_text: Array.isArray(analysis.visible_text) ? analysis.visible_text
      : (typeof analysis.text === "string" ? [analysis.text] : Array.isArray(analysis.text) ? analysis.text : []),
    interactive_elements: interactiveElements,
    visual_observations: Array.isArray(analysis.visual_observations) ? analysis.visual_observations : [],
    needs_clarification: analysis.needs_clarification === true
  };
}

function prepareImagePreview(image, mimeType, imagePreprocessor) {
  const dimensions = readImageDimensions(image, mimeType);
  // Trident already returns a small, JPEG-compressed native screenshot. Re-encoding
  // it adds CPU work and another lossy pass without reducing its dimensions.
  if (mimeType === "image/jpeg" && dimensions
      && Math.max(dimensions.width, dimensions.height) <= MAX_PREVIEW_EDGE) {
    return Buffer.from(image);
  }
  return imagePreprocessor ? imagePreprocessor(image, mimeType) : Buffer.from(image);
}

function safeString(value, limit = 2000) {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

function credentialSourceLabel(file) {
  const relative = path.relative(os.homedir(), file);
  return relative && !relative.startsWith("..") ? relative : path.basename(file);
}

function parseFirstJsonObject(text) {
  let start = -1, depth = 0, inString = false, escaped = false;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (start < 0) {
      if (character === "{") { start = index; depth = 1; }
      continue;
    }
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === "{") depth++;
    else if (character === "}") {
      depth--;
      if (depth === 0) {
        try {
          const value = JSON.parse(text.slice(start, index + 1));
          if (value && typeof value === "object" && !Array.isArray(value)) return value;
        } catch { /* Continue to the next balanced JSON object. */ }
        start = -1;
      }
    }
  }
  return null;
}

function parseStructuredContent(content) {
  if (typeof content !== "string") return { parsed: null, rawText: "" };
  const trimmed = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { parsed, rawText: content };
    }
  } catch { /* Models sometimes add a short preamble or code fence. */ }
  const extracted = parseFirstJsonObject(trimmed);
  return extracted ? { parsed: extracted, rawText: content } : { parsed: null, rawText: content };
}

async function readChatCompletion(response, startedAt) {
  const contentType = response.headers?.get?.("content-type") || "";
  if (!contentType.includes("text/event-stream")) {
    const data = await response.json();
    return { data, firstChunkMs: null, streamed: false };
  }
  if (!response.body?.getReader) {
    throw new PhoneControlError("VISION_STREAM_UNAVAILABLE", "Vision provider returned a stream without a readable response body");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let content = "";
  let model = null;
  let usage = null;
  let finishReason = null;
  let firstChunkMs = null;
  let completeObject = false;
  let done = false;
  const consumeLine = line => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === "[DONE]") { if (payload === "[DONE]") done = true; return; }
    let item;
    try { item = JSON.parse(payload); } catch { return; }
    if (typeof item.model === "string") model = item.model;
    if (item.usage) usage = item.usage;
    const choice = item.choices?.[0];
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    const delta = choice?.delta;
    const deltaText = messageContentText(delta?.content);
    if (deltaText.length) {
      if (firstChunkMs === null) firstChunkMs = Math.round(performance.now() - startedAt);
      content += deltaText;
      if (parseStructuredContent(content).parsed) completeObject = true;
    }
  };
  try {
    while (!done && !completeObject) {
      const { value, done: streamDone } = await reader.read();
      if (streamDone) break;
      pending += decoder.decode(value, { stream: true });
      let newline;
      while ((newline = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, newline).replace(/\r$/, "");
        pending = pending.slice(newline + 1);
        consumeLine(line);
        if (done || completeObject) break;
      }
    }
    pending += decoder.decode();
    if (!done && !completeObject && pending.trim()) consumeLine(pending);
    if (completeObject) {
      try { await reader.cancel(); } catch { /* The valid JSON object is already complete. */ }
    }
  } finally {
    try { reader.releaseLock(); } catch { /* The stream may already be closed. */ }
  }
  if (!content.trim()) {
    throw new PhoneControlError("VISION_EMPTY_RESPONSE", "Vision provider returned no visual-analysis content", { finishReason });
  }
  return {
    data: {
      model,
      choices: [{ message: { content }, finish_reason: finishReason }],
      usage
    },
    firstChunkMs,
    streamed: true,
    earlyCompleted: completeObject
  };
}

function providerError(status, providerMessage, metadata = {}, providerName = "Vision provider") {
  const message = safeString(providerMessage, 500);
  const details = { status, ...metadata };
  if (status === 401 || status === 403) {
    return new PhoneControlError("VISION_AUTH_FAILED", `${providerName} rejected the configured API credential`, details);
  }
  if (status === 429) {
    return new PhoneControlError("VISION_RATE_LIMITED", `${providerName} rate limit or quota was reached`, { ...details, providerMessage: message });
  }
  if (status === 503) {
    return new PhoneControlError("VISION_SERVICE_UNAVAILABLE",
      message || `${providerName} inference service is temporarily unavailable`, { ...details, providerMessage: message });
  }
  if (status >= 500) {
    return new PhoneControlError("VISION_PROVIDER_ERROR", message || `${providerName} returned HTTP ${status}`, { ...details, providerMessage: message });
  }
  return new PhoneControlError("VISION_REQUEST_REJECTED", message || `${providerName} rejected the request (HTTP ${status})`, { ...details, providerMessage: message });
}

export class VisionClient {
  constructor({
    secretFiles,
    credentialLoader,
    fetchImpl = globalThis.fetch,
    endpoint,
    model,
    provider,
    apiKey,
    authHeader,
    authScheme,
    authMode,
    extraHeaders,
    extraBody,
    stream,
    timeoutMs,
    maxImageBytes = MAX_IMAGE_BYTES,
    imagePreprocessor = normalizeImagePreview
  } = {}) {
    this.endpoint = normalizeVisionEndpoint(endpoint
      || process.env.PHONE_CONTROL_VISION_API_URL || NVIDIA_CHAT_COMPLETIONS_URL);
    const genericSecretFiles = process.env.PHONE_CONTROL_VISION_SECRET_FILES;
    const legacyNvidiaSecretFiles = this.endpoint === NVIDIA_CHAT_COMPLETIONS_URL
      ? process.env.PHONE_CONTROL_NVIDIA_SECRET_FILES : undefined;
    const configuredFiles = genericSecretFiles ?? legacyNvidiaSecretFiles;
    this.secretFiles = secretFiles ?? (configuredFiles
      ? configuredFiles.split(path.delimiter).filter(Boolean) : DEFAULT_SECRET_FILES);
    this.fetchImpl = fetchImpl;
    this.model = safeString(model || process.env.PHONE_CONTROL_VISION_MODEL, 256) || NVIDIA_VISION_MODEL;
    this.provider = safeString(provider || process.env.PHONE_CONTROL_VISION_PROVIDER, 100)
      || (this.endpoint === NVIDIA_CHAT_COMPLETIONS_URL ? "NVIDIA NIM" : "OpenAI-compatible vision provider");
    this.apiKey = apiKey;
    this.authHeader = safeString(authHeader || process.env.PHONE_CONTROL_VISION_AUTH_HEADER, 100) || "authorization";
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(this.authHeader)) {
      throw new PhoneControlError("VISION_CONFIG_INVALID", "PHONE_CONTROL_VISION_AUTH_HEADER is not a valid HTTP header name");
    }
    const selectedAuthScheme = authScheme !== undefined
      ? authScheme : (process.env.PHONE_CONTROL_VISION_AUTH_SCHEME ?? "Bearer");
    this.authScheme = String(selectedAuthScheme ?? "").trim();
    this.authMode = String(authMode || process.env.PHONE_CONTROL_VISION_AUTH_MODE || "required").trim().toLowerCase();
    if (this.authScheme.toLowerCase() === "none" || this.authMode === "none") this.authMode = "none";
    if (!["required", "none"].includes(this.authMode)) {
      throw new PhoneControlError("VISION_CONFIG_INVALID", "PHONE_CONTROL_VISION_AUTH_MODE must be required or none");
    }
    this.extraHeaders = validateExtraHeaders(extraHeaders ?? parseJsonObjectSetting("PHONE_CONTROL_VISION_EXTRA_HEADERS_JSON"));
    this.extraBody = validateExtraBody(extraBody ?? parseJsonObjectSetting("PHONE_CONTROL_VISION_EXTRA_BODY_JSON"));
    this.stream = parseBooleanSetting(stream ?? process.env.PHONE_CONTROL_VISION_STREAM, true);
    const configuredTimeout = timeoutMs ?? Number(process.env.PHONE_CONTROL_VISION_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);
    this.timeoutMs = Number.isFinite(configuredTimeout) ? Math.max(1000, Math.min(300000, configuredTimeout)) : DEFAULT_TIMEOUT_MS;
    this.maxImageBytes = maxImageBytes;
    this.imagePreprocessor = imagePreprocessor;
    this.credentialLoader = credentialLoader || (() => this.loadCredentials());
    this.lastImageInference = { state: "not_tested" };
    this.lastTextInference = { state: "not_tested" };
  }

  async loadCredentials() {
    const credentials = [];
    const seen = new Set();
    const sources = [];
    const configuredKey = typeof this.apiKey === "string"
      ? this.apiKey.trim()
      : (typeof process.env.PHONE_CONTROL_VISION_API_KEY === "string"
        ? process.env.PHONE_CONTROL_VISION_API_KEY.trim() : "");
    sources.push({ file: "PHONE_CONTROL_VISION_API_KEY", present: configuredKey.length > 0 });
    if (configuredKey && !seen.has(configuredKey)) {
      seen.add(configuredKey);
      credentials.push({ key: configuredKey, source: "PHONE_CONTROL_VISION_API_KEY",
        fingerprint: crypto.createHash("sha256").update(configuredKey).digest("hex").slice(0, 12) });
    }

    // Preserve the original NVIDIA setup only when the selected endpoint is NVIDIA NIM.
    if (this.endpoint === NVIDIA_CHAT_COMPLETIONS_URL) {
      const legacyKey = typeof process.env.NVIDIA_API_KEY === "string" ? process.env.NVIDIA_API_KEY.trim() : "";
      sources.push({ file: "NVIDIA_API_KEY", present: legacyKey.length > 0 });
      if (legacyKey && !seen.has(legacyKey)) {
        seen.add(legacyKey);
        credentials.push({ key: legacyKey, source: "NVIDIA_API_KEY",
          fingerprint: crypto.createHash("sha256").update(legacyKey).digest("hex").slice(0, 12) });
      }
    }

    for (const file of this.secretFiles) {
      try {
        const parsed = JSON.parse(await fs.readFile(file, "utf8"));
        const rawKey = parsed?.api_key ?? parsed?.apiKey ?? parsed?.key ?? parsed?.["nvidia-nim"];
        const key = typeof rawKey === "string" ? rawKey.trim() : "";
        const present = key.length > 0;
        sources.push({ file, present });
        if (present && !seen.has(key)) {
          seen.add(key);
          credentials.push({ key, source: file,
            fingerprint: crypto.createHash("sha256").update(key).digest("hex").slice(0, 12) });
        }
      } catch (error) {
        sources.push({ file, present: false, reason: error.code === "ENOENT" ? "missing" : "unreadable_or_invalid" });
      }
    }
    if (!credentials.length && this.authMode === "none") {
      credentials.push({ key: "", source: "no-auth" });
      sources.push({ file: "authentication", present: true });
    }
    return { credentials, sources };
  }

  requestHeaders(credential, streaming = false) {
    const headers = {
      ...this.extraHeaders,
      "content-type": "application/json",
      accept: streaming ? "text/event-stream, application/json" : "application/json"
    };
    if (this.authMode !== "none" && credential?.key) {
      headers[this.authHeader] = this.authScheme
        ? `${this.authScheme} ${credential.key}` : credential.key;
    }
    return headers;
  }

  async status() {
    const { credentials, sources } = await this.credentialLoader();
    const presentSources = sources.filter(source => source.present);
    return {
      configured: credentials.length > 0,
      provider: this.provider,
      model: this.model,
      endpoint: safeEndpointForStatus(this.endpoint),
      apiFormat: "OpenAI-compatible chat completions with image_url support",
      authentication: this.authMode === "none" ? "none" : "api_key",
      credentialSourceCount: presentSources.length,
      uniqueCredentialCount: credentials.filter(item => item.source !== "no-auth").length,
      duplicateCredentialSources: Math.max(0, presentSources.length - credentials.filter(item => item.source !== "no-auth").length),
      credentialSources: sources.map(source => ({
        file: source.file === "no-auth" ? "no-auth" : credentialSourceLabel(source.file),
        present: source.present,
        ...(source.reason ? { reason: source.reason } : {})
      })),
      streaming: this.stream,
      lastImageInference: this.lastImageInference,
      lastTextInference: this.lastTextInference
    };
  }

  buildPrompt({ task, context, imageDimensions = null, detail = "fast" }) {
    const requestedTask = safeString(task, 2000) || "Explain what is currently visible on the phone screen and identify the controls available to the user.";
    const visualContext = context && typeof context === "object"
      ? JSON.stringify({
          foregroundPackage: safeString(context.packageName, 256) || null,
          accessibilityNodeCount: Number.isInteger(context.nodeCount) ? context.nodeCount : null,
          hierarchySource: safeString(context.hierarchySource, 64) || null
        })
      : "{}";
    const coordinateContext = imageDimensions?.source
      ? "Image dimensions: " + imageDimensions.source.width + "x" + imageDimensions.source.height
        + ". Return bounds normalized 0..1000; the client maps them to original screen pixels."
      : "Return bounds normalized 0..1000 relative to the supplied image.";
    const outputContract = detail === "detailed"
      ? "Return JSON only: app, summary, text (up to 4 short visible labels), controls (up to 3 objects with label and bounds [left,top,right,bottom]), confidence."
      : "Return compact JSON only: app, summary (max 50 chars), controls (up to 2 objects with label and bounds [left,top,right,bottom]), confidence. No extra text.";
    return [
      "Analyze this Android screenshot for phone control.",
      "Task: " + requestedTask,
      "Context: " + visualContext,
      coordinateContext,
      outputContract,
      "Bounds are normalized 0..1000. Use only visible evidence. Do not guess or explain."
    ].join("\n");
  }

  async analyzeImage({ image, mimeType = "image/png", task, context = null, detail = "fast" } = {}) {
    if (detail !== "fast" && detail !== "detailed") {
      throw new PhoneControlError("INVALID_VISION_DETAIL", "Vision detail must be fast or detailed");
    }
    const totalStartedAt = performance.now();
    if (!Buffer.isBuffer(image) && !(image instanceof Uint8Array)) {
      throw new PhoneControlError("INVALID_IMAGE", "Vision analysis requires an image Buffer or Uint8Array");
    }
    if (image.byteLength < 24 || image.byteLength > this.maxImageBytes) {
      throw new PhoneControlError("INVALID_IMAGE_SIZE",
        `Image must contain 24 bytes to ${this.maxImageBytes} bytes`, { byteLength: image.byteLength });
    }
    if (!["image/png", "image/jpeg", "image/webp"].includes(mimeType)) {
      throw new PhoneControlError("UNSUPPORTED_IMAGE_TYPE", `Unsupported image MIME type: ${mimeType}`);
    }
    const sourceDimensions = readImageDimensions(image, mimeType);
    if (sourceDimensions && (sourceDimensions.width > MAX_IMAGE_EDGE
        || sourceDimensions.height > MAX_IMAGE_EDGE
        || sourceDimensions.width * sourceDimensions.height > MAX_IMAGE_PIXELS)) {
      throw new PhoneControlError("IMAGE_DIMENSIONS_TOO_LARGE",
        `Image dimensions exceed the safe ${MAX_IMAGE_EDGE}px edge / ${MAX_IMAGE_PIXELS}-pixel decode limit`,
        { width: sourceDimensions.width, height: sourceDimensions.height });
    }
    if (typeof this.fetchImpl !== "function") {
      throw new PhoneControlError("FETCH_UNAVAILABLE", "Node.js fetch() is unavailable");
    }

    const { credentials } = await this.credentialLoader();
    if (!credentials.length) {
      throw new PhoneControlError("VISION_CREDENTIAL_NOT_FOUND",
        "No vision API key was configured; set PHONE_CONTROL_VISION_API_KEY or explicitly disable authentication for a trusted local endpoint");
    }

    const originalImageBytes = image.byteLength;
    let preview = null;
    let dataUrl = "";
    let requestBody = null;
    let providerStartedAt = 0;
    let providerAttempts = 0;
    let preprocessingMs = 0;
    this.lastImageInference = { state: "running", startedAt: new Date().toISOString() };
    try {
      const preprocessingStartedAt = performance.now();
      const previewMimeType = this.imagePreprocessor ? "image/jpeg" : mimeType;
      preview = await prepareImagePreview(image, mimeType, this.imagePreprocessor);
      preprocessingMs = Math.round(performance.now() - preprocessingStartedAt);
      if (!Buffer.isBuffer(preview) || preview.length < 4
          || (previewMimeType === "image/jpeg" && (preview[0] !== 0xff || preview[1] !== 0xd8))) {
        throw new PhoneControlError("IMAGE_PREPROCESSING_FAILED",
          "The image preparation step did not return a valid image buffer");
      }

      const previewDimensions = readImageDimensions(preview, previewMimeType);
      dataUrl = `data:${previewMimeType};base64,${preview.toString("base64")}`;
      requestBody = {
        temperature: 0.6,
        top_p: 0.95,
        max_tokens: detail === "detailed" ? 192 : 96,
        ...this.extraBody,
        model: this.model,
        stream: this.stream,
        messages: [
          { role: "system", content: "Return only the requested JSON object. No analysis or prose." },
          {
            role: "user",
            content: [
              { type: "text", text: this.buildPrompt({ task, context, imageDimensions: { source: sourceDimensions, preview: previewDimensions }, detail }) },
              { type: "image_url", image_url: { url: dataUrl } }
            ]
          }
        ]
      };

      providerStartedAt = performance.now();
      let lastError;
      for (let index = 0; index < credentials.length; index++) {
        const credential = credentials[index];
        let response;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            providerAttempts++;
            response = await this.fetchImpl(this.endpoint, {
              method: "POST",
              headers: this.requestHeaders(credential, this.stream),
              body: JSON.stringify(requestBody),
              signal: AbortSignal.timeout(this.timeoutMs)
            });
          } catch (error) {
            throw new PhoneControlError(error.name === "TimeoutError" || error.name === "AbortError"
              ? "VISION_TIMEOUT" : "VISION_NETWORK_ERROR",
            `${this.provider} vision request failed: ${error.message}`, { endpoint: safeEndpointForStatus(this.endpoint) });
          }
          // One successful screenshot produces one provider request. Never
          // resend the same image just because the HTTP request succeeded.
          // Surface provider unavailability immediately; no alternate model is used.
          break;
        }

        let data = {};
        let responseFirstChunkMs = null;
        let streamed = false;
        if (response.ok) {
          const streamResult = await readChatCompletion(response, providerStartedAt);
          data = streamResult.data;
          responseFirstChunkMs = streamResult.firstChunkMs;
          streamed = streamResult.streamed;
        } else {
          const responseText = await response.text();
          try { data = responseText ? JSON.parse(responseText) : {}; }
          catch { throw new PhoneControlError("VISION_INVALID_RESPONSE", `${this.provider} returned invalid JSON`, { status: response.status }); }
        }

        const providerMs = Math.round(performance.now() - providerStartedAt);
        if (!response.ok) {
          const retryAfter = response.headers?.get?.("retry-after") || null;
          const requestId = response.headers?.get?.("x-request-id")
            || response.headers?.get?.("nvidia-request-id")
            || response.headers?.get?.("request-id") || data.requestId || null;
          lastError = providerError(response.status,
            data?.error?.message || data?.message || data?.detail || data?.error,
            { retryAfter, requestId }, this.provider);
          this.lastImageInference = {
            state: response.status === 503 ? "provider_unavailable" : "failed",
            code: lastError.code,
            status: response.status,
            message: safeString(lastError.message, 300),
            retryAfter,
            requestId,
            timing: {
              preprocessingMs,
              providerMs,
              firstChunkMs: responseFirstChunkMs,
              totalMs: Math.round(performance.now() - totalStartedAt),
              streaming: streamed
            },
            providerAttempts,
            checkedAt: new Date().toISOString()
          };
          if ((response.status === 401 || response.status === 403) && index + 1 < credentials.length) continue;
          throw lastError;
        }

        const choice = data.choices?.[0];
        const content = messageContentText(choice?.message?.content);
        if (!content.trim()) {
          throw new PhoneControlError("VISION_EMPTY_RESPONSE", `${this.provider} returned no visible analysis content`, {
            finishReason: choice?.finish_reason || null
          });
        }
        const { parsed, rawText } = parseStructuredContent(content);
        const mappedAnalysis = mapPreviewBoundsToSource(parsed, sourceDimensions, previewDimensions);
        const timing = {
          preprocessingMs,
          providerMs,
          firstChunkMs: responseFirstChunkMs,
          totalMs: Math.round(performance.now() - totalStartedAt),
          streaming: streamed
        };
        this.lastImageInference = {
          state: "available",
          status: 200,
          provider: this.provider,
          servedModel: data.model || null,
          timing,
          providerAttempts,
          originalImageBytes,
          sentImageBytes: preview.length,
          sentImageMimeType: previewMimeType,
          checkedAt: new Date().toISOString()
        };
        return {
          provider: this.provider,
          model: this.model,
          servedModel: data.model || null,
          finishReason: choice.finish_reason || null,
          usage: data.usage || null,
          format: parsed ? "json" : "text",
          analysis: mappedAnalysis || null,
          text: parsed ? undefined : rawText,
          credentialSource: credentialSourceLabel(credential.source),
          imageBytes: originalImageBytes,
          imageMimeType: mimeType,
          sentImageBytes: preview.length,
          sentImageMimeType: previewMimeType,
          imageMaxEdge: this.imagePreprocessor ? MAX_PREVIEW_EDGE : null,
          sourceImageDimensions: sourceDimensions,
          previewImageDimensions: previewDimensions,
          coordinateSpace: sourceDimensions && previewDimensions ? "original_device_screenshot_pixels" : "supplied_preview_pixels",
          timing,
          firstChunkMs: responseFirstChunkMs,
          streamed,
          providerAttempts
        };
      }
      throw lastError || new PhoneControlError("VISION_AUTH_FAILED", `${this.provider} did not accept the configured credential`);
    } catch (error) {
      if (!this.lastImageInference.checkedAt
          || this.lastImageInference.state === "available"
          || this.lastImageInference.state === "not_tested") {
        this.lastImageInference = {
          state: "failed",
          code: error.code || "IMAGE_INFERENCE_FAILED",
          message: safeString(error.message, 300),
          timing: {
            preprocessingMs,
            providerMs: providerStartedAt ? Math.round(performance.now() - providerStartedAt) : 0,
            totalMs: Math.round(performance.now() - totalStartedAt)
          },
          providerAttempts,
          checkedAt: new Date().toISOString()
        };
      }
      throw error;
    } finally {
      dataUrl = "";
      if (requestBody) {
        const imagePart = requestBody.messages?.[1]?.content?.[1];
        if (imagePart?.image_url) imagePart.image_url.url = "";
        const promptPart = requestBody.messages?.[1]?.content?.[0];
        if (promptPart) promptPart.text = "";
        requestBody.messages = [];
      }
      if (preview) preview.fill(0);
      preview = null;
    }
  }

  async analyzeAccessibilityTree({ nodes, packageName = null, task, hierarchySource = "trident-accessibility" } = {}) {
    if (!Array.isArray(nodes) || nodes.length === 0) {
      throw new PhoneControlError("ACCESSIBILITY_TREE_EMPTY", "No Accessibility nodes are available for text-only screen understanding");
    }
    const candidates = nodes.map((node, index) => ({ node, index }))
      .filter(({ node }) => Boolean(node.text || node.contentDescription || node.resourceId
        || node.clickable || node.longClickable || node.scrollable || node.focusable || node.editable))
      .slice(0, 100);
    const compactNodes = candidates.map(({ node, index }) => {
      return {
      index,
      text: safeString(node.text, 180) || null,
      description: safeString(node.contentDescription, 180) || null,
      class: safeString(node.className, 100) || null,
      resourceId: safeString(node.resourceId, 140) || null,
      bounds: node.bounds && typeof node.bounds === "object" ? {
        left: Number(node.bounds.left) || 0,
        top: Number(node.bounds.top) || 0,
        right: Number(node.bounds.right) || 0,
        bottom: Number(node.bounds.bottom) || 0
      } : null,
      clickable: Boolean(node.clickable),
      longClickable: Boolean(node.longClickable),
      scrollable: Boolean(node.scrollable),
      editable: Boolean(node.editable),
      enabled: node.enabled !== false,
      checked: node.checked === true,
      selected: node.selected === true,
      password: node.password === true,
      credentialField: node.credentialField === true
    };
    });
    const hierarchy = { packageName: safeString(packageName, 256) || null, hierarchySource, nodes: compactNodes };
    let nodeText = JSON.stringify(hierarchy);
    // Drop the least useful trailing candidates until the text payload fits the API budget.
    while (nodeText.length > 28000 && hierarchy.nodes.length > 8) {
      hierarchy.nodes.pop();
      nodeText = JSON.stringify(hierarchy);
    }
    if (nodeText.length > 28000) {
      hierarchy.nodes = hierarchy.nodes.slice(0, 8).map(node => ({
        ...node,
        text: node.text?.slice(0, 80) || null,
        description: node.description?.slice(0, 80) || null,
        resourceId: node.resourceId?.slice(0, 80) || null
      }));
      nodeText = JSON.stringify(hierarchy);
    }
    const prompt = [
      "You are the screen-understanding component of an Android phone-control system.",
      `The ${this.provider} image service is unavailable, so this request contains Android Accessibility metadata rather than pixels.`,
      "Infer only what is supported by the provided visible nodes. Do not claim you saw colors, icons, images or visual styling unless represented in node metadata.",
      `User task: ${safeString(task, 2000) || "Summarize the current phone screen and identify its available controls."}`,
      "Return one JSON object with keys: screen_summary, app_name, screen_type, visible_text, interactive_elements, visual_observations, confidence, needs_clarification.",
      "For interactive_elements include label, type, state, and bounds when available. Mark the evidence source as accessibility metadata in visual_observations.",
      "Do not invent UI text, app identity, coordinates or controls."
    ].join("\n") + "\nAccessibility hierarchy JSON:\n" + nodeText;

    const { credentials } = await this.credentialLoader();
    if (!credentials.length) throw new PhoneControlError("VISION_CREDENTIAL_NOT_FOUND", "No vision API key was configured; set PHONE_CONTROL_VISION_API_KEY or explicitly disable authentication for a trusted local endpoint");
    const body = {
      temperature: 0.6,
      top_p: 0.95,
      max_tokens: 2048,
      ...this.extraBody,
      model: this.model,
      messages: [{ role: "user", content: prompt }],
      stream: false
    };
    let lastError;
    try {
      for (let index = 0; index < credentials.length; index++) {
        const credential = credentials[index];
        const response = await this.fetchImpl(this.endpoint, {
          method: "POST",
          headers: this.requestHeaders(credential, false),
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs)
        });
        const responseText = await response.text();
        let data;
        try { data = responseText ? JSON.parse(responseText) : {}; }
        catch { throw new PhoneControlError("VISION_INVALID_RESPONSE", `${this.provider} returned invalid JSON`, { status: response.status }); }
        if (!response.ok) {
          lastError = providerError(response.status, data?.error?.message || data?.message || data?.detail || data?.error, {
            retryAfter: response.headers?.get?.("retry-after") || null,
            requestId: response.headers?.get?.("nvidia-request-id") || response.headers?.get?.("x-request-id") || null
          }, this.provider);
          if ((response.status === 401 || response.status === 403) && index + 1 < credentials.length) continue;
          this.lastTextInference = { state: "failed", code: lastError.code, status: response.status, message: safeString(lastError.message, 300), checkedAt: new Date().toISOString() };
          throw lastError;
        }
        const content = messageContentText(data.choices?.[0]?.message?.content);
        if (!content.trim()) throw new PhoneControlError("VISION_EMPTY_RESPONSE", `${this.provider} returned no Accessibility analysis content`);
        const { parsed, rawText } = parseStructuredContent(content);
        this.lastTextInference = { state: "available", status: 200, checkedAt: new Date().toISOString() };
        return {
          provider: this.provider,
          model: this.model,
          servedModel: data.model || null,
          finishReason: data.choices?.[0]?.finish_reason || null,
          usage: data.usage || null,
          format: parsed ? "json" : "text",
          analysis: parsed || null,
          text: parsed ? undefined : rawText,
          analysisSource: "accessibility_hierarchy_text",
          nodeCount: nodes.length,
          credentialSource: credentialSourceLabel(credential.source)
        };
      }
      throw lastError || new PhoneControlError("VISION_AUTH_FAILED", `${this.provider} did not accept the configured credential`);
    } finally {
      body.messages[0].content = "";
    }
  }
}

// Backwards-compatible class export; new integrations should import VisionClient.
export const NvidiaVisionClient = VisionClient;

export { parseStructuredContent };
