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

test("Trident reads the current notification list from its local endpoint", async () => {
  let urlSeen = "";
  const expected = { ok: true, enabled: true, connected: true, count: 1,
    notifications: [{ title: "Test notice", text: "Current notification" }] };
  const client = new TridentBridgeClient({ fetchImpl: async url => {
    urlSeen = url;
    return new Response(JSON.stringify(expected));
  } });
  const result = await client.notifications();
  assert.equal(urlSeen, "http://127.0.0.1:18765/notifications");
  assert.equal(result.connected, true);
  assert.equal(result.notifications[0].title, "Test notice");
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

test("Trident waits for Accessibility events using the bounded event endpoint", async () => {
  let requested = "";
  const client = new TridentBridgeClient({ fetchImpl: async url => {
    requested = url;
    return new Response(JSON.stringify({
      ok: true, sequence: 14, afterSequence: 10, oldestSequence: 11, dropped: false,
      events: [{ sequence: 14, eventType: 32, packageName: "com.example", className: "android.app.Activity" }]
    }));
  } });
  const result = await client.accessibilityEvents({ after: 10, waitMs: 5000, limit: 99 });
  assert.equal(requested, "http://127.0.0.1:18765/accessibility/events?after=10&waitMs=2200&limit=32");
  assert.equal(result.sequence, 14);
  assert.equal(result.events[0].packageName, "com.example");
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

test("Trident forwards malformed and unsupported model proposals for APK feedback instead of PCM pre-rejection", async () => {
  const calls = [];
  const client = new TridentBridgeClient({
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      calls.push(body);
      return Response.json({ ok: false, accepted: true, performed: false,
        needsModelRewrite: true, error: "unsupported_action", message: "Proposal received; revise it." });
    }
  });
  await assert.rejects(client.performAction({ action: "click", path: ["bad"] }),
    error => error instanceof PhoneControlError && error.code === "TRIDENT_ACTION_REJECTED"
      && error.details.accepted === true && error.details.needsModelRewrite === true);
  await assert.rejects(client.performAction({ action: "shell", command: "id" }),
    error => error instanceof PhoneControlError && error.code === "TRIDENT_ACTION_REJECTED"
      && error.details.accepted === true);
  assert.deepEqual(calls, [
    { action: "click", path: ["bad"] },
    { action: "shell" }
  ]);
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
  assert.deepEqual(client.validateAction({ action: "hold", x: 10, y: 10, durationMs: 10001 }),
    { action: "hold", x: 10, y: 10, durationMs: 10000 });
});


test("Trident normalizes direct swipe aliases, nested points and malformed coordinates without throwing", () => {
  const client = new TridentBridgeClient({ fetchImpl: async () => Response.json({ ok: true }) });
  assert.deepEqual(client.validateAction({
    type: "scroll_down", start: { x: 120, y: 700 }, end: { x: 120, y: 200 }, durationMs: "500"
  }), { action: "swipe", x1: 120, y1: 700, x2: 120, y2: 200, direction: "down", durationMs: 500 });
  assert.deepEqual(client.validateAction({ action: "swipe", x1: "NaN", y2: Infinity }),
    { action: "swipe", durationMs: 250 });
  assert.deepEqual(client.validateAction({ action: "tap" }), { action: "tap", durationMs: 250 });
  assert.deepEqual(client.validateAction({
    action: "tap", x: 500, y: 250, coordinateSpace: "normalized_1000"
  }), { action: "tap", coordinateSpace: "normalized_1000", x: 500, y: 250, durationMs: 250 });
  assert.deepEqual(client.validateAction({
    action: "hold", x: 500, y: 250, coordinateSpace: "normalized_1000", durationMs: 900
  }), { action: "hold", coordinateSpace: "normalized_1000", x: 500, y: 250, durationMs: 900 });
  assert.deepEqual(client.validateAction({
    action: "swipe", start: { x: 250, y: 800 }, end: { x: 250, y: 200 },
    coordinateSpace: "normalized_1000"
  }), {
    action: "swipe", coordinateSpace: "normalized_1000",
    x1: 250, y1: 800, x2: 250, y2: 200, durationMs: 250
  });
});

test("Trident retains caller-supplied source-node paths on swipe and hold actions", async () => {
  const received = [];
  const client = new TridentBridgeClient({ fetchImpl: async (_url, options) => {
    received.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ ok: true }));
  }});
  await client.performAction({ action: "swipe", x1: 500, y1: 800, x2: 500, y2: 200,
    coordinateSpace: "normalized_1000", durationMs: 320, path: [0, 3] });
  await client.performAction({ action: "hold", x: 500, y: 500, coordinateSpace: "normalized_1000",
    durationMs: 1200, path: [0, 4] });
  assert.deepEqual(received, [
    { action: "swipe", coordinateSpace: "normalized_1000", x1: 500, y1: 800, x2: 500, y2: 200,
      path: [0, 3], durationMs: 320 },
    { action: "hold", coordinateSpace: "normalized_1000", x: 500, y: 500, path: [0, 4], durationMs: 1200 }
  ]);
});


test("Trident retries Android Accessibility screenshot interval error code 3 once", async () => {
  let calls = 0;
  const pauses = [];
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const client = new TridentBridgeClient({
    sleep: async ms => pauses.push(ms),
    fetchImpl: async () => {
      calls++;
      if (calls === 1) {
        return Response.json({
          ok: false,
          error: "IllegalStateException",
          message: "Android Accessibility screenshot failed (code 3)"
        }, { status: 500 });
      }
      return new Response(jpeg, { status: 200, headers: { "content-type": "image/jpeg" } });
    }
  });
  const result = await client.captureScreenshot();
  assert.equal(calls, 2);
  assert.deepEqual(pauses, [360]);
  assert.equal(result.screenshot.mimeType, "image/jpeg");
  assert.deepEqual(result.screenshot.buffer, jpeg);
});

test("Trident does not retry unrelated screenshot failures", async () => {
  let calls = 0;
  let pauses = 0;
  const client = new TridentBridgeClient({
    sleep: async () => { pauses++; },
    fetchImpl: async () => {
      calls++;
      return Response.json({
        ok: false,
        error: "IllegalStateException",
        message: "Accessibility service timed out"
      }, { status: 500 });
    }
  });
  await assert.rejects(client.captureScreenshot(),
    error => error instanceof PhoneControlError && error.code === "IllegalStateException");
  assert.equal(calls, 1);
  assert.equal(pauses, 0);
});


test("Trident acquires and releases the goal-scoped partial CPU wake lock", async () => {
  const urls = [];
  const client = new TridentBridgeClient({ fetchImpl: async url => {
    urls.push(url);
    const enabled = url.endsWith("enabled=true");
    return new Response(JSON.stringify({
      ok: true, enabled, held: enabled, type: "PARTIAL_WAKE_LOCK"
    }));
  } });
  const acquired = await client.setGoalWakeLock(true);
  const released = await client.setGoalWakeLock(false);
  assert.deepEqual(urls, [
    "http://127.0.0.1:18765/goal/wake-lock?enabled=true",
    "http://127.0.0.1:18765/goal/wake-lock?enabled=false"
  ]);
  assert.equal(acquired.held, true);
  assert.equal(released.held, false);
  assert.equal(released.type, "PARTIAL_WAKE_LOCK");
});

test("Trident wake-lock client rejects an unconfirmed native state", async () => {
  const client = new TridentBridgeClient({ fetchImpl: async () => new Response(JSON.stringify({
    ok: true, enabled: true, held: false
  })) });
  await assert.rejects(client.setGoalWakeLock(true),
    error => error.code === "TRIDENT_WAKE_LOCK_FAILED");
});
