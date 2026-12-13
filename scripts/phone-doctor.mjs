import { AdbClient } from "../src/adb/adb-client.mjs";
import { TridentBridgeClient } from "../src/adb/trident-bridge.mjs";
import { NvidiaVisionClient } from "../src/vision/nvidia-vision-client.mjs";

const adb = new AdbClient();
const trident = new TridentBridgeClient();
const vision = new NvidiaVisionClient();

const settled = await Promise.allSettled([adb.health(), trident.status(), vision.status()]);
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
  message: settled[2].reason?.message || "NVIDIA vision status failed"
};

const bridgeReady = tridentStatus?.serviceRunning === true && tridentStatus?.localBridgeListening === true;
const accessibilityReady = tridentStatus?.accessibilityConnected === true;
const phoneMindStatus = tridentStatus?.phoneMind || { ok: false, available: false };
const primaryControlReady = bridgeReady && accessibilityReady;
const adbFallbackReady = adbHealth.ok === true;
const ready = primaryControlReady || adbFallbackReady;

let status = "PHONE_CONTROL_READY";
if (!primaryControlReady && adbFallbackReady) status = "PHONE_CONTROL_READY_ADB_FALLBACK_ONLY";
else if (!primaryControlReady && !bridgeReady) status = "TRIDENT_BRIDGE_NOT_READY";
else if (!primaryControlReady && !accessibilityReady) status = adbHealth.ok
  ? "PHONE_CONTROL_READY_ADB_FALLBACK_ONLY" : "ACCESSIBILITY_NOT_ENABLED";
else if (!adbHealth.ok && !primaryControlReady) status = "ADB_TRANSPORT_NOT_READY";
else if (phoneMindStatus?.ok !== true) status = "PHONE_CONTROL_READY_PHONEMIND_STATUS_UNAVAILABLE";
else if (phoneMindStatus?.trained !== true) status = "PHONE_CONTROL_READY_PHONEMIND_UNTRAINED";

const report = {
  project: "phone-control-mcp",
  version: "0.8.1",
  status,
  ready,
  primaryControlReady,
  adbFallbackReady,
  adb: adbHealth,
  trident: tridentStatus || { ok: false, available: false, error: tridentError },
  phoneMind: phoneMindStatus,
  control: {
    primaryControlReady,
    adbFallbackReady,
    architecture: "caller-driven, screen-by-screen",
    autonomousController: false,
    actionGranularity: "one caller-selected UI action; phone_ui_action_and_observe returns the verified next screen in the same MCP call",
    observation: "fast Trident Accessibility tree by default; ADB/UIAutomator only when the native Accessibility service is unavailable",
    postActionRule: "use phone_ui_action_and_observe or request a fresh Accessibility snapshot before another action",
    learning: "explicit PhoneMind episodes; exact before/action/after transitions; successful tasks or explicit corrections only",
    learningTransitionMode: "caller-supplied snapshots supported to avoid duplicate Trident captures",
    liveActionPlanner: null
  },
  vision: {
    ...visionStatus,
    role: "optional descriptive screen understanding only; never selects or executes live actions"
  },
  blocker: tridentError
};
console.log(JSON.stringify(report, null, 2));
if (!ready) process.exitCode = 2;
