export async function withGoalObservation({
  trident,
  adb,
  callback,
  isFallbackError,
  setSnapshotSource = () => {}
} = {}) {
  if (!trident || !adb || typeof callback !== "function" || typeof isFallbackError !== "function") {
    throw new TypeError("withGoalObservation requires Trident, ADB, a callback and a fallback predicate");
  }

  try {
    const paired = await trident.observe({ mode: "fast" });
    setSnapshotSource("trident-accessibility");
    try {
      return await callback({
        tree: paired.tree,
        screenshot: paired.screenshot,
        device: paired.device,
        capturedAt: paired.capturedAt,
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

  // Compatibility path for APKs that do not expose paired capture.
  const [treeResult, imageResult] = await Promise.allSettled([
    trident.snapshot({ mode: "fast" }),
    trident.captureScreenshot()
  ]);
  if (treeResult.status === "fulfilled") {
    const tree = treeResult.value;
    setSnapshotSource("trident-accessibility");
    if (imageResult.status === "fulfilled") {
      const captured = imageResult.value;
      try {
        return await callback({
          tree, screenshot: captured.screenshot, device: captured.device,
          capturedAt: tree.capturedAt || captured.capturedAt,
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
      tree, screenshot: observation.screenshot, device: observation.device,
      capturedAt: tree.capturedAt || observation.capturedAt,
      eventEpoch: tree.eventEpoch || "",
      sequence: Number(tree.lastEventSequence) || 0,
      consistent: null,
      hierarchySource: "trident-accessibility+adb-screenshot-backup"
    }));
  }

  if (imageResult.status === "fulfilled") {
    const bytes = imageResult.value?.screenshot?.buffer;
    if (Buffer.isBuffer(bytes)) bytes.fill(0);
  }
  if (!isFallbackError(treeResult.reason)) throw treeResult.reason;
  setSnapshotSource("uiautomator-fallback");
  return adb.withObservation(observation => {
    const root = observation.elements.find(node => Array.isArray(node.path) && node.path.length === 0);
    const bounds = root?.bounds;
    return callback({
      tree: {
        ok: true,
        packageName: root?.packageName || null,
        capturedAt: observation.capturedAt,
        nodeCount: observation.elements.length,
        nodes: observation.elements,
        displayBounds: bounds
          ? { left: bounds.left, top: bounds.top, right: bounds.right, bottom: bounds.bottom }
          : null,
        hierarchySource: "uiautomator-fallback"
      },
      screenshot: observation.screenshot,
      device: observation.device,
      capturedAt: observation.capturedAt,
      eventEpoch: "",
      sequence: 0,
      consistent: null,
      hierarchySource: "uiautomator-fallback"
    });
  });
}
