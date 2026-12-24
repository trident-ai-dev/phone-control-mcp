import assert from "node:assert/strict";
import test from "node:test";
import { withGoalObservation } from "../src/runtime/goal-observation.mjs";

const failure = code => Object.assign(new Error(code), { code });

test("goal observation keeps the Trident tree and falls back to an ADB screenshot on API 29", async () => {
  const calls = [];
  const tree = { ok: true, packageName: "com.phone.local", lastEventSequence: 19,
    nodes: [{ path: [], text: "API 29 screen" }] };
  const screenshot = { buffer: Buffer.from("png-bytes"), mimeType: "image/png", byteLength: 9 };
  let snapshotSource = "";
  const observation = await withGoalObservation({
    trident: {
      observe: async () => { calls.push("paired"); throw failure("TRIDENT_OBSERVATION_UNSUPPORTED"); },
      snapshot: async () => { calls.push("tree"); return tree; },
      captureScreenshot: async () => { calls.push("native-screenshot"); throw failure("TRIDENT_SCREENSHOT_UNSUPPORTED"); }
    },
    adb: {
      withScreenshot: async callback => {
        calls.push("adb-screenshot");
        return callback({ screenshot, device: { serial: "MOCK" }, capturedAt: "api29-time" });
      },
      withObservation: async () => { throw new Error("ADB tree fallback should not be used"); }
    },
    callback: value => value,
    isFallbackError: error => error?.code === "TRIDENT_TIMEOUT",
    setSnapshotSource: value => { snapshotSource = value; }
  });

  assert.deepEqual(calls, ["paired", "tree", "native-screenshot", "adb-screenshot"]);
  assert.equal(observation.tree, tree);
  assert.equal(observation.tree.nodes[0].text, "API 29 screen");
  assert.equal(observation.screenshot, screenshot);
  assert.equal(observation.hierarchySource, "trident-accessibility+adb-screenshot-backup");
  assert.equal(observation.consistent, null);
  assert.equal(observation.sequence, 19);
  assert.equal(snapshotSource, "trident-accessibility");
});

test("goal observation does not convert unrelated paired-capture errors into compatibility fallback", async () => {
  const calls = [];
  await assert.rejects(withGoalObservation({
    trident: {
      observe: async () => { calls.push("paired"); throw failure("TRIDENT_INVALID_RESPONSE"); },
      snapshot: async () => { calls.push("tree"); return {}; },
      captureScreenshot: async () => { calls.push("native-screenshot"); return {}; }
    },
    adb: {
      withScreenshot: async () => { calls.push("adb-screenshot"); },
      withObservation: async () => { calls.push("adb-observation"); }
    },
    callback: value => value,
    isFallbackError: error => error?.code === "TRIDENT_TIMEOUT"
  }), error => error?.code === "TRIDENT_INVALID_RESPONSE");
  assert.deepEqual(calls, ["paired"]);
});
