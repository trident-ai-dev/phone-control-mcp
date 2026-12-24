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
    short(node?.text, 100).replace(/\b\d{1,2}:\d{2}:\d{2}\b/g, "<time>"),
    short(node?.contentDescription, 100).replace(/\b\d{1,2}:\d{2}:\d{2}\b/g, "<time>"),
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
  // Compute a one-shot fingerprint only; no snapshots or fingerprints are retained.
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

