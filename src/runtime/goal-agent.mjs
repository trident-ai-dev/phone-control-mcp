import { randomUUID } from "node:crypto";
import { screenFingerprint } from "./snapshot-fingerprint.mjs";
import { createTaskLedger, mergeTaskPlan, applyPlannerProgress, applyAuditResult, ledgerSummary, isLedgerVerified } from "./task-ledger.mjs";
const TERMINAL = new Set(["completed", "blocked", "cancelled", "failed"]);
const MAX_GOAL_CHARS = 5000;
const REASONING_EFFORTS = new Set(["none", "low", "medium", "high", "xhigh", "max"]);
const CONTENT_MODES = new Set(["auto", "fast", "long"]);
const MAX_EVENTS = 12;
const RESULT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_WALL_TIME_MS = 0; // No automatic wall-clock limit; user may cancel any time.

function clean(value, max = 300) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

function updateEventCursor(context, source) {
  const epoch = clean(source?.eventEpoch, 100);
  if (epoch) {
    if (context.lastEventEpoch && context.lastEventEpoch !== epoch) context.lastEventSequence = 0;
    context.lastEventEpoch = epoch;
  }
  const sequence = Number(source?.sequence ?? source?.lastEventSequence);
  if (Number.isFinite(sequence)) context.lastEventSequence = Math.max(context.lastEventSequence || 0, sequence);
}

const READ_ONLY_FACT_GROUPS = ["device", "system", "display", "battery", "storage"];

function readOnlyFactGroup(label) {
  const value = clean(label, 60).toLowerCase();
  if (new Set(["device name", "phone name", "model"]).has(value)) return "device";
  if (new Set(["android version", "os version", "build", "build number", "version info"]).has(value)) return "system";
  if (new Set(["screen", "resolution", "screen resolution", "refresh rate", "screen refresh rate", "display", "display resolution"]).has(value)) return "display";
  if (new Set(["battery", "battery level", "battery percentage", "charging", "charging status", "charge level"]).has(value)) return "battery";
  if (new Set(["storage", "used storage", "free storage", "available storage", "used space", "free space"]).has(value)) return "storage";
  return null;
}

function factResourceId(node) {
  return String(node?.resourceId || "").toLowerCase().split(/[/:]/).filter(Boolean).at(-1) || "";
}

export function collectReadOnlyFacts(snapshot, previousFacts = []) {
  const nodes = Array.isArray(snapshot?.nodes) ? snapshot.nodes : [];
  const groups = new Map(READ_ONLY_FACT_GROUPS.map(group => [group, new Map()]));
  for (const fact of Array.isArray(previousFacts) ? previousFacts.slice(-40) : []) {
    const text = clean(fact, 120);
    const colon = text.indexOf(":");
    if (colon <= 0) continue;
    const group = text.slice(0, colon).trim().toLowerCase();
    if (!groups.has(group)) continue;
    for (const part of text.slice(colon + 1).split(";")) {
      const separator = part.indexOf("=");
      if (separator <= 0) continue;
      const label = clean(part.slice(0, separator), 28);
      const value = clean(part.slice(separator + 1), 44);
      if (label && value) groups.get(group).set(label.toLowerCase(), { label, value });
    }
  }

  const parentGroups = new Map();
  for (const node of nodes) {
    if (!Array.isArray(node?.path) || node.visible === false || !node.text) continue;
    const parentKey = node.path.slice(0, -1).join(".");
    if (!parentGroups.has(parentKey)) parentGroups.set(parentKey, []);
    parentGroups.get(parentKey).push(node);
  }
  for (const siblings of parentGroups.values()) {
    const values = siblings.filter(node => /(?:summary|card_content_summary)$/.test(factResourceId(node)));
    const titles = siblings.filter(node => /(?:title|card_content_title)$/.test(factResourceId(node)));
    for (const title of titles) {
      const group = readOnlyFactGroup(title.text);
      if (!group) continue;
      const valueNode = values.find(node => node.path.join(".") !== title.path.join("."));
      const value = clean(valueNode?.text || "", 44);
      if (!value) continue;
      const label = clean(title.text, 28);
      groups.get(group).set(label.toLowerCase(), { label, value });
    }
  }

  for (const node of nodes) {
    if (node.visible === false || factResourceId(node) !== "os_number") continue;
    const value = clean(node.text || node.contentDescription || "", 44);
    if (value) groups.get("system").set("os version", { label: "OS version", value });
  }

  return READ_ONLY_FACT_GROUPS.map(group => {
    const entries = Array.from(groups.get(group).values()).slice(0, 4);
    if (!entries.length) return null;
    return group + ": " + entries.map(entry => entry.label + "=" + entry.value).join("; ");
  }).filter(Boolean);
}

function pathEquals(left, right) {
  return Array.isArray(left) && Array.isArray(right)
    && left.length === right.length && left.every((value, index) => value === right[index]);
}

function actionTargetLabel(proposed, action, snapshot) {
  const supplied = proposed?.target || {};
  const explicit = supplied.label || supplied.description || supplied.text;
  if (explicit) return clean(explicit, 100);
  const node = Array.isArray(action?.path)
    ? (snapshot?.nodes || []).find(candidate => pathEquals(candidate?.path, action.path))
    : null;
  return clean(node?.text || node?.contentDescription || supplied.resourceId || node?.resourceId
    || action?.appName || action?.packageName || (action?.path || []).join('.')
    || action?.action || proposed?.action || 'screen control', 100);
}

function actionLocation(action, snapshot) {
  const proposedPath = Array.isArray(action?.path) ? action.path.slice(0, 32) : null;
  if (!proposedPath) return {};
  const nodes = Array.isArray(snapshot?.nodes) ? snapshot.nodes : [];
  const targetIndex = nodes.findIndex(node => pathEquals(node?.path, proposedPath));
  if (targetIndex < 0) return { proposedPath };
  const target = nodes[targetIndex];
  const parentPath = proposedPath.slice(0, -1);
  const siblings = nodes.filter(node => Array.isArray(node?.path)
    && pathEquals(node.path.slice(0, -1), parentPath));
  const siblingIndex = siblings.findIndex(node => pathEquals(node?.path, proposedPath));
  const labelOf = node => clean(node?.text || node?.contentDescription || node?.resourceId || node?.className, 56);
  const parts = [];
  const parent = parentPath.length ? nodes.find(node => pathEquals(node?.path, parentPath)) : null;
  const previous = siblingIndex > 0 ? siblings[siblingIndex - 1] : null;
  const next = siblingIndex >= 0 ? siblings[siblingIndex + 1] : null;
  if (parent && labelOf(parent)) parts.push("parent " + labelOf(parent));
  if (previous && labelOf(previous)) parts.push("previous " + labelOf(previous));
  if (next && labelOf(next)) parts.push("next " + labelOf(next));
  return {
    resolvedPath: target.path.slice(0, 32),
    ...(parts.length ? { nearbyContext: parts.join("; ").slice(0, 160) } : {})
  };
}

function findEffectNode(snapshot, identity, path) {
  const nodes = Array.isArray(snapshot?.nodes) ? snapshot.nodes : [];
  if (Array.isArray(path)) {
    const exact = nodes.find(node => pathEquals(node?.path, path));
    if (exact) return exact;
  }
  if (!identity || typeof identity !== "object") return null;
  const matches = nodes.filter(node => {
    if (identity.resourceId && node.resourceId !== identity.resourceId) return false;
    if (identity.className && node.className !== identity.className) return false;
    if (identity.text && node.text !== identity.text) return false;
    if (identity.contentDescription && node.contentDescription !== identity.contentDescription) return false;
    return Boolean(identity.resourceId || identity.text || identity.contentDescription);
  });
  return matches.length === 1 ? matches[0] : null;
}

export function assessActionEffect(before, after, action, proposed = {}) {
  const changed = screenFingerprint(before) !== screenFingerprint(after);
  const name = String(action?.action || "").toLowerCase();
  if (name === "launch_app") {
    return after?.packageName === action.packageName
      ? { effectStatus: "target_app_foreground", verified: true }
      : { effectStatus: "foreground_not_confirmed", verified: false };
  }
  const prior = findEffectNode(before, action?.expect, action?.path);
  const current = findEffectNode(after, action?.expect, action?.path);
  if (name === "set_text") {
    const expected = String(action?.text ?? "");
    const actual = current?.text ?? current?.contentDescription ?? "";
    const matches = Boolean(current?.editable && actual === expected);
    return { effectStatus: matches ? "text_matches" : "text_not_confirmed", verified: matches };
  }
  if (prior?.checkable && current?.checkable && prior.checked !== current.checked) {
    return { effectStatus: "checked_state_changed", verified: true };
  }
  if (prior?.selected !== undefined && current?.selected !== undefined
      && prior.selected !== current.selected) {
    return { effectStatus: "selected_state_changed", verified: true };
  }
  if (before?.packageName !== after?.packageName) {
    return { effectStatus: "app_changed", verified: true };
  }
  if (!current && changed) {
    return { effectStatus: "target_disappeared_after_change", verified: false };
  }
  if (!changed) return { effectStatus: "no_visible_change", verified: false };
  return {
    effectStatus: proposed?.expectedEffect ? "screen_changed_effect_unverified" : "screen_changed",
    verified: false
  };
}

export function requiredFinalPackage(goal) {
  const value = clean(goal, MAX_GOAL_CHARS).toLowerCase();
  const mustReturnToTrident =
    /\b(?:return|back|switch|bring|finish|complete|end|leave)\b.{0,60}\btrident\b/.test(value)
    || /\btrident\b.{0,60}\b(?:foreground|foregrounded|active|open)\b/.test(value);
  return mustReturnToTrident ? "dev.trident.adbsmart" : null;
}

export function isReadOnlyInspectionGoal(goal) {
  const value = clean(goal, MAX_GOAL_CHARS).toLowerCase();
  const explicit = /\b(read[- ]only|without changing|do not change|don't change|no changes|only inspect)\b/.test(value);
  if (explicit) return true;
  const observation = /\b(read|inspect|audit|check|view|show|identify|report|find out|tell me|what is)\b/.test(value);
  const data = /\b(model|device|build|version|battery|refresh rate|storage|status|information|specifications?|about phone|my phone|resolution)\b/.test(value);
  const mutating = /\b(change|set|turn on|turn off|enable|disable|toggle|delete|remove|install|uninstall|submit|send|purchase|subscribe)\b/.test(value);
  return observation && data && !mutating;
}

function isReadOnlyValueNode(node) {
  if (!node || node.clickable === true || node.longClickable === true) return false;
  const resourceId = String(node.resourceId || "").toLowerCase();
  const id = resourceId.split(/[/:]/).filter(Boolean).at(-1) || "";
  const className = String(node.className || "").toLowerCase();
  if (className !== "android.widget.textview") {
    return false;
  }
  return /(?:^|_)(?:summary|value|os_number|version|build_number|serial_number|model|capacity|percentage|level|size)$/.test(id);
}

function isReadOnlyInfoContainer(node, nodes) {
  if (!node || (node.clickable !== true && node.longClickable !== true) || !Array.isArray(node.path)) return false;
  const className = String(node.className || "").toLowerCase();
  const resourceId = String(node.resourceId || "").toLowerCase();
  const cardLike = className === "android.widget.framelayout"
    || className.includes("cardview") || className.includes("materialcard")
    || /(?:^|_)(?:card|tile|banner)(?:_|$)/.test(resourceId.split(/[/:]/).filter(Boolean).at(-1) || "");
  if (!cardLike) return false;
  return nodes.some(candidate => {
    if (!candidate || !Array.isArray(candidate.path) || candidate.visible === false) return false;
    if (candidate.path.length <= node.path.length) return false;
    if (!node.path.every((value, index) => candidate.path[index] === value)) return false;
    return isReadOnlyValueNode(candidate);
  });
}

function findClickableAncestor(node, nodes, action) {
  if (!Array.isArray(node?.path)) return null;
  for (let length = node.path.length - 1; length >= 0; length--) {
    const prefix = node.path.slice(0, length);
    const parent = nodes.find(candidate => pathEquals(candidate?.path, prefix)
      && candidate.visible !== false && candidate.enabled !== false
      && (action === "long_click" ? candidate.longClickable === true : candidate.clickable === true));
    if (parent) return parent;
  }
  return null;
}

function hasStableTargetAnchor(raw) {
  const target = raw?.target && typeof raw.target === "object" ? raw.target : {};
  return Boolean(
    (typeof target.resourceId === "string" && target.resourceId.trim())
    || (typeof target.label === "string" && target.label.trim())
    || (typeof target.text === "string" && target.text.trim())
    || (typeof target.description === "string" && target.description.trim())
    || (typeof target.contentDescription === "string" && target.contentDescription.trim())
  );
}

function resolveTarget(action, snapshot) {
  const target = action.target && typeof action.target === "object" ? action.target : {};
  const nodes = Array.isArray(snapshot?.nodes) ? snapshot.nodes : [];
  let candidates = nodes.filter(node => node && node.visible !== false && node.enabled !== false);

  if (typeof target.resourceId === "string" && target.resourceId.trim()) {
    candidates = candidates.filter(node => node.resourceId === target.resourceId);
  }
  if (typeof target.className === "string" && target.className.trim()) {
    candidates = candidates.filter(node => node.className === target.className);
  }
  const targetLabel = typeof target.label === "string" && target.label.trim()
    ? target.label.trim()
    : typeof target.text === "string" && target.text.trim()
      ? target.text.trim() : "";
  if (targetLabel) {
    const label = targetLabel.toLowerCase();
    candidates = candidates.filter(node =>
      String(node.text || "").trim().toLowerCase() === label
      || String(node.contentDescription || "").trim().toLowerCase() === label);
  }
  const targetDescription = typeof target.description === "string" && target.description.trim()
    ? target.description.trim()
    : typeof target.contentDescription === "string" && target.contentDescription.trim()
      ? target.contentDescription.trim() : "";
  if (targetDescription) {
    const description = targetDescription.toLowerCase();
    candidates = candidates.filter(node => String(node.contentDescription || "").trim().toLowerCase() === description);
  }
  if (Array.isArray(target.path)) {
    const exactPath = candidates.find(node => pathEquals(node.path, target.path));
    if (exactPath) candidates = [exactPath];
    else if (!target.resourceId && !target.className && !target.label && !target.text
        && !target.description && !target.contentDescription) {
      candidates = nodes.filter(node => node && node.visible !== false
        && node.enabled !== false && pathEquals(node.path, target.path));
    }
  }
  // Text fields such as Chrome's URL bar can expose a changing current value.
  // If the model's label/path anchor is stale, accept only a single visible,
  // enabled editable node rather than guessing among several form fields.
  if (candidates.length !== 1 && action?.action === "set_text") {
    const editable = nodes.filter(node => node && node.visible !== false
      && node.enabled !== false && node.editable === true);
    if (editable.length === 1) candidates = editable;
  }
  const suppliedPath = Array.isArray(action.path) ? action.path
    : Array.isArray(target.path) ? target.path : null;
  if (!candidates.length && suppliedPath) {
    const exactPath = nodes.find(node => node && pathEquals(node.path, suppliedPath));
    if (exactPath) candidates = [exactPath];
  }
  if (!candidates.length && targetLabel) {
    const fuzzyLabel = targetLabel.toLowerCase();
    candidates = nodes.filter(node => node && (
      String(node.text || "").trim().toLowerCase().includes(fuzzyLabel)
      || String(node.contentDescription || "").trim().toLowerCase().includes(fuzzyLabel)
    ));
  }
  if (!candidates.length) return { error: "target_not_found" };
  if (candidates.length > 1) {
    const preferred = candidates.filter(node => action?.action === "set_text" ? node.editable === true
      : action?.action === "long_click" ? node.longClickable === true : node.clickable === true);
    if (preferred.length) candidates = preferred;
  }
  return { node: candidates[0], ambiguous: candidates.length > 1 };
}

function firstCoordinate(raw, keys, nested, axis) {
  for (const key of keys) {
    const value = raw?.[key];
    if (value !== undefined && value !== null && value !== '') {
      const number = Number(value);
      if (Number.isFinite(number)) return number;
    }
  }
  const value = nested?.[axis];
  if (value !== undefined && value !== null && value !== '') {
    const number = Number(value);
    if (Number.isFinite(number)) return number;
  }
  return null;
}

function normalizeAction(raw, snapshot, { readOnlyInspection = false } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "invalid_action" };
  const suppliedName = String(raw.action || raw.type || raw.name || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  const aliases = {
    press_back: "back", navigate_back: "back", go_back: "back",
    press_home: "home", go_home: "home", open_recents: "recents",
    open_notifications: "notifications", open_quick_settings: "quick_settings",
    launch: "launch_app", open_app: "launch_app", start_app: "launch_app",
    tap_at: "tap", long_press: "hold", longclick: "long_click",
    type_text: "set_text", enter_text: "set_text", input_text: "set_text",
    scroll_up: "swipe", swipe_up: "swipe", scroll_down: "swipe", swipe_down: "swipe",
    scroll_left: "swipe", swipe_left: "swipe", scroll_right: "swipe", swipe_right: "swipe"
  };
  const action = aliases[suppliedName] || suppliedName;
  if (!action) return { error: "invalid_action", reason: "action_name_required" };
  const output = { action };

  if (action === "launch_app") {
    const appName = clean(raw.appName || raw.name || raw.target?.appName, 80);
    const packageName = clean(raw.packageName || raw.package || raw.target?.packageName, 180);
    if (packageName && !/^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+$/.test(packageName)) {
      output.appName = appName || packageName;
    } else if (packageName) output.packageName = packageName;
    else output.appName = appName;
  } else if (["click", "long_click", "focus", "scroll_forward", "scroll_backward", "set_text"].includes(action)) {
    const resolved = resolveTarget(raw, snapshot);
    const node = resolved.node || null;
    const clickableAncestor = node && ["click", "long_click"].includes(action) && !node.clickable && !node.longClickable
      ? findClickableAncestor(node, Array.isArray(snapshot?.nodes) ? snapshot.nodes : [], action) : null;
    const actionNode = clickableAncestor || node;
    const proposedPath = actionNode?.path || raw.path || raw.target?.path;
    if (proposedPath !== undefined) output.path = proposedPath;
    if (action === "set_text") {
      const value = raw.text ?? raw.value ?? "";
      output.text = typeof value === "string" ? value.slice(0, 20000) : String(value).slice(0, 20000);
    }
  } else if (action === "tap" || action === "hold") {
    const point = raw.point || raw.coordinates || {};
    const x = firstCoordinate(raw, ["x", "tapX", "centerX"], point, "x");
    const y = firstCoordinate(raw, ["y", "tapY", "centerY"], point, "y");
    output.coordinateSpace = clean(raw.coordinateSpace, 40) || "normalized_1000";
    if (x !== null) output.x = x;
    if (y !== null) output.y = y;
    output.durationMs = action === "hold"
      ? Math.max(300, Math.min(3000, Number(raw.durationMs) || 700)) : 250;
  } else if (action === "swipe") {
    const nestedStart = raw.start || raw.from || (Array.isArray(raw.points) ? { x: raw.points[0]?.[0], y: raw.points[0]?.[1] } : null);
    const nestedEnd = raw.end || raw.to || (Array.isArray(raw.points) ? { x: raw.points[1]?.[0], y: raw.points[1]?.[1] } : null);
    const direction = String(raw.direction || suppliedName.replace(/^(?:scroll|swipe)_/, "") || "").toLowerCase();
    const presets = {
      up: [500, 780, 500, 260], down: [500, 260, 500, 780],
      left: [780, 500, 260, 500], right: [260, 500, 780, 500]
    };
    const defaults = presets[direction];
    const values = [
      firstCoordinate(raw, ["x1", "startX", "fromX"], nestedStart, "x"),
      firstCoordinate(raw, ["y1", "startY", "fromY"], nestedStart, "y"),
      firstCoordinate(raw, ["x2", "endX", "toX"], nestedEnd, "x"),
      firstCoordinate(raw, ["y2", "endY", "toY"], nestedEnd, "y")
    ];
    const keys = ["x1", "y1", "x2", "y2"];
    output.coordinateSpace = clean(raw.coordinateSpace, 40) || "normalized_1000";
    for (const [index, key] of keys.entries()) {
      const value = values[index] === null ? defaults?.[index] : values[index];
      if (value !== undefined && value !== null) output[key] = value;
    }
    output.durationMs = Math.max(120, Math.min(1500, Number(raw.durationMs) || 350));
  }
  return { action: output };
}

function compactTree(snapshot, { readOnlyInspection = false } = {}) {
  const nodes = Array.isArray(snapshot?.nodes) ? snapshot.nodes : [];
  const candidates = nodes.map((node, index) => ({ node, index }))
    .filter(({ node }) => node && node.visible !== false && node.enabled !== false && (
      node.clickable || node.editable || node.scrollable || node.checkable
      || node.text || node.contentDescription || node.hintText || node.resourceId
    ));
  const score = node => (node.editable ? 12 : 0) + (node.checkable ? 8 : 0)
    + (node.clickable ? 6 : 0) + (node.scrollable ? 3 : 0)
    + (node.resourceId ? 4 : 0) + (node.text ? 4 : 0)
    + (node.contentDescription ? 5 : 0) + (node.hintText ? 5 : 0)
    + (node.stateDescription ? 2 : 0);
  const selected = candidates.slice().sort((a, b) =>
    score(b.node) - score(a.node) || a.index - b.index).slice(0, 120)
    .sort((a, b) => a.index - b.index).map(entry => entry.node);
  return selected.map(node => {
    const readOnlyValue = isReadOnlyValueNode(node);
    const readOnlyValueContainer = readOnlyInspection && isReadOnlyInfoContainer(node, nodes);
    const candidateAncestor = !readOnlyValue && !node.clickable && (node.text || node.contentDescription)
      ? findClickableAncestor(node, nodes, "click") : null;
    const clickableAncestor = candidateAncestor
      && !(readOnlyInspection && isReadOnlyInfoContainer(candidateAncestor, nodes))
      ? candidateAncestor : null;
    return ({
    path: node.path,
    actionPath: clickableAncestor?.path || null,
    readOnlyValue,
    readOnlyValueContainer,
    className: clean(node.className, 70),
    text: clean(node.text, 72) || null,
    description: clean(node.contentDescription, 72) || null,
    hintText: clean(node.hintText, 100) || null,
    stateDescription: clean(node.stateDescription, 72) || null,
    inputType: Number(node.inputType) || 0,
    resourceId: clean(node.resourceId, 140) || null,
    bounds: node.bounds || null,
    clickable: Boolean((node.clickable && !readOnlyValueContainer) || clickableAncestor),
    editable: Boolean(node.editable),
    scrollable: Boolean(node.scrollable),
    checked: Boolean(node.checked),
    focused: Boolean(node.focused),
    selected: Boolean(node.selected),
    enabled: node.enabled !== false
  });
  });
}

function publicTask(task) {
  return {
    taskId: task.id,
    status: task.status,
    phase: task.phase,
    progress: task.progress,
    step: task.step,
    maxSteps: task.maxSteps || 0,
    maxDurationMs: task.maxDurationMs || 0,
    hasTimeLimit: Boolean(task.deadlineAt),
    deadlineAt: task.deadlineAt || null,
    startedAt: task.startedAt,
    updatedAt: task.updatedAt,
    events: task.events.slice(-MAX_EVENTS),
    recentActions: (task.actionTrace || []).slice(-5),
    factMemoryGroups: Array.from(new Set(
      (task.context?.facts || task.factMemoryGroups || [])
        .map(value => clean(value, 120).split(":", 1)[0].trim().toLowerCase())
        .filter(value => READ_ONLY_FACT_GROUPS.includes(value))
    )),
    reasoningEffort: task.reasoningEffort,
    contentMode: task.contentMode,
    ...(task.result ? { result: task.result } : {})
  };
}

export class GoalSessionManager {
  constructor({
    withObservation,
    getSnapshot,
    performAction,
    plan,
    verifyCompletion = null,
    taskStore = null,
    waitForChange = null,
    onTaskStart = null,
    onTaskHeartbeat = null,
    onTaskFinish = null,
    defaultReasoningEffort = "low",
    defaultContentMode = "auto",
    maxWallTimeMs = DEFAULT_WALL_TIME_MS,
    now = () => Date.now(),
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  } = {}) {
    if (typeof withObservation !== "function" || typeof getSnapshot !== "function"
        || typeof performAction !== "function" || typeof plan !== "function") {
      throw new TypeError("GoalSessionManager requires observation, snapshot, action and planner functions");
    }
    this.withObservation = withObservation;
    this.getSnapshot = getSnapshot;
    this.performAction = performAction;
    this.plan = plan;
    this.verifyCompletion = typeof verifyCompletion === "function" ? verifyCompletion : null;
    this.taskStore = taskStore || null;
    this.waitForChange = typeof waitForChange === "function" ? waitForChange : null;
    this.onTaskStart = typeof onTaskStart === "function" ? onTaskStart : null;
    this.onTaskHeartbeat = typeof onTaskHeartbeat === "function" ? onTaskHeartbeat : null;
    this.onTaskFinish = typeof onTaskFinish === "function" ? onTaskFinish : null;
    this.defaultReasoningEffort = REASONING_EFFORTS.has(defaultReasoningEffort) ? defaultReasoningEffort : "low";
    this.defaultContentMode = CONTENT_MODES.has(defaultContentMode) ? defaultContentMode : "auto";
    this.maxWallTimeMs = maxWallTimeMs;
    this.now = now;
    this.sleep = sleep;
    this.tasks = new Map();
    this.activeTaskId = null;
  }

  start(goal, { maxSteps = 0, maxDurationMs = this.maxWallTimeMs, reasoningEffort = this.defaultReasoningEffort,
    contentMode = this.defaultContentMode } = {}) {
    const rawGoal = typeof goal === "string" ? goal.trim() : "";
    if (rawGoal.length > MAX_GOAL_CHARS) {
      throw Object.assign(new Error("Goal is too long"), { code: "GOAL_TOO_LONG" });
    }
    const normalizedGoal = clean(rawGoal, MAX_GOAL_CHARS);
    if (!normalizedGoal) throw Object.assign(new Error("A goal is required"), { code: "GOAL_REQUIRED" });
    if (normalizedGoal.length > MAX_GOAL_CHARS) {
      throw Object.assign(new Error("Goal is too long"), { code: "GOAL_TOO_LONG" });
    }
    if (this.activeTaskId) {
      const active = this.tasks.get(this.activeTaskId);
      if (active && !TERMINAL.has(active.status)) {
        throw Object.assign(new Error("Another phone goal is already running"), {
          code: "GOAL_ALREADY_RUNNING", taskId: active.id
        });
      }
    }
    if (!REASONING_EFFORTS.has(reasoningEffort)) {
      throw Object.assign(new Error("Unsupported reasoning effort"), { code: "GOAL_INVALID_REASONING_EFFORT" });
    }
    if (!CONTENT_MODES.has(contentMode)) {
      throw Object.assign(new Error("Unsupported content mode"), { code: "GOAL_INVALID_CONTENT_MODE" });
    }
    // Zero means unbounded. Explicit caller limits remain optional controls,
    // never implicit product limits on a continuous goal.
    const requestedSteps = Number.isInteger(maxSteps) ? maxSteps : 0;
    const boundedSteps = requestedSteps <= 0 ? 0 : Math.min(1000000, requestedSteps);
    const requestedDuration = Number.isFinite(Number(maxDurationMs)) ? Number(maxDurationMs) : 0;
    const boundedDuration = requestedDuration <= 0 ? 0 : Math.min(30 * 24 * 60 * 60 * 1000, Math.max(1000, requestedDuration));
    const now = this.now();
    const task = {
      id: randomUUID(),
      goal: normalizedGoal,
      status: "queued",
      phase: "queued",
      progress: "Goal received",
      step: 0,
      maxSteps: boundedSteps,
      maxDurationMs: boundedDuration,
      deadlineAt: boundedDuration > 0 ? new Date(now + boundedDuration).toISOString() : null,
      reasoningEffort,
      contentMode,
      startedAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
      events: [],
      actionTrace: [],
      result: null,
      controller: new AbortController(),
      context: {
        goal: normalizedGoal,
        currentPackage: null,
        lastActions: [],
        progressNote: "Goal received",
        facts: [],
        taskPlan: null,
        ledger: createTaskLedger(normalizedGoal),
        memorySummary: "Goal started. Preserve this same objective across all app and screen transitions.",
        journal: [],
        pendingAction: null,
        lastObservationEvents: [],
        lastEventSequence: 0,
        lastEventEpoch: "",
        forceReplan: false,
        auditCount: 0,
        auditRejectedCount: 0,
        verifiedActionCount: 0,
        actionCount: 0,
        decisionCount: 0,
        noProgressSignature: null,
        noProgressCount: 0,
        noActionFingerprint: null,
        noActionCount: 0,
        invalidDecisionFingerprint: null,
        invalidDecisionCount: 0,
        rejectedActionCount: 0,
        modelRewriteCount: 0,
        plannerMs: 0,
        firstTokenMs: 0,
        maxPlannerMs: 0,
        actionMs: 0,
        snapshotMs: 0,
        successfulActions: 0,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningEffort: null
      },
      promise: null
    };
    this.tasks.set(task.id, task);
    this.activeTaskId = task.id;
    this.#event(task, "queued", "Goal received");
    void this.taskStore?.save?.(task).catch?.(() => {});
    task.promise = Promise.resolve()
      .then(() => this.onTaskStart?.(task))
      .catch(() => {})
      .then(() => this.#run(task))
      .catch(error => {
      this.#finish(task, "failed", {
        summary: "The task failed: " + clean(error?.message || String(error), 500),
        error: clean(error?.code || "GOAL_AGENT_FAILED", 80)
      });
    });
    return { taskId: task.id, status: task.status, progress: task.progress,
      reasoningEffort: task.reasoningEffort, contentMode: task.contentMode };
  }

  async restore() {
    if (!this.taskStore?.loadActive || this.activeTaskId) return { restored: 0 };
    const records = await this.taskStore.loadActive();
    if (!records.length) return { restored: 0 };
    // The manager allows one active phone goal. Resume the newest saved session;
    // older active records are left as interrupted records, never replayed.
    const saved = records[records.length - 1];
    const now = this.now();
    const savedDeadline = Date.parse(saved.deadlineAt || "");
    const absoluteDeadline = Number.isFinite(savedDeadline) ? savedDeadline : null;
    const remainingDuration = Number.isFinite(absoluteDeadline) ? Math.max(1, absoluteDeadline - now) : 0;
    const context = {
      goal: saved.goal,
      currentPackage: saved.currentPackage || null,
      lastActions: Array.isArray(saved.recentActions) ? saved.recentActions.slice(-12) : [],
      progressNote: saved.progressNote || "Resuming the same long-running goal. Inspect current phone state and reconcile the last pending action before repeating anything.",
      facts: Array.isArray(saved.facts) ? saved.facts.slice(-40) : [],
      memorySummary: saved.memorySummary || "Recovered goal. Reconcile the saved task plan, completed work and pending action before continuing.",
      taskPlan: saved.taskPlan || {
        objective: (saved.ledger || createTaskLedger(saved.goal)).objective,
        itemTarget: Number((saved.ledger || {}).itemTarget) || 0,
        itemUnit: (saved.ledger || {}).itemUnit || "",
        requirements: ((saved.ledger || createTaskLedger(saved.goal)).requirements || []).map(item => ({
          id: item.id, description: item.description, successCriteria: item.successCriteria
        }))
      },
      ledger: saved.ledger || createTaskLedger(saved.goal),
      journal: Array.isArray(saved.journal) ? saved.journal.slice(-64) : [],
      pendingAction: saved.pendingAction || null,
      lastObservationEvents: [],
      lastEventSequence: Number(saved.lastEventSequence) || 0,
      lastEventEpoch: clean(saved.lastEventEpoch, 100),
      forceReplan: false,
      auditCount: Number(saved.counters?.auditCount) || 0,
      auditRejectedCount: 0,
      verifiedActionCount: Number(saved.counters?.verifiedActionCount) || 0,
      actionCount: Number(saved.counters?.actionCount) || 0,
      decisionCount: Number(saved.counters?.decisionCount) || 0,
      successfulActions: Number(saved.counters?.successfulActions) || 0,
      plannerMs: Number(saved.counters?.plannerMs) || 0,
      actionMs: Number(saved.counters?.actionMs) || 0,
      snapshotMs: Number(saved.counters?.snapshotMs) || 0,
      noProgressSignature: null,
      noProgressCount: 0,
      noActionFingerprint: null,
      noActionCount: 0,
      invalidDecisionFingerprint: null,
      invalidDecisionCount: 0,
      rejectedActionCount: 0,
      modelRewriteCount: 0,
      firstTokenMs: 0,
      maxPlannerMs: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningEffort: saved.reasoningEffort || this.defaultReasoningEffort
    };
    const task = {
      id: saved.taskId,
      goal: saved.goal,
      status: "queued",
      phase: "queued",
      progress: "Recovering saved goal state",
      step: Number(saved.step) || 0,
      maxSteps: Number(saved.maxSteps) > 0 ? Math.min(1000000, Number(saved.maxSteps)) : 0,
      maxDurationMs: remainingDuration,
      deadlineAt: absoluteDeadline ? new Date(absoluteDeadline).toISOString() : null,
      reasoningEffort: REASONING_EFFORTS.has(saved.reasoningEffort) ? saved.reasoningEffort : this.defaultReasoningEffort,
      contentMode: CONTENT_MODES.has(saved.contentMode) ? saved.contentMode : this.defaultContentMode,
      startedAt: saved.startedAt || new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
      events: [{ at: new Date(now).toISOString(), phase: "queued", message: "Recovered after process restart" }],
      actionTrace: Array.isArray(saved.actionTrace) ? saved.actionTrace.slice(-24) : [],
      result: null,
      controller: new AbortController(),
      context,
      promise: null
    };
    this.tasks.set(task.id, task);
    this.activeTaskId = task.id;
    this.#event(task, "queued", "Recovered saved task; reconciling current screen");
    task.promise = Promise.resolve()
      .then(() => this.onTaskStart?.(task))
      .catch(() => {})
      .then(() => this.#run(task))
      .catch(error => {
      this.#finish(task, "failed", {
        summary: "The recovered task failed: " + clean(error?.message || String(error), 500),
        error: clean(error?.code || "GOAL_AGENT_FAILED", 80)
      });
    });
    return { restored: 1, taskId: task.id };
  }

  async execute(goal, options = {}) {
    const started = this.start(goal, options);
    const task = this.tasks.get(started.taskId);
    await task.promise;
    return {
      taskId: task.id,
      status: task.status,
      result: task.result
    };
  }

  status(taskId) {
    const task = this.tasks.get(String(taskId || ""));
    if (!task) return null;
    return publicTask(task);
  }

  active() {
    const task = this.activeTaskId ? this.tasks.get(this.activeTaskId) : null;
    return task && !TERMINAL.has(task.status) ? publicTask(task) : null;
  }

  recent(limit = 5) {
    const boundedLimit = Math.max(1, Math.min(10, Number.isInteger(limit) ? limit : 5));
    return Array.from(this.tasks.values())
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
      .slice(0, boundedLimit)
      .map(publicTask);
  }

  cancel(taskId) {
    const task = this.tasks.get(String(taskId || ""));
    if (!task) return { accepted: false, reason: "task_not_found" };
    if (TERMINAL.has(task.status)) return { accepted: false, reason: "task_already_finished", status: task.status };
    task.controller.abort(new Error("Cancelled by user"));
    this.#event(task, "cancelling", "Stop requested");
    return { accepted: true, taskId: task.id };
  }

  #event(task, phase, message) {
    task.phase = phase;
    task.status = TERMINAL.has(phase) ? phase : (phase === "queued" ? "queued" : "running");
    task.progress = clean(message, 220);
    task.updatedAt = new Date(this.now()).toISOString();
    task.events.push({ at: task.updatedAt, phase, message: task.progress });
    if (task.events.length > MAX_EVENTS) task.events.splice(0, task.events.length - MAX_EVENTS);
    if (task.context) {
      task.context.journal ||= [];
      task.context.journal.push({ at: task.updatedAt, kind: phase, note: task.progress, step: task.step || 0 });
      if (task.context.journal.length > 32) task.context.journal.splice(0, task.context.journal.length - 32);
    }
    if (this.taskStore?.save) void this.taskStore.save(task).catch(() => {});
  }

  async #persist(task) {
    if (this.taskStore?.save) await this.taskStore.save(task);
  }

  #finish(task, status, result) {
    if (TERMINAL.has(task.status)) return;
    task.status = status;
    this.#event(task, status, result.summary || status);
    task.result = {
      status,
      summary: clean(result.summary || status, 1000),
      actionCount: task.context?.actionCount || 0,
      decisionCount: task.context?.decisionCount || 0,
      elapsedMs: Math.max(0, this.now() - Date.parse(task.startedAt)),
      plannerMs: task.context?.plannerMs || 0,
      averagePlannerMs: task.context?.decisionCount
        ? Math.round((task.context.plannerMs || 0) / task.context.decisionCount) : 0,
      firstTokenMs: task.context?.firstTokenMs || 0,
      maxPlannerMs: task.context?.maxPlannerMs || 0,
      actionMs: task.context?.actionMs || 0,
      snapshotMs: task.context?.snapshotMs || 0,
      successfulActions: task.context?.successfulActions || 0,
      inputTokens: task.context?.inputTokens || 0,
      cachedInputTokens: task.context?.cachedInputTokens || 0,
      outputTokens: task.context?.outputTokens || 0,
      reasoningEffort: task.context?.reasoningEffort || task.reasoningEffort,
      contentMode: task.contentMode,
      maxDurationMs: task.maxDurationMs,
      auditCount: task.context?.auditCount || 0,
      auditRejectedCount: task.context?.auditRejectedCount || 0,
      verifiedActionCount: task.context?.verifiedActionCount || 0,
      completionVerified: result.completionVerified === true,
      taskPlan: task.context?.taskPlan || null,
      ledger: task.context?.ledger ? ledgerSummary(task.context.ledger) : null,
      rejectedActionCount: task.context?.rejectedActionCount || 0,
      modelRewriteCount: task.context?.modelRewriteCount || 0,
      actions: (task.actionTrace || []).slice(-8),
      ...(result.needsUserInput ? { needsUserInput: clean(result.needsUserInput, 300) } : {}),
      ...(result.error ? { error: result.error } : {})
    };
    task.factMemoryGroups = Array.from(new Set(
      (task.context?.facts || [])
        .map(value => clean(value, 120).split(":", 1)[0].trim().toLowerCase())
        .filter(value => READ_ONLY_FACT_GROUPS.includes(value))
    ));
    // Persist a text-only recovery record before releasing active context.
    void this.#persist(task).catch(() => {});
    void Promise.resolve().then(() => this.onTaskFinish?.(task)).catch(() => {});
    task.context = null;
    task.controller = null;
    task.goal = "";
    if (this.activeTaskId === task.id) this.activeTaskId = null;
    const expiry = setTimeout(() => this.tasks.delete(task.id), RESULT_TTL_MS);
    expiry.unref?.();
  }

  async #run(task) {
    const context = task.context;
    const storedDeadline = Date.parse(task.deadlineAt || "");
    const hasDeadline = Number.isFinite(storedDeadline);
    const deadline = hasDeadline ? storedDeadline : null;
    task.deadlineReached = false;
    // Only explicitly requested deadlines create a timer. Unlimited sessions
    // have no automatic cutoff and remain cancellable through the goal API.
    const deadlineTimer = hasDeadline ? setTimeout(() => {
      task.deadlineReached = true;
      task.controller?.abort(new Error("Explicit phone-goal time limit reached"));
    }, Math.max(1, storedDeadline - this.now())) : null;
    deadlineTimer?.unref?.();
    const heartbeatTimer = this.onTaskHeartbeat ? setInterval(() => {
      void Promise.resolve(this.onTaskHeartbeat(task)).catch(() => {});
    }, 60 * 1000) : null;
    heartbeatTimer?.unref?.();
    try {
      this.#event(task, "connecting", "Checking GPT-6-Luna connection");
      this.#checkActive(task, deadline);
      let initial = true;
      let deferredFingerprint = null;
      let deferredUntil = 0;
      let unchangedWaitCycles = 0;
      while (true) {
        if (deferredFingerprint) {
          const expectedFingerprint = deferredFingerprint;
          let screenChanged = false;
          if (this.waitForChange && this.now() < deferredUntil) {
            this.#checkActive(task, deadline);
            try {
              const eventResult = await this.waitForChange(
                context.lastEventSequence || 0,
                Math.max(0, Math.min(2200, deferredUntil - this.now())),
                context.lastEventEpoch || ""
              );
              updateEventCursor(context, eventResult);
              context.lastObservationEvents = (Array.isArray(eventResult?.events) ? eventResult.events : [])
                .slice(-12).map(item => ({
                  sequence: Number(item.sequence) || 0,
                  eventType: Number(item.eventType) || 0,
                  packageName: clean(item.packageName, 160),
                  className: clean(item.className, 160),
                  eventTime: Number(item.eventTime) || 0
                }));
              screenChanged = context.lastObservationEvents.length > 0;
            } catch {
              await this.sleep(Math.max(0, Math.min(350, deferredUntil - this.now())));
            }
          } else if (this.now() < deferredUntil) {
            await this.sleep(Math.max(0, Math.min(350, deferredUntil - this.now())));
          }
          deferredFingerprint = null;
          // One cheap snapshot after the event wait is enough to confirm whether
          // the UI actually changed; do not poll every 180 ms while idle.
          const quickSnapshot = await this.getSnapshot();
          updateEventCursor(context, quickSnapshot);
          if (screenFingerprint(quickSnapshot) !== expectedFingerprint) screenChanged = true;
          if (screenChanged) { unchangedWaitCycles = 0; context.noActionCount = 0; context.noActionFingerprint = null; }
          else {
            unchangedWaitCycles++;
            // An unchanged screen is not a terminal condition for a long-running
            // goal. Keep the objective alive, back off, and re-evaluate until the
            // app changes, the model identifies a blocker, or the user cancels.
            context.progressNote = clean("The screen is unchanged. Recheck the original goal, current screen and unmet requirements; choose the next action unless complete, genuinely blocked, or needing user input.", 160);
          }
          await this.#persist(task);
        }
        this.#checkActive(task, deadline);
        if (task.maxSteps > 0 && context.decisionCount >= task.maxSteps) {
          this.#finish(task, "blocked", {
            summary: "Stopped at the configured decision limit before the goal was confirmed."
          });
          return;
        }
        let cycle;
        this.#event(task, "observing", initial ? "Reading the current phone screen" : "Checking the latest phone screen");
        try {
          cycle = await this.withObservation(async observation => {
          this.#checkActive(task, deadline);
          const tree = observation.tree;
          const nodes = Array.isArray(tree?.nodes) ? tree.nodes : [];
          context.currentPackage = tree?.packageName || null;
          updateEventCursor(context, { ...tree, eventEpoch: observation.eventEpoch || tree?.eventEpoch });
          if (context.pendingAction?.awaitingObservation) {
            const pending = context.pendingAction;
            const stateChanged = pending.beforeFingerprint
              ? pending.beforeFingerprint !== screenFingerprint(tree) : null;
            const latestAction = context.lastActions.at(-1);
            if (latestAction && latestAction.action === pending.action) {
              latestAction.stateChanged = stateChanged;
              latestAction.effectStatus = stateChanged === null ? "observation_unavailable"
                : stateChanged ? "screen_changed" : "no_visible_change";
            }
            const trace = task.actionTrace.at(-1);
            if (trace && trace.action === pending.action) {
              trace.stateChanged = stateChanged;
              trace.effectStatus = latestAction?.effectStatus || "observation_unavailable";
            }
            context.journal.push({
              at: new Date(this.now()).toISOString(),
              kind: "action_effect",
              note: pending.action + " on " + clean(pending.target, 100) + " => "
                + (latestAction?.effectStatus || "observation_unavailable"),
              step: task.step
            });
            if (context.journal.length > 32) context.journal.splice(0, context.journal.length - 32);
            context.pendingAction = null;
            if (stateChanged === false) {
              const outcomeNote = "Android accepted the action, but the screen did not change visibly; inspect the latest UI before choosing again.";
              const priorContext = clean(context.progressNote, 82);
              context.progressNote = clean(priorContext ? outcomeNote + " " + priorContext : outcomeNote, 160);
            } else if (stateChanged === true && !clean(context.progressNote, 160)) {
              context.progressNote = "The screen changed after the last action; inspect the latest state and choose the next step.";
            }
            await this.#persist(task);
          }
          if (isReadOnlyInspectionGoal(context.goal)) {
            context.facts = collectReadOnlyFacts(tree, context.facts);
          }
          const decisionNumber = context.decisionCount + 1;
          this.#event(task, "planning", "GPT-6-Luna is deciding the next steps");
          const plannerArgs = {
            goal: context.goal,
            progress: context.progressNote,
            facts: context.facts.slice(-40),
            memorySummary: context.memorySummary || "",
            history: context.lastActions.slice(-12),
            step: decisionNumber,
            maxSteps: task.maxSteps,
            packageName: context.currentPackage,
            finalPackage: requiredFinalPackage(context.goal),
            tree: compactTree(tree, { readOnlyInspection: isReadOnlyInspectionGoal(context.goal) }),
            displayBounds: tree?.displayBounds || null,
            observationFreshness: {
              consistent: typeof observation.consistent === "boolean" ? observation.consistent : null,
              eventEpoch: observation.eventEpoch || tree?.eventEpoch || "",
              sequence: Number(observation.sequence ?? tree?.lastEventSequence) || 0,
              truncated: tree?.truncated === true
            },
            image: observation.screenshot.buffer,
            mimeType: observation.screenshot.mimeType,
            signal: task.controller.signal,
            reasoningEffort: task.reasoningEffort,
            contentMode: task.contentMode,
            taskPlan: context.taskPlan,
            ledger: ledgerSummary(context.ledger),
            pendingAction: context.pendingAction,
            observationEvents: context.lastObservationEvents
          };
          // Keep ordinary correction turns lean. The independent audit still runs
          // whenever the planner claims completion, before the task can finish.
          const plannerPromise = this.plan(plannerArgs);
          const auditPromise = Promise.resolve(null);
          let [response, audit] = await Promise.all([plannerPromise, auditPromise]);
          this.#checkActive(task, deadline);
          context.decisionCount++;
          if (audit) {
            context.auditCount++;
            if (Number.isFinite(audit?.timing?.totalMs)) context.auditMs = (context.auditMs || 0) + audit.timing.totalMs;
            if (Number.isFinite(audit?.usage?.input_tokens)) context.inputTokens += audit.usage.input_tokens;
            if (Number.isFinite(audit?.usage?.output_tokens)) context.outputTokens += audit.usage.output_tokens;
          }
          if (typeof response?.reasoningEffort === "string") context.reasoningEffort = response.reasoningEffort;
          if (Number.isFinite(response?.timing?.totalMs)) {
            context.plannerMs += response.timing.totalMs;
            context.maxPlannerMs = Math.max(context.maxPlannerMs, response.timing.totalMs);
          }
          if (!context.firstTokenMs && Number.isFinite(response?.timing?.firstTokenMs)) {
            context.firstTokenMs = response.timing.firstTokenMs;
          }
          if (Number.isFinite(response?.usage?.input_tokens)) context.inputTokens += response.usage.input_tokens;
          if (Number.isFinite(response?.usage?.input_tokens_details?.cached_tokens)) {
            context.cachedInputTokens += response.usage.input_tokens_details.cached_tokens;
          }
          if (Number.isFinite(response?.usage?.output_tokens)) context.outputTokens += response.usage.output_tokens;
          task.step = context.decisionCount;
          let decision = response?.decision || response;
          if (!decision || typeof decision !== "object") {
            throw Object.assign(new Error("GPT-6-Luna returned an invalid goal decision"), { code: "GOAL_INVALID_DECISION" });
          }
          if (typeof decision.memoryUpdate === "string" && decision.memoryUpdate.trim()) {
            context.memorySummary = clean(decision.memoryUpdate, 4000);
          }
          if (decision.taskPlan) {
            context.ledger = mergeTaskPlan(context.ledger, decision.taskPlan);
            context.taskPlan = {
              objective: context.ledger.objective,
              itemTarget: Number(context.ledger.itemTarget) || 0,
              itemUnit: context.ledger.itemUnit || "",
              requirements: context.ledger.requirements.map(item => ({
                id: item.id, description: item.description, successCriteria: item.successCriteria
              })),
              steps: (context.ledger.steps || []).map(item => ({ id: item.id, description: item.description }))
            };
          }
          if (decision.progressUpdate) context.ledger = applyPlannerProgress(context.ledger, decision.progressUpdate);
          let status = ["continue", "complete", "blocked", "ask_user"].includes(decision.status)
            ? decision.status : "continue";
          let auditEvidenceSatisfied = false;
          if (audit && audit.decision !== "unavailable") {
            context.ledger = applyAuditResult(context.ledger, audit);
            auditEvidenceSatisfied = audit.decision === "complete"
              && audit.confidence >= 0.82
              && audit.requirements?.length > 0
              && (audit.missing?.length || 0) === 0
              && isLedgerVerified(context.ledger);
          }

          const requiredPackageForAudit = requiredFinalPackage(context.goal);
          const completionSummary = clean(
            audit?.reason || decision.result || "The original goal was independently verified from current phone evidence.",
            1000
          );
          if (auditEvidenceSatisfied) {
            context.completionSummary = completionSummary;
            if (requiredPackageForAudit && context.currentPackage !== requiredPackageForAudit) {
              // The requested work is verified. Now perform the explicitly
              // required return-to-Trident handoff and verify the foreground app.
              status = "continue";
              context.progressNote = "The requested outcome is independently verified. Returning to Trident and verifying the final foreground app.";
              decision = {
                ...decision, status: "continue",
                progress: context.progressNote,
                actions: [{ action: "launch_app", packageName: requiredPackageForAudit }]
              };
            } else {
              return { terminal: "completed", completionVerified: true,
                summary: completionSummary, auditConfidence: audit.confidence };
            }
          }

          // A planner completion claim is provisional. With the v3 auditor
          // configured, an unavailable or negative audit cannot end the task.
          if (status === "complete" && this.verifyCompletion && !auditEvidenceSatisfied) {
            if (!audit) {
              audit = await this.verifyCompletion({
                goal: context.goal, taskPlan: context.taskPlan, memorySummary: context.memorySummary || "",
                ledger: ledgerSummary(context.ledger),
                history: context.lastActions.slice(-12), pendingAction: context.pendingAction,
                packageName: context.currentPackage,
                tree: compactTree(tree, { readOnlyInspection: isReadOnlyInspectionGoal(context.goal) }),
                image: observation.screenshot.buffer, mimeType: observation.screenshot.mimeType,
                reasoningEffort: task.reasoningEffort, signal: task.controller.signal
              }).catch(error => ({ decision: "unavailable", error: clean(error?.code || "GOAL_AUDIT_FAILED", 80) }));
              context.auditCount++;
              if (audit?.decision && audit.decision !== "unavailable") {
                context.ledger = applyAuditResult(context.ledger, audit);
              }
              auditEvidenceSatisfied = audit?.decision === "complete" && audit.confidence >= 0.82
                && audit.requirements?.length > 0 && (audit.missing?.length || 0) === 0
                && isLedgerVerified(context.ledger);
            }
            if (auditEvidenceSatisfied) {
              context.completionSummary = clean(audit.reason || decision.result || "The original goal was independently verified.", 1000);
              if (requiredPackageForAudit && context.currentPackage !== requiredPackageForAudit) {
                status = "continue";
                context.progressNote = "The requested outcome is independently verified. Returning to Trident and verifying the final foreground app.";
                decision = {
                  ...decision, status: "continue",
                  progress: context.progressNote,
                  actions: [{ action: "launch_app", packageName: requiredPackageForAudit }]
                };
              } else {
                return { terminal: "completed", completionVerified: true,
                  summary: context.completionSummary, auditConfidence: audit.confidence };
              }
            } else {
              context.auditRejectedCount++;
              // Do not abandon a long-running task because the planner made
              // several premature completion claims. Keep the goal alive and
              // redirect the next decision to the missing requirements.
              context.forceReplan = true;
              const missing = (audit?.missing || []).slice(0, 5).join("; ");
              context.progressNote = "The planner claimed completion, but the independent completion audit did not verify the whole goal"
                + (missing ? ": " + clean(missing, 400) : " from current evidence")
                + ". Re-observe and finish only the missing requirement(s). Do not repeat completed work.";
              status = "continue";
              decision = { ...decision, actions: [] };
            }
          }
          const terminalResult = clean(decision.result || "", 180);
          if (status === "complete" && terminalResult) context.completionSummary = terminalResult;
          const requiredPackage = requiredFinalPackage(context.goal);
          if (status === "complete" && requiredPackage && context.currentPackage !== requiredPackage) {
            status = "continue";
            decision.actions = [{ action: "launch_app", packageName: requiredPackage }];
            context.progressNote = "The requested work is complete. PCM is performing the required final-app handoff and will verify the foreground package before completing.";
          }
          if (typeof decision.progress === "string" && decision.progress.trim() && !context.forceReplan) {
            context.progressNote = clean(decision.progress, 160);
          }
          if (audit && audit.decision && audit.decision !== "unavailable" && !auditEvidenceSatisfied
              && audit.decision !== "complete") {
            const missing = (audit.missing || []).slice(0, 5).join("; ");
            if (missing) context.progressNote = "Independent audit says the task is not yet complete: " + clean(missing, 400)
              + ". Continue only with those missing requirements.";
          }
          await this.#persist(task);
          if (Array.isArray(decision.facts)) {
            const combined = [...context.facts];
            for (const value of decision.facts.slice(0, 40)) {
              const fact = clean(value, 180);
              if (fact && !combined.includes(fact)) combined.push(fact);
            }
            context.facts = combined.slice(-40);
            await this.#persist(task);
          }
          if (status === "complete") return { terminal: "completed", completionVerified: !this.verifyCompletion, summary: terminalResult || "Goal completed." };
          if (status === "blocked") return { terminal: "blocked", summary: terminalResult || "The task could not be completed." };
          if (status === "ask_user") return {
            terminal: "blocked",
            summary: "The task needs your input.",
            needsUserInput: clean(decision.question, 300)
          };
          const actions = Array.isArray(decision.actions) ? decision.actions : [];
          if (!actions.length) {
            if (context.forceReplan) {
              context.forceReplan = false;
              await this.#persist(task);
              return { waitMs: 0, waitForChange: false };
            }
            const fingerprint = screenFingerprint(tree);
            if (context.noActionFingerprint === fingerprint) context.noActionCount++;
            else { context.noActionFingerprint = fingerprint; context.noActionCount = 1; }
            if (!(typeof decision.progress === "string" && decision.progress.trim())) {
              context.progressNote = clean("No action was returned. Recheck the original goal, current screen and unmet requirements; choose the next action unless complete, genuinely blocked, or needing user input.", 160);
            }
            await this.#persist(task);
            if (context.noActionCount === 1) return { waitMs: 0, waitForChange: false };
            const backoffMs = Math.min(10000, 600 * (2 ** Math.min(4, context.noActionCount - 1)));
            return {
              waitMs: Math.max(backoffMs, Number(decision.waitMs) || 0),
              waitForChange: true,
              fingerprint: screenFingerprint(tree)
            };
          }
          context.forceReplan = false;
          context.noActionCount = 0;
          context.noActionFingerprint = null;
          this.#event(task, "executing", "Executing phone actions");
          const batch = await this.#executeBatch(task, actions, tree, deadline);
          if (batch.terminal) return batch;
          if (batch.noVisibleChange) {
            context.progressNote = "Android accepted the action, but the visible screen did not change. Inspect the current UI, verify whether the goal is already met, or rewrite the next action instead of assuming the previous action worked.";
          }
          const outcomes = batch.outcomes;
          unchangedWaitCycles = 0;
          context.lastActions.push(...outcomes);
          if (context.lastActions.length > 12) context.lastActions.splice(0, context.lastActions.length - 12);
          context.journal.push({ at: new Date(this.now()).toISOString(), kind: "action_batch",
            note: outcomes.map(item => item.action + ":" + (item.effectStatus || (item.success ? "executed" : "not_executed"))).join(", ").slice(0, 220),
            step: task.step });
          if (context.journal.length > 32) context.journal.splice(0, context.journal.length - 32);
          await this.#persist(task);
          const needsModelRewrite = outcomes.some(outcome => outcome.needsModelRewrite === true);
          if (!(typeof decision.progress === "string" && decision.progress.trim())
              && !batch.repeatedNoop && !batch.noVisibleChange && !needsModelRewrite) {
            context.progressNote = "Continue toward the requested goal; recent action outcomes are attached.";
          }
          return { outcomes, waitMs: Math.max(0, Math.min(1200, Number(decision.waitMs) || 0)) };
          });
        } catch (error) {
          if (error?.code !== "TRIDENT_INCONSISTENT_OBSERVATION") throw error;
          this.#checkActive(task, deadline);
          context.progressNote = "The screen changed while it was being captured. No action was taken; take a fresh paired observation and continue the same goal.";
          this.#event(task, "observing", "Screen changed during capture; taking a fresh observation");
          await this.#persist(task);
          await this.sleep(60);
          continue;
        }
        initial = false;
        if (cycle?.terminal) {
          this.#finish(task, cycle.terminal, cycle);
          return;
        }
        if (cycle?.waitForChange && cycle.fingerprint) {
          deferredFingerprint = cycle.fingerprint;
          deferredUntil = Number.isFinite(deadline) ? Math.min(deadline, this.now() + cycle.waitMs) : this.now() + cycle.waitMs;
        } else if (cycle?.waitMs > 0) await this.sleep(cycle.waitMs);
        else if (cycle && cycle.waitMs === 0) await this.sleep(0);
      }
    } catch (error) {
      if (task.deadlineReached || (Number.isFinite(deadline) && this.now() >= deadline) || error?.code === "GOAL_TIMEOUT") {
        this.#finish(task, "blocked", { summary: "The explicitly configured goal time limit expired before completion." });
      } else if (task.controller?.signal.aborted) {
        this.#finish(task, "cancelled", { summary: "The goal was stopped by the user." });
      } else {
        throw error;
      }
    } finally {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
    }
  }

  async #executeBatch(task, proposedActions, initialTree, deadline) {
    const outcomes = [];
    let snapshot = initialTree;
    let repeatedNoop = false;
    let noVisibleChange = false;
    let invalid = false;
    
    for (let index = 0; index < proposedActions.length; index++) {
      this.#checkActive(task, deadline);
      let proposed = proposedActions[index];
      const actionName = clean(proposed?.action || proposed?.type, 40).toLowerCase();
      const requiredPackage = requiredFinalPackage(task.goal);
      if (actionName === "launch_app" && requiredPackage
          && clean(proposed?.appName, 80).toLowerCase() === "trident") {
        proposed = { ...proposed, appName: "", packageName: requiredPackage };
      }

      // Each formed action is sent to Android; the returned result drives correction.
      const normalized = normalizeAction(proposed, snapshot, {
        readOnlyInspection: isReadOnlyInspectionGoal(task.goal)
      });
      if (normalized.error) {
        const targetKey = actionTargetLabel(proposed, null, snapshot);
        task.context.modelRewriteCount = (task.context.modelRewriteCount || 0) + 1;
        task.actionTrace.push({ action: actionName || "unknown", accepted: true,
          status: "needs_model_rewrite", target: targetKey, error: normalized.error });
        if (task.actionTrace.length > 8) task.actionTrace.splice(0, task.actionTrace.length - 8);
        const feedback = "The proposal was accepted for adaptation, but could not be mapped to a phone operation (" + normalized.error
          + "). Inspect the current screen and rewrite this action using a supported operation and the latest visible target/coordinates. Do not repeat the same malformed fields.";
        outcomes.push({ action: actionName || "unknown", target: targetKey,
          outcome: "Model rewrite requested: " + normalized.error,
          accepted: true, status: "needs_model_rewrite", needsModelRewrite: true,
          ok: false, success: false, stateChanged: false, error: normalized.error, feedback });
        task.context.progressNote = feedback;
        break;
      }

      const action = normalized.action;
      const targetKey = actionTargetLabel(proposed, action, snapshot);
      const targetContext = actionLocation(action, snapshot);
      const beforeSnapshot = snapshot;
      const beforeFingerprint = screenFingerprint(snapshot);
      const expectedEffect = clean(proposed?.expectedEffect || proposed?.expected_result, 240);
      task.context.pendingAction = {
        action: action.action, target: targetKey, expectedEffect, beforeFingerprint,
        ...targetContext,
        createdAt: new Date(this.now()).toISOString()
      };
      await this.#persist(task);
      const actionStarted = this.now();
      let actionResult;
      try {
        actionResult = await this.performAction(action);
        if (!actionResult || typeof actionResult !== "object" || actionResult.ok !== true
            || actionResult.performed === false || actionResult.dispatchAccepted === false) {
          throw Object.assign(new Error(clean(actionResult?.message || actionResult?.reason
            || "Android did not perform the requested action", 180)), {
            code: clean(actionResult?.error || "ACTION_NOT_CONFIRMED", 80)
          });
        }
        task.context.actionMs += Math.max(0, this.now() - actionStarted);

        task.context.actionCount++;
        task.context.successfulActions++;
        task.actionTrace.push({ action: action.action, success: true, target: targetKey, ...targetContext });
        if (task.actionTrace.length > 8) task.actionTrace.splice(0, task.actionTrace.length - 8);
        outcomes.push({
          action: action.action,
          target: targetKey,
          ...targetContext,
          outcome: action.action === "set_text" ? "Entered text into a matched field"
            : "Performed " + action.action,
          ok: true,
          success: true,
          stateChanged: null,
          effectStatus: "awaiting_fresh_observation",
          ...(actionResult.foregroundConfirmed === true ? {
            foregroundConfirmed: true,
            foregroundPackage: String(actionResult.foregroundPackage || actionResult.packageName || "")
          } : {})
        });
      } catch (error) {
        task.context.actionMs += Math.max(0, this.now() - actionStarted);
        const failureCode = clean(error?.code || "ACTION_FAILED", 80);
        const failureMessage = clean(error?.message || "Android did not confirm that the action was performed", 220);
        task.context.modelRewriteCount = (task.context.modelRewriteCount || 0) + 1;
        task.actionTrace.push({ action: action.action, accepted: true, executed: false,
          status: "needs_model_rewrite", target: targetKey, error: failureCode, ...targetContext });
        if (task.actionTrace.length > 8) task.actionTrace.splice(0, task.actionTrace.length - 8);
        const feedback = "Android execution feedback for the accepted " + action.action + " proposal: " + failureCode
          + " (" + failureMessage + "). Inspect the latest screen and rewrite the next action; do not assume this operation succeeded or blindly repeat it.";
        outcomes.push({ action: action.action, target: targetKey, ...targetContext,
          outcome: "Execution feedback sent to model: " + failureCode,
          accepted: true, status: "needs_model_rewrite", needsModelRewrite: true,
          ok: false, success: false, stateChanged: false, error: failureCode, feedback });
        task.context.progressNote = feedback;
        task.context.pendingAction = null;
        await this.#persist(task);
        break;
      }

      task.context.pendingAction.awaitingObservation = true;
      await this.#persist(task);

      // launchAndVerifyForeground already returns an Android-confirmed package.
      if (action.action === "launch_app" && requiredPackage
          && action.packageName === requiredPackage
          && actionResult?.foregroundConfirmed === true
          && (actionResult.foregroundPackage || actionResult.packageName) === requiredPackage) {
        task.context.pendingAction = null;
        return {
          outcomes,
          invalid,
          terminal: "completed",
          completionVerified: Boolean(task.context?.completionSummary),
          summary: task.context?.completionSummary || "Goal completed; required final app foreground was verified."
        };
      }


    }
    return { outcomes, repeatedNoop, noVisibleChange, invalid };
  }

  #checkActive(task, deadline = null) {
    if (task.controller?.signal.aborted) throw new Error("Goal cancelled");
    if (Number.isFinite(deadline) && this.now() >= deadline) {
      throw Object.assign(new Error("Explicit goal time budget expired"), { code: "GOAL_TIMEOUT" });
    }
  }
}

export { compactTree, normalizeAction, resolveTarget, publicTask };
