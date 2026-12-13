import test from "node:test";
import assert from "node:assert/strict";
import { TridentBridgeClient } from "../src/adb/trident-bridge.mjs";
import { PhoneControlError } from "../src/adb/adb-client.mjs";

test("Trident status parses a live service response", async () => {
  const client = new TridentBridgeClient({
    fetchImpl: async () => new Response(JSON.stringify({
      ok: true,
      serviceRunning: true,
      endpoint: "192.0.2.197:35855",
      endpointReachable: true,
      wirelessDebugging: true,
      accessibilityConnected: true
    }))
  });
  const status = await client.status();
  assert.equal(status.accessibilityConnected, true);
  assert.equal(status.endpointReachable, true);
});

test("Trident captures a native JPEG screenshot through its binary endpoint", async () => {
  let request;
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const client = new TridentBridgeClient({ fetchImpl: async (url, options) => {
    request = { url, method: options.method, accept: options.headers.accept };
    return new Response(jpeg, { status: 200, headers: { "content-type": "image/jpeg" } });
  } });
  const observation = await client.captureScreenshot();
  assert.deepEqual(request, {
    url: "http://127.0.0.1:18765/accessibility/screenshot",
    method: "GET",
    accept: "image/jpeg, application/json"
  });
  assert.equal(observation.screenshot.mimeType, "image/jpeg");
  assert.equal(observation.screenshot.byteLength, 4);
  assert.deepEqual(observation.screenshot.buffer, jpeg);
});

test("Trident withScreenshot zeroes native screenshot bytes after its callback", async () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const client = new TridentBridgeClient({ fetchImpl: async () =>
    new Response(jpeg, { status: 200, headers: { "content-type": "image/jpeg" } }) });
  const result = await client.withScreenshot(async observation => ({
    type: observation.screenshot.mimeType,
    bytes: observation.screenshot.byteLength,
    firstByte: observation.screenshot.buffer[0]
  }));
  assert.deepEqual(result, { type: "image/jpeg", bytes: 4, firstByte: 0xff });
});

test("Trident rejects a screenshot response that is not a valid JPEG", async () => {
  const client = new TridentBridgeClient({ fetchImpl: async () =>
    new Response("not-image", { status: 200, headers: { "content-type": "text/plain" } }) });
  await assert.rejects(client.captureScreenshot(),
    error => error instanceof PhoneControlError && error.code === "TRIDENT_INVALID_SCREENSHOT");
});

test("Trident snapshot validates and returns a structured node tree", async () => {
  const expected = {
    ok: true,
    packageName: "app.test",
    nodeCount: 1,
    nodes: [{ id: "[0]", path: [0], text: "Home", clickable: true, password: false }]
  };
  const client = new TridentBridgeClient({
    fetchImpl: async () => new Response(JSON.stringify(expected))
  });
  let requestedUrl = "";
  const fastClient = new TridentBridgeClient({
    fetchImpl: async url => {
      requestedUrl = url;
      return new Response(JSON.stringify(expected));
    }
  });
  const tree = await fastClient.snapshot();
  assert.equal(requestedUrl, "http://127.0.0.1:18765/accessibility/tree/fast");
  assert.equal(tree.packageName, "app.test");
  assert.equal(tree.nodes[0].text, "Home");
});

test("Trident action posts a validated node path without credential-screen restrictions", async () => {
  let received;
  const currentTree = { ok: true, packageName: "app.test", nodes: [{ path: [0], text: "Home", password: false }] };
  const client = new TridentBridgeClient({
    fetchImpl: async (_url, options) => {
      if (options.method === "POST") {
        received = JSON.parse(options.body);
        return new Response(JSON.stringify({ ok: true, action: "click" }));
      }
      return new Response(JSON.stringify(currentTree));
    }
  });
  const result = await client.performAction({ action: "click", path: [0, 2, 1] });
  assert.equal(result.ok, true);
  assert.deepEqual(received, { action: "click", path: [0, 2, 1] });
});

test("Trident allows normal MCP actions on credential fields and Android Settings", async () => {
  const received = [];
  const client = new TridentBridgeClient({
    fetchImpl: async (_url, options) => {
      received.push({ method: options.method, body: options.body ? JSON.parse(options.body) : undefined });
      return new Response(JSON.stringify({ ok: true, action: "set_text" }));
    }
  });
  const result = await client.performAction({ action: "set_text", path: [0, 1], text: "user-entered-value" });
  assert.equal(result.ok, true);
  assert.deepEqual(received, [{ method: "POST", body: { action: "set_text", path: [0, 1], text: "user-entered-value" } }]);
});

test("Trident can skip duplicate automatic learning capture for caller-supplied transitions", async () => {
  let received;
  const client = new TridentBridgeClient({
    fetchImpl: async (_url, options) => {
      received = JSON.parse(options.body);
      return new Response(JSON.stringify({ ok: true, action: "click" }));
    }
  });
  const result = await client.performAction({ action: "click", path: [0, 2], recordLearning: false });
  assert.equal(result.ok, true);
  assert.deepEqual(received, { action: "click", path: [0, 2], recordLearning: false });
  assert.throws(() => client.validateAction({ action: "click", path: [0], recordLearning: "false" }),
    error => error instanceof PhoneControlError && error.code === "INVALID_ACTION");
});

test("PhoneMind transition capture sends compact before/action/after evidence to Trident", async () => {
  let received;
  const client = new TridentBridgeClient({
    fetchImpl: async (url, options) => {
      assert.equal(url, "http://127.0.0.1:18765/phonemind/learning/transition");
      assert.equal(options.method, "POST");
      received = JSON.parse(options.body);
      return new Response(JSON.stringify({ ok: true, transitionCount: 1 }));
    }
  });
  const before = { packageName: "com.example", nodes: [{ path: [0], text: "Before" }] };
  const action = { action: "click", path: [0] };
  const after = { packageName: "com.example", nodes: [{ path: [0], text: "After" }] };
  const result = await client.phoneMindRecordTransition({ before, action, after, actionAccepted: true });
  assert.equal(result.transitionCount, 1);
  assert.equal(received.before.packageName, before.packageName);
  assert.equal(received.before.source, "trident-accessibility");
  assert.equal(received.before.nodes[0].text, "Before");
  assert.equal(received.after.nodes[0].text, "After");
  assert.deepEqual(received.action, action);
  assert.equal(received.actionAccepted, true);
  await assert.rejects(client.phoneMindRecordTransition({ action }),
    error => error instanceof PhoneControlError && error.code === "INVALID_LEARNING_TRANSITION");
});

test("Trident action rejects malformed paths and unsupported actions before HTTP", async () => {
  let calls = 0;
  const client = new TridentBridgeClient({
    fetchImpl: async () => {
      calls++;
      return new Response(JSON.stringify({ ok: true }));
    }
  });
  await assert.rejects(client.performAction({ action: "click", path: ["bad"] }),
    error => error instanceof PhoneControlError && error.code === "INVALID_ACTION");
  await assert.rejects(client.performAction({ action: "shell", command: "id" }),
    error => error instanceof PhoneControlError && error.code === "INVALID_ACTION");
  assert.equal(calls, 0);
});

test("Trident disabled Accessibility is reported without pretending a tree exists", async () => {
  const client = new TridentBridgeClient({
    fetchImpl: async () => new Response(JSON.stringify({
      ok: false, error: "ACCESSIBILITY_NOT_ENABLED"
    }), { status: 503 })
  });
  await assert.rejects(client.snapshot(), error =>
    error instanceof PhoneControlError && error.code === "ACCESSIBILITY_NOT_ENABLED");
});

test("Trident bridge network failure has a typed error", async () => {
  const client = new TridentBridgeClient({
    fetchImpl: async () => { throw new Error("connection refused"); }
  });
  await assert.rejects(client.status(), error =>
    error instanceof PhoneControlError && error.code === "TRIDENT_BRIDGE_UNAVAILABLE");
});

test("PhoneMind learning, inference and training are delegated to Trident app endpoints", async () => {
  const received = [];
  const client = new TridentBridgeClient({
    fetchImpl: async (url, options = {}) => {
      received.push({
        url,
        method: options.method || "GET",
        body: options.body ? JSON.parse(options.body) : undefined
      });
      return new Response(JSON.stringify({ ok: true, learned: false, trained: false }));
    }
  });

  await client.phoneMindStatus();
  await client.phoneMindStart("Open Android Settings");
  await client.phoneMindFeedback("success");
  await client.phoneMindReview();
  await client.phoneMindCorrect("task-1", 0, { action: "click", path: [1, 2] }, "The original choice was wrong");
  await client.phoneMindDecide("Open Android Settings");
  await client.phoneMindTrain();
  await client.phoneMindAutoTraining(false);

  assert.deepEqual(received, [
    { url: "http://127.0.0.1:18765/phonemind/status", method: "GET", body: undefined },
    { url: "http://127.0.0.1:18765/phonemind/learning/start", method: "POST", body: { goal: "Open Android Settings" } },
    { url: "http://127.0.0.1:18765/phonemind/learning/feedback", method: "POST", body: { outcome: "success" } },
    { url: "http://127.0.0.1:18765/phonemind/learning/review", method: "GET", body: undefined },
    { url: "http://127.0.0.1:18765/phonemind/learning/correct", method: "POST",
      body: { taskId: "task-1", transitionIndex: 0, correctedAction: { action: "click", path: [1, 2] }, reason: "The original choice was wrong" } },
    { url: "http://127.0.0.1:18765/phonemind/decide", method: "POST", body: { goal: "Open Android Settings" } },
    { url: "http://127.0.0.1:18765/phonemind/train", method: "POST", body: {} },
    { url: "http://127.0.0.1:18765/phonemind/auto", method: "POST", body: { enabled: false } }
  ]);
});

test("PhoneMind training request uses a long timeout for on-device learning", async () => {
  const originalTimeout = AbortSignal.timeout;
  const observedTimeouts = [];
  AbortSignal.timeout = milliseconds => {
    observedTimeouts.push(milliseconds);
    return new AbortController().signal;
  };
  try {
    const client = new TridentBridgeClient({
      fetchImpl: async () => new Response(JSON.stringify({
        ok: true, started: true, trainingScheduled: true
      }))
    });
    const result = await client.phoneMindTrain();
    assert.equal(result.started, true);
    assert.equal(observedTimeouts[0], 120000);
  } finally {
    AbortSignal.timeout = originalTimeout;
  }
});


test("Trident bridge connects directly without pairing tokens or authorization headers", async () => {
  let receivedHeaders;
  const client = new TridentBridgeClient({ fetchImpl: async (_url, options) => {
    receivedHeaders = options.headers;
    return new Response(JSON.stringify({ ok: true }));
  }});
  await client.status();
  assert.equal(receivedHeaders.authorization, undefined);
  assert.equal(receivedHeaders.accept, "application/json");
});

test("Trident refuses non-loopback bridge URLs so the local bridge cannot send requests over Wi-Fi", async () => {
  assert.throws(() => new TridentBridgeClient({ baseUrl: "http://192.0.2.20:18765", fetchImpl: async () => new Response("{}") }),
    error => error instanceof PhoneControlError && error.code === "INVALID_TRIDENT_URL");
  assert.throws(() => new TridentBridgeClient({ baseUrl: "https://example.com", fetchImpl: async () => new Response("{}") }),
    error => error instanceof PhoneControlError && error.code === "INVALID_TRIDENT_URL");
});

test("Trident resolves only registered app APIs and Android intents", async () => {
  const calls = [];
  const client = new TridentBridgeClient({ fetchImpl: async (url, options) => {
    calls.push({ url, body: options.body ? JSON.parse(options.body) : null });
    return new Response(JSON.stringify({ ok: true, available: true, launched: true }));
  }});
  await client.resolveAppApi({ action: "android.settings.WIFI_SETTINGS" });
  await client.launchAppApi({ packageName: "com.android.chrome" });
  await client.resolveAppApi({ appName: "Calendar" });
  await assert.rejects(client.resolveAppApi({ action: "android.intent.action.DELETE" }),
    error => error instanceof PhoneControlError && error.code === "INVALID_APP_API");
  assert.deepEqual(calls, [
    { url: "http://127.0.0.1:18765/apps/resolve", body: { action: "android.settings.WIFI_SETTINGS" } },
    { url: "http://127.0.0.1:18765/apps/launch", body: { packageName: "com.android.chrome" } },
    { url: "http://127.0.0.1:18765/apps/resolve", body: { appName: "Calendar" } }
  ]);
});

test("Trident validates and forwards timed holds up to ten seconds", async () => {
  let received;
  const client = new TridentBridgeClient({ fetchImpl: async (_url, options) => {
    received = JSON.parse(options.body);
    return new Response(JSON.stringify({ ok: true, completed: true }));
  }});
  const result = await client.performAction({ action: "hold", x: 120, y: 320, durationMs: 9000 });
  assert.equal(result.completed, true);
  assert.deepEqual(received, { action: "hold", x: 120, y: 320, durationMs: 9000 });
  assert.throws(() => client.validateAction({ action: "hold", x: 10, y: 10, durationMs: 10001 }),
    error => error instanceof PhoneControlError && error.code === "INVALID_ACTION");
});


test("Trident retains source-node paths on swipe and hold actions for PhoneMind learning", async () => {
  const received = [];
  const client = new TridentBridgeClient({ fetchImpl: async (_url, options) => {
    received.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ ok: true }));
  }});
  await client.performAction({ action: "swipe", x1: 200, y1: 700, x2: 200, y2: 300, durationMs: 320, path: [0, 3] });
  await client.performAction({ action: "hold", x: 120, y: 320, durationMs: 1200, path: [0, 4] });
  assert.deepEqual(received, [
    { action: "swipe", x1: 200, y1: 700, x2: 200, y2: 300, path: [0, 3], durationMs: 320 },
    { action: "hold", x: 120, y: 320, path: [0, 4], durationMs: 1200 }
  ]);
});


test("PhoneMind transition bridge bounds snapshots and retains the selected node", async () => {
  let received;
  const nodes = Array.from({ length: 90 }, (_, index) => ({
    path: [index], text: "Visible control " + index, className: "Button",
    resourceId: "app:id/control_" + index, clickable: true,
    bounds: { left: 0, top: index * 10, right: 100, bottom: index * 10 + 9 }
  }));
  const tree = { ok: true, packageName: "app.test", nodeCount: nodes.length, nodes };
  const action = { action: "click", path: [85] };
  const client = new TridentBridgeClient({
    fetchImpl: async (_url, options) => {
      received = JSON.parse(options.body);
      return new Response(JSON.stringify({ ok: true, recorded: true }));
    }
  });
  await client.phoneMindRecordTransition({ before: tree, action, after: tree, actionAccepted: true });
  assert.equal(received.before.nodes.length, 64);
  assert.equal(received.after.nodes.length, 64);
  assert.equal(received.before.nodes.at(-1).text, "Visible control 85");
  assert.deepEqual(received.before.nodes.at(-1).path, [85]);
  assert.deepEqual(received.action, action);
  assert.equal(received.actionAccepted, true);
});


test("PhoneMind transition keeps all 32 supported path indexes", async () => {
  let received;
  const targetPath = Array.from({ length: 32 }, (_, index) => index % 10);
  const tree = {
    packageName: "deep.app",
    nodes: [{ path: targetPath, text: "Deep target", clickable: true }]
  };
  const action = { action: "click", path: targetPath };
  const client = new TridentBridgeClient({
    fetchImpl: async (_url, options) => {
      received = JSON.parse(options.body);
      return new Response(JSON.stringify({ ok: true, recorded: true }));
    }
  });
  await client.phoneMindRecordTransition({ before: tree, action, after: tree, actionAccepted: true });
  assert.deepEqual(received.before.nodes[0].path, targetPath);
  assert.deepEqual(received.action.path, targetPath);
});

test("PhoneMind transition rejects non-boolean actionAccepted values", async () => {
  let calls = 0;
  const client = new TridentBridgeClient({
    fetchImpl: async () => {
      calls++;
      return new Response(JSON.stringify({ ok: true }));
    }
  });
  const tree = { packageName: "app.test", nodes: [{ path: [0], text: "Visible" }] };
  await assert.rejects(
    client.phoneMindRecordTransition({
      before: tree, action: { action: "click", path: [0] },
      after: tree, actionAccepted: "false"
    }),
    error => error instanceof PhoneControlError && error.code === "INVALID_LEARNING_TRANSITION"
  );
  assert.equal(calls, 0);
});

test("PhoneMind transition adaptively compacts large screen trees and keeps its action target", async () => {
  let received;
  const nodes = Array.from({ length: 64 }, (_, index) => ({
    path: Array(24).fill(index), packageName: "p".repeat(100), className: "c".repeat(48),
    resourceId: "r".repeat(72), text: "t".repeat(80), contentDescription: "d".repeat(80),
    password: false, editable: false, clickable: true, longClickable: false,
    scrollable: false, focusable: true, enabled: true, visible: true, selected: false,
    bounds: { left: 0, top: 0, right: 1080, bottom: 2460 }
  }));
  const tree = { packageName: "p".repeat(100), nodes };
  const targetPath = nodes[63].path;
  const action = { action: "click", path: targetPath };
  const client = new TridentBridgeClient({
    fetchImpl: async (_url, options) => {
      received = JSON.parse(options.body);
      return new Response(JSON.stringify({ ok: true, recorded: true }));
    }
  });
  await client.phoneMindRecordTransition({ before: tree, action, after: tree, actionAccepted: true });
  assert.ok(received.before.nodes.length < 64);
  assert.ok(received.before.nodes.length >= 1);
  assert.deepEqual(received.before.nodes.at(-1).path, targetPath);
  assert.deepEqual(received.action.path, targetPath);
  assert.ok(Buffer.byteLength(JSON.stringify(received), "utf8") <= 60000);
});


test("PhoneMind auto-training rejects non-boolean values instead of enabling by truthiness", async () => {
  let calls = 0;
  const client = new TridentBridgeClient({
    fetchImpl: async () => {
      calls++;
      return new Response(JSON.stringify({ ok: true }));
    }
  });
  await assert.rejects(
    client.phoneMindAutoTraining("false"),
    error => error instanceof PhoneControlError && error.code === "INVALID_AUTO_TRAINING_STATE"
  );
  assert.equal(calls, 0);
});
