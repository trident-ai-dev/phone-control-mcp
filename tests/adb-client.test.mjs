import test from "node:test";
import assert from "node:assert/strict";
import { AdbClient, PhoneControlError, parseUiHierarchy } from "../src/adb/adb-client.mjs";

const png = Buffer.from([
  0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,
  0,0,0,13,0x49,0x48,0x44,0x52,0,
  0,0,1,0,0,0,1,0,8,6,0,0,0,0,0,0,0
]);

test("parseUiHierarchy extracts text, resource IDs, bounds and interaction flags", () => {
  const xml = `<?xml version="1.0"?><hierarchy><node index="0" text="Settings" resource-id="app:id/settings" class="android.widget.Button" package="app.test" content-desc="" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" scrollable="false" bounds="[10,20][110,70]" /></hierarchy>`;
  const nodes = parseUiHierarchy(xml);
  assert.equal(nodes.length, 1);
  assert.deepEqual(nodes[0].path, []);
  assert.equal(nodes[0].text, "Settings");
  assert.equal(nodes[0].resourceId, "app:id/settings");
  assert.equal(nodes[0].clickable, true);
  assert.deepEqual(nodes[0].bounds, { left: 10, top: 20, right: 110, bottom: 70 });
});

test("parseUiHierarchy preserves nested child paths for validated fallback actions", () => {
  const xml = `<hierarchy><node text="Root" class="android.widget.FrameLayout" package="system.app" bounds="[0,0][1080,2460]"><node text="Default apps" class="android.widget.LinearLayout" clickable="true" bounds="[0,100][1080,500]"><node text="More defaults" class="android.widget.TextView" bounds="[100,200][700,300]" /></node><node text="Other" class="android.widget.TextView" bounds="[0,500][1080,600]" /></node></hierarchy>`;
  const nodes = parseUiHierarchy(xml);
  assert.deepEqual(nodes.map(value => value.path), [[], [0], [0, 0], [1]]);
  assert.equal(nodes[0].packageName, "system.app");
  assert.equal(nodes[2].text, "More defaults");
  assert.equal(nodes[1].clickable, true);
});


test("parseUiHierarchy decodes decimal and hexadecimal XML character references once", () => {
  const nodes = parseUiHierarchy(
    '<hierarchy><node text="A&#10;B &#x1F600; &#38;amp;" /></hierarchy>'
  );
  assert.equal(nodes[0].text, "A\nB 😀 &amp;");
});

test("listDevices parses connected, offline and unauthorized transports", async () => {
  const runner = async () => ({
    stdout: Buffer.from("List of devices attached\nABC123 device product:test model:Test_Phone_Model device:Test-Phone\n192.0.2.1:5555 offline\n"),
    stderr: "",
    code: 0
  });
  const client = new AdbClient({ runner });
  const devices = await client.listDevices();
  assert.equal(devices.length, 2);
  assert.equal(devices[0].state, "device");
  assert.equal(devices[0].model, "Test_Phone_Model");
  assert.equal(devices[1].state, "offline");
});

test("resolveDevice fails clearly when no authorized device exists", async () => {
  const runner = async () => ({ stdout: Buffer.from("List of devices attached\n"), stderr: "", code: 0 });
  const client = new AdbClient({ runner });
  await assert.rejects(client.resolveDevice(), error =>
    error instanceof PhoneControlError && error.code === "NO_DEVICE");
});

test("snapshotUiHierarchy returns a fresh semantic fallback tree and display bounds", async () => {
  const xml = `<hierarchy><node text="Default apps" class="android.widget.FrameLayout" package="com.google.android.permissioncontroller" bounds="[0,0][1080,2460]"><node text="More defaults" class="android.widget.TextView" clickable="true" bounds="[0,500][1080,700]" /></node></hierarchy>`;
  const runner = async (_file, args) => {
    if (args[0] === "devices") return { stdout: Buffer.from("List of devices attached\nSERIAL device model:test\n"), stderr: "", code: 0 };
    if (args.includes("uiautomator")) return { stdout: Buffer.from("dumped"), stderr: "", code: 0 };
    if (args.includes("cat")) return { stdout: Buffer.from(xml), stderr: "", code: 0 };
    return { stdout: Buffer.alloc(0), stderr: "", code: 0 };
  };
  const result = await new AdbClient({ runner }).snapshotUiHierarchy();
  assert.equal(result.packageName, "com.google.android.permissioncontroller");
  assert.equal(result.hierarchySource, "uiautomator-fallback");
  assert.deepEqual(result.displayBounds, { left: 0, top: 0, right: 1080, bottom: 2460 });
  assert.deepEqual(result.nodes[1].path, [0]);
});

test("performUiAutomatorAction taps a fresh visible node through ADB input", async () => {
  const calls = [];
  const runner = async (_file, args) => { calls.push(args); return { stdout: Buffer.alloc(0), stderr: "", code: 0 }; };
  const client = new AdbClient({ runner });
  const tree = { displayBounds: { left: 0, top: 0, right: 1080, bottom: 2460 }, nodes: [
    { path: [], bounds: { left: 0, top: 0, right: 1080, bottom: 2460 } },
    { path: [0], clickable: true, enabled: true, visible: true, bounds: { left: 100, top: 200, right: 500, bottom: 400 } }
  ] };
  const result = await client.performUiAutomatorAction("SERIAL", { action: "click", path: [0] }, tree);
  assert.equal(result.ok, true);
  assert.equal(result.via, "adb-uiautomator-fallback");
  assert.deepEqual(calls[0], ["-s", "SERIAL", "shell", "input", "tap", "300", "300"]);
});

test("performUiAutomatorAction focuses the selected edit field and replaces old text", async () => {
  const calls = [];
  const runner = async (_file, args) => { calls.push(args); return { stdout: Buffer.alloc(0), stderr: "", code: 0 }; };
  const client = new AdbClient({ runner });
  const tree = { displayBounds: { left: 0, top: 0, right: 1080, bottom: 2460 }, nodes: [
    { path: [0], editable: true, enabled: true, visible: true, password: false, text: "old",
      bounds: { left: 100, top: 200, right: 500, bottom: 400 } }
  ] };
  const result = await client.performUiAutomatorAction("SERIAL", { action: "set_text", path: [0], text: "new query" }, tree);
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [
    ["-s", "SERIAL", "shell", "input", "tap", "300", "300"],
    ["-s", "SERIAL", "shell", "input", "keyevent", "123"],
    ["-s", "SERIAL", "shell", "input", "keyevent", "67", "67", "67"],
    ["-s", "SERIAL", "shell", "input", "text", "'new%squery'"]
  ]);
});

test("performUiAutomatorAction allows password-field actions but rejects out-of-display gestures", async () => {
  let calls = 0;
  const client = new AdbClient({ runner: async () => { calls++; return { stdout: Buffer.alloc(0), stderr: "", code: 0 }; } });
  const tree = { displayBounds: { left: 0, top: 0, right: 1080, bottom: 2460 }, nodes: [
    { path: [0], password: true, enabled: true, visible: true, bounds: { left: 100, top: 100, right: 500, bottom: 200 } }
  ] };
  await client.performUiAutomatorAction("SERIAL", { action: "click", path: [0] }, tree);
  assert.equal(calls, 1, "password metadata must not prevent direct user-authorized actions");
  await assert.rejects(client.performUiAutomatorAction("SERIAL", { action: "tap", x: 1200, y: 200 }, tree),
    error => error instanceof PhoneControlError && error.code === "INVALID_ACTION");
  assert.equal(calls, 1);
});

test("withObservation zeros screenshot bytes after callback and does not persist them", async () => {
  const calls = [];
  const runner = async (_file, args) => {
    calls.push(args);
    if (args[0] === "devices") {
      return { stdout: Buffer.from("List of devices attached\nSERIAL device model:test\n"), stderr: "", code: 0 };
    }
    if (args.includes("screencap")) {
      return { stdout: Buffer.from(png), stderr: "", code: 0 };
    }
    if (args.includes("uiautomator")) {
      return { stdout: Buffer.from("dumped"), stderr: "", code: 0 };
    }
    if (args.includes("cat")) {
      return { stdout: Buffer.from('<hierarchy><node text="Home" clickable="true" bounds="[0,0][100,100]" /></hierarchy>'), stderr: "", code: 0 };
    }
    return { stdout: Buffer.alloc(0), stderr: "", code: 0 };
  };
  const client = new AdbClient({ runner });
  let imageReference;
  const result = await client.withObservation(async observation => {
    imageReference = observation.screenshot.buffer;
    assert.equal(observation.elements[0].text, "Home");
    assert.equal(observation.screenshot.buffer[0], 0x89);
    return { nodeCount: observation.elements.length, byteLength: observation.screenshot.byteLength };
  });
  assert.deepEqual(result, { nodeCount: 1, byteLength: png.length });
  assert.ok(imageReference.every(byte => byte === 0));
  assert.ok(calls.some(args => args.includes("screencap")));
  assert.ok(calls.some(args => args.includes("uiautomator")));
  assert.ok(calls.some(args => args.includes("rm")));
});

test("invalid screenshot is zeroed and rejected", async () => {
  const runner = async () => ({ stdout: Buffer.from("not png"), stderr: "", code: 0 });
  const client = new AdbClient({ runner });
  await assert.rejects(client.captureScreenshot("SERIAL"), error =>
    error instanceof PhoneControlError && error.code === "INVALID_SCREENSHOT");
});

test("withScreenshot zeros the in-memory PNG after its callback", async () => {
  const image = Buffer.from(png);
  const runner = async (_file, args) => {
    if (args[0] === "devices") {
      return { stdout: Buffer.from("List of devices attached\nSERIAL device model:test\n"), stderr: "", code: 0 };
    }
    if (args.includes("screencap")) return { stdout: image, stderr: "", code: 0 };
    return { stdout: Buffer.alloc(0), stderr: "", code: 0 };
  };
  const client = new AdbClient({ runner });
  let reference;
  const result = await client.withScreenshot(async observation => {
    reference = observation.screenshot.buffer;
    assert.equal(reference[0], 0x89);
    return { bytes: observation.screenshot.byteLength };
  });
  assert.equal(result.bytes, image.length);
  assert.ok(reference.every(byte => byte === 0));
});

test("withObservation zeros screenshot even when UI hierarchy parsing fails", async () => {
  const image = Buffer.from(png);
  const runner = async (_file, args) => {
    if (args[0] === "devices") {
      return { stdout: Buffer.from("List of devices attached\nSERIAL device model:test\n"), stderr: "", code: 0 };
    }
    if (args.includes("screencap")) return { stdout: image, stderr: "", code: 0 };
    if (args.includes("uiautomator")) return { stdout: Buffer.from("dumped"), stderr: "", code: 0 };
    if (args.includes("cat")) return { stdout: Buffer.from("not an XML hierarchy"), stderr: "", code: 0 };
    return { stdout: Buffer.alloc(0), stderr: "", code: 0 };
  };
  const client = new AdbClient({ runner });
  await assert.rejects(client.withObservation(async () => null), error =>
    error instanceof PhoneControlError && error.code === "UI_TREE_INVALID");
  assert.ok(image.every(byte => byte === 0));
});

test("withScreenshot zeros the screenshot buffer when the vision callback rejects", async () => {
  const image = Buffer.from(png);
  const runner = async (_file, args) => {
    if (args[0] === "devices") {
      return { stdout: Buffer.from("List of devices attached\nSERIAL device model:test\n"), stderr: "", code: 0 };
    }
    if (args.includes("screencap")) return { stdout: image, stderr: "", code: 0 };
    return { stdout: Buffer.alloc(0), stderr: "", code: 0 };
  };
  const client = new AdbClient({ runner });
  let reference;
  await assert.rejects(client.withScreenshot(async observation => {
    reference = observation.screenshot.buffer;
    throw new Error("simulated provider 503");
  }), /simulated provider 503/);
  assert.ok(reference.every(byte => byte === 0));
});


test("withScreenshot applies its short device-discovery deadline before attempting capture", async () => {
  const seen = [];
  const client = new AdbClient({ runner: async (_command, args, options) => {
    seen.push({ args, timeoutMs: options.timeoutMs });
    if (args[0] === "devices") return { stdout: Buffer.from("List of devices attached\\n"), stderr: "", code: 0 };
    throw new Error("capture should not run without a device");
  } });
  await assert.rejects(client.withScreenshot(async () => {}, { deviceTimeoutMs: 3500 }),
    error => error instanceof PhoneControlError && error.code === "NO_DEVICE");
  assert.equal(seen[0].timeoutMs, 3500);
});


test("ADB fallback refuses to scroll an invisible or disabled scroll container", async () => {
  let calls = 0;
  const client = new AdbClient({
    runner: async () => {
      calls++;
      return { stdout: Buffer.alloc(0), stderr: "", code: 0 };
    }
  });
  const snapshot = {
    displayBounds: { left: 0, top: 0, right: 100, bottom: 100 },
    nodes: [{
      path: [0], scrollable: true, enabled: false, visible: false,
      bounds: { left: 0, top: 0, right: 100, bottom: 100 }
    }]
  };
  await assert.rejects(
    client.performUiAutomatorAction("SERIAL", { action: "scroll_forward", path: [0] }, snapshot),
    error => error instanceof PhoneControlError && error.code === "INVALID_ACTION"
  );
  assert.equal(calls, 0);
});

test("getDeviceProperties reads all properties in one shell round trip", async () => {
  const calls = [];
  const runner = async (_file, args) => {
    calls.push(args);
    return {
      stdout: Buffer.from("[ro.product.manufacturer]: [Google]\n[ro.product.model]: [Pixel 9]\n[ro.build.version.sdk]: [36]\n[unrelated.prop]: [ignored]\n"),
      stderr: "", code: 0
    };
  };
  const props = await new AdbClient({ runner }).getDeviceProperties("SERIAL");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ["-s", "SERIAL", "shell", "getprop"]);
  assert.equal(props["ro.product.manufacturer"], "Google");
  assert.equal(props["ro.product.model"], "Pixel 9");
  assert.equal(props["ro.build.version.sdk"], "36");
  assert.equal(props["ro.hardware"], null);
  assert.equal("unrelated.prop" in props, false);
});

test("performUiAutomatorAction maps normalized_1000 taps into display pixels", async () => {
  const calls = [];
  const client = new AdbClient({ runner: async (_file, args) => { calls.push(args); return { stdout: Buffer.alloc(0), stderr: "", code: 0 }; } });
  const tree = { displayBounds: { left: 0, top: 0, right: 1080, bottom: 2400 }, nodes: [] };
  await client.performUiAutomatorAction("SERIAL", { action: "tap", coordinateSpace: "normalized_1000", x: 500, y: 250 }, tree);
  assert.deepEqual(calls[0], ["-s", "SERIAL", "shell", "input", "tap", "540", "600"]);
});

test("performUiAutomatorAction resolves direction-only swipes against the display", async () => {
  const calls = [];
  const client = new AdbClient({ runner: async (_file, args) => { calls.push(args); return { stdout: Buffer.alloc(0), stderr: "", code: 0 }; } });
  const tree = { displayBounds: { left: 0, top: 0, right: 1000, bottom: 2000 }, nodes: [] };
  await client.performUiAutomatorAction("SERIAL", { action: "swipe", direction: "up", durationMs: 300 }, tree);
  assert.deepEqual(calls[0], ["-s", "SERIAL", "shell", "input", "swipe", "500", "1500", "500", "500", "300"]);
  await assert.rejects(
    client.performUiAutomatorAction("SERIAL", { action: "swipe", direction: "sideways" }, tree),
    error => error instanceof PhoneControlError && error.code === "INVALID_ACTION"
  );
});

test("withObservation starts screenshot and hierarchy capture concurrently", async () => {
  let started = 0;
  let releaseScreenshot;
  let releaseHierarchy;
  const screenshotGate = new Promise(resolve => { releaseScreenshot = resolve; });
  const hierarchyGate = new Promise(resolve => { releaseHierarchy = resolve; });
  const runner = async (_file, args) => {
    if (args[0] === "devices") return { stdout: Buffer.from("List of devices attached\nSERIAL device model:test\n"), stderr: "", code: 0 };
    if (args.includes("screencap")) { started++; await screenshotGate; return { stdout: Buffer.from(png), stderr: "", code: 0 }; }
    if (args.includes("uiautomator")) { started++; await hierarchyGate; return { stdout: Buffer.from("dumped"), stderr: "", code: 0 }; }
    if (args.includes("cat")) return { stdout: Buffer.from('<hierarchy><node text="Home" bounds="[0,0][10,10]" /></hierarchy>'), stderr: "", code: 0 };
    return { stdout: Buffer.alloc(0), stderr: "", code: 0 };
  };
  const client = new AdbClient({ runner });
  const pending = client.withObservation(async observation => observation.elements[0].text);
  for (let i = 0; i < 50 && started < 2; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(started, 2, "both captures must be in flight before either finishes");
  releaseScreenshot();
  releaseHierarchy();
  assert.equal(await pending, "Home");
});

test("performUiAutomatorAction shell-quotes text with metacharacters and keeps literal percent signs", async () => {
  const calls = [];
  const client = new AdbClient({ runner: async (_file, args) => { calls.push(args); return { stdout: Buffer.alloc(0), stderr: "", code: 0 }; } });
  const tree = { displayBounds: { left: 0, top: 0, right: 1080, bottom: 2400 }, nodes: [
    { path: [0], editable: true, enabled: true, visible: true, text: "", bounds: { left: 0, top: 0, right: 100, bottom: 100 } }
  ] };
  await client.performUiAutomatorAction("SERIAL", { action: "set_text", path: [0], text: "a&b; it's 50% $HOME" }, tree);
  assert.deepEqual(calls.at(-1), ["-s", "SERIAL", "shell", "input", "text", "'a&b;%sit'\\''s%s50%%s$HOME'"]);
});
