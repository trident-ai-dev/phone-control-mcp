import { AdbClient } from "../src/adb/adb-client.mjs";
import { TridentBridgeClient } from "../src/adb/trident-bridge.mjs";
import { VisionClient } from "../src/vision/vision-client.mjs";
import { GoalApiClient } from "../src/runtime/goal-api-client.mjs";

const adb = new AdbClient();
const trident = new TridentBridgeClient();
const vision = new VisionClient();
const goalApi = new GoalApiClient();

const settled = await Promise.allSettled([
  adb.health(),
  trident.status(),
  vision.status(),
  goalApi.request("GET", "/v1/goals/active")
]);

const adbHealth = settled[0].status === "fulfilled" ? settled[0].value : {
  ok: false, code: settled[0].reason?.code || "ADB_HEALTH_FAILED",
  message: settled[0].reason?.message || "ADB health check failed"
};
const tridentStatus = settled[1].status === "fulfilled" ? settled[1].value : null;
const tridentError = settled[1].status === "rejected" ? {
  code: settled[1].reason?.code || "TRIDENT_STATUS_FAILED",
  message: settled[1].reason?.message || "Trident status failed"
} : null;
const visionStatus = settled[2].status === "fulfilled" ? settled[2].value : {
  configured: false, code: settled[2].reason?.code || "VISION_STATUS_FAILED",
  message: settled[2].reason?.message || "GPT-6-Luna connection check failed"
};
const goalService = settled[3].status === "fulfilled" ? settled[3].value : {
  ok: false, code: settled[3].reason?.code || "GOAL_SERVICE_UNAVAILABLE",
  message: settled[3].reason?.message || "Autonomous PCM goal service is unavailable"
};

const bridgeReady = tridentStatus?.serviceRunning === true
  && tridentStatus?.localBridgeListening === true;
const accessibilityReady = tridentStatus?.accessibilityConnected === true;
const primaryControlReady = bridgeReady && accessibilityReady;
const adbFallbackReady = adbHealth.ok === true;
const phoneReady = primaryControlReady || adbFallbackReady;
const goalAgentReady = goalService?.ok === true;
const visionReady = visionStatus?.configured === true;

let status = "PHONE_CONTROL_READY";
if (!phoneReady) status = !bridgeReady ? "TRIDENT_BRIDGE_NOT_READY" : "ACCESSIBILITY_NOT_ENABLED";
else if (!goalAgentReady) status = "PHONE_CONTROL_READY_GOAL_AGENT_UNAVAILABLE";
else if (!visionReady) status = "PHONE_CONTROL_READY_GPT6_CONNECTION_REQUIRED";

const report = {
  project: "phone-control-mcp",
  version: "1.0.0",
  tridentVersion: "3.0.0",
  status,
  ready: phoneReady,
  primaryControlReady,
  adbFallbackReady,
  autonomousAgentReady: goalAgentReady,
  modelReady: visionReady,
  adb: adbHealth,
  trident: tridentStatus || { ok: false, available: false, error: tridentError },
  autonomousGoal: {
    enabled: goalAgentReady,
    activeTask: goalService?.task || null,
    defaultDurationLimitMs: 0,
    defaultDecisionLimit: 0,
    unlimitedByDefault: true,
    persistentGoalMemory: true,
    persistentTextJournal: true,
    restartRecovery: true,
    cpuWakeLockHeld: tridentStatus?.goalWakeLockHeld === true,
    cpuWakeLockLeaseMs: 3 * 60 * 1000,
    cpuWakeLockRenewalMs: 60 * 1000,
    explicitTimeLimitsAbortInFlightModelCalls: true,
    screenshotPersistence: "disabled"
  },
  vision: {
    ...visionStatus,
    role: "GPT-6-Luna screen understanding, planning and independent whole-goal completion auditing"
  },
  control: {
    architecture: "goal-driven autonomous agent with host-maintained task graph, action-effect evidence, independent completion audit and event-driven Accessibility observation",
    actionGranularity: "up to five grounded sequential actions per planner decision; refresh/re-resolve Accessibility state after each action",
    observation: "current screenshot plus up to 120 compact visible Accessibility nodes; metadata-only event stream; screenshot buffers are zeroed after each call",
    fallback: "ADB/UIAutomator when native Accessibility is unavailable"
  },
  blocker: tridentError || (!goalAgentReady ? goalService : null)
};
console.log(JSON.stringify(report, null, 2));
if (!phoneReady || !goalAgentReady) process.exitCode = 2;
