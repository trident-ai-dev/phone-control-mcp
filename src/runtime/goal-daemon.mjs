import { AdbClient } from "../adb/adb-client.mjs";
import { TridentBridgeClient, canFallbackAction } from "../adb/trident-bridge.mjs";
import { VisionClient } from "../vision/vision-client.mjs";
import { GoalSessionManager } from "./goal-agent.mjs";
import { startGoalHttpApi } from "./goal-http-api.mjs";
import { launchAndVerifyForeground } from "./foreground-launch.mjs";
import { TaskStore } from "./task-store.mjs";
import { withGoalObservation } from "./goal-observation.mjs";
import { withUiActionLock } from "./ui-action-lock.mjs";

const FALLBACK_CODES = new Set([
  "TRIDENT_BRIDGE_UNAVAILABLE", "TRIDENT_AUTH_UNAVAILABLE",
  "TRIDENT_SERVICE_UNAVAILABLE", "ACCESSIBILITY_NOT_ENABLED",
  "TRIDENT_INVALID_TREE", "TRIDENT_TIMEOUT", "IllegalStateException"
]);
const adb = new AdbClient();
const trident = new TridentBridgeClient();
const vision = new VisionClient();
const taskStore = await new TaskStore().init();
const supportedEfforts = new Set(["none", "low", "medium", "high", "xhigh", "max"]);
const requestedEffort = String(process.env.PHONE_CONTROL_GOAL_REASONING_EFFORT || "max").trim().toLowerCase();
const goalReasoningEffort = supportedEfforts.has(requestedEffort) ? requestedEffort : "max";

async function setGoalAwake(enabled) {
  try {
    const state = await trident.setGoalWakeLock(enabled);
    process.stderr.write("[PCM Goal] Trident CPU wake lock " + (state.held ? "held" : "released") + "\n");
    return true;
  } catch (error) {
    process.stderr.write("[PCM Goal] CPU wake lock " + (enabled ? "could not be acquired: " : "could not be released: ")
      + String(error?.message || error).slice(0, 160) + "\n");
    return false;
  }
}

function fallback(error) { return FALLBACK_CODES.has(error?.code); }

let snapshotSource = "trident-accessibility";
async function withObservation(callback) {
  return withGoalObservation({
    trident,
    adb,
    callback,
    isFallbackError: fallback,
    setSnapshotSource: source => { snapshotSource = source; }
  });
}

async function getSnapshot() {
  try {
    const tree = await trident.snapshot({ mode: "fast" });
    snapshotSource = "trident-accessibility";
    return { ...tree, hierarchySource: snapshotSource };
  } catch (error) {
    if (!fallback(error)) throw error;
    snapshotSource = "uiautomator-fallback";
    return { ...(await adb.snapshotUiHierarchy({})), hierarchySource: snapshotSource };
  }
}

async function performAction(action) {
  return withUiActionLock(async () => {
    if (action?.action === "launch_app") {
      return launchAndVerifyForeground({
        launch: target => trident.launchAppApi(target),
        snapshot: getSnapshot,
        packageName: action.packageName,
        appName: action.appName
      });
    }
    const normalized = trident.validateAction(action);
    try { return await trident.performAction(normalized); }
    catch (error) {
      if (!canFallbackAction(error, normalized.action, snapshotSource)) throw error;
      const snapshot = await adb.snapshotUiHierarchy({});
      return adb.performUiAutomatorAction(snapshot.serial, normalized, snapshot);
    }
  });
}

const manager = new GoalSessionManager({
  withObservation,
  getSnapshot,
  performAction,
  waitForChange: (after, waitMs, eventEpoch) => trident.accessibilityEvents({ after, waitMs, limit: 24, eventEpoch }),
  defaultReasoningEffort: goalReasoningEffort,
  defaultContentMode: "auto",
  plan: args => vision.planGoal(args),
  verifyCompletion: args => vision.verifyGoal(args),
  taskStore,
  onTaskStart: () => setGoalAwake(true),
  onTaskHeartbeat: () => setGoalAwake(true),
  onTaskFinish: () => setGoalAwake(false),
  maxWallTimeMs: 0
});

const recovery = await manager.restore();
if (recovery.restored) {
  process.stderr.write("[PCM Goal] Resuming saved task " + recovery.taskId + "\n");
}

const api = await startGoalHttpApi({
  manager,
  vision,
  logger: message => process.stderr.write(message + "\n")
});

process.stderr.write("[PCM Goal] Reasoning effort: " + goalReasoningEffort + "\n");
void vision.warmUp().then(result => {
  if (result?.ready) process.stderr.write("[PCM Goal] Codex ready: " + result.model + "\n");
}).catch(error => {
  process.stderr.write("[PCM Goal] Codex warm-up deferred: " + String(error.message || error).slice(0, 180) + "\n");
});

async function shutdown() {
  try { await api.close(); } catch {}
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
