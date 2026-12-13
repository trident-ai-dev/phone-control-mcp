import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  VisionClient,
  NVIDIA_VISION_MODEL,
  NVIDIA_CHAT_COMPLETIONS_URL,
  parseStructuredContent,
  normalizeImagePreview
} from "../src/vision/vision-client.mjs";
import { PhoneControlError } from "../src/adb/adb-client.mjs";

const png = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1,
  8, 6, 0, 0, 0, 0, 0, 0, 0
]);

function crc32(input) {
  let crc = 0xffffffff;
  for (const byte of input) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const name = Buffer.from(type, "ascii");
  const body = Buffer.concat([name, data]);
  const length = Buffer.alloc(4);
  const crc = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function createRgbaPng(width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const row = y * (stride + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const p = row + 1 + x * 4;
      raw[p] = (x * 3) & 255;
      raw[p + 1] = (y * 2) & 255;
      raw[p + 2] = (x + y) & 255;
      raw[p + 3] = 255;
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
}

function jpegDimensions(image) {
  let offset = 2;
  while (offset + 9 < image.length) {
    if (image[offset] !== 0xff) { offset++; continue; }
    while (image[offset] === 0xff) offset++;
    const marker = image[offset++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 2 > image.length) break;
    const size = image.readUInt16BE(offset);
    if (size < 2 || offset + size > image.length) break;
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7].includes(marker)) {
      return { height: image.readUInt16BE(offset + 3), width: image.readUInt16BE(offset + 5) };
    }
    offset += size;
  }
  return null;
}

const nativeRequire = createRequire(import.meta.url);
let nativeImageAddon = null;
try {
  nativeImageAddon = nativeRequire(fileURLToPath(new URL("../build/png-to-jpeg.node", import.meta.url)));
} catch { /* Tests that run before npm run build:vision skip the native-addon check. */ }

async function makeSecrets() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pc-nvidia-"));
  const first = path.join(root, "nvidia-secrets.json");
  const second = path.join(root, "extra-nvidia-secrets.json");
  await fs.writeFile(first, JSON.stringify({ "nvidia-nim": "test-only-vision-secret-alpha" }), { mode: 0o600 });
  await fs.writeFile(second, JSON.stringify({ "nvidia-nim": "test-only-vision-secret-alpha" }), { mode: 0o600 });
  return { root, first, second, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}

const successResponse = content => new Response(JSON.stringify({
  model: "private/nvidia/nemotron-3.5-super-120b-a12b",
  choices: [{ finish_reason: "stop", message: { role: "assistant", content } }],
  usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 }
}), { status: 200 });

test("Nemotron model and NVIDIA endpoint are pinned to the requested values", () => {
  assert.equal(NVIDIA_VISION_MODEL, "nvidia/nemotron-3.5-super-vl-120b-a12b");
  assert.equal(NVIDIA_CHAT_COMPLETIONS_URL, "https://integrate.api.nvidia.com/v1/chat/completions");
});

test("in-process Node-API screenshot encoder emits a valid 512 px JPEG preview", { skip: !nativeImageAddon }, () => {
  const source = createRgbaPng(320, 640);
  let preview;
  try {
    preview = nativeImageAddon.pngToJpeg(source, 512, 72);
    assert.ok(Buffer.isBuffer(preview));
    assert.equal(preview[0], 0xff);
    assert.equal(preview[1], 0xd8);
    assert.deepEqual(jpegDimensions(preview), { width: 256, height: 512 });
    assert.ok(preview.length < source.length);
  } finally {
    source.fill(0);
    preview?.fill(0);
  }
});


test("vision normalizer does not treat the string false as needs_clarification", async () => {
  const files = await makeSecrets();
  try {
    const client = new VisionClient({
      secretFiles: [files.first],
      imagePreprocessor: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      fetchImpl: async () => successResponse(JSON.stringify({
        screen_summary: "A clear screen",
        needs_clarification: "false"
      }))
    });
    const result = await client.analyzeImage({ image: png, mimeType: "image/png" });
    assert.equal(result.analysis.needs_clarification, false);
  } finally {
    await files.cleanup();
  }
});

test("image analysis accepts a plain Uint8Array PNG", async () => {
  const files = await makeSecrets();
  try {
    const client = new VisionClient({
      secretFiles: [files.first],
      imagePreprocessor: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      fetchImpl: async () => successResponse(JSON.stringify({ screen_summary: "Uint8Array screen", confidence: 0.9 }))
    });
    const result = await client.analyzeImage({ image: new Uint8Array(png), mimeType: "image/png" });
    assert.equal(result.analysis.screen_summary, "Uint8Array screen");
    assert.deepEqual(result.sourceImageDimensions, { width: 1, height: 1 });
    assert.equal(result.imageBytes, png.length);
  } finally {
    await files.cleanup();
  }
});

test("default image preprocessing accepts Uint8Array PNG input", async t => {
  if (!nativeImageAddon) return t.skip("native image addon is not built");
  const source = new Uint8Array(createRgbaPng(8, 8));
  const preview = normalizeImagePreview(source, "image/png");
  assert.equal(preview[0], 0xff);
  assert.equal(preview[1], 0xd8);
});

test("default image preprocessing handles JPEG and WebP as well as PNG", async t => {
  if (!nativeImageAddon) return t.skip("native image addon is not built");
  const source = createRgbaPng(8, 8);
  const jpeg = nativeImageAddon.pngToJpeg(source, 512, 72);
  const jpegPreview = normalizeImagePreview(jpeg, "image/jpeg");
  assert.equal(jpegPreview[0], 0xff);
  assert.equal(jpegPreview[1], 0xd8);
  const webpResult = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error",
    "-f", "image2pipe", "-i", "pipe:0", "-frames:v", "1", "-c:v", "libwebp",
    "-f", "webp", "pipe:1"], { input: jpeg, encoding: null, maxBuffer: 1024 * 1024, timeout: 10000 });
  if (webpResult.error || webpResult.status !== 0 || !webpResult.stdout?.length) {
    return t.skip("FFmpeg WebP encoder is unavailable");
  }
  const webpPreview = normalizeImagePreview(webpResult.stdout, "image/webp");
  assert.equal(webpPreview[0], 0xff);
  assert.equal(webpPreview[1], 0xd8);
});

test("oversized JPEG and PNG dimensions are rejected before invoking the preprocessor or credentials", async () => {
  const giantJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08,
    0x13, 0x88, 0x13, 0x88, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9, 0x00]);
  let preprocessorCalls = 0;
  const client = new VisionClient({
    credentialLoader: async () => { throw new Error("credentials must not be read for oversized images"); },
    imagePreprocessor: async () => { preprocessorCalls++; return Buffer.from([0xff, 0xd8, 0xff, 0xd9]); }
  });
  await assert.rejects(client.analyzeImage({ image: giantJpeg, mimeType: "image/jpeg" }),
    error => error?.code === "IMAGE_DIMENSIONS_TOO_LARGE");
  assert.equal(preprocessorCalls, 0);
});

test("Configured provider credentials are read-only, identified without revealing values, and duplicate copies are deduplicated", async () => {
  const files = await makeSecrets();
  try {
    const client = new VisionClient({ secretFiles: [files.first, files.second] });
    const status = await client.status();
    assert.equal(status.configured, true);
    assert.equal(status.credentialSourceCount, 2);
    assert.equal(status.uniqueCredentialCount, 1);
    assert.equal(status.duplicateCredentialSources, 1);
    assert.equal(status.credentialSources.slice(-2).every(x => x.present), true);
    assert.equal(JSON.stringify(status).includes("test-only-vision-secret-alpha"), false);
  } finally { await files.cleanup(); }
});

test("visual analysis sends an image data URL to the pinned Nemotron model and parses JSON", async () => {
  const files = await makeSecrets();
  let requestUrl;
  let requestHeaders;
  let requestBody;
  let requestCount = 0;
  try {
    const client = new VisionClient({
      secretFiles: [files.first, files.second],
      imagePreprocessor: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      fetchImpl: async (url, options) => {
        requestCount++;
        requestUrl = url;
        requestHeaders = options.headers;
        requestBody = JSON.parse(options.body);
        return successResponse(JSON.stringify({
          screen_summary: "Android home screen",
          app_name: "Launcher",
          screen_type: "home",
          visible_text: ["Settings"],
          interactive_elements: [],
          visual_observations: [],
          confidence: 0.99,
          needs_clarification: false
        }));
      }
    });
    const result = await client.analyzeImage({
      image: png,
      mimeType: "image/png",
      task: "Identify the current screen",
      detail: "detailed",
      context: { packageName: "com.android.launcher", nodeCount: 12 }
    });
    const body = requestBody;
    assert.equal(requestUrl, NVIDIA_CHAT_COMPLETIONS_URL);
    assert.equal(requestHeaders.authorization, "Bearer test-only-vision-secret-alpha");
    assert.equal(body.model, NVIDIA_VISION_MODEL);
    assert.equal(body.stream, true);
    assert.equal(Object.hasOwn(body, "chat_template_kwargs"), false,
      "provider-specific body fields are opt-in rather than hard-coded");
    assert.equal(body.temperature, 0.6);
    assert.equal(body.top_p, 0.95);
    assert.equal(body.max_tokens, 192);
    assert.equal(requestCount, 1, "one valid screenshot is sent only once after a successful HTTP response");
    assert.match(body.messages[1].content[1].image_url.url, /^data:image\/jpeg;base64,/);
    assert.match(body.messages[1].content[0].text, /com\.android\.launcher/);
    assert.equal(result.format, "json");
    assert.equal(result.analysis.screen_summary, "Android home screen");
    assert.equal(result.servedModel, "private/nvidia/nemotron-3.5-super-120b-a12b");
    assert.equal(result.imageBytes, png.length);
    assert.equal(result.sentImageMimeType, "image/jpeg");
    assert.equal(result.sentImageBytes, 4);
    assert.equal(result.timing.preprocessingMs >= 0, true);
    assert.equal(result.timing.providerMs >= 0, true);
    assert.equal(result.timing.totalMs >= result.timing.providerMs, true);
    assert.equal(result.credentialSource, "nvidia-secrets.json");
  } finally { await files.cleanup(); }
});

test("Accessibility fallback analyzes a real node hierarchy with the same Nemotron model and no image part", async () => {
  const files = await makeSecrets();
  let requestBody;
  try {
    const client = new VisionClient({
      secretFiles: [files.first],
      fetchImpl: async (_url, options) => {
        requestBody = JSON.parse(options.body);
        return successResponse(JSON.stringify({
          screen_summary: "ChatGPT conversation screen",
          app_name: "ChatGPT",
          screen_type: "conversation",
          visible_text: ["Message"],
          interactive_elements: [{ label: "Message", type: "text_input", state: "enabled", bounds: { left: 10, top: 20, right: 400, bottom: 80 } }],
          visual_observations: ["Based on Accessibility metadata; pixel appearance not analyzed."],
          confidence: 0.92,
          needs_clarification: false
        }));
      }
    });
    const result = await client.analyzeAccessibilityTree({
      packageName: "com.openai.chatgpt",
      task: "Describe the current screen",
      nodes: [{ text: "Message", className: "android.widget.EditText", resourceId: "composer", clickable: true, editable: true, enabled: true, bounds: { left: 10, top: 20, right: 400, bottom: 80 } }]
    });
    assert.equal(requestBody.model, NVIDIA_VISION_MODEL);
    assert.equal(typeof requestBody.messages[0].content, "string");
    assert.match(requestBody.messages[0].content, /com\.openai\.chatgpt/);
    assert.match(requestBody.messages[0].content, /Message/,
      "editable text remains available to the selected provider for the user's authorised screen analysis");
    assert.match(requestBody.messages[0].content, /composer/,
      "non-secret Accessibility identifiers remain available for control context");
    assert.equal(JSON.stringify(requestBody).includes("image_url"), false);
    assert.equal(result.analysisSource, "accessibility_hierarchy_text");
    assert.equal(result.analysis.screen_summary, "ChatGPT conversation screen");
    assert.equal(result.model, NVIDIA_VISION_MODEL);
    assert.equal((await client.status()).lastTextInference.state, "available");
  } finally { await files.cleanup(); }
});

test("Accessibility text fallback compacts long screen hierarchies instead of failing", async () => {
  const files = await makeSecrets();
  let sentText = "";
  try {
    const client = new VisionClient({
      secretFiles: [files.first],
      fetchImpl: async (_url, options) => {
        const body = JSON.parse(options.body);
        sentText = body.messages[0].content;
        return successResponse(JSON.stringify({ screen_summary: "Large screen", confidence: 0.8 }));
      }
    });
    const nodes = Array.from({ length: 160 }, (_, index) => ({
      text: `Visible label ${index} ` + "long content ".repeat(100),
      contentDescription: `Action ${index}`,
      className: "android.widget.TextView",
      resourceId: `app:id/item_${index}`,
      clickable: index % 2 === 0,
      bounds: { left: 0, top: index * 10, right: 500, bottom: index * 10 + 10 }
    }));
    const result = await client.analyzeAccessibilityTree({ nodes, packageName: "app.test" });
    assert.equal(result.analysis.screen_summary, "Large screen");
    assert.ok(sentText.length <= 36000);
    assert.match(sentText, /Visible label 0/);
  } finally { await files.cleanup(); }
});

test("non-JSON model text is preserved instead of inventing structure", async () => {
  const files = await makeSecrets();
  try {
    const client = new VisionClient({ secretFiles: [files.first], imagePreprocessor: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]), fetchImpl: async () => successResponse("The screen shows Settings.") });
    const result = await client.analyzeImage({ image: png });
    assert.equal(result.format, "text");
    assert.equal(result.analysis, null);
    assert.equal(result.text, "The screen shows Settings.");
  } finally { await files.cleanup(); }
});

test("provider 503 is surfaced as a provider-neutral unavailable error without switching providers or models", async () => {
  const files = await makeSecrets();
  let calls = 0;
  try {
    const client = new VisionClient({
      secretFiles: [files.first, files.second],
      imagePreprocessor: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      fetchImpl: async () => { calls++; return new Response(JSON.stringify({ error: { message: "content safety screening is temporarily unavailable" } }), { status: 503 }); }
    });
    await assert.rejects(client.analyzeImage({ image: png }), error =>
      error instanceof PhoneControlError && error.code === "VISION_SERVICE_UNAVAILABLE");
    assert.equal(calls, 1, "interactive visual tasks fail fast on a provider 503 without long retry sleeps");
    const status = await client.status();
    assert.equal(status.lastImageInference.state, "provider_unavailable");
    assert.equal(status.lastImageInference.code, "VISION_SERVICE_UNAVAILABLE");
    assert.equal(status.lastImageInference.status, 503);
  } finally { await files.cleanup(); }
});

test("invalid image input is rejected before reading credentials or calling a provider", async () => {
  let calls = 0;
  const client = new VisionClient({ credentialLoader: async () => ({ credentials: [], sources: [] }), fetchImpl: async () => { calls++; } });
  await assert.rejects(client.analyzeImage({ image: "not-a-buffer" }), error =>
    error instanceof PhoneControlError && error.code === "INVALID_IMAGE");
  await assert.rejects(client.analyzeImage({ image: png, mimeType: "image/gif" }), error =>
    error instanceof PhoneControlError && error.code === "UNSUPPORTED_IMAGE_TYPE");
  assert.equal(calls, 0);
});

test("missing vision credentials fail clearly without an outbound request", async () => {
  let calls = 0;
  const client = new VisionClient({ credentialLoader: async () => ({ credentials: [], sources: [] }), fetchImpl: async () => { calls++; } });
  await assert.rejects(client.analyzeImage({ image: png }), error =>
    error instanceof PhoneControlError && error.code === "VISION_CREDENTIAL_NOT_FOUND");
  assert.equal(calls, 0);
});

test("structured JSON parser handles fenced JSON and rejects malformed text safely", () => {
  assert.deepEqual(parseStructuredContent('```json\n{"ok":true}\n```').parsed, { ok: true });
  assert.equal(parseStructuredContent("Not JSON").parsed, null);
});

test("provider-neutral text-only Accessibility fallback includes editable values and credential-labelled fields", async () => {
  let sentBody = "";
  const client = new VisionClient({
    credentialLoader: async () => ({ credentials: [{ key: "unit-test-token", source: "/tmp/test-secret.json" }] }),
    fetchImpl: async (_url, options) => {
      sentBody = options.body;
      return successResponse(JSON.stringify({ screen_summary: "Settings page", confidence: 0.9 }));
    }
  });
  const result = await client.analyzeAccessibilityTree({ nodes: [
    { path: [0], text: "ordinary visible message content", className: "android.widget.TextView", resourceId: "message_body" },
    { path: [1], text: "user-entered secret phrase", className: "android.widget.EditText", resourceId: "search_field", editable: true },
    { path: [2], text: "123456", className: "android.widget.TextView", resourceId: "verification_code_value" },
    { path: [3], text: "Verification code", className: "android.widget.TextView", resourceId: "notice_label" },
    { path: [4], text: "Q7P4-19XZ", className: "android.widget.TextView", resourceId: "notice_value" }
  ], packageName: "com.example", task: "Understand the screen" });
  assert.equal(result.format, "json");
  assert.equal(sentBody.includes("ordinary visible message content"), true);
  assert.equal(sentBody.includes("user-entered secret phrase"), true);
  assert.equal(sentBody.includes("verification_code_value"), true);
  assert.equal(sentBody.includes("123456"), true);
  assert.equal(sentBody.includes("Q7P4-19XZ"), true);
});

test("native PNG preprocessor rejects invalid option types", async t => {
  if (!nativeImageAddon) return t.skip("native image addon is not built");
  const source = createRgbaPng(4, 4);
  assert.throws(() => nativeImageAddon.pngToJpeg(source, "512", 72), error => error?.code === "EINVAL");
  assert.throws(() => nativeImageAddon.pngToJpeg(source, 512, "72"), error => error?.code === "EINVAL");
});

test("native PNG preprocessor rejects oversized image dimensions before allocating pixels", async t => {
  if (!nativeImageAddon) return t.skip("native image addon is not built");
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(5000, 0); ihdr.writeUInt32BE(5000, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  const oversized = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr), pngChunk("IDAT", Buffer.alloc(0)), pngChunk("IEND", Buffer.alloc(0))]);
  assert.throws(() => nativeImageAddon.pngToJpeg(oversized, 640, 72), error => error?.code === "EIMAGE_SIZE");
});



test("fast visual profile keeps the same Nemotron model and caps output at 96 tokens", async () => {
  const files = await makeSecrets();
  let requestBody;
  try {
    const client = new VisionClient({
      secretFiles: [files.first],
      imagePreprocessor: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      fetchImpl: async (_url, options) => {
        requestBody = JSON.parse(options.body);
        return successResponse(JSON.stringify({
          app: "Settings",
          summary: "Wi-Fi settings",
          controls: [{ label: "Wi-Fi", bounds: [100, 100, 900, 180] }],
          confidence: 0.98
        }));
      }
    });
    const result = await client.analyzeImage({
      image: png,
      mimeType: "image/png",
      task: "Identify visible controls"
    });
    assert.equal(requestBody.model, NVIDIA_VISION_MODEL);
    assert.equal(requestBody.max_tokens, 96);
    assert.match(requestBody.messages[1].content[0].text, /up to 2 objects/);
    assert.equal(result.format, "json");
    assert.equal(result.analysis.controls[0].label, "Wi-Fi");
  } finally {
    await files.cleanup();
  }
});


test("a custom OpenAI-compatible vision provider accepts a different model, API key, header and request options", async () => {
  let requestUrl;
  let requestHeaders;
  let requestBody;
  const client = new VisionClient({
    provider: "Example Vision Gateway",
    endpoint: "https://vision.example.test/v1/chat/completions",
    model: "vision-model-custom",
    apiKey: "custom-provider-secret",
    authHeader: "x-api-key",
    authScheme: "",
    extraHeaders: { "X-Client-Name": "Phone Control MCP" },
    extraBody: { temperature: 0.15, max_tokens: 77, response_format: { type: "json_object" } },
    stream: false,
    imagePreprocessor: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    fetchImpl: async (url, options) => {
      requestUrl = url;
      requestHeaders = options.headers;
      requestBody = JSON.parse(options.body);
      return successResponse(JSON.stringify({ screen_summary: "Custom provider screen", confidence: 0.94 }));
    }
  });
  const result = await client.analyzeImage({ image: png, task: "Read this screen" });
  assert.equal(requestUrl, "https://vision.example.test/v1/chat/completions");
  assert.equal(requestHeaders["x-api-key"], "custom-provider-secret");
  assert.equal(requestHeaders["X-Client-Name"], "Phone Control MCP");
  assert.equal(requestBody.model, "vision-model-custom");
  assert.equal(requestBody.stream, false);
  assert.equal(requestBody.temperature, 0.15);
  assert.equal(requestBody.max_tokens, 77);
  assert.deepEqual(requestBody.response_format, { type: "json_object" });
  assert.equal(result.provider, "Example Vision Gateway");
  assert.equal(result.analysis.screen_summary, "Custom provider screen");
  const status = await client.status();
  assert.equal(status.configured, true);
  assert.equal(status.model, "vision-model-custom");
  assert.equal(status.endpoint, "https://vision.example.test/v1/chat/completions");
  assert.equal(JSON.stringify(status).includes("custom-provider-secret"), false);
});

test("a trusted local OpenAI-compatible endpoint can run without an API key", async () => {
  let requestHeaders;
  let requestBody;
  const client = new VisionClient({
    provider: "Local vision server",
    endpoint: "http://127.0.0.1:11434/v1/chat/completions",
    model: "llava-local",
    authMode: "none",
    stream: false,
    imagePreprocessor: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    fetchImpl: async (_url, options) => {
      requestHeaders = options.headers;
      requestBody = JSON.parse(options.body);
      return successResponse(JSON.stringify({ screen_summary: "Local inference", confidence: 0.9 }));
    }
  });
  const status = await client.status();
  assert.equal(status.configured, true);
  assert.equal(status.authentication, "none");
  const result = await client.analyzeImage({ image: png });
  assert.equal(requestHeaders.authorization, undefined);
  assert.equal(requestHeaders.Authorization, undefined);
  assert.equal(requestBody.model, "llava-local");
  assert.equal(result.analysis.screen_summary, "Local inference");
});

test("provider configuration rejects invalid endpoints and unsafe custom headers", () => {
  assert.throws(() => new VisionClient({ endpoint: "file:///etc/passwd" }), error => error?.code === "VISION_CONFIG_INVALID");
  assert.throws(() => new VisionClient({ extraHeaders: { "Content-Length": "1" } }), error => error?.code === "VISION_CONFIG_INVALID");
});


test("legacy NVIDIA credentials are not loaded for a different provider endpoint", async () => {
  const previous = process.env.NVIDIA_API_KEY;
  process.env.NVIDIA_API_KEY = "legacy-nvidia-key-must-not-cross-provider";
  try {
    const client = new VisionClient({
      endpoint: "https://other-provider.example/v1/chat/completions",
      model: "other-model",
      apiKey: ""
    });
    const loaded = await client.loadCredentials();
    assert.equal(loaded.credentials.length, 0);
    assert.equal(JSON.stringify(await client.status()).includes("legacy-nvidia-key-must-not-cross-provider"), false);
  } finally {
    if (previous === undefined) delete process.env.NVIDIA_API_KEY;
    else process.env.NVIDIA_API_KEY = previous;
  }
});
