import { PhoneControlError } from "./adb-client.mjs";

const NODE_ACTIONS = new Set(["click", "long_click", "focus", "scroll_forward", "scroll_backward", "set_text"]);
const GLOBAL_ACTIONS = new Set(["back", "home", "recents", "notifications", "quick_settings"]);
const APP_SETTINGS_INTENTS = new Set([
  "android.settings.SETTINGS",
  "android.settings.WIFI_SETTINGS",
  "android.settings.BLUETOOTH_SETTINGS",
  "android.settings.DISPLAY_SETTINGS",
  "android.settings.SOUND_SETTINGS",
  "android.settings.LOCATION_SOURCE_SETTINGS",
  "android.settings.NOTIFICATION_SETTINGS",
  "android.settings.ACCESSIBILITY_SETTINGS",
  "android.settings.PRIVACY_SETTINGS",
  "android.settings.SECURITY_SETTINGS"
]);

function finiteNumber(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new PhoneControlError("INVALID_ACTION", name + " must be a finite number");
  }
  return value;
}

function compactLearningTree(tree, preferredPath = null, limit = 64) {
  if (tree === null || tree === undefined) return null;
  const sourceNodes = Array.isArray(tree?.nodes) ? tree.nodes : [];
  let selected = sourceNodes.slice(0, limit);
  const hasPreferred = Array.isArray(preferredPath) && selected.some(node =>
    Array.isArray(node?.path) && node.path.length === preferredPath.length
      && node.path.every((part, index) => part === preferredPath[index]));
  if (Array.isArray(preferredPath) && !hasPreferred) {
    const preferred = sourceNodes.find(node => Array.isArray(node?.path)
      && node.path.length === preferredPath.length
      && node.path.every((part, index) => part === preferredPath[index]));
    if (preferred) selected = [...selected.slice(0, limit - 1), preferred];
  }
  return {
    packageName: String(tree?.packageName || "").slice(0, 120),
    source: String(tree?.hierarchySource || "trident-accessibility").slice(0, 40),
    nodes: selected.map(node => {
      const compact = {
        path: Array.isArray(node?.path) ? node.path.slice(0, 32) : [],
        packageName: String(node?.packageName || tree?.packageName || "").slice(0, 100),
        className: String(node?.className || "").slice(0, 48),
        resourceId: String(node?.resourceId || "").slice(0, 72),
        text: String(node?.text || "").slice(0, 80),
        contentDescription: String(node?.contentDescription || "").slice(0, 80),
        password: Boolean(node?.password),
        editable: Boolean(node?.editable),
        clickable: Boolean(node?.clickable),
        longClickable: Boolean(node?.longClickable),
        scrollable: Boolean(node?.scrollable),
        focusable: Boolean(node?.focusable),
        enabled: node?.enabled !== false,
        visible: node?.visible !== false,
        selected: Boolean(node?.selected)
      };
      const bounds = node?.bounds;
      if (bounds && ["left", "top", "right", "bottom"].every(key =>
        Number.isFinite(Number(bounds[key])))) {
        compact.bounds = {
          left: Number(bounds.left), top: Number(bounds.top),
          right: Number(bounds.right), bottom: Number(bounds.bottom)
        };
      }
      return compact;
    })
  };
}

function validateLoopbackUrl(value) {
  let parsed;
  try { parsed = new URL(value); }
  catch { throw new PhoneControlError("INVALID_TRIDENT_URL", "Trident bridge URL is invalid"); }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!["http:", "https:"].includes(parsed.protocol)
      || !["127.0.0.1", "localhost", "::1"].includes(host)
      || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new PhoneControlError("INVALID_TRIDENT_URL", "Trident bridge is only permitted on a loopback URL");
  }
  return parsed.toString().replace(/\/$/, "");
}

export class TridentBridgeClient {
  constructor({ baseUrl = process.env.PHONE_CONTROL_TRIDENT_URL || "http://127.0.0.1:18765",
    fetchImpl = globalThis.fetch, timeoutMs = 4000 } = {}) {
    this.baseUrl = validateLoopbackUrl(baseUrl);
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async request(path, { method = "GET", body, timeoutMs = this.timeoutMs } = {}) {
    if (typeof this.fetchImpl !== "function") throw new PhoneControlError("FETCH_UNAVAILABLE", "This Node.js runtime does not provide fetch()");
    let response;
    try {
      response = await this.fetchImpl(this.baseUrl + path, {
        method,
        headers: { accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
        cache: "no-store"
      });
    } catch (error) {
      throw new PhoneControlError("TRIDENT_BRIDGE_UNAVAILABLE",
        "Cannot reach Trident local bridge: " + error.message, { baseUrl: this.baseUrl, path });
    }
    const text = await response.text();
    let data;
    try { data = text ? JSON.parse(text) : {}; }
    catch { throw new PhoneControlError("TRIDENT_INVALID_RESPONSE", "Trident returned a non-JSON response", { status: response.status }); }
    if (!response.ok) {
      const code = data.error || (response.status === 401 ? "TRIDENT_UNAUTHORIZED"
        : response.status === 503 ? "TRIDENT_SERVICE_UNAVAILABLE" : "TRIDENT_HTTP_ERROR");
      throw new PhoneControlError(code, data.message || data.error || ("Trident returned HTTP " + response.status),
        { status: response.status, response: data });
    }
    return data;
  }

  async status() { return this.request("/status"); }
  async phoneMindStatus() { return this.request("/phonemind/status"); }
  async phoneMindStart(goal) { return this.request("/phonemind/learning/start", { method: "POST", body: { goal } }); }
  async phoneMindRecordTransition({ before, action, after = null, actionAccepted = false } = {}) {
    if (!before || typeof before !== "object" || Array.isArray(before)
        || !action || typeof action !== "object" || Array.isArray(action)) {
      throw new PhoneControlError("INVALID_LEARNING_TRANSITION", "A learning transition requires an object before-state and action");
    }
    if (typeof actionAccepted !== "boolean") {
      throw new PhoneControlError("INVALID_LEARNING_TRANSITION", "actionAccepted must be an actual boolean from Trident's action result");
    }

    // Bound large Trident trees adaptively while retaining the action's target
    // node in each state. The caller keeps its full source JSON for decisions.
    let body = null;
    for (const nodeLimit of [64, 48, 32, 24, 16, 8, 4, 2, 1]) {
      const candidate = {
        before: compactLearningTree(before, action.path, nodeLimit),
        action,
        after: compactLearningTree(after, action.path, nodeLimit),
        actionAccepted
      };
      if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= 60000) {
        body = candidate;
        break;
      }
    }
    if (!body) {
      throw new PhoneControlError("LEARNING_TRANSITION_TOO_LARGE", "The transition exceeds the local bridge limit even after compacting to one node per state");
    }
    return this.request("/phonemind/learning/transition", { method: "POST", body });
  }
  async phoneMindFeedback(outcome, note) { return this.request("/phonemind/learning/feedback", { method: "POST", body: { outcome, ...(note ? { note } : {}) } }); }
  async phoneMindReview() { return this.request("/phonemind/learning/review"); }
  async phoneMindCorrect(taskId, transitionIndex, correctedAction, reason) {
    return this.request("/phonemind/learning/correct", { method: "POST", body: {
      taskId, transitionIndex, correctedAction, ...(reason ? { reason } : {})
    } });
  }
  async phoneMindTrain() { return this.request("/phonemind/train", { method: "POST", body: {}, timeoutMs: Math.max(this.timeoutMs, 120000) }); }
  async phoneMindDecide(goal) { return this.request("/phonemind/decide", { method: "POST", body: { goal } }); }
  async phoneMindAutoTraining(enabled) {
    if (typeof enabled !== "boolean") {
      throw new PhoneControlError("INVALID_AUTO_TRAINING_STATE", "PhoneMind auto-training state must be an actual boolean");
    }
    return this.request("/phonemind/auto", { method: "POST", body: { enabled } });
  }
  async captureScreenshot() {
    if (typeof this.fetchImpl !== "function") {
      throw new PhoneControlError("FETCH_UNAVAILABLE", "Node.js fetch() is unavailable");
    }
    let response;
    try {
      response = await this.fetchImpl(this.baseUrl + "/accessibility/screenshot", {
        method: "GET",
        headers: { accept: "image/jpeg, application/json" },
        signal: AbortSignal.timeout(Math.min(this.timeoutMs, 5000)),
        cache: "no-store"
      });
    } catch (error) {
      throw new PhoneControlError("TRIDENT_SCREENSHOT_UNAVAILABLE",
        "Cannot capture a screenshot through Trident: " + error.message,
        { baseUrl: this.baseUrl, path: "/accessibility/screenshot" });
    }
    if (!response.ok) {
      const text = await response.text();
      let data = {};
      try { data = text ? JSON.parse(text) : {}; } catch { /* Keep the status code. */ }
      throw new PhoneControlError(data.error || "TRIDENT_SCREENSHOT_UNAVAILABLE",
        data.message || data.error || ("Trident screenshot request failed with HTTP " + response.status),
        { status: response.status, response: data });
    }
    const contentType = (response.headers?.get?.("content-type") || "").split(";")[0].trim().toLowerCase();
    if (contentType !== "image/jpeg") {
      throw new PhoneControlError("TRIDENT_INVALID_SCREENSHOT", "Trident did not return a JPEG screenshot", { contentType });
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length < 4 || bytes.length > 12 * 1024 * 1024
        || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
      bytes.fill(0);
      throw new PhoneControlError("TRIDENT_INVALID_SCREENSHOT", "Trident returned an invalid or oversized JPEG screenshot");
    }
    return {
      capturedAt: new Date().toISOString(),
      device: { serial: null, state: "device", model: "Android", product: null, device: null, details: "Trident native Accessibility screenshot" },
      screenshot: { buffer: bytes, mimeType: "image/jpeg", byteLength: bytes.length }
    };
  }

  async withScreenshot(callback) {
    if (typeof callback !== "function") throw new TypeError("withScreenshot requires a callback");
    const observation = await this.captureScreenshot();
    try { return await callback(observation); }
    finally {
      if (Buffer.isBuffer(observation.screenshot.buffer)) observation.screenshot.buffer.fill(0);
    }
  }

  async snapshot({ mode = "fast" } = {}) {
    if (mode !== "fast" && mode !== "full") {
      throw new PhoneControlError("INVALID_SNAPSHOT_MODE", "Snapshot mode must be fast or full");
    }
    const path = mode === "fast" ? "/accessibility/tree/fast" : "/accessibility/tree";
    const tree = await this.request(path);
    if (tree.ok !== true || !Array.isArray(tree.nodes)) {
      throw new PhoneControlError("TRIDENT_INVALID_TREE", "Trident Accessibility returned an invalid UI tree");
    }
    return tree;
  }

  validateAppApi(input = {}) {
    const action = typeof input.action === "string" ? input.action : "";
    const packageName = typeof input.packageName === "string" ? input.packageName : "";
    const appName = typeof input.appName === "string" ? input.appName.trim() : "";
    if (appName && (action || packageName || appName.length > 80)) {
      throw new PhoneControlError("INVALID_APP_API", "App name must be the only route selector and contain at most 80 characters");
    }
    if (action && (!APP_SETTINGS_INTENTS.has(action) || packageName || appName)) {
      throw new PhoneControlError("INVALID_APP_API", "Only registered Android Settings intents are supported");
    }
    if (packageName && (!/^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+$/.test(packageName) || action || appName)) {
      throw new PhoneControlError("INVALID_APP_API", "A valid launchable application package name is required");
    }
    if (!action && !packageName && !appName) throw new PhoneControlError("INVALID_APP_API", "Provide a registered Settings action, app package or app name");
    return action ? { action } : packageName ? { packageName } : { appName };
  }
  async resolveAppApi(input) { return this.request("/apps/resolve", { method: "POST", body: this.validateAppApi(input) }); }
  async launchAppApi(input) { return this.request("/apps/launch", { method: "POST", body: this.validateAppApi(input) }); }

  validateAction(input = {}) {
    const action = String(input.action || "").trim().toLowerCase();
    if (!NODE_ACTIONS.has(action) && !GLOBAL_ACTIONS.has(action) && !["tap", "hold", "swipe"].includes(action)) {
      throw new PhoneControlError("INVALID_ACTION", "Unsupported Trident action: " + (action || "(empty)"));
    }
    const payload = { action };
    if (NODE_ACTIONS.has(action)) {
      if (!Array.isArray(input.path) || input.path.length > 32
          || !input.path.every(index => Number.isInteger(index) && index >= 0 && index <= 100)) {
        throw new PhoneControlError("INVALID_ACTION", "Node actions require a fresh UI path containing 0–32 non-negative child indexes");
      }
      payload.path = input.path;
    }
    if (action === "set_text") {
      if (typeof input.text !== "string" || input.text.length > 10000) {
        throw new PhoneControlError("INVALID_ACTION", "set_text requires text of at most 10,000 characters");
      }
      payload.text = input.text;
    }
    if (input.recordLearning !== undefined) {
      if (typeof input.recordLearning !== "boolean") {
        throw new PhoneControlError("INVALID_ACTION", "recordLearning must be a boolean");
      }
      payload.recordLearning = input.recordLearning;
    }
    if (action === "tap" || action === "hold") {
      payload.x = finiteNumber(input.x, "x"); payload.y = finiteNumber(input.y, "y");
    }
    if (action === "swipe") {
      payload.x1 = finiteNumber(input.x1, "x1"); payload.y1 = finiteNumber(input.y1, "y1");
      payload.x2 = finiteNumber(input.x2, "x2"); payload.y2 = finiteNumber(input.y2, "y2");
    }
    // Retain the source node path for PhoneMind's before/action/after label matching.
    if (["tap", "hold", "swipe"].includes(action) && input.path !== undefined) {
      if (!Array.isArray(input.path) || input.path.length > 32
          || !input.path.every(index => Number.isInteger(index) && index >= 0 && index <= 100)) {
        throw new PhoneControlError("INVALID_ACTION", "Gesture path must contain 0–32 non-negative child indexes");
      }
      payload.path = input.path;
    }
    if (["tap", "hold", "swipe"].includes(action)) {
      const durationMs = input.durationMs === undefined ? (action === "hold" ? 1000 : 250) : input.durationMs;
      if (!Number.isInteger(durationMs) || durationMs < 80 || durationMs > 10000) {
        throw new PhoneControlError("INVALID_ACTION", "durationMs must be an integer from 80 to 10000");
      }
      payload.durationMs = durationMs;
    }
    return payload;
  }

  async performAction(input) {
    const payload = this.validateAction(input);
    const timeoutMs = Math.max(this.timeoutMs, (payload.durationMs || 0) + 3000);
    const result = await this.request("/accessibility/action", { method: "POST", body: payload, timeoutMs });
    if (result.ok !== true) throw new PhoneControlError("TRIDENT_ACTION_REJECTED",
      result.message || "Android did not accept the accessibility action", result);
    return result;
  }
}

export { NODE_ACTIONS, GLOBAL_ACTIONS, APP_SETTINGS_INTENTS };
