import { createHash } from "node:crypto";

const MAX_TRANSITIONS = 256;
const MAX_OUTCOMES_PER_TRANSITION = 4;
const MAX_LABELS = 12;

function short(value, limit = 100) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, limit) : "";
}

function hash(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

function pathKey(path) {
  return Array.isArray(path) ? path.join(".") : "";
}

function nodeSignature(node) {
  const bounds = node?.bounds;
  const normalizedBounds = bounds
    && ["left", "top", "right", "bottom"].every(key => Number.isFinite(Number(bounds[key])))
    ? [bounds.left, bounds.top, bounds.right, bounds.bottom].map(value => Math.round(Number(value)))
    : null;
  // Serialize the tuple instead of delimiter-joining user-visible strings;
  // labels can contain separators and must not create ambiguous signatures.
  return JSON.stringify([
    short(node?.resourceId, 100),
    short(node?.className, 80),
    short(node?.text, 100),
    short(node?.contentDescription, 100),
    Boolean(node?.clickable),
    Boolean(node?.scrollable),
    Boolean(node?.editable),
    node?.checkedState ?? null,
    Boolean(node?.longClickable),
    Boolean(node?.checkable),
    Boolean(node?.focused),
    Boolean(node?.selected),
    Boolean(node?.password),
    normalizedBounds
  ]);
}

export function screenFingerprint(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.nodes)) return null;
  // Trident fast trees return at most 360 relevant nodes. Include that complete
  // bounded response so differences late in a large screen are not discarded.
  const nodes = snapshot.nodes.slice(0, 360).map(node => ({
    p: pathKey(node?.path),
    s: nodeSignature(node),
    v: node?.visible !== false,
    e: node?.enabled !== false
  }));
  return hash(JSON.stringify({
    packageName: short(snapshot.packageName, 160),
    windowId: Number.isInteger(snapshot.windowId) ? snapshot.windowId : null,
    displayBounds: snapshot.displayBounds || null,
    nodes
  }));
}

function actionIdentity(snapshot, action) {
  const type = short(action?.action, 32).toLowerCase();
  if (!type) return "unknown";
  if (Array.isArray(action?.path)) {
    const target = snapshot?.nodes?.find(node => pathKey(node?.path) === pathKey(action.path));
    return hash(type + "|path=" + pathKey(action.path) + "|" + nodeSignature(target));
  }
  if (type === "tap" || type === "hold") {
    return hash(type + "|" + Math.round((Number(action.x) || 0) / 64) + "|" + Math.round((Number(action.y) || 0) / 64));
  }
  if (type === "swipe") {
    return hash(type + "|" + Math.round((Number(action.x1) || 0) / 96) + "|" + Math.round((Number(action.y1) || 0) / 96) + "|" + Math.round((Number(action.x2) || 0) / 96) + "|" + Math.round((Number(action.y2) || 0) / 96));
  }
  return hash(type);
}

function previewSnapshot(snapshot) {
  const labels = [];
  for (const node of snapshot?.nodes || []) {
    const label = short(node?.text || node?.contentDescription || node?.resourceId, 90);
    if (label && node?.visible !== false && labels.length < MAX_LABELS && !labels.includes(label)) labels.push(label);
  }
  return {
    packageName: short(snapshot?.packageName, 160) || null,
    controls: labels
  };
}

/**
 * Small, in-memory transition experience. It stores only fingerprints and
 * short next-screen labels, never screenshots or complete Accessibility trees.
 * A prediction becomes eligible only after the exact transition was observed
 * twice, and the caller must still verify the actual next screen.
 */
export class TransitionMemory {
  #transitions = new Map();

  predict(before, action) {
    const beforeHash = screenFingerprint(before);
    if (!beforeHash) return { available: false, reason: "missing_before_snapshot" };
    const key = beforeHash + ":" + actionIdentity(before, action);
    const entry = this.#transitions.get(key);
    if (!entry) return { available: false, reason: "transition_not_seen" };
    this.#touch(key, entry);
    const outcomes = [...entry.outcomes.values()].sort((a, b) => b.count - a.count);
    const best = outcomes[0];
    const observations = outcomes.reduce((sum, item) => sum + item.count, 0);
    if (!best || best.count < 2) {
      return { available: false, reason: "insufficient_repeated_evidence", observations };
    }
    return {
      available: true,
      confidence: Number((best.count / observations).toFixed(3)),
      observations,
      expectedFingerprint: best.nextFingerprint,
      expectedScreen: best.preview
    };
  }

  record(before, action, after) {
    const beforeHash = screenFingerprint(before);
    const afterHash = screenFingerprint(after);
    if (!beforeHash || !afterHash || !action || typeof action !== "object") {
      return { recorded: false, reason: "incomplete_transition" };
    }
    const key = beforeHash + ":" + actionIdentity(before, action);
    const prediction = this.predict(before, action);
    const preview = previewSnapshot(after);
    let entry = this.#transitions.get(key);
    if (!entry) entry = { outcomes: new Map(), lastUsedAt: Date.now() };
    const prior = entry.outcomes.get(afterHash);
    entry.outcomes.set(afterHash, {
      count: (prior?.count || 0) + 1,
      preview,
      nextFingerprint: afterHash,
      lastSeenAt: Date.now()
    });
    if (entry.outcomes.size > MAX_OUTCOMES_PER_TRANSITION) {
      // Never evict the outcome being recorded. Drop the least-supported,
      // least-recently-seen alternative so the configured cap is always strict.
      const evictable = [...entry.outcomes.entries()]
        .filter(([fingerprint]) => fingerprint !== afterHash)
        .sort((a, b) => a[1].count - b[1].count || a[1].lastSeenAt - b[1].lastSeenAt);
      if (evictable.length) entry.outcomes.delete(evictable[0][0]);
    }
    entry.lastUsedAt = Date.now();
    this.#touch(key, entry);
    return {
      recorded: true,
      predictionAvailable: prediction.available,
      predictionMatched: prediction.available ? prediction.expectedFingerprint === afterHash : null,
      actualFingerprint: afterHash
    };
  }

  #touch(key, entry) {
    this.#transitions.delete(key);
    this.#transitions.set(key, entry);
    while (this.#transitions.size > MAX_TRANSITIONS) {
      this.#transitions.delete(this.#transitions.keys().next().value);
    }
  }

  status() {
    let observations = 0;
    let predictable = 0;
    let outcomeCount = 0;
    let maxOutcomesPerTransition = 0;
    for (const entry of this.#transitions.values()) {
      outcomeCount += entry.outcomes.size;
      maxOutcomesPerTransition = Math.max(maxOutcomesPerTransition, entry.outcomes.size);
      for (const outcome of entry.outcomes.values()) observations += outcome.count;
      if ([...entry.outcomes.values()].some(outcome => outcome.count >= 2)) predictable++;
    }
    return {
      entries: this.#transitions.size,
      observations,
      outcomeCount,
      maxOutcomesPerTransition,
      predictableTransitions: predictable,
      capacity: MAX_TRANSITIONS,
      storage: "memory-only",
      screenshotsStored: false,
      fullSnapshotsStored: false
    };
  }

  clear() {
    this.#transitions.clear();
  }
}
