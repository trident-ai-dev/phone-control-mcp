import readline from "node:readline";
import { createRequire } from "node:module";
import { AdbClient, PhoneControlError } from "../adb/adb-client.mjs";
import { TridentBridgeClient, canFallbackAction } from "../adb/trident-bridge.mjs";
import { randomUUID } from "node:crypto";
import { VisionClient } from "../vision/vision-client.mjs";
import { screenFingerprint } from "../runtime/snapshot-fingerprint.mjs";
import { GoalApiClient } from "../runtime/goal-api-client.mjs";
import { withUiActionLock } from "../runtime/ui-action-lock.mjs";

const PACKAGE_VERSION = createRequire(import.meta.url)("../../package.json").version;
const adb = new AdbClient();
const trident = new TridentBridgeClient();
const visionClient = new VisionClient();
let uiActionQueue = Promise.resolve();
function serializeUiAction(operation) {
  const result = uiActionQueue.then(operation, operation);
  uiActionQueue = result.then(() => undefined, () => undefined);
  return result;
}
const FALLBACK_CODES = new Set([
  "TRIDENT_BRIDGE_UNAVAILABLE",
  "TRIDENT_AUTH_UNAVAILABLE",
  "TRIDENT_SERVICE_UNAVAILABLE",
  "ACCESSIBILITY_NOT_ENABLED",
  "TRIDENT_INVALID_TREE",
  "TRIDENT_TIMEOUT",
  "IllegalStateException"
]);
const snapshots = new Map();
function remember(snapshot) {
  const snapshotId = randomUUID().slice(0, 8);
  const stored = snapshot.nodes ? snapshot : { ...snapshot, nodes: snapshot.elements };
  // Do not keep the base64 screenshot in the snapshot ring; it is returned once to the caller.
  delete stored[IMAGE];
  snapshots.set(snapshotId, stored);
  if (snapshots.size > 4) snapshots.delete(snapshots.keys().next().value);
  return { snapshotId, ...snapshot };
}

const IMAGE = Symbol("image");
const SUPPORTED_PROTOCOL_VERSION = "2024-11-05";

const tools = [
  {
    name: "phone_health",
    description: "Read-only health of the ADB transport, Trident services, Wireless Debugging, Accessibility and configured OpenAI ChatGPT connection.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: "phone_notifications",
    description: "Read currently active Android notifications through Trident. Requires Notification listener access to be enabled in Android Settings; it does not return notification history.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "phone_vision_status",
    description: "Check the Codex OAuth screenshot provider, selected model, Codex backend and connection status. Credential values are never returned.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "phone_chatgpt_connect",
    description: "Connect Phone Control MCP using the Codex ChatGPT-account OAuth flow. This is a lightweight native Node.js provider and does not install Codex CLI. Opens Chrome and waits for the loopback callback; then check phone_chatgpt_status.",
    inputSchema: {
      type: "object",
      properties: {
        reconsent: { type: "boolean", description: "Set true only when explicitly restarting a previously declined Codex sign-in." }
      },
      additionalProperties: false
    }
  },
  {
    name: "phone_chatgpt_status",
    description: "Check the Codex OAuth connection, granted Codex scopes, signed-in account label and current selected model. Never returns tokens.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "phone_chatgpt_models",
    description: "Discover the visible models currently available to the signed-in Codex account. Returns model IDs and display names from the Codex model catalogue.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "phone_visual_understanding",
    description: "Capture a fresh Android screenshot through Trident's native Accessibility screenshot API and send it to the selected OpenAI Codex vision model. This is observation only: it never chooses or executes phone actions. Uses an in-memory image and returns provider/model/first-token/total timing. The server does not silently switch providers or models.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", maxLength: 2000, description: "Optional question or focus for the screen analysis." },
        detail: { type: "string", enum: ["fast", "detailed"], description: "Fast uses Codex JSON-constrained output and low reasoning for a compact screen summary plus up to two controls; detailed returns up to three controls and more labels." },
        serial: { type: "string", description: "Optional ADB serial used only if Trident Accessibility capture is unavailable." }
      },
      additionalProperties: false
    }
  },
  {
    name: "phone_snapshot",
    description: "Capture an in-memory screenshot and obtain a fast Trident Accessibility tree. Tree and screenshot are requested concurrently. ADB/UIAutomator is used only if native Accessibility capture is unavailable; the screenshot is returned to the caller as an image (set includeImage false to skip it), never saved, and zeroed after the call.",
    inputSchema: {
      type: "object",
      properties: {
        includeImage: { type: "boolean", description: "Return the screenshot to the caller. Default true." },
        serial: { type: "string", description: "Optional ADB serial used only for the UIAutomator/ADB fallback when Trident Accessibility is unavailable. If Trident supplies the tree, its paired device provides both tree and screenshot." }
      },
      additionalProperties: false
    }
  },
  {
    name: "phone_accessibility_status",
    description: "Read the Trident AccessibilityService and Wireless Debugging status.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: "phone_accessibility_snapshot",
    description: "Read the fast current screen snapshot, prioritising visible labelled and interactive controls while preserving original Accessibility paths. Uses Trident Accessibility by default and ADB/UIAutomator only as a fallback when that service is unavailable. Call again after every UI action.",
    inputSchema: {
      type: "object",
      properties: { serial: { type: "string", description: "Optional ADB serial used only for fallback capture." } },
      additionalProperties: false
    }
  },
  {
    name: "phone_ui_action",
    description: "Perform one Android UI action through Trident and return Android's actual result. snapshotId is optional context for telemetry; PCM still attempts a formed action if the snapshot is stale or unavailable. For tap/hold/swipe, x/y fields are physical display pixels unless coordinateSpace is normalized_1000 (values 0..1000) or normalized (values 0..1). Supports text entry, scrolling and Android global actions.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string"
        },
        snapshotId: { type: "string", description: "Optional snapshot context for telemetry; stale or unknown IDs do not block the action." },
        serial: { type: "string", description: "Optional ADB serial used only when Trident Accessibility is unavailable and multiple devices are connected." },
        path: { type: "array", items: {} },
        text: {}, coordinateSpace: { type: "string", enum: ["pixels", "normalized", "normalized_1000"] },
        normalized: { type: "boolean" }, x: {}, y: {}, x1: {}, y1: {}, x2: {}, y2: {}, durationMs: {},
        direction: { type: "string" }, start: {}, end: {}, from: {}, to: {}, points: {},
        point: {}, coordinates: {}, tapX: {}, tapY: {}, startX: {}, startY: {}, endX: {}, endY: {},
      },
      required: ["action"],
      additionalProperties: true
    }
  },
  {
    name: "phone_ui_action_and_observe",
    description: "Attempt one caller-selected action and return Android's result plus a fresh paired screen observation in the same MCP call. snapshotId and beforeSnapshot are telemetry context only; PCM does not block on stale fingerprints. For tap/hold/swipe, x/y fields are physical display pixels unless coordinateSpace is normalized_1000 (values 0..1000) or normalized (values 0..1). Trident Accessibility is the primary path; ADB/UIAutomator is used only when native Accessibility is unavailable. Set visualTask only when a cloud visual inspection is genuinely needed.",
    inputSchema: {
      type: "object",
      properties: {
        snapshotId: { type: "string", description: "Optional snapshot context for telemetry." },
        beforeSnapshot: { type: "object", additionalProperties: true },
        action: { type: "string" },
        path: { type: "array", items: {} },
        text: {}, coordinateSpace: { type: "string", enum: ["pixels", "normalized", "normalized_1000"] },
        normalized: { type: "boolean" }, x: {}, y: {}, x1: {}, y1: {}, x2: {}, y2: {}, durationMs: {},
        direction: { type: "string" }, start: {}, end: {}, from: {}, to: {}, points: {},
        point: {}, coordinates: {}, tapX: {}, tapY: {}, startX: {}, startY: {}, endX: {}, endY: {},
        visualTask: { type: "string", maxLength: 2000 },
        detail: { type: "string", enum: ["fast", "detailed"] },
        serial: { type: "string", description: "Optional ADB serial used only for fallback." }
      },
      required: ["action"],
      additionalProperties: true
    }
  },

  {
    name: "phone_goal_execute",
    description: "Give Phone Control MCP one continuous natural-language phone goal. By default there is no automatic time or decision limit. PCM preserves the task graph, durable memory, verified work and pending action across screens and daemon restarts. GPT-6-Luna plans and independently audits completion. Use phone_goal_status to inspect progress and phone_goal_cancel to stop the goal.",
    inputSchema: {
      type: "object",
      properties: {
        goal: { type: "string", minLength: 1, maxLength: 5000 },
        maxSteps: { type: "integer", minimum: 0, maximum: 1000000, description: "Optional decision-cycle limit; 0 means unlimited (default)." },
        maxDurationMs: { type: "integer", minimum: 0, maximum: 2592000000, description: "Optional wall-clock limit in milliseconds; 0 means unlimited (default)." }
      },
      required: ["goal"],
      additionalProperties: false
    }
  },
  {
    name: "phone_goal_start",
    description: "Start an autonomous phone goal and return its task ID immediately. Use phone_goal_status to monitor progress and phone_goal_cancel to stop it.",
    inputSchema: {
      type: "object",
      properties: {
        goal: { type: "string", minLength: 1, maxLength: 5000 },
        maxSteps: { type: "integer", minimum: 0, maximum: 1000000 },
        maxDurationMs: { type: "integer", minimum: 0, maximum: 2592000000 }
      },
      required: ["goal"],
      additionalProperties: false
    }
  },
  {
    name: "phone_goal_status",
    description: "Read the current phase, progress events or final summary for an autonomous phone goal.",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string", minLength: 36, maxLength: 36 } },
      required: ["taskId"],
      additionalProperties: false
    }
  },
  {
    name: "phone_goal_cancel",
    description: "Cancel an active autonomous phone goal.",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string", minLength: 36, maxLength: 36 } },
      required: ["taskId"],
      additionalProperties: false
    }
  },


];

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function success(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function failure(id, code, message, data) {
  send({ jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } });
}

async function combinedVisionStatus() {
  return visionClient.status();
}

async function phoneHealth() {
  const [adbHealth, tridentStatus, visionStatus, goalService] = await Promise.all([
    adb.health().catch(error => ({
      ok: false,
      code: error.code || "ADB_HEALTH_FAILED",
      message: error.message,
      adbPath: adb.adbPath,
      devices: []
    })),
    trident.status().catch(error => ({
      ok: false,
      available: false,
      error: error.code || "TRIDENT_BRIDGE_UNAVAILABLE",
      message: error.message
    })),
    combinedVisionStatus().catch(error => ({ configured: false, error: error.code || "VISION_CONFIG_ERROR" })),
    goalApiClient.request("GET", "/v1/goals/active").catch(error => ({
      ok: false, error: error.code || "GOAL_SERVICE_UNAVAILABLE", message: String(error.message || error)
    })),
  ]);
  const primaryControlReady = tridentStatus?.serviceRunning === true
    && tridentStatus?.localBridgeListening === true
    && tridentStatus?.accessibilityConnected === true;
  const adbFallbackReady = adbHealth.ok === true;
  const goalAgentReady = goalService?.ok === true;
  return {
    // Keep phone transport health separate from autonomous-agent health.
    // The MCP health call remains useful even if the background goal daemon is stopped.
    ok: primaryControlReady || adbFallbackReady,
    version: PACKAGE_VERSION,
    primaryControlReady, adbFallbackReady, goalAgentReady,
    autonomousGoal: {
      enabled: goalAgentReady,
      active: goalService?.task || null,
      unlimitedByDefault: true,
      defaultDurationLimitMs: 0,
      defaultDecisionLimit: 0,
      persistentTaskMemory: true,
      persistentTaskJournal: true,
      restartRecovery: true,
      screenshotPersistence: "disabled"
    },
    screenshots: { persistence: "disabled", storage: "RAM only", maximumCaptureEdge: 1024 },
    adb: adbHealth, trident: tridentStatus, vision: visionStatus
  };
}

function isFallbackError(error) {
  return FALLBACK_CODES.has(error?.code);
}

async function withPhoneObservation(callback, { serial } = {}) {
  try {
    const paired = await trident.observe({ mode: "fast" });
    try {
      return await callback({
        tree: paired.tree,
        device: paired.device,
        capturedAt: paired.capturedAt,
        screenshot: paired.screenshot,
        eventEpoch: paired.eventEpoch,
        sequence: paired.sequence,
        consistent: paired.consistent,
        hierarchySource: "trident-accessibility"
      });
    } finally {
      paired.screenshot.buffer.fill(0);
    }
  } catch (error) {
    if (error?.code !== "TRIDENT_OBSERVATION_UNSUPPORTED" && !isFallbackError(error)) throw error;
  }

  // Compatibility path for older Trident versions without paired observations.
  const [treeResult, screenshotResult] = await Promise.allSettled([
    trident.snapshot({ mode: "fast" }),
    trident.captureScreenshot()
  ]);

  if (treeResult.status === "fulfilled") {
    const tree = treeResult.value;
    if (screenshotResult.status === "fulfilled") {
      const captured = screenshotResult.value;
      try {
        return await callback({
          tree,
          device: captured.device,
          capturedAt: tree.capturedAt ? new Date(tree.capturedAt).toISOString() : captured.capturedAt,
          screenshot: captured.screenshot,
          eventEpoch: tree.eventEpoch || "",
          sequence: Number(tree.lastEventSequence) || 0,
          consistent: null,
          hierarchySource: "trident-accessibility"
        });
      } finally {
        captured.screenshot.buffer.fill(0);
      }
    }

    return adb.withScreenshot(observation => callback({
      tree,
      device: observation.device,
      capturedAt: tree.capturedAt ? new Date(tree.capturedAt).toISOString() : observation.capturedAt,
      screenshot: observation.screenshot,
      eventEpoch: tree.eventEpoch || "",
      sequence: Number(tree.lastEventSequence) || 0,
      consistent: null,
      hierarchySource: "trident-accessibility+adb-screenshot-backup"
    }), { serial });
  }

  const treeError = treeResult.reason;
  if (screenshotResult.status === "fulfilled") {
    const orphanedBuffer = screenshotResult.value?.screenshot?.buffer;
    if (Buffer.isBuffer(orphanedBuffer)) orphanedBuffer.fill(0);
  }
  if (!isFallbackError(treeError)) throw treeError;

  return adb.withObservation(observation => {
    const root = observation.elements.find(node => Array.isArray(node.path) && node.path.length === 0);
    const bounds = root?.bounds;
    const tree = {
      ok: true,
      packageName: root?.packageName || null,
      capturedAt: observation.capturedAt,
      nodeCount: observation.elements.length,
      nodes: observation.elements,
      displayBounds: bounds ? {
        left: bounds.left, top: bounds.top, right: bounds.right, bottom: bounds.bottom
      } : null
    };
    return callback({
      tree,
      device: observation.device,
      capturedAt: observation.capturedAt,
      screenshot: observation.screenshot,
      eventEpoch: "",
      sequence: 0,
      consistent: null,
      hierarchySource: "uiautomator-fallback"
    });
  }, { serial });
}

async function getControlSnapshot({ serial } = {}) {
  try {
    return { ...(await trident.snapshot({ mode: "fast" })), hierarchySource: "trident-accessibility" };
  } catch (error) {
    if (!isFallbackError(error)) throw error;
    return { ...(await adb.snapshotUiHierarchy({ serial })), hierarchySource: "uiautomator-fallback" };
  }
}

function actionRewriteFeedback(error, action) {
  const details = error?.details && typeof error.details === "object" ? error.details : {};
  return {
    ok: false,
    accepted: true,
    performed: false,
    needsModelRewrite: true,
    status: "needs_model_rewrite",
    action: String(action || details.action || "unknown").slice(0, 80),
    error: String(details.error || error?.code || "ACTION_NOT_PERFORMED").slice(0, 100),
    message: String(details.message || error?.message || "Android did not confirm that the action was performed").slice(0, 500),
    feedback: "The action proposal was accepted but not performed. Inspect the latest screen and revise the action; do not assume it succeeded or blindly repeat it."
  };
}

function actionSnapshotContext(snapshotId, snapshot) {
  const context = {};
  if (typeof snapshotId === "string" && snapshotId) context.snapshotId = snapshotId;
  if (snapshot?.windowId !== undefined && snapshot.windowId !== null) context.windowId = snapshot.windowId;
  const eventEpoch = snapshot?.eventEpoch || snapshot?.tree?.eventEpoch || "";
  if (typeof eventEpoch === "string" && eventEpoch) context.eventEpoch = eventEpoch;
  const sequence = snapshot?.lastEventSequence ?? snapshot?.eventSequence ?? snapshot?.sequence;
  if (Number.isFinite(Number(sequence))) context.eventSequence = Number(sequence);
  if (typeof snapshot?.consistent === "boolean") context.consistent = snapshot.consistent;
  return context;
}

async function performPhoneAction(args = {}, snapshot = null) {
  const { snapshotId, expect: ignoredExpect, ...requested } = args;
  const actionName = requested.action || requested.type || requested.name || "unknown";
  const context = actionSnapshotContext(snapshotId, snapshot);
  const report = result => Object.keys(context).length ? { ...result, snapshotContext: context } : result;
  let normalized;
  try { normalized = trident.validateAction(requested); }
  catch (error) { return report(actionRewriteFeedback(error, actionName)); }
  const canonicalName = normalized.action || actionName;
  try {
    return report(await trident.performAction(normalized));
  } catch (error) {
    if (canFallbackAction(error, canonicalName, snapshot?.hierarchySource)) {
      try {
        const current = await adb.snapshotUiHierarchy({ serial: requested.serial });
        return report(await adb.performUiAutomatorAction(current.serial, normalized, current));
      } catch (fallbackError) {
        return report(actionRewriteFeedback(fallbackError, canonicalName));
      }
    }
    return report(actionRewriteFeedback(error, canonicalName));
  }
}

async function phoneSnapshot(args = {}) {
  const wantImage = args.includeImage !== false;
  if (!wantImage) {
    const tree = await getControlSnapshot({ serial: args.serial });
    const nodes = Array.isArray(tree.nodes) ? tree.nodes : Array.isArray(tree.elements) ? tree.elements : [];
    return remember({
      ...tree,
      nodes,
      elements: nodes,
      eventEpoch: tree.eventEpoch || "",
      consistent: null,
      lastEventSequence: Number(tree.lastEventSequence ?? tree.sequence) || 0,
      screenshot: { captured: false, persistedToDisk: false, returnedToCaller: false, bufferErasedAfterCall: true },
      hierarchyNodeCount: tree.nodeCount ?? nodes.length,
      lastAccessibilityEvent: tree.lastEvent || null
    });
  }
  return withPhoneObservation(async observation => remember({
    [IMAGE]: { type: "image", data: observation.screenshot.buffer.toString("base64"),
      mimeType: observation.screenshot.mimeType },
    elements: observation.tree.nodes,
    windowId: observation.tree.windowId ?? null,
    keyboard: observation.tree.keyboard || null,
    device: observation.device,
    capturedAt: observation.capturedAt,
    packageName: observation.tree.packageName || null,
    displayBounds: observation.tree.displayBounds || null,
    hierarchySource: observation.hierarchySource,
    eventEpoch: observation.eventEpoch || observation.tree.eventEpoch || "",
    consistent: observation.consistent,
    lastEventSequence: Number(observation.sequence ?? observation.tree.lastEventSequence ?? observation.tree.sequence) || 0,
    screenshot: {
      captured: true,
      mimeType: observation.screenshot.mimeType,
      byteLength: observation.screenshot.byteLength,
      persistedToDisk: false,
      returnedToCaller: true,
      bufferErasedAfterCall: true
    },
    hierarchyNodeCount: observation.tree.nodeCount ?? observation.tree.nodes.length,
    lastAccessibilityEvent: observation.tree.lastEvent || null
  }), { serial: args.serial });
}

async function analyzeScreenshot(observation, { nodes, packageName, hierarchySource, task, detail = "fast" }) {
  // Visual tasks send the real screenshot only to the selected vision provider.
  const vision = await visionClient.analyzeImage({
    image: observation.screenshot.buffer,
    mimeType: observation.screenshot.mimeType,
    task,
    detail,
    context: { packageName, nodeCount: nodes.length, hierarchySource,
      displayBounds: observation.tree?.displayBounds || null }
  });
  return {
    visionMode: "image",
    screenshotSentToProvider: true,
    vision,
    providerFallback: null
  };
}

async function phoneVisualUnderstanding(args = {}) {
  return withPhoneObservation(async observation => {
    const analysis = await analyzeScreenshot(observation, {
      nodes: observation.tree.nodes,
      packageName: observation.tree.packageName || null,
      hierarchySource: observation.hierarchySource,
      task: args.task,
      detail: args.detail || "fast"
    });
    return {
      device: observation.device,
      capturedAt: observation.capturedAt,
      packageName: observation.tree.packageName || null,
      hierarchySource: observation.hierarchySource,
      hierarchyNodeCount: observation.tree.nodeCount ?? observation.tree.nodes.length,
      screenshot: {
        captured: true,
        mimeType: observation.screenshot.mimeType,
        byteLength: observation.screenshot.byteLength,
        sentToProvider: analysis.screenshotSentToProvider,
        persistedToDisk: false,
        returnedToCaller: false,
        bufferErasedAfterCall: true
      },
      visionMode: analysis.visionMode,
      providerFallback: analysis.providerFallback,
      vision: analysis.vision
    };
  }, { serial: args.serial });
}

async function phoneUiActionAndObserve(args = {}, suppliedSnapshot = null) {
  const beforeSnapshot = suppliedSnapshot
    || (args.snapshotId ? snapshots.get(args.snapshotId) : null)
    || args.beforeSnapshot || null;
  const { snapshotId, beforeSnapshot: ignoredSnapshot, visualTask: ignoredVisualTask,
    detail: ignoredDetail, ...action } = args;
  action.action = action.action || action.type || action.name || "";
  const actionResult = await performPhoneAction(action, beforeSnapshot);

  if (typeof args.visualTask === "string" && args.visualTask.trim()) {
    try {
      return await withPhoneObservation(async observation => {
      const analysis = await analyzeScreenshot(observation, {
        nodes: observation.tree.nodes,
        packageName: observation.tree.packageName || null,
        hierarchySource: observation.hierarchySource,
        task: args.visualTask,
        detail: args.detail || "fast"
      });
      return {
        action: actionResult,
        observation: {
          packageName: observation.tree.packageName || null,
          hierarchySource: observation.hierarchySource,
          nodeCount: observation.tree.nodeCount ?? observation.tree.nodes.length,
          nodes: observation.tree.nodes,
          capturedAt: observation.capturedAt
        },
        screenshot: { sentToProvider: true, persistedToDisk: false,
          returnedToCaller: false, bufferErasedAfterCall: true,
          byteLength: observation.screenshot.byteLength },
        vision: analysis.vision
      };
      }, { serial: args.serial });
    } catch (error) {
      return { action: actionResult, observation: {
        ok: false,
        needsRefresh: true,
        error: String(error?.code || "OBSERVATION_FAILED"),
        message: String(error?.message || "The action proposal was handled, but the follow-up observation failed")
      }};
    }
  }
  let after;
  try {
    after = await withPhoneObservation(observation => remember({
      ...observation.tree,
      hierarchySource: observation.hierarchySource,
      eventEpoch: observation.eventEpoch || observation.tree.eventEpoch || "",
      consistent: observation.consistent,
      lastEventSequence: Number(observation.sequence ?? observation.tree.lastEventSequence) || 0
    }), { serial: args.serial });
  } catch (error) {
    return { action: actionResult, observation: {
      ok: false,
      needsRefresh: true,
      error: String(error?.code || "OBSERVATION_FAILED"),
      message: String(error?.message || "The action proposal was handled, but the follow-up observation failed")
    }};
  }
  return { action: actionResult, observation: {
    snapshotId: after.snapshotId,
    packageName: after.packageName || null,
    hierarchySource: after.hierarchySource || "trident-accessibility",
    consistent: typeof after.consistent === "boolean" ? after.consistent : null,
    eventEpoch: after.eventEpoch || "",
    lastEventSequence: Number(after.lastEventSequence) || 0,
    nodeCount: after.nodeCount ?? after.nodes.length,
    nodes: after.nodes,
    capturedAt: after.capturedAt
  }};
}


const goalApiClient = new GoalApiClient();

async function callTool(name, args = {}) {
  if (name === "phone_health") return phoneHealth();
  if (name === "phone_notifications") return trident.notifications();
  if (name === "phone_vision_status") return combinedVisionStatus();
  if (name === "phone_chatgpt_connect") return visionClient.connectChatGPT({ reconsent: args.reconsent === true });
  if (name === "phone_chatgpt_status") {
    const status = await visionClient.chatGPTStatus();
    if (status.connected) void visionClient.warmUp().catch(error => {
      process.stderr.write("[PCM] Codex model warm-up deferred: " + String(error.message || error).slice(0, 160) + "\n");
    });
    return status;
  }
  if (name === "phone_chatgpt_models") return visionClient.chatGPTModels();
  if (name === "phone_visual_understanding") return phoneVisualUnderstanding(args);
  if (name === "phone_snapshot") return serializeUiAction(() => phoneSnapshot(args));
  if (name === "phone_accessibility_status") return trident.status();
  if (name === "phone_accessibility_snapshot") {
    // Share the UI queue so a snapshot never runs in the middle of an action.
    return serializeUiAction(async () => remember(await getControlSnapshot({ serial: args.serial })));
  }
  if (name === "phone_ui_action") {
    const snapshot = args.snapshotId ? snapshots.get(args.snapshotId) : null;
    return serializeUiAction(() => withUiActionLock(() => performPhoneAction(args, snapshot)));
  }
  if (name === "phone_ui_action_and_observe") {
    const snapshot = args.snapshotId ? snapshots.get(args.snapshotId) : args.beforeSnapshot || null;
    return serializeUiAction(() => withUiActionLock(() => phoneUiActionAndObserve(args, snapshot)));
  }
  if (name === "phone_goal_execute") return goalApiClient.execute(args.goal, args.maxSteps ?? 0, {
    timeoutMs: 0,
    maxDurationMs: args.maxDurationMs ?? 0
  });
  if (name === "phone_goal_start") return goalApiClient.start(args.goal, args.maxSteps ?? 0, {
    maxDurationMs: args.maxDurationMs ?? 0
  });
  if (name === "phone_goal_status") return goalApiClient.status(args.taskId);
  if (name === "phone_goal_cancel") return goalApiClient.cancel(args.taskId);
  throw new PhoneControlError("UNKNOWN_TOOL", `Unknown tool: ${name}`);
}

async function handle(message) {
  const { id, method, params = {} } = message ?? {};
  if (method === "initialize") {
    const requestedVersion = typeof params.protocolVersion === "string" ? params.protocolVersion : null;
    success(id, {
      protocolVersion: requestedVersion === SUPPORTED_PROTOCOL_VERSION
        ? requestedVersion : SUPPORTED_PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: "phone-control-mcp", version: PACKAGE_VERSION }
    });
    return;
  }
  if (method === "notifications/initialized") return;
  if (method === "notifications/cancelled") {
    // Goal cancellation is an explicit phone_goal_cancel request to the shared Termux goal service.
    return;
  }
  if (method === "ping") {
    success(id, {});
    return;
  }
  if (method === "tools/list") {
    success(id, { tools });
    return;
  }
  if (method === "tools/call") {
    const toolName = params.name;
    try {
      const result = await callTool(toolName, params.arguments ?? {});
      const image = result?.[IMAGE];
      success(id, { content: [{ type: "text", text: JSON.stringify(result) }, ...(image ? [image] : [])] });
    } catch (error) {
      const isKnown = error instanceof PhoneControlError;
      success(id, {
        isError: true,
        content: [{
          type: "text",
          text: JSON.stringify({
            error: isKnown ? error.code : "INTERNAL_ERROR",
            message: error.message,
            details: isKnown ? error.details : undefined
          })
        }]
      });
    }
    return;
  }
  if (id !== undefined) failure(id, -32601, `Method not found: ${method}`);
}

// Warm the Codex access token and model catalogue outside the screenshot hot path.
void visionClient.warmUp().then(result => {
  if (result?.ready) process.stderr.write("[PCM] Codex vision ready: " + result.model + "\n");
}).catch(error => {
  if (error?.code !== "CODEX_SIGN_IN_REQUIRED" && error?.code !== "CODEX_USAGE_DISABLED") {
    process.stderr.write("[PCM] Codex warm-up deferred: " + String(error.message || error).slice(0, 180) + "\n");
  }
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    failure(null, -32700, "Parse error");
    continue;
  }
  void handle(message).catch(error => {
    failure(message?.id ?? null, -32603, error.message);
  });
}
