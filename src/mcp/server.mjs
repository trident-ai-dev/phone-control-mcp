import readline from "node:readline";
import { AdbClient, PhoneControlError, parseUiHierarchy } from "../adb/adb-client.mjs";
import { TridentBridgeClient } from "../adb/trident-bridge.mjs";
import { VisionClient } from "../vision/vision-client.mjs";
import { TransitionMemory, screenFingerprint } from "../runtime/transition-memory.mjs";

const adb = new AdbClient();
const trident = new TridentBridgeClient();
const visionClient = new VisionClient();
const transitionMemory = new TransitionMemory();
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
  "IllegalStateException"
]);
const SUPPORTED_PROTOCOL_VERSION = "2024-11-05";

const tools = [
  {
    name: "phone_health",
    description: "Read-only health of the ADB transport, Trident services, Wireless Debugging, Accessibility and configured vision provider.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: "phone_vision_status",
    description: "Check the selected vision provider, model, OpenAI-compatible API endpoint and authentication configuration. Credential values are never returned.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "phone_visual_understanding",
    description: "Capture a fresh Android screenshot through Trident's native Accessibility screenshot API and send it to the user-configured OpenAI-compatible vision model. This is observation only: it never chooses or executes phone actions. Uses an in-memory image and returns provider/model/first-token/total timing. The server does not silently switch providers or models.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", maxLength: 2000, description: "Optional question or focus for the screen analysis." },
        detail: { type: "string", enum: ["fast", "detailed"], description: "Fast returns at most two controls and uses 96 output tokens; detailed returns a fuller description and uses up to 192." },
        serial: { type: "string", description: "Optional ADB serial used only if Trident Accessibility capture is unavailable." }
      },
      additionalProperties: false
    }
  },
  {
    name: "phone_snapshot",
    description: "Capture an in-memory screenshot and obtain a fast Trident Accessibility tree. Tree and screenshot are requested concurrently. ADB/UIAutomator is used only if native Accessibility capture is unavailable; image bytes are never saved or returned and are zeroed after the call.",
    inputSchema: {
      type: "object",
      properties: {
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
    description: "Perform exactly one Android UI action through Trident. Choose its target path from the immediately preceding phone_accessibility_snapshot, then request a fresh snapshot before choosing another action. No autonomous task loop runs here. Supports taps, text entry, holds, swipes, scrolling and Android global actions. An optional serial selects a device only when the ADB fallback is used. recordLearning defaults to true; set it false only when you will submit the exact before/action/after JSON through phone_learning_transition. Android OS authentication and platform-enforced permission boundaries still apply.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["click", "long_click", "focus", "scroll_forward", "scroll_backward", "set_text", "tap", "hold", "swipe", "back", "home", "recents", "notifications", "quick_settings"]
        },
        serial: { type: "string", description: "Optional ADB serial used only when Trident Accessibility is unavailable and multiple devices are connected." },
        path: {
          type: "array",
          items: { type: "integer", minimum: 0, maximum: 100 },
          maxItems: 32
        },
        text: { type: "string", maxLength: 10000 },
        x: { type: "number" },
        y: { type: "number" },
        x1: { type: "number" },
        y1: { type: "number" },
        x2: { type: "number" },
        y2: { type: "number" },
        durationMs: { type: "integer", minimum: 80, maximum: 10000 },
        recordLearning: { type: "boolean", description: "When false, skip Trident's automatic duplicate before/after capture; submit the exact snapshots and action with phone_learning_transition instead." }
      },
      required: ["action"],
      additionalProperties: false
    }
  },
  {
    name: "phone_ui_action_and_observe",
    description: "Perform exactly one caller-selected action and return the verified next screen in the same MCP call. Supply beforeSnapshot from the immediately preceding phone_accessibility_snapshot; a fingerprint check aborts if the screen has changed. Trident Accessibility is the primary path; ADB/UIAutomator is used only when native Accessibility is unavailable. Repeated transitions can produce a next-screen prediction, but it is always compared with the actual observed screen. Set visualTask only when a cloud visual inspection is genuinely needed.",
    inputSchema: {
      type: "object",
      properties: {
        beforeSnapshot: { type: "object", additionalProperties: true },
        action: { type: "string", enum: ["click", "long_click", "focus", "scroll_forward", "scroll_backward", "set_text", "tap", "hold", "swipe", "back", "home", "recents", "notifications", "quick_settings"] },
        path: { type: "array", items: { type: "integer", minimum: 0, maximum: 100 }, maxItems: 32 },
        text: { type: "string", maxLength: 10000 },
        x: { type: "number" }, y: { type: "number" },
        x1: { type: "number" }, y1: { type: "number" },
        x2: { type: "number" }, y2: { type: "number" },
        durationMs: { type: "integer", minimum: 80, maximum: 10000 },
        recordLearning: { type: "boolean" },
        visualTask: { type: "string", maxLength: 2000 },
        detail: { type: "string", enum: ["fast", "detailed"] },
        serial: { type: "string", description: "Optional ADB serial used only for fallback." }
      },
      required: ["beforeSnapshot", "action"],
      additionalProperties: false
    }
  },
  {
    name: "phone_transition_memory_status",
    description: "Show the bounded in-memory next-screen transition experience. It stores only fingerprints and short labels, never screenshots or full UI trees, and is cleared when the MCP process restarts.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "phone_learning_start",
    description: "Begin one explicitly opted-in PhoneMind task episode in Trident app-private storage. For each action, either let Trident automatically capture the transition (recordLearning omitted/true) or submit the exact caller-observed before/action/after JSON with phone_learning_transition (use recordLearning:false to avoid duplicate capture). Finish the episode with phone_learning_feedback.",
    inputSchema: {
      type: "object",
      properties: { goal: { type: "string", minLength: 1, maxLength: 1000 } },
      required: ["goal"],
      additionalProperties: false
    }
  },
  {
    name: "phone_learning_transition",
    description: "Record one real PhoneMind before/action/after transition using the Trident JSON snapshots observed by the caller. The bridge compacts the snapshots for bounded storage while preserving the selected action target. Call only after a real UI action and follow-up snapshot; actionAccepted must reflect Trident's actual result.",
    inputSchema: {
      type: "object",
      properties: {
        before: { type: "object", additionalProperties: true },
        action: { type: "object", additionalProperties: true },
        after: { type: "object", additionalProperties: true },
        actionAccepted: { type: "boolean" }
      },
      required: ["before", "action", "after", "actionAccepted"],
      additionalProperties: false
    }
  },
  {
    name: "phone_learning_feedback",
    description: "Finish the active local PhoneMind episode. Successful tasks create positive demonstrations. Failed or uncertain tasks are retained in a bounded review queue but are not trained as positive examples unless you explicitly correct an action.",
    inputSchema: {
      type: "object",
      properties: {
        outcome: { type: "string", enum: ["success", "failure", "uncertain"] },
        note: { type: "string", maxLength: 500 }
      },
      required: ["outcome"],
      additionalProperties: false
    }
  },
  {
    name: "phone_learning_review",
    description: "Review up to six recent locally retained PhoneMind task episodes. Returns task IDs, transition indexes, the action attempted, and the candidate actions available in each recorded UI state so a mistake can be explicitly corrected. This does not affect live control.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "phone_learning_correct",
    description: "Teach PhoneMind from a human correction. Select a taskId and zero-based transitionIndex from phone_learning_review, then choose a different supported correctedAction (action plus optional path) from that transition's candidate list. The rejected action becomes a negative candidate and the correction becomes the positive preference for future local training.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", minLength: 1, maxLength: 80 },
        transitionIndex: { type: "integer", minimum: 0, maximum: 47 },
        correctedAction: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["click", "long_click", "hold", "focus", "swipe", "back", "set_text"] },
            label: { type: "string", maxLength: 90 },
            path: { type: "array", items: { type: "integer", minimum: 0, maximum: 100 }, maxItems: 32 }
          },
          required: ["action"],
          additionalProperties: false
        },
        reason: { type: "string", maxLength: 400 }
      },
      required: ["taskId", "transitionIndex", "correctedAction"],
      additionalProperties: false
    }
  },
  {
    name: "phone_learning_status",
    description: "Show PhoneMind model version, parameter count, pending task/transition counts and local checkpoint size. The model and its data live in Trident app-private storage.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "phone_mind_decide",
    description: "Proposal-only PhoneMind inference for offline evaluation. It never taps, types, scrolls, launches apps or controls the live screen. Live actions remain caller-directed through phone_accessibility_snapshot and one phone_ui_action at a time.",
    inputSchema: {
      type: "object",
      properties: { goal: { type: "string", minLength: 1, maxLength: 500 } },
      required: ["goal"],
      additionalProperties: false
    }
  },
  {
    name: "phone_mind_train",
    description: "Request a local PhoneMind training batch inside Trident. It learns only from successful accepted actions and explicit user corrections, requires task-diverse examples, validates on a held-out task, and deletes the raw training snapshot only after promoting an improved checkpoint.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "phone_mind_auto_training",
    description: "Enable or pause quiet on-device PhoneMind training. Automatic batches run only while charging, screen-off and thermally cool.",
    inputSchema: {
      type: "object",
      properties: { enabled: { type: "boolean" } },
      required: ["enabled"],
      additionalProperties: false
    }
  }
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
  const [adbHealth, tridentStatus, visionStatus, phoneMindStatus] = await Promise.all([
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
    trident.phoneMindStatus().catch(error => ({ ok: false, available: false,
      error: error.code || "PHONEMIND_UNAVAILABLE", message: error.message }))
  ]);
  const primaryControlReady = tridentStatus?.serviceRunning === true
    && tridentStatus?.localBridgeListening === true
    && tridentStatus?.accessibilityConnected === true;
  const adbFallbackReady = adbHealth.ok === true;
  return {
    ok: primaryControlReady || adbFallbackReady,
    primaryControlReady,
    adbFallbackReady,
    adb: adbHealth,
    trident: tridentStatus,
    vision: visionStatus,
    phoneMind: phoneMindStatus
  };
}

function isFallbackError(error) {
  return FALLBACK_CODES.has(error?.code);
}

async function withPhoneObservation(callback, { serial } = {}) {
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
          hierarchySource: "trident-accessibility"
        });
      } finally {
        captured.screenshot.buffer.fill(0);
      }
    }

    // Keep the Accessibility tree as primary; use ADB only as a screenshot backup.
    return adb.withScreenshot(observation => callback({
      tree,
      device: observation.device,
      capturedAt: tree.capturedAt ? new Date(tree.capturedAt).toISOString() : observation.capturedAt,
      screenshot: observation.screenshot,
      hierarchySource: "trident-accessibility+adb-screenshot-backup"
    }), { serial });
  }

  const treeError = treeResult.reason;
  if (screenshotResult.status === "fulfilled") {
    const orphanedBuffer = screenshotResult.value?.screenshot?.buffer;
    if (Buffer.isBuffer(orphanedBuffer)) orphanedBuffer.fill(0);
  }
  if (!isFallbackError(treeError)) throw treeError;

  // Full ADB/UIAutomator observation is a compatibility path only.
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
      hierarchySource: "uiautomator-fallback"
    });
  }, { serial });
}

async function getControlSnapshot({ serial } = {}) {
  try {
    return { ...(await trident.snapshot({ mode: "fast" })), hierarchySource: "trident-accessibility" };
  } catch (error) {
    if (!isFallbackError(error)) throw error;
    return adb.snapshotUiHierarchy({ serial });
  }
}

async function performPhoneAction(args = {}) {
  try {
    return await trident.performAction(args);
  } catch (error) {
    if (!isFallbackError(error)) throw error;
    const snapshot = await adb.snapshotUiHierarchy({ serial: args.serial });
    return adb.performUiAutomatorAction(snapshot.serial, args, snapshot);
  }
}

async function phoneSnapshot(args = {}) {
  return withPhoneObservation(async observation => ({
    device: observation.device,
    capturedAt: observation.capturedAt,
    packageName: observation.tree.packageName || null,
    windowId: observation.tree.windowId ?? null,
    displayBounds: observation.tree.displayBounds || null,
    hierarchySource: observation.hierarchySource,
    screenshot: {
      captured: true,
      mimeType: observation.screenshot.mimeType,
      byteLength: observation.screenshot.byteLength,
      persistedToDisk: false,
      returnedToCaller: false,
      bufferErasedAfterCall: true
    },
    hierarchyNodeCount: observation.tree.nodeCount ?? observation.tree.nodes.length,
    elements: observation.tree.nodes,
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
    context: { packageName, nodeCount: nodes.length, hierarchySource }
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

async function phoneUiActionAndObserve(args = {}) {
  const beforeSnapshot = args.beforeSnapshot;
  if (!beforeSnapshot || !Array.isArray(beforeSnapshot.nodes)) {
    throw new PhoneControlError("INVALID_BEFORE_SNAPSHOT", "Supply beforeSnapshot from the immediately preceding phone_accessibility_snapshot");
  }
  const currentBefore = await getControlSnapshot({ serial: args.serial });
  const expectedFingerprint = screenFingerprint(beforeSnapshot);
  const currentFingerprint = screenFingerprint(currentBefore);
  if (!expectedFingerprint || expectedFingerprint !== currentFingerprint) {
    throw new PhoneControlError("STALE_SCREEN_SNAPSHOT",
      "The phone screen changed since beforeSnapshot; no action was executed. Use the returned currentSnapshot to choose a fresh target.",
      { currentSnapshot: currentBefore });
  }

  const action = {
    action: args.action,
    ...(args.path !== undefined ? { path: args.path } : {}),
    ...(args.text !== undefined ? { text: args.text } : {}),
    ...(args.x !== undefined ? { x: args.x } : {}),
    ...(args.y !== undefined ? { y: args.y } : {}),
    ...(args.x1 !== undefined ? { x1: args.x1 } : {}),
    ...(args.y1 !== undefined ? { y1: args.y1 } : {}),
    ...(args.x2 !== undefined ? { x2: args.x2 } : {}),
    ...(args.y2 !== undefined ? { y2: args.y2 } : {}),
    ...(args.durationMs !== undefined ? { durationMs: args.durationMs } : {}),
    ...(args.recordLearning !== undefined ? { recordLearning: args.recordLearning } : {})
  };
  const predictedNextScreen = transitionMemory.predict(currentBefore, action);
  let actionResult;
  if (currentBefore.hierarchySource === "trident-accessibility") {
    actionResult = await trident.performAction(action);
  } else {
    actionResult = await adb.performUiAutomatorAction(currentBefore.serial, action, currentBefore);
  }

  if (typeof args.visualTask === "string" && args.visualTask.trim()) {
    return withPhoneObservation(async observation => {
      const transition = actionResult?.ok === true
        ? transitionMemory.record(currentBefore, action, observation.tree)
        : { recorded: false, reason: "action_not_confirmed" };
      const analysis = await analyzeScreenshot(observation, {
        nodes: observation.tree.nodes,
        packageName: observation.tree.packageName || null,
        hierarchySource: observation.hierarchySource,
        task: args.visualTask,
        detail: args.detail || "fast"
      });
      return {
        action: actionResult,
        prediction: predictedNextScreen,
        transition,
        observation: {
          packageName: observation.tree.packageName || null,
          hierarchySource: observation.hierarchySource,
          nodeCount: observation.tree.nodeCount ?? observation.tree.nodes.length,
          nodes: observation.tree.nodes,
          capturedAt: observation.capturedAt
        },
        screenshot: {
          sentToProvider: true,
          persistedToDisk: false,
          returnedToCaller: false,
          bufferErasedAfterCall: true,
          byteLength: observation.screenshot.byteLength
        },
        vision: analysis.vision
      };
    }, { serial: args.serial });
  }

  const after = await getControlSnapshot({ serial: args.serial });
  const transition = actionResult?.ok === true
    ? transitionMemory.record(currentBefore, action, after)
    : { recorded: false, reason: "action_not_confirmed" };
  return {
    action: actionResult,
    prediction: predictedNextScreen,
    transition,
    observation: {
      packageName: after.packageName || null,
      hierarchySource: after.hierarchySource || "trident-accessibility",
      nodeCount: after.nodeCount ?? after.nodes.length,
      nodes: after.nodes,
      capturedAt: after.capturedAt
    }
  };
}

async function callTool(name, args = {}) {
  if (name === "phone_health") return phoneHealth();
  if (name === "phone_vision_status") return combinedVisionStatus();
  if (name === "phone_visual_understanding") return phoneVisualUnderstanding(args);
  if (name === "phone_snapshot") return phoneSnapshot(args);
  if (name === "phone_accessibility_status") return trident.status();
  if (name === "phone_accessibility_snapshot") {
    return getControlSnapshot({ serial: args.serial });
  }
  if (name === "phone_learning_start") return trident.phoneMindStart(args.goal);
  if (name === "phone_learning_transition") return trident.phoneMindRecordTransition({
    before: args.before, action: args.action, after: args.after, actionAccepted: args.actionAccepted
  });
  if (name === "phone_learning_feedback") return trident.phoneMindFeedback(args.outcome, args.note);
  if (name === "phone_learning_review") return trident.phoneMindReview();
  if (name === "phone_learning_correct") return trident.phoneMindCorrect(
    args.taskId, args.transitionIndex, args.correctedAction, args.reason
  );
  if (name === "phone_learning_status") return trident.phoneMindStatus();
  if (name === "phone_mind_decide") return trident.phoneMindDecide(args.goal);
  if (name === "phone_mind_train") return trident.phoneMindTrain();
  if (name === "phone_mind_auto_training") return trident.phoneMindAutoTraining(args.enabled);
  if (name === "phone_ui_action") return serializeUiAction(() => performPhoneAction(args));
  if (name === "phone_ui_action_and_observe") return serializeUiAction(() => phoneUiActionAndObserve(args));
  if (name === "phone_transition_memory_status") return transitionMemory.status();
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
      serverInfo: { name: "phone-control-mcp", version: "0.8.1" }
    });
    return;
  }
  if (method === "notifications/initialized") return;
  if (method === "notifications/cancelled") {
    // There is no autonomous controller to cancel in the caller-driven MCP.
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
      success(id, { content: [{ type: "text", text: JSON.stringify(result) }] });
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
