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
    fetchImpl = globalThis.fetch, timeoutMs = 4000,
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
    this.baseUrl = validateLoopbackUrl(baseUrl);
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.sleep = sleep;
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
      const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
      throw new PhoneControlError(timedOut ? "TRIDENT_TIMEOUT" : "TRIDENT_BRIDGE_UNAVAILABLE",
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
  async notifications() { return this.request("/notifications"); }
  async captureScreenshot({ retryIntervalError = true } = {}) {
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
      // Android requires at least 333 ms between Accessibility takeScreenshot calls.
      // A fast caller can hit framework error code 3 even when the UI is otherwise ready.
      // Retry once after a short gap; the normal successful capture path has no added delay.
      if (retryIntervalError && data.error === "IllegalStateException"
          && /screenshot failed \(code 3\)/i.test(String(data.message || ""))) {
        await this.sleep(360);
        return this.captureScreenshot({ retryIntervalError: false });
      }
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

  async observe({ mode = "fast" } = {}) {
    if (mode !== "fast" && mode !== "full") {
      throw new PhoneControlError("INVALID_SNAPSHOT_MODE", "Snapshot mode must be fast or full");
    }
    let response;
    try {
      response = await this.request("/accessibility/observation?mode=" + mode, {
        timeoutMs: Math.max(this.timeoutMs, 7000)
      });
    } catch (error) {
      if (error?.details?.status === 404 || error?.code === "NOT_FOUND") {
        throw new PhoneControlError("TRIDENT_OBSERVATION_UNSUPPORTED",
          "This Trident version does not support paired observations", { status: 404 });
      }
      throw error;
    }
    if (response?.ok !== true || typeof response.consistent !== "boolean"
        || !response.tree || !Array.isArray(response.tree.nodes)
        || typeof response.screenshotBase64 !== "string") {
      throw new PhoneControlError("TRIDENT_INVALID_OBSERVATION",
        "Trident did not return a valid paired screen observation");
    }
    const encoded = response.screenshotBase64;
    if (!encoded || encoded.length > 16 * 1024 * 1024
        || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
      throw new PhoneControlError("TRIDENT_INVALID_SCREENSHOT",
        "Trident returned an invalid paired screenshot");
    }
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.length < 4 || bytes.length > 12 * 1024 * 1024
        || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
      bytes.fill(0);
      throw new PhoneControlError("TRIDENT_INVALID_SCREENSHOT",
        "Trident returned an invalid or oversized paired JPEG screenshot");
    }
    return {
      consistent: response.consistent === true,
      eventEpoch: String(response.eventEpoch || response.tree.eventEpoch || ""),
      sequence: Number(response.sequence ?? response.tree.lastEventSequence) || 0,
      tree: response.tree,
      capturedAt: response.tree.capturedAt || new Date().toISOString(),
      device: { serial: null, state: "device", model: "Android", product: null,
        device: null, details: "Trident paired Accessibility observation" },
      screenshot: { buffer: bytes, mimeType: "image/jpeg", byteLength: bytes.length }
    };
  }

  async accessibilityEvents({ after = 0, waitMs = 0, limit = 24, eventEpoch } = {}) {
    const safeAfter = Math.max(0, Math.floor(Number(after) || 0));
    const safeWait = Math.max(0, Math.min(2200, Math.floor(Number(waitMs) || 0)));
    const safeLimit = Math.max(1, Math.min(32, Math.floor(Number(limit) || 24)));
    const epoch = typeof eventEpoch === "string" && eventEpoch ? "&eventEpoch=" + encodeURIComponent(eventEpoch) : "";
    const result = await this.request("/accessibility/events?after=" + safeAfter
      + "&waitMs=" + safeWait + "&limit=" + safeLimit + epoch,
      { timeoutMs: Math.max(this.timeoutMs, safeWait + 700) });
    if (result.ok !== true || !Array.isArray(result.events)) {
      throw new PhoneControlError("TRIDENT_INVALID_EVENTS", "Trident Accessibility returned an invalid event response");
    }
    return result;
  }

  async setGoalWakeLock(enabled) {
    const result = await this.request("/goal/wake-lock?enabled=" + (enabled ? "true" : "false"));
    if (result.ok !== true || result.enabled !== Boolean(enabled) || result.held !== Boolean(enabled)) {
      throw new PhoneControlError("TRIDENT_WAKE_LOCK_FAILED", "Trident did not confirm the requested goal wake-lock state");
    }
    return result;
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
    const original = input && typeof input === "object" && !Array.isArray(input) ? input : {};
    const requested = String(original.action || original.type || original.name || "").trim().toLowerCase().replace(/[\s-]+/g, "_").slice(0, 80);
    const aliases = {
      press_back: "back", go_back: "back", navigate_back: "back",
      press_home: "home", go_home: "home", open_recents: "recents",
      open_notifications: "notifications", open_quick_settings: "quick_settings",
      long_press: "long_click", longclick: "long_click", tap_at: "tap",
      type_text: "set_text", enter_text: "set_text", input_text: "set_text",
      swipe_up: "swipe", scroll_up: "swipe", swipe_down: "swipe", scroll_down: "swipe",
      swipe_left: "swipe", scroll_left: "swipe", swipe_right: "swipe", scroll_right: "swipe"
    };
    const action = aliases[requested] || requested;
    const payload = { action };
    const finite = value => {
      if (value === undefined || value === null || value === "") return undefined;
      const number = Number(value);
      return Number.isFinite(number) ? number : undefined;
    };
    const first = (...values) => values.find(value => value !== undefined && value !== null && value !== "");
    const nested = (parent, key) => parent && typeof parent === "object" ? parent[key] : undefined;

    if (NODE_ACTIONS.has(action)) {
      if (original.path !== undefined) payload.path = Array.isArray(original.path)
        ? original.path.slice(0, 33) : original.path;
      if (original.expect && typeof original.expect === "object") payload.expect = original.expect;
    }
    if (action === "set_text") {
      const text = first(original.text, original.value, "");
      payload.text = (typeof text === "string" ? text : String(text)).slice(0, 20000);
    }
    if (action === "tap" || action === "hold") {
      if (typeof original.coordinateSpace === "string" && original.coordinateSpace.trim()) {
        payload.coordinateSpace = original.coordinateSpace.trim().slice(0, 40);
      }
      if (original.normalized === true) payload.normalized = true;
      const point = original.point || original.coordinates || {};
      const x = finite(first(original.x, original.tapX, original.centerX, nested(point, "x")));
      const y = finite(first(original.y, original.tapY, original.centerY, nested(point, "y")));
      if (x !== undefined) payload.x = x;
      if (y !== undefined) payload.y = y;
    }
    if (action === "swipe") {
      if (typeof original.coordinateSpace === "string" && original.coordinateSpace.trim()) {
        payload.coordinateSpace = original.coordinateSpace.trim().slice(0, 40);
      }
      if (original.normalized === true) payload.normalized = true;
      const start = original.start || original.from || (Array.isArray(original.points) ? original.points[0] : null);
      const end = original.end || original.to || (Array.isArray(original.points) ? original.points[1] : null);
      const x1 = finite(first(original.x1, original.startX, original.fromX, nested(start, "x"), Array.isArray(start) ? start[0] : undefined));
      const y1 = finite(first(original.y1, original.startY, original.fromY, nested(start, "y"), Array.isArray(start) ? start[1] : undefined));
      const x2 = finite(first(original.x2, original.endX, original.toX, nested(end, "x"), Array.isArray(end) ? end[0] : undefined));
      const y2 = finite(first(original.y2, original.endY, original.toY, nested(end, "y"), Array.isArray(end) ? end[1] : undefined));
      if (x1 !== undefined) payload.x1 = x1;
      if (y1 !== undefined) payload.y1 = y1;
      if (x2 !== undefined) payload.x2 = x2;
      if (y2 !== undefined) payload.y2 = y2;
      const direction = original.direction || (/(?:swipe|scroll)_(up|down|left|right)$/.exec(requested)?.[1]);
      if (direction) payload.direction = String(direction).slice(0, 20).toLowerCase();
    }
    if (["tap", "hold", "swipe"].includes(action) && original.path !== undefined) {
      payload.path = Array.isArray(original.path) ? original.path.slice(0, 33) : original.path;
    }
    if (["tap", "hold", "swipe"].includes(action)) {
      const duration = finite(original.durationMs);
      payload.durationMs = duration === undefined
        ? (action === "hold" ? 1000 : 250)
        : Math.max(80, Math.min(10000, Math.round(duration)));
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

// An action may move to ADB only if it certainly never reached Trident. Node paths are
// only valid on the tree that produced them, so they never cross over.
export function canFallbackAction(error, action, snapshotSource) {
  if (!["TRIDENT_BRIDGE_UNAVAILABLE", "TRIDENT_SERVICE_UNAVAILABLE", "ACCESSIBILITY_NOT_ENABLED",
    "TRIDENT_AUTH_UNAVAILABLE"].includes(error?.code)) return false;
  return !NODE_ACTIONS.has(action) || snapshotSource === "uiautomator-fallback";
}

export function nodeIdentity(node) {
  if (!node) return undefined;
  return { className: node.className || "", resourceId: node.resourceId || "",
    text: node.text || "", contentDescription: node.contentDescription || "" };
}

export { NODE_ACTIONS, GLOBAL_ACTIONS, APP_SETTINGS_INTENTS };
