import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import {
  GEMINI_OPENAI_BASE_URL,
  listVisionModels,
  readVisionProviderConfig,
  saveVisionProviderConfig
} from "../src/vision/provider-config.mjs";
import { VisionClient } from "../src/vision/vision-client.mjs";

async function withDirectory(callback) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pcm-provider-config-"));
  try { await callback(directory); }
  finally { await fs.rm(directory, { recursive: true, force: true }); }
}

test("Gemini discovery returns generative vision candidates and excludes non-vision endpoints", async () => {
  let request;
  const models = await listVisionModels({
    provider: "gemini",
    apiKey: "test-gemini-key",
    fetchImpl: async (url, options) => {
      request = { url, options };
      return new Response(JSON.stringify({ models: [
        { name: "models/gemini-3-flash", displayName: "Gemini Flash", supportedGenerationMethods: ["generateContent"] },
        { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
        { name: "models/gemini-2.5-flash-tts", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-3-live", supportedGenerationMethods: ["bidiGenerateContent"] }
      ] }), { status: 200 });
    }
  });
  assert.equal(request.url, "https://generativelanguage.googleapis.com/v1beta/models");
  assert.equal(request.options.headers["x-goog-api-key"], "test-gemini-key");
  assert.deepEqual(models.map(model => model.id), ["gemini-3-flash", "gemini-3-live"]);
  assert.equal(models[0].supportsLive, false);
  assert.equal(models[1].supportsLive, true);
});

test("OpenAI-compatible discovery uses provider base URL and standard bearer authentication", async () => {
  const server = createServer((request, response) => {
    assert.equal(request.url, "/v1/models");
    assert.equal(request.headers.authorization, "Bearer local-test-key");
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ data: [
      { id: "vision-model", modalities: ["text", "image"] },
      { id: "text-only-model", modalities: ["text"] },
      { id: "unknown-capabilities-model" }
    ] }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const models = await listVisionModels({
      provider: "openai-compatible",
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      apiKey: "local-test-key"
    });
    assert.deepEqual(models.map(model => model.id), ["vision-model", "unknown-capabilities-model"]);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("provider configuration round-trips API mode, model selection, and Codex mode", async () => {
  await withDirectory(async directory => {
    const file = path.join(directory, "vision-provider.json");
    const saved = await saveVisionProviderConfig({
      mode: "api", provider: "gemini", apiKey: "test-only-key",
      model: "gemini-3-flash", liveMode: false
    }, file);
    assert.deepEqual(saved, {
      mode: "api", provider: "Google Gemini", model: "gemini-3-flash", liveMode: false
    });
    const loaded = await readVisionProviderConfig(file);
    assert.equal(loaded.baseUrl, GEMINI_OPENAI_BASE_URL);
    assert.equal(loaded.endpoint, GEMINI_OPENAI_BASE_URL + "/chat/completions");
    assert.equal(loaded.apiKey, "test-only-key");
    const codex = await saveVisionProviderConfig({ mode: "codex" }, file);
    assert.deepEqual(codex, { mode: "codex" });
    assert.deepEqual(await readVisionProviderConfig(file), { mode: "codex" });
  });
});

test("VisionClient reloads selected API configuration and uses it for goal planning", async () => {
  await withDirectory(async directory => {
    const file = path.join(directory, "vision-provider.json");
    await saveVisionProviderConfig({
      mode: "api", provider: "gemini", apiKey: "test-only-key", model: "gemini-3-flash"
    }, file);
    let request;
    const client = new VisionClient({
      providerConfigFile: file,
      fetchImpl: async (url, options) => {
        request = { url, options, body: JSON.parse(options.body) };
        return new Response(JSON.stringify({
          model: "gemini-3-flash",
          choices: [{ message: { content: JSON.stringify({ status: "complete", result: "Done." }) } }]
        }), { status: 200, headers: { "content-type": "application/json" } });
      },
      imagePreprocessor: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9])
    });
    const result = await client.planGoal({
      image: Buffer.alloc(48, 1), mimeType: "image/jpeg",
      goal: "Open Settings", tree: [], contentMode: "fast"
    });
    assert.equal(request.url, GEMINI_OPENAI_BASE_URL + "/chat/completions");
    assert.equal(request.options.headers["x-goog-api-key"], "test-only-key");
    assert.equal(request.body.model, "gemini-3-flash");
    assert.equal(request.body.stream, true);
    const imagePart = request.body.messages.at(-1).content.find(part => part.type === "image_url");
    assert.match(imagePart.image_url.url, /^data:image\/jpeg;base64,/);
    assert.equal(result.decision.status, "complete");

    await saveVisionProviderConfig({ mode: "codex" }, file);
    const status = await client.status();
    assert.equal(status.provider, "OpenAI ChatGPT");
  });
});

test("Gemini Live uses its WebSocket protocol and returns a structured planning turn", async () => {
  await withDirectory(async directory => {
    const file = path.join(directory, "vision-provider.json");
    await saveVisionProviderConfig({
      mode: "api", provider: "gemini", apiKey: "live-test-key",
      model: "gemini-3-live", liveMode: true
    }, file);
    const sockets = [];
    class FakeWebSocket {
      constructor(url) {
        this.url = new URL(url);
        this.listeners = new Map();
        this.sent = [];
        this.closed = false;
        sockets.push(this);
        queueMicrotask(() => this.emit("open", {}));
      }
      addEventListener(name, listener) {
        const listeners = this.listeners.get(name) || [];
        listeners.push(listener);
        this.listeners.set(name, listeners);
      }
      emit(name, event) {
        for (const listener of this.listeners.get(name) || []) listener(event);
      }
      send(raw) {
        const data = JSON.parse(raw);
        this.sent.push(data);
        if (data.setup) {
          queueMicrotask(() => this.emit("message", { data: JSON.stringify({ setupComplete: {} }) }));
        } else if (data.clientContent) {
          queueMicrotask(() => this.emit("message", { data: JSON.stringify({
            modelVersion: "gemini-3-live",
            serverContent: {
              modelTurn: { parts: [{ text: JSON.stringify({ status: "complete", result: "Done." }) }] },
              turnComplete: true
            }
          }) }));
        }
      }
      close() { this.closed = true; }
    }
    const client = new VisionClient({
      providerConfigFile: file,
      webSocketImpl: FakeWebSocket,
      imagePreprocessor: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9])
    });
    const result = await client.planGoal({
      image: Buffer.alloc(48, 1), mimeType: "image/jpeg",
      goal: "Open Settings", tree: [], contentMode: "fast"
    });
    assert.equal(sockets.length, 1);
    assert.equal(sockets[0].url.pathname, "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent");
    assert.equal(sockets[0].url.searchParams.get("key"), "live-test-key");
    assert.equal(sockets[0].sent[0].setup.model, "models/gemini-3-live");
    assert.deepEqual(sockets[0].sent[0].setup.generationConfig.responseModalities, ["TEXT"]);
    const userParts = sockets[0].sent[1].clientContent.turns[0].parts;
    assert.ok(userParts.some(part => part.text.includes("Open Settings")));
    assert.ok(userParts.some(part => part.inlineData?.mimeType === "image/jpeg"));
    assert.equal(result.decision.status, "complete");
    assert.equal(sockets[0].closed, true);
    const status = await client.status();
    assert.match(status.apiFormat, /Gemini Live API WebSocket/);
  });
});

test("Gemini Live remains selected for direct screenshot understanding", async () => {
  await withDirectory(async directory => {
    const file = path.join(directory, "vision-provider.json");
    await saveVisionProviderConfig({
      mode: "api", provider: "gemini", apiKey: "live-test-key",
      model: "gemini-3-live", liveMode: true
    }, file);
    let sentTurn;
    class FakeWebSocket {
      constructor() { this.listeners = new Map(); queueMicrotask(() => this.emit("open", {})); }
      addEventListener(name, listener) {
        const listeners = this.listeners.get(name) || [];
        listeners.push(listener);
        this.listeners.set(name, listeners);
      }
      emit(name, event) {
        for (const listener of this.listeners.get(name) || []) listener(event);
      }
      send(raw) {
        const data = JSON.parse(raw);
        if (data.setup) {
          queueMicrotask(() => this.emit("message", { data: JSON.stringify({ setupComplete: {} }) }));
        } else {
          sentTurn = data.clientContent;
          queueMicrotask(() => this.emit("message", { data: JSON.stringify({
            modelVersion: "gemini-3-live",
            serverContent: {
              modelTurn: { parts: [{ text: JSON.stringify({
                app: "Settings", summary: "Settings screen", controls: [], confidence: 0.9
              }) }] },
              turnComplete: true
            }
          }) }));
        }
      }
      close() {}
    }
    const client = new VisionClient({
      providerConfigFile: file,
      webSocketImpl: FakeWebSocket,
      imagePreprocessor: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9])
    });
    const result = await client.analyzeImage({
      image: Buffer.alloc(48, 1), mimeType: "image/jpeg", task: "Identify visible settings"
    });
    assert.ok(sentTurn.turns[0].parts.some(part => part.inlineData?.mimeType === "image/jpeg"));
    assert.equal(result.provider, "Google Gemini");
    assert.equal(result.analysis.app, "Settings");
  });
});
