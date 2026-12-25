import { PhoneControlError } from "../adb/adb-client.mjs";

const LIVE_URL = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

function socketError(error) {
  const message = String(error?.message || error || "Gemini Live connection failed").slice(0, 240);
  return new PhoneControlError("VISION_LIVE_ERROR", "Gemini Live: " + message);
}

function responseText(data) {
  return (data.serverContent?.modelTurn?.parts || [])
    .map(part => typeof part.text === "string" ? part.text : "")
    .join("");
}

export async function createGeminiLiveResponse({
  model,
  apiKey,
  instructions = "",
  input = [],
  signal,
  timeoutMs = 120000,
  WebSocketImpl = globalThis.WebSocket
} = {}) {
  if (typeof WebSocketImpl !== "function") {
    throw new PhoneControlError("VISION_LIVE_UNAVAILABLE",
      "Gemini Live requires a Node.js runtime with built-in WebSocket support (Node.js 21 or newer)");
  }
  if (!apiKey || !model) {
    throw new PhoneControlError("VISION_CONFIG_INVALID", "Gemini Live requires an API key and selected model");
  }
  const parts = [];
  for (const message of input) {
    for (const part of message?.content || []) {
      if (part?.type === "input_text" && typeof part.text === "string") {
        parts.push({ text: part.text });
      } else if (part?.type === "input_image" && typeof part.image_url === "string") {
        const match = part.image_url.match(/^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/);
        if (!match) throw new PhoneControlError("INVALID_IMAGE", "Gemini Live requires an inline base64 screenshot");
        parts.push({ inlineData: { mimeType: match[1], data: match[2] } });
      }
    }
  }
  if (!parts.some(part => part.inlineData) && !parts.some(part => part.text)) {
    throw new PhoneControlError("INVALID_VISION_INPUT", "Gemini Live requires text or the current phone screenshot");
  }

  const url = new URL(LIVE_URL);
  url.searchParams.set("key", apiKey);
  const socket = new WebSocketImpl(url.toString());
  const started = performance.now();
  let firstTokenMs = null;
  let text = "";
  let setupSent = false;
  let settled = false;
  let timeout;
  let abortHandler;

  return await new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout);
      if (signal && abortHandler) signal.removeEventListener("abort", abortHandler);
      try { socket.close(); } catch { }
    };
    const fail = error => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error instanceof PhoneControlError ? error : socketError(error));
    };
    const finish = data => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        text,
        model: data.modelVersion || model,
        usage: data.usageMetadata || null,
        firstTokenMs,
        totalMs: Math.round(performance.now() - started)
      });
    };
    const send = data => {
      try { socket.send(JSON.stringify(data)); }
      catch (error) { fail(error); }
    };

    timeout = setTimeout(() => fail(new PhoneControlError(
      "VISION_TIMEOUT", "Gemini Live did not complete before the request deadline"
    )), timeoutMs);
    if (signal) {
      abortHandler = () => fail(new PhoneControlError("VISION_ABORTED", "Gemini Live request was cancelled"));
      if (signal.aborted) return abortHandler();
      signal.addEventListener("abort", abortHandler, { once: true });
    }

    socket.addEventListener("open", () => {
      send({ setup: {
        model: model.startsWith("models/") ? model : "models/" + model,
        generationConfig: { responseModalities: ["TEXT"] },
        ...(instructions ? { systemInstruction: { parts: [{ text: instructions }] } } : {})
      } });
    });
    socket.addEventListener("message", async event => {
      let data;
      try {
        const raw = typeof event.data === "string" ? event.data : await event.data.text();
        data = JSON.parse(raw);
      } catch (error) { return fail(socketError(error)); }
      if (data.error) return fail(socketError(data.error.message || data.error));
      if (data.setupComplete && !setupSent) {
        setupSent = true;
        send({ clientContent: {
          turns: [{ role: "user", parts }],
          turnComplete: true
        } });
        return;
      }
      const nextText = responseText(data);
      if (nextText) {
        if (firstTokenMs === null) firstTokenMs = Math.round(performance.now() - started);
        text += nextText;
      }
      if (data.serverContent?.turnComplete) {
        if (!text.trim()) return fail(new PhoneControlError("VISION_EMPTY_RESPONSE", "Gemini Live returned no model output"));
        finish(data);
      }
    });
    socket.addEventListener("error", event => fail(socketError(event.error || event.message)));
    socket.addEventListener("close", event => {
      if (!settled) fail(socketError(`connection closed before completion (${event.code || "unknown code"})`));
    });
  });
}

export { LIVE_URL as GEMINI_LIVE_WEBSOCKET_URL };
