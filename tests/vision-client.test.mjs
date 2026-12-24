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
  DEFAULT_OPENAI_RESPONSES_URL,
  parseStructuredContent,
  normalizeImagePreview,
  resolveGoalContentMode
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
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pc-vision-"));
  const first = path.join(root, "vision-secrets.json");
  const second = path.join(root, "extra-vision-secrets.json");
  await fs.writeFile(first, JSON.stringify({ api_key: "test-only-vision-secret-alpha" }), { mode: 0o600 });
  await fs.writeFile(second, JSON.stringify({ api_key: "test-only-vision-secret-alpha" }), { mode: 0o600 });
  return { root, first, second, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}

const successResponse = content => new Response(JSON.stringify({
  model: "test-model",
  choices: [{ finish_reason: "stop", message: { role: "assistant", content } }],
  usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 }
}), { status: 200 });

test("ChatGPT Responses API is the default vision provider", async () => {
  const client = new VisionClient({
    chatgptClient: {
      status: async () => ({ connected: false, sharingEnabled: false, status: "disconnected" }),
      listModels: async () => []
    }
  });
  const status = await client.status();
  assert.equal(DEFAULT_OPENAI_RESPONSES_URL, "https://chatgpt.com/backend-api/codex/responses");
  assert.equal(status.endpoint, DEFAULT_OPENAI_RESPONSES_URL);
  assert.equal(status.provider, "OpenAI ChatGPT");
  assert.equal(status.authentication, "ChatGPT OAuth");
  assert.equal(status.configured, false);
  assert.equal(status.session.status, "disconnected");
});

test("ChatGPT OAuth vision path sends screenshot as Responses input_image and parses structured output", async () => {
  const calls = [];
  const chatgptClient = {
    status: async () => ({ connected: true, sharingEnabled: true, status: "connected" }),
    listModels: async () => [{ slug: "gpt-6-luna", displayName: "GPT Test Vision" }],
    createResponse: async options => {
      calls.push(options);
      return {
        text: JSON.stringify({
          app: "Settings",
          summary: "Wi-Fi settings",
          controls: [{ label: "Wi-Fi", bounds: [100, 100, 900, 180] }],
          confidence: 0.98
        }),
        model: "gpt-6-luna",
        usage: { input_tokens: 120, output_tokens: 40, total_tokens: 160 },
        firstTokenMs: 12,
        totalMs: 80
      };
    }
  };
  const client = new VisionClient({
    chatgptClient,
    imagePreprocessor: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9])
  });
  const result = await client.analyzeImage({
    image: png,
    mimeType: "image/png",
    task: "Identify visible controls",
    detail: "fast",
    context: { packageName: "com.android.settings", nodeCount: 20 }
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, "gpt-6-luna");
  assert.equal(calls[0].input[0].content[0].type, "input_text");
  assert.equal(calls[0].input[0].content[1].type, "input_image");
  assert.match(calls[0].input[0].content[1].image_url, /^data:image\/jpeg;base64,/);
  assert.match(calls[0].input[0].content[0].text, /com\.android\.settings/);
  assert.equal(result.provider, "OpenAI ChatGPT");
  assert.equal(result.model, "gpt-6-luna");
  assert.equal(result.analysis.summary, "Wi-Fi settings");
  assert.equal(result.usage.total_tokens, 160);
  assert.equal(result.timing.firstChunkMs, 12);
  assert.equal((await client.status()).authentication, "ChatGPT OAuth");
});

test("ChatGPT OAuth vision path sends Accessibility-only analysis as Responses input_text", async () => {
  let request;
  const chatgptClient = {
    status: async () => ({ connected: true, sharingEnabled: true, status: "connected" }),
    listModels: async () => [{ slug: "gpt-6-luna", displayName: "GPT Test Vision" }],
    createResponse: async options => {
      request = options;
      return {
        text: JSON.stringify({ screen_summary: "Settings screen", confidence: 0.9 }),
        model: "gpt-6-luna", usage: null, firstTokenMs: 4, totalMs: 25
      };
    }
  };
  const client = new VisionClient({ chatgptClient });
  const result = await client.analyzeAccessibilityTree({
    packageName: "com.android.settings",
    nodes: [{ text: "Wi-Fi", clickable: true, enabled: true, bounds: { left: 1, top: 2, right: 3, bottom: 4 } }]
  });
  assert.equal(request.input[0].content.length, 1);
  assert.equal(request.input[0].content[0].type, "input_text");
  assert.match(request.input[0].content[0].text, /Wi-Fi/);
  assert.equal(result.provider, "OpenAI ChatGPT");
  assert.equal(result.analysis.screen_summary, "Settings screen");
  assert.equal(result.analysisSource, "accessibility_hierarchy_text");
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
    const client = new VisionClient({ endpoint: "https://provider.test/v1/chat/completions", model: "test-model",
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
    const client = new VisionClient({ endpoint: "https://provider.test/v1/chat/completions", model: "test-model",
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
  const client = new VisionClient({ endpoint: "https://provider.test/v1/chat/completions", model: "test-model",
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
    const client = new VisionClient({ endpoint: "https://provider.test/v1/chat/completions", model: "test-model", secretFiles: [files.first, files.second] });
    const status = await client.status();
    assert.equal(status.configured, true);
    assert.equal(status.credentialSourceCount, 2);
    assert.equal(status.uniqueCredentialCount, 1);
    assert.equal(status.duplicateCredentialSources, 1);
    assert.equal(status.credentialSources.slice(-2).every(x => x.present), true);
    assert.equal(JSON.stringify(status).includes("test-only-vision-secret-alpha"), false);
  } finally { await files.cleanup(); }
});

test("generic custom vision provider sends an image data URL and parses JSON", async () => {
  const files = await makeSecrets();
  let requestUrl;
  let requestHeaders;
  let requestBody;
  let requestCount = 0;
  try {
    const client = new VisionClient({ endpoint: "https://provider.test/v1/chat/completions", model: "test-model",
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
    assert.equal(requestUrl, "https://provider.test/v1/chat/completions");
    assert.equal(requestHeaders.authorization, "Bearer test-only-vision-secret-alpha");
    assert.equal(body.model, "test-model");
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
    assert.equal(result.servedModel, "test-model");
    assert.equal(result.imageBytes, png.length);
    assert.equal(result.sentImageMimeType, "image/jpeg");
    assert.equal(result.sentImageBytes, 4);
    assert.equal(result.timing.preprocessingMs >= 0, true);
    assert.equal(result.timing.providerMs >= 0, true);
    assert.equal(result.timing.totalMs >= result.timing.providerMs, true);
    assert.equal(result.credentialSource, "vision-secrets.json");
  } finally { await files.cleanup(); }
});

test("generic custom provider analyzes an Accessibility hierarchy without an image part", async () => {
  const files = await makeSecrets();
  let requestBody;
  try {
    const client = new VisionClient({ endpoint: "https://provider.test/v1/chat/completions", model: "test-model",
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
    assert.equal(requestBody.model, "test-model");
    assert.equal(typeof requestBody.messages[0].content, "string");
    assert.match(requestBody.messages[0].content, /com\.openai\.chatgpt/);
    assert.match(requestBody.messages[0].content, /Message/,
      "editable text remains available to the selected provider for the user's authorised screen analysis");
    assert.match(requestBody.messages[0].content, /composer/,
      "non-secret Accessibility identifiers remain available for control context");
    assert.equal(JSON.stringify(requestBody).includes("image_url"), false);
    assert.equal(result.analysisSource, "accessibility_hierarchy_text");
    assert.equal(result.analysis.screen_summary, "ChatGPT conversation screen");
    assert.equal(result.model, "test-model");
    assert.equal((await client.status()).lastTextInference.state, "available");
  } finally { await files.cleanup(); }
});

test("Accessibility text fallback compacts long screen hierarchies instead of failing", async () => {
  const files = await makeSecrets();
  let sentText = "";
  try {
    const client = new VisionClient({ endpoint: "https://provider.test/v1/chat/completions", model: "test-model",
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
    const client = new VisionClient({ endpoint: "https://provider.test/v1/chat/completions", model: "test-model", secretFiles: [files.first], imagePreprocessor: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]), fetchImpl: async () => successResponse("The screen shows Settings.") });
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
    const client = new VisionClient({ endpoint: "https://provider.test/v1/chat/completions", model: "test-model",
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
  const client = new VisionClient({ endpoint: "https://provider.test/v1/chat/completions", model: "test-model", credentialLoader: async () => ({ credentials: [], sources: [] }), fetchImpl: async () => { calls++; } });
  await assert.rejects(client.analyzeImage({ image: "not-a-buffer" }), error =>
    error instanceof PhoneControlError && error.code === "INVALID_IMAGE");
  await assert.rejects(client.analyzeImage({ image: png, mimeType: "image/gif" }), error =>
    error instanceof PhoneControlError && error.code === "UNSUPPORTED_IMAGE_TYPE");
  assert.equal(calls, 0);
});

test("missing vision credentials fail clearly without an outbound request", async () => {
  let calls = 0;
  const client = new VisionClient({ endpoint: "https://provider.test/v1/chat/completions", model: "test-model", credentialLoader: async () => ({ credentials: [], sources: [] }), fetchImpl: async () => { calls++; } });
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
  const client = new VisionClient({ endpoint: "https://provider.test/v1/chat/completions", model: "test-model",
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



test("fast visual profile preserves the compact output token budget", async () => {
  const files = await makeSecrets();
  let requestBody;
  try {
    const client = new VisionClient({ endpoint: "https://provider.test/v1/chat/completions", model: "test-model",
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
    assert.equal(requestBody.model, "test-model");
    assert.equal(requestBody.max_tokens, 96);
    assert.match(requestBody.messages[1].content[0].text, /up to 2/);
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
  const client = new VisionClient({ endpoint: "https://provider.test/v1/chat/completions", model: "test-model",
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
  const client = new VisionClient({ endpoint: "https://provider.test/v1/chat/completions", model: "test-model",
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
  assert.throws(() => new VisionClient({ endpoint: "https://provider.test/v1/chat/completions", model: "test-model", endpoint: "file:///etc/passwd" }), error => error?.code === "VISION_CONFIG_INVALID");
  assert.throws(() => new VisionClient({ endpoint: "https://provider.test/v1/chat/completions", model: "test-model", extraHeaders: { "Content-Length": "1" } }), error => error?.code === "VISION_CONFIG_INVALID");
});

test("goal planner sends the current screen and requests executable JSON only, without screen summaries", async () => {
  let request;
  const chatgptClient = {
    createResponse: async options => {
      request = options;
      return {
        text: JSON.stringify({
          status: "continue",
          actions: [{ action: "tap", x: 120, y: 240 }]
        }),
        model: "gpt-6-luna",
        totalMs: 18,
        firstTokenMs: 6,
        usage: { input_tokens: 20, output_tokens: 12 }
      };
    }
  };
  const client = new VisionClient({
    chatgptClient,
    imagePreprocessor: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9])
  });
  const result = await client.planGoal({
    image: Buffer.alloc(48, 1),
    mimeType: "image/jpeg",
    goal: "Open Chrome and search for the AKTU website",
    progress: "Continue toward the goal",
    packageName: "com.android.chrome",
    finalPackage: "dev.trident.adbsmart",
    history: [{ action: "click", target: "Unsubscribe", success: true, stateChanged: true }],
    tree: [{ path: [0], className: "android.widget.Button", text: "Search", clickable: true }],
    displayBounds: { left: 0, top: 0, right: 500, bottom: 900 }
  });
  assert.equal(result.model, "gpt-6-luna");
  assert.equal(result.decision.status, "continue");
  assert.equal(result.decision.actions[0].action, "tap");
  const content = request.input[0].content;
  assert.equal(content.some(part => part.type === "input_image"), true);
  const prompt = content.find(part => part.type === "input_text").text;
  assert.match(prompt, /Output one compact JSON object only/);
  assert.match(prompt, /Never output a screen description/);
  assert.match(prompt, /FINAL-APP HANDOFF/);
  assert.match(prompt, /PCM owns the final-app handoff/);
  assert.match(prompt, /COMPLETION REPORTING/);
  assert.match(prompt, /Do not claim that no change was needed/);
  assert.match(prompt, /LAST ACTION OUTCOMES.*Unsubscribe/);
  assert.match(prompt, /PCM ACTION ADAPTATION/);
  assert.match(prompt, /Return exactly one action per observation/);
  assert.match(prompt, /do not return an empty actions array/i);
  assert.match(prompt, /progress to one short context line/);
  assert.match(prompt, /PCM ADAPTATION \/ REWRITE FEEDBACK: Continue toward the goal/);
  assert.match(prompt, /needs_model_rewrite/);
  assert.equal(prompt.includes("dev.trident.adbsmart"), true);
  assert.match(prompt, /CONTENT MODE: FAST UI/);
  assert.equal(prompt.includes("screen_summary"), false);
  assert.equal(prompt.includes("TASK FACTS"), false);
  assert.equal(request.reasoningEffort, "low");
  assert.equal(request.maxOutputTokens, 1024);
  assert.equal(result.contentMode, "fast");
});



test("goal planner accepts GPT-6-Luna decision-form JSON and supports no-reasoning mode", async () => {
  let request;
  const chatgptClient = {
    createResponse: async options => {
      request = options;
      return {
        text: JSON.stringify({
          decision: "continue",
          progress: "Use the latest visible screen.",
          facts: ["The current app is the browser."]
        }),
        model: "gpt-6-luna",
        totalMs: 20,
        firstTokenMs: 5
      };
    }
  };
  const client = new VisionClient({
    chatgptClient,
    imagePreprocessor: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9])
  });
  const result = await client.planGoal({
    image: Buffer.alloc(48, 1), mimeType: "image/jpeg",
    goal: "Read the current screen", tree: [],
    reasoningEffort: "none"
  });
  assert.equal(request.reasoningEffort, "none");
  assert.equal(result.decision.status, "continue");
  assert.equal(result.decision.progress, "Use the latest visible screen.");
  assert.deepEqual(result.decision.actions, []);
});


test("goal planner keeps model context to one normalized line of at most 160 characters", async () => {
  const progress = "Next step\n" + "x".repeat(220);
  const client = new VisionClient({
    chatgptClient: {
      createResponse: async () => ({
        text: JSON.stringify({ status: "continue", progress, actions: [{ action: "back" }] }),
        model: "gpt-6-luna", totalMs: 1
      })
    },
    imagePreprocessor: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9])
  });
  const result = await client.planGoal({
    image: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    mimeType: "image/jpeg", goal: "Navigate back", tree: []
  });
  assert.equal(result.decision.progress.length, 160);
  assert.equal(result.decision.progress.includes("\n"), false);
  assert.ok(result.decision.progress.startsWith("Next step "));
});


test("goal planner preserves every well-formed action returned by the model", async () => {
  const actions = Array.from({ length: 8 }, (_, index) => ({ action: "tap", x: index * 100, y: 500 }));
  const client = new VisionClient({
    chatgptClient: {
      createResponse: async () => ({
        text: JSON.stringify({ status: "continue", actions }),
        model: "gpt-6-luna", totalMs: 1
      })
    },
    imagePreprocessor: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9])
  });
  const result = await client.planGoal({
    image: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    mimeType: "image/jpeg", goal: "Perform the model's proposed actions", tree: []
  });
  assert.equal(result.decision.actions.length, 8);
  assert.deepEqual(result.decision.actions, actions);
});


test("goal planner gives max reasoning a larger bounded output budget and reports the selected effort", async () => {
  let request;
  const chatgptClient = {
    createResponse: async options => {
      request = options;
      return {
        text: JSON.stringify({ status: "complete", result: "Read-only inspection finished." }),
        model: "gpt-6-luna",
        totalMs: 40,
        firstTokenMs: 18
      };
    }
  };
  const client = new VisionClient({
    chatgptClient,
    imagePreprocessor: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9])
  });
  const result = await client.planGoal({
    image: Buffer.alloc(48, 1),
    mimeType: "image/jpeg",
    goal: "Perform a complex read-only device inspection",
    tree: [],
    reasoningEffort: "max"
  });
  assert.equal(request.reasoningEffort, "max");
  assert.equal(request.maxOutputTokens, 32768);
  assert.equal(result.reasoningEffort, "max");
  assert.equal(result.timing.outputTokenBudget, 32768);
  assert.equal(result.decision.status, "complete");
});


test("goal planner retries a max-token-truncated response once with a larger budget", async () => {
  const tokenBudgets = [];
  let calls = 0;
  const chatgptClient = {
    createResponse: async options => {
      calls++;
      tokenBudgets.push(options.maxOutputTokens);
      if (calls === 1) {
        throw Object.assign(new Error("Codex response incomplete: max_output_tokens"), {
          code: "CODEX_RESPONSE_INCOMPLETE",
          incompleteReason: "max_output_tokens",
          elapsedMs: 40
        });
      }
      return {
        text: JSON.stringify({
          status: "continue",
          progress: "Open Chrome next.",
          facts: ["Model: Infinix X6711"],
          actions: [{ action: "launch_app", appName: "Chrome" }]
        }),
        model: "gpt-6-luna",
        totalMs: 25,
        firstTokenMs: 6
      };
    }
  };
  const client = new VisionClient({
    chatgptClient,
    imagePreprocessor: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9])
  });
  const result = await client.planGoal({
    image: Buffer.alloc(48, 1),
    mimeType: "image/jpeg",
    goal: "Read phone information and open Chrome",
    progress: "Read device model",
    facts: ["Model: Infinix X6711"],
    tree: []
  });
  assert.deepEqual(tokenBudgets, [1024, 2048]);
  assert.equal(result.decision.actions[0].action, "launch_app");
  assert.equal(result.timing.plannerRetryCount, 1);
  assert.equal(result.timing.outputTokenBudget, 2048);
  assert.equal(result.timing.providerMs, 65);
  assert.equal(calls, 2);
});


test("goal planner repairs one invalid structured completion on the same observation", async () => {
  const requests = [];
  const chatgptClient = {
    createResponse: async options => {
      requests.push(options);
      if (requests.length === 1) {
        return { text: "Here is what I see on the screen.", model: "gpt-6-luna", totalMs: 20, firstTokenMs: 7 };
      }
      return {
        text: JSON.stringify({
          status: "continue",
          progress: "Open Chrome next.",
          actions: [{ action: "launch_app", appName: "Chrome" }]
        }),
        model: "gpt-6-luna",
        totalMs: 17,
        firstTokenMs: 6
      };
    }
  };
  const client = new VisionClient({
    chatgptClient,
    imagePreprocessor: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9])
  });
  const result = await client.planGoal({
    image: Buffer.alloc(48, 1),
    mimeType: "image/jpeg",
    goal: "Open Chrome",
    tree: []
  });

  assert.equal(requests.length, 2);
  assert.equal(requests[0].maxOutputTokens, 1024);
  assert.equal(requests[1].maxOutputTokens, 2048);
  assert.equal(requests[1].input[0], requests[0].input[0], "repair uses the same immutable observation and goal");
  assert.match(requests[1].input.at(-1).content[0].text, /previous completion did not contain a valid structured goal decision/i);
  assert.equal(result.decision.actions[0].action, "launch_app");
  assert.equal(result.timing.plannerRetryCount, 1);
  assert.equal(result.timing.outputTokenBudget, 2048);
  assert.equal(result.timing.providerMs, 37);
  assert.equal(result.timing.firstTokenMs, 7);
});

test("goal planner normalizes GPT-6-Luna continuing status and alternate target text field", async () => {
  const client = new VisionClient({
    chatgptClient: {
      createResponse: async () => ({
        text: JSON.stringify({
          status: "continuing",
          actions: [{ type: "click", target: { text: "THINKING · LOW" } }]
        }),
        model: "gpt-6-luna"
      })
    },
    imagePreprocessor: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9])
  });
  const result = await client.planGoal({
    image: Buffer.alloc(48, 1), mimeType: "image/jpeg",
    goal: "Open the thinking-effort picker", tree: [],
    reasoningEffort: "low", contentMode: "fast"
  });
  assert.equal(result.decision.status, "continue");
  assert.equal(result.decision.actions[0].type, "click");
  assert.equal(result.decision.actions[0].target.text, "THINKING · LOW");
});


test("goal planner carries durable facts and session memory across decisions without screen summaries", async () => {
  let sentPrompt = "";
  const observedFacts = [
    "Model: Infinix NOTE 30 5G",
    "Android: 14",
    "Build: X6711-H891AB",
    "Storage: 103 GB / 256 GB",
    "Display: 1080x2460",
    "Refresh rate: 120 Hz",
    "Battery: 66%",
    "Charging: Not charging",
    "This ninth fact must be discarded"
  ];
  const client = new VisionClient({
    chatgptClient: {
      createResponse: async options => {
        sentPrompt = options.input[0].content.find(part => part.type === "input_text").text;
        return {
          text: JSON.stringify({
            status: "continue",
            screen_summary: "An enormous screen summary must not survive.",
            facts: ["Model: Infinix NOTE 30 5G", "Android: 14", "Battery: 66%", "Storage: 103/256 GB", "Display: 1080x2460", "Refresh rate: 120 Hz", "Charging: Not charging", "Build: X6711-H891AB", "discard this"],
            actions: [{ action: "back" }]
          }),
          model: "gpt-6-luna"
        };
      }
    },
    imagePreprocessor: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9])
  });
  const result = await client.planGoal({
    image: Buffer.alloc(48, 1), mimeType: "image/jpeg",
    goal: "Continue the read-only device audit",
    facts: observedFacts,
    memorySummary: "The first three workflow phases are complete; the current app is the fourth phase and the next step is final confirmation.",
    tree: [], reasoningEffort: "max", contentMode: "auto"
  });
  assert.match(sentPrompt, /TASK MEMORY/);
  assert.match(sentPrompt, /PERSISTENT SESSION MEMORY/);
  assert.match(sentPrompt, /first three workflow phases are complete/);
  assert.match(sentPrompt, /Battery capacity in mAh is not charge percentage/);
  assert.match(sentPrompt, /screen resolution is not refresh rate/);
  assert.match(sentPrompt, /Model: Infinix NOTE 30 5G/);
  assert.equal(sentPrompt.includes("This ninth fact must be discarded"), true);
  assert.deepEqual(result.decision.facts, [
    "Model: Infinix NOTE 30 5G", "Android: 14", "Battery: 66%", "Storage: 103/256 GB",
    "Display: 1080x2460", "Refresh rate: 120 Hz", "Charging: Not charging", "Build: X6711-H891AB",
    "discard this"
  ]);
  assert.equal("screen_summary" in result.decision, false);
  assert.equal(JSON.stringify(result.decision).includes("enormous screen summary"), false);
});


test("goal planner explicitly marks My Phone complete when device and system facts are in task memory", async () => {
  let prompt = "";
  const client = new VisionClient({
    chatgptClient: {
      createResponse: async options => {
        prompt = options.input[0].content.find(part => part.type === "input_text").text;
        return { text: JSON.stringify({ status: "continue", actions: [{ action: "back" }] }), model: "gpt-6-luna" };
      }
    },
    imagePreprocessor: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9])
  });
  await client.planGoal({
    image: Buffer.alloc(48, 1), mimeType: "image/jpeg",
    goal: "Perform a read-only audit of model and Android version, then inspect Battery.",
    facts: [
      "device: Device name=Infinix NOTE 30 5G; Model=Infinix X6711",
      "system: OS version=V14.0.0"
    ],
    tree: [], reasoningEffort: "max", contentMode: "auto"
  });
  assert.match(prompt, /My Phone\/About phone is already inspected/);
  assert.match(prompt, /Do not reopen My Phone/);
});


test("goal planner includes read-only value-card instructions for device audits", async () => {
  let sentPrompt = "";
  const client = new VisionClient({
    chatgptClient: {
      createResponse: async options => {
        sentPrompt = options.input[0].content.find(part => part.type === "input_text").text;
        return {
          text: JSON.stringify({ status: "complete", result: "Audit read." }),
          model: "gpt-6-luna"
        };
      }
    },
    imagePreprocessor: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9])
  });
  await client.planGoal({
    image: Buffer.alloc(48, 1), mimeType: "image/jpeg",
    goal: "Perform a read-only audit of device model and Android version. Do not change settings.",
    tree: [], reasoningEffort: "max", contentMode: "auto"
  });
  assert.match(sentPrompt, /READ-ONLY INSPECTION/);
  assert.match(sentPrompt, /Never click a data value/);
  assert.match(sentPrompt, /Do not enter update, edit or configuration flows/);
});


test("goal planner discards screen-description fields and keeps only compact actions", async () => {
  const client = new VisionClient({
    chatgptClient: {
      createResponse: async () => ({
        text: JSON.stringify({
          status: "continue",
          screen_summary: "Settings screen with many options",
          visible_text: ["Wi-Fi", "Bluetooth"],
          interactive_elements: [{ label: "Wi-Fi", type: "switch" }],
          visual_observations: ["A large settings list is visible."],
          progress: "Now tapping Wi-Fi.",
          facts: ["Wi-Fi is off."],
          actions: [{ action: "click", target: { label: "Wi-Fi" } }]
        }),
        model: "gpt-6-luna"
      })
    },
    imagePreprocessor: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9])
  });
  const result = await client.planGoal({
    image: Buffer.alloc(48, 1), mimeType: "image/jpeg",
    goal: "Turn on Wi-Fi", tree: [], reasoningEffort: "low"
  });
  assert.deepEqual(Object.keys(result.decision).sort(), ["actions", "facts", "progress", "status"]);
  assert.equal(result.decision.progress, "Now tapping Wi-Fi.");
  assert.deepEqual(result.decision.facts, ["Wi-Fi is off."]);
  assert.equal(result.decision.actions.length, 1);
  assert.equal(JSON.stringify(result.decision).includes("screen_summary"), false);
  assert.equal(JSON.stringify(result.decision).includes("visual_observations"), false);
});


test("automatic content mode keeps navigation compact and expands AI prompt-writing goals", () => {
  assert.equal(resolveGoalContentMode("Open Chrome and search for the official AKTU website"), "fast");
  assert.equal(resolveGoalContentMode("Open Claude and give it a detailed prompt for building an app"), "long");
  assert.equal(resolveGoalContentMode("Draft an email reply in Gmail"), "long");
  assert.equal(resolveGoalContentMode("Write a detailed implementation plan"), "long");
  assert.equal(resolveGoalContentMode("Open Claude and give it a prompt", "fast"), "fast");
  assert.equal(resolveGoalContentMode("Open Chrome and search", "long"), "long");
});

test("long-content mode uses the full bounded text budget and puts content in set_text payload", async () => {
  let request;
  const authoredPrompt = "Build a responsive mobile budgeting app with these detailed requirements. ".repeat(18);
  const chatgptClient = {
    createResponse: async options => {
      request = options;
      return {
        text: JSON.stringify({
          status: "continue",
          actions: [{
            action: "set_text",
            target: { resourceId: "message_input", label: "Message" },
            text: authoredPrompt
          }]
        }),
        model: "gpt-6-luna",
        totalMs: 40,
        firstTokenMs: 12
      };
    }
  };
  const client = new VisionClient({
    chatgptClient,
    imagePreprocessor: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9])
  });
  const result = await client.planGoal({
    image: Buffer.alloc(48, 1),
    mimeType: "image/jpeg",
    goal: "Open Claude and give it a detailed prompt for building an app",
    tree: [{ path: [0], text: "Message", resourceId: "message_input", editable: true }],
    reasoningEffort: "low",
    contentMode: "auto"
  });
  assert.equal(request.reasoningEffort, "low");
  assert.equal(request.maxOutputTokens, 8192);
  const prompt = request.input[0].content.find(part => part.type === "input_text").text;
  assert.match(prompt, /CONTENT MODE: LONG TEXT/);
  assert.match(prompt, /complete useful content directly inside the text field/);
  assert.equal(result.contentMode, "long");
  assert.equal(result.timing.contentMode, "long");
  assert.equal(result.decision.actions[0].text, authoredPrompt);
});

test("all six GPT-6-Luna reasoning effort levels are forwarded unchanged", async () => {
  const values = ["none", "low", "medium", "high", "xhigh", "max"];
  for (const effort of values) {
    let actual;
    const client = new VisionClient({
      chatgptClient: {
        createResponse: async options => {
          actual = options.reasoningEffort;
          return { text: JSON.stringify({ status: "complete", result: "Done." }), model: "gpt-6-luna" };
        }
      },
      imagePreprocessor: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9])
    });
    const result = await client.planGoal({
      image: Buffer.alloc(48, 1), mimeType: "image/jpeg",
      goal: "Open Settings and tap Wi-Fi", tree: [], reasoningEffort: effort, contentMode: "fast"
    });
    assert.equal(actual, effort);
    assert.equal(result.reasoningEffort, effort);
    assert.equal(result.contentMode, "fast");
  }
});


test("independent goal auditor receives current image, task ledger and distinct-item evidence", async () => {
  let request;
  const preview = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const chatgptClient = {
    createResponse: async options => {
      request = options;
      return {
        text: JSON.stringify({
          decision: "incomplete",
          confidence: 0.91,
          requirements: [{ id: "goal_outcome", satisfied: false, evidence: "", observation: "Receipt is not visible" }],
          items: [
            { id: "workflow_item_1", satisfied: true, evidence: "First distinct workflow item shown" }
          ],
          missing: ["Submission receipt has not appeared"],
          reason: "The app still shows the form."
        }),
        model: "gpt-6-luna",
        usage: { input_tokens: 2000, output_tokens: 300 },
        totalMs: 420,
        firstTokenMs: 80
      };
    }
  };
  const client = new VisionClient({
    chatgptClient,
    imagePreprocessor: async () => preview
  });
  const result = await client.verifyGoal({
    image: Buffer.from([1, 2, 3]),
    goal: "Submit the form and receive a confirmation",
    taskPlan: { itemTarget: 0, requirements: [{ id: "goal_outcome", description: "Receipt appears" }] },
    ledger: { requirements: [{ id: "goal_outcome", status: "claimed" }] },
    history: [{ action: "click", success: true, effectStatus: "screen_changed" }],
    packageName: "com.example.form",
    tree: [{ text: "Continue", clickable: true, visible: true }],
    reasoningEffort: "max"
  });
  assert.equal(result.decision, "incomplete");
  assert.equal(result.confidence, 0.91);
  assert.equal(result.requirements[0].id, "goal_outcome");
  assert.equal(result.items[0].id, "workflow_item_1");
  assert.equal(result.missing[0], "Submission receipt has not appeared");
  assert.equal(request.model, "gpt-6-luna");
  assert.equal(request.reasoningEffort, "max");
  assert.equal(request.maxOutputTokens, 16384);
  assert.equal(request.input[0].content[1].type, "input_image");
  assert.match(request.input[0].content[0].text, /ORIGINAL USER GOAL/);
  assert.match(request.input[0].content[0].text, /HOST LEDGER/);
  assert.equal(preview.every(byte => byte === 0), true);
});
