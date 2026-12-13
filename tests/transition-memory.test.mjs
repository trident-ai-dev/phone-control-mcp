import test from "node:test";
import assert from "node:assert/strict";
import { TransitionMemory, screenFingerprint } from "../src/runtime/transition-memory.mjs";

function snapshot({ text = "Settings", pkg = "com.android.settings", capturedAt = 1 } = {}) {
  return {
    ok: true,
    packageName: pkg,
    capturedAt,
    nodes: [
      { path: [], className: "android.view.View", text: "", visible: true },
      { path: [0], className: "android.widget.TextView", resourceId: "settings:title", text, clickable: true, visible: true }
    ]
  };
}

test("screen fingerprints ignore capture timestamps but react to real screen content", () => {
  assert.equal(screenFingerprint(snapshot({ capturedAt: 1 })), screenFingerprint(snapshot({ capturedAt: 999 })));
  assert.notEqual(screenFingerprint(snapshot()), screenFingerprint(snapshot({ text: "Network" })));
});

test("transition prediction requires repeated evidence and verifies the actual next screen", () => {
  const memory = new TransitionMemory();
  const before = snapshot({ text: "Open network settings" });
  const action = { action: "click", path: [0] };
  const after = snapshot({ text: "Wi-Fi" });

  assert.equal(memory.predict(before, action).available, false);
  memory.record(before, action, after);
  assert.equal(memory.predict(before, action).available, false);
  memory.record(before, action, after);

  const prediction = memory.predict(before, action);
  assert.equal(prediction.available, true);
  assert.equal(prediction.confidence, 1);
  assert.deepEqual(prediction.expectedScreen, {
    packageName: "com.android.settings",
    controls: ["Wi-Fi"]
  });

  const verified = memory.record(before, action, snapshot({ text: "Wi-Fi" }));
  assert.equal(verified.predictionAvailable, true);
  assert.equal(verified.predictionMatched, true);

  const mismatch = memory.record(before, action, snapshot({ text: "Bluetooth" }));
  assert.equal(mismatch.predictionAvailable, true);
  assert.equal(mismatch.predictionMatched, false);
});

test("transition memory is bounded and never stores screenshots or full snapshots", () => {
  const memory = new TransitionMemory();
  for (let i = 0; i < 300; i++) {
    const before = snapshot({ text: "Screen " + i });
    memory.record(before, { action: "back" }, snapshot({ text: "Next " + i }));
  }
  const status = memory.status();
  assert.equal(status.entries, status.capacity);
  assert.equal(status.storage, "memory-only");
  assert.equal(status.screenshotsStored, false);
  assert.equal(status.fullSnapshotsStored, false);
});


test("transition identity separates identical controls at different child paths", () => {
  const memory = new TransitionMemory();
  const before = {
    ok: true,
    packageName: "com.android.settings",
    nodes: [
      { path: [], className: "android.view.View", visible: true },
      { path: [0], className: "android.widget.Button", resourceId: "settings:id/open", text: "Open", clickable: true, visible: true },
      { path: [1], className: "android.widget.Button", resourceId: "settings:id/open", text: "Open", clickable: true, visible: true }
    ]
  };
  const firstAction = { action: "click", path: [0] };
  const secondAction = { action: "click", path: [1] };
  const firstNext = snapshot({ text: "Wi-Fi" });
  const secondNext = snapshot({ text: "Bluetooth" });

  memory.record(before, firstAction, firstNext);
  memory.record(before, firstAction, firstNext);
  memory.record(before, secondAction, secondNext);
  memory.record(before, secondAction, secondNext);

  assert.deepEqual(memory.predict(before, firstAction).expectedScreen.controls, ["Wi-Fi"]);
  assert.deepEqual(memory.predict(before, secondAction).expectedScreen.controls, ["Bluetooth"]);
});

test("screen fingerprints include changes after node 180 and meaningful node state", () => {
  const make = (tailText, selected = false) => ({
    packageName: "com.example",
    nodes: Array.from({ length: 220 }, (_, index) => ({
      path: [index],
      className: "android.widget.TextView",
      text: index === 205 ? tailText : "same",
      selected: index === 205 && selected,
      bounds: { left: index, top: 0, right: index + 20, bottom: 20 },
      visible: true,
      enabled: true
    }))
  });
  assert.notEqual(screenFingerprint(make("tail A")), screenFingerprint(make("tail B")));
  assert.notEqual(screenFingerprint(make("same", false)), screenFingerprint(make("same", true)));
});

test("transition memory strictly caps outcomes at four even as new outcomes arrive", () => {
  const memory = new TransitionMemory();
  const before = snapshot({ text: "Choose destination" });
  for (let i = 0; i < 12; i++) {
    memory.record(before, { action: "back" }, snapshot({ text: "Destination " + i }));
    const status = memory.status();
    assert.ok(status.maxOutcomesPerTransition <= 4);
    assert.ok(status.outcomeCount <= 4);
  }
});


test("screen fingerprints include Android window identity and cannot collide on text separators", () => {
  const baseNode = {
    path: [0], clickable: true, visible: true, enabled: true,
    bounds: { left: 0, top: 0, right: 100, bottom: 40 }
  };
  const windowA = {
    packageName: "com.example", windowId: 4,
    nodes: [{ ...baseNode, resourceId: "a|b", className: "c", text: "" }]
  };
  const windowB = {
    packageName: "com.example", windowId: 4,
    nodes: [{ ...baseNode, resourceId: "a", className: "b|c", text: "" }]
  };
  const otherWindow = { ...windowA, windowId: 5 };
  assert.notEqual(screenFingerprint(windowA), screenFingerprint(windowB));
  assert.notEqual(screenFingerprint(windowA), screenFingerprint(otherWindow));
});
