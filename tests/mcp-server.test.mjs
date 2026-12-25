import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createFakeAdbRunner } from "./fake-adb-runner.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

function runMcp(messages, { tridentUrl = "http://127.0.0.1:1", adbPath = null } = {}) {
  return new Promise((resolve, reject) => {
    const fakeAdb = adbPath ? null : createFakeAdbRunner();
    const child = spawn(process.execPath, [path.join(root, "src/mcp/server.mjs")], {
      cwd: root,
      env: {
        ...process.env,
        HOME: path.join(root, ".pcm-test-home"),
        PHONE_CONTROL_ADB: adbPath || fakeAdb.path,
        PHONE_CONTROL_TRIDENT_URL: tridentUrl,
        PHONE_CONTROL_VISION_SECRET_FILES: `${path.join(root, "missing-one.json")}${path.delimiter}${path.join(root, "missing-two.json")}`
      },
      stdio: ["pipe", "pipe", "pipe"]
    });
    const stdout = [];
    const stderr = [];
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("MCP server timed out"));
    }, 7000);
    child.stdout.on("data", chunk => stdout.push(chunk));
    child.stderr.on("data", chunk => stderr.push(chunk));
    child.on("error", error => {
      clearTimeout(timer);
      fakeAdb?.cleanup();
      reject(error);
    });
    child.on("close", code => {
      clearTimeout(timer);
      fakeAdb?.cleanup();
      if (code !== 0) {
        reject(new Error(`MCP server exited ${code}: ${Buffer.concat(stderr).toString("utf8")}`));
        return;
      }
      try {
        resolve(Buffer.concat(stdout).toString("utf8").trim().split(/\r?\n/).map(line => JSON.parse(line)));
      } catch (error) {
        reject(new Error(`Invalid MCP JSON output: ${error.message}; stderr=${Buffer.concat(stderr).toString("utf8")}`));
      }
    });
    child.stdin.end(messages.map(message => JSON.stringify(message)).join("\n") + "\n");
  });
}

test("MCP initializes and exposes ADB plus Trident hybrid tools", async () => {
  const responses = await runMcp([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "phone_health", arguments: {} } },
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "phone_snapshot", arguments: {} } }
  ]);

  assert.equal(responses.length, 4);
  const byId = id => responses.find(response => response.id === id);
  assert.equal(byId(1).result.serverInfo.name, "phone-control-mcp");
  assert.equal(byId(1).result.serverInfo.version, "1.0.2");

  const actionSchema = byId(2).result.tools.find(tool => tool.name === "phone_ui_action").inputSchema;
  assert.equal(actionSchema.properties.serial.type, "string",
    "direct UI actions must expose the serial already supported by the ADB fallback implementation");
  assert.equal(actionSchema.additionalProperties, true,
    "model-specific action fields should reach the PCM adapter rather than schema-rejecting the proposal");
  assert.equal(actionSchema.properties.action.enum, undefined,
    "the tool schema must not statically decide which model action names are acceptable");

  const exposed = byId(2).result.tools.map(tool => tool.name);
  assert.deepEqual(exposed, [
    "phone_health",
    "phone_notifications",
    "phone_vision_status",
    "phone_chatgpt_connect",
    "phone_chatgpt_status",
    "phone_chatgpt_models",
    "phone_visual_understanding",
    "phone_snapshot",
    "phone_accessibility_status",
    "phone_accessibility_snapshot",
    "phone_ui_action",
    "phone_ui_action_and_observe",
    "phone_goal_execute",
    "phone_goal_start",
    "phone_goal_status",
    "phone_goal_cancel"
  ]);

  const health = JSON.parse(byId(3).result.content[0].text);
  assert.equal(health.version, "1.0.2");
  assert.equal(health.adb.devices[0].serial, "MOCKSERIAL");
  assert.equal(health.trident.available, false);
  assert.equal(health.vision.configured, false);

  const snapshot = JSON.parse(byId(4).result.content[0].text);
  assert.equal(snapshot.device.serial, "MOCKSERIAL");
  assert.equal(snapshot.hierarchySource, "uiautomator-fallback");
  assert.equal(snapshot.screenshot.persistedToDisk, false);
  assert.equal(snapshot.screenshot.returnedToCaller, true);
  assert.equal(snapshot.screenshot.bufferErasedAfterCall, true);
  assert.equal(snapshot.hierarchyNodeCount, 1);
  assert.equal(snapshot.elements[0].text, "Mock Home");
});




test("phone_notifications reads active notifications from Trident without removing existing tools", async () => {
  const payload = { ok: true, enabled: true, connected: true, count: 1,
    notifications: [{ packageName: "com.example", title: "Example", text: "Active notice" }] };
  const bridge = createServer(async (request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(request.url === "/notifications" ? payload : { ok: true }));
  });
  await new Promise(resolve => bridge.listen(0, "127.0.0.1", resolve));
  try {
    const responses = await runMcp([
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "phone_notifications", arguments: {} } }
    ], { tridentUrl: "http://127.0.0.1:" + bridge.address().port });
    const exposed = responses.find(item => item.id === 1).result.tools.map(tool => tool.name);
    assert.ok(exposed.includes("phone_notifications"));
    for (const name of ["phone_health", "phone_snapshot", "phone_ui_action", "phone_ui_action_and_observe"])
      assert.ok(exposed.includes(name), `${name} remains available`);
    const result = JSON.parse(responses.find(item => item.id === 2).result.content[0].text);
    assert.equal(result.enabled, true);
    assert.equal(result.notifications[0].title, "Example");
  } finally { await new Promise(resolve => bridge.close(resolve)); }
});

test("MCP ignores cancellation notifications after removing the autonomous controller", async () => {
  const responses = await runMcp([
    { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 42 } },
    { jsonrpc: "2.0", id: 43, method: "ping" }
  ]);
  assert.deepEqual(responses.map(response => response.id), [43]);
  assert.deepEqual(responses[0].result, {});
});

test("phone_snapshot uses the Trident screenshot paired with its Trident tree without ADB", async () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const tree = {
    ok: true, packageName: "com.phone.local", capturedAt: "2026-12-13T00:00:00.000Z",
    nodeCount: 1, nodes: [{ path: [], text: "Trident screen" }]
  };
  const bridge = createServer(async (request, response) => {
    if (request.url?.startsWith("/accessibility/observation?mode=fast")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        ok: true,
        consistent: true,
        eventEpoch: "epoch-snapshot",
        sequence: 17,
        tree,
        screenshotBase64: jpeg.toString("base64")
      }));
    } else {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
    }
  });
  await new Promise(resolve => bridge.listen(0, "127.0.0.1", resolve));
  try {
    const responses = await runMcp([
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "phone_snapshot", arguments: {} } }
    ], {
      tridentUrl: "http://127.0.0.1:" + bridge.address().port,
      adbPath: path.join(root, "missing-adb-binary-for-snapshot-test")
    });
    const result = JSON.parse(responses[0].result.content[0].text);
    assert.equal(result.hierarchySource, "trident-accessibility");
    assert.equal(result.packageName, tree.packageName);
    assert.equal(result.elements[0].text, "Trident screen");
    assert.equal(result.eventEpoch, "epoch-snapshot");
    assert.equal(result.lastEventSequence, 17);
    assert.equal(result.consistent, true);
    assert.equal(result.screenshot.mimeType, "image/jpeg");
    assert.equal(result.device.serial, null);
  } finally {
    await new Promise(resolve => bridge.close(resolve));
  }
});

test("phone_snapshot falls back to an ADB screenshot when API 29 lacks native screenshots", async () => {
  const tree = { ok: true, packageName: "com.phone.local", nodeCount: 1,
    nodes: [{ path: [], text: "API 29 screen" }] };
  const bridge = createServer(async (request, response) => {
    if (request.url?.startsWith("/accessibility/observation?mode=fast")) {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: false, error: "TRIDENT_OBSERVATION_UNSUPPORTED",
        message: "Paired observation requires Android 11." }));
    } else if (request.url === "/accessibility/tree/fast") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(tree));
    } else if (request.url === "/accessibility/screenshot") {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: false, error: "TRIDENT_SCREENSHOT_UNSUPPORTED",
        message: "Native screenshots require Android 11." }));
    } else {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: false, error: "NOT_FOUND" }));
    }
  });
  await new Promise(resolve => bridge.listen(0, "127.0.0.1", resolve));
  try {
    const responses = await runMcp([
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: {
        name: "phone_snapshot", arguments: {}
      } }
    ], { tridentUrl: "http://127.0.0.1:" + bridge.address().port });
    const result = JSON.parse(responses[0].result.content[0].text);
    assert.equal(result.hierarchySource, "trident-accessibility+adb-screenshot-backup");
    assert.equal(result.packageName, tree.packageName);
    assert.equal(result.elements[0].text, "API 29 screen");
    assert.equal(result.consistent, null);
    assert.equal(result.screenshot.mimeType, "image/png");
    assert.equal(result.screenshot.captured, true);
  } finally {
    await new Promise(resolve => bridge.close(resolve));
  }
});

test("phone_snapshot with includeImage false reads only the Accessibility tree", async () => {
  const requests = [];
  const tree = { ok: true, packageName: "com.phone.local", nodeCount: 1,
    nodes: [{ path: [], text: "Tree only" }] };
  const bridge = createServer(async (request, response) => {
    requests.push(request.url);
    if (request.url === "/accessibility/tree/fast") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(tree));
    } else {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: false, error: "NOT_FOUND" }));
    }
  });
  await new Promise(resolve => bridge.listen(0, "127.0.0.1", resolve));
  try {
    const responses = await runMcp([
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: {
        name: "phone_snapshot", arguments: { includeImage: false }
      } }
    ], { tridentUrl: "http://127.0.0.1:" + bridge.address().port });
    const result = JSON.parse(responses[0].result.content[0].text);
    assert.equal(result.screenshot.captured, false);
    assert.equal(result.elements[0].text, "Tree only");
    assert.deepEqual(requests, ["/accessibility/tree/fast"]);
  } finally {
    await new Promise(resolve => bridge.close(resolve));
  }
});

test("phone_health returns Trident diagnostics when ADB cannot be spawned", async () => {
  const bridge = createServer(async (request, response) => {
    const payload = request.url === "/status"
      ? { ok: true, available: true, serviceRunning: true, localBridgeListening: true, accessibilityConnected: true }
      : { ok: true };
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(payload));
  });
  await new Promise(resolve => bridge.listen(0, "127.0.0.1", resolve));
  try {
    const responses = await runMcp([
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "phone_health", arguments: {} } }
    ], {
      tridentUrl: "http://127.0.0.1:" + bridge.address().port,
      adbPath: path.join(root, "missing-adb-binary-for-health-test")
    });
    const result = responses[0].result;
    assert.notEqual(result.isError, true);
    const health = JSON.parse(result.content[0].text);
    assert.equal(health.ok, true, "native Accessibility is the primary control path even without ADB");
    assert.equal(health.primaryControlReady, true);
    assert.equal(health.adbFallbackReady, false);
    assert.equal(health.adb.code, "SPAWN_FAILED");
    assert.equal(health.trident.serviceRunning, true);
    assert.equal(health.trident.accessibilityConnected, true);
    assert.equal(health.screenshots.maximumCaptureEdge, 1024);
  } finally {
    await new Promise(resolve => bridge.close(resolve));
  }
});

test("MCP exposes no learning tools and sends only the explicitly selected UI action", async () => {
  const calls = [];
  const before = { ok: true, packageName: "com.example", nodes: [{ path: [0], text: "Before", clickable: true }] };
  const tridentServer = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    calls.push({ method: request.method, url: request.url,
      body: Buffer.concat(chunks).length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(request.url === "/accessibility/tree/fast" ? before : { ok: true, action: "click" }));
  });
  await new Promise(resolve => tridentServer.listen(0, "127.0.0.1", resolve));
  try {
    const responses = await runMcp([
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "phone_accessibility_snapshot", arguments: {} } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "phone_ui_action", arguments: { action: "click", path: [0] } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "phone_ui_action", arguments: {
        action: "tap", x: 500, y: 250, coordinateSpace: "normalized_1000"
      } } }
    ], { tridentUrl: "http://127.0.0.1:" + tridentServer.address().port });
    const exposed = responses.find(r => r.id === 1).result.tools.map(tool => tool.name);
    assert.deepEqual(exposed, ["phone_health", "phone_notifications", "phone_vision_status",
      "phone_chatgpt_connect", "phone_chatgpt_status", "phone_chatgpt_models", "phone_visual_understanding",
      "phone_snapshot", "phone_accessibility_status", "phone_accessibility_snapshot",
      "phone_ui_action", "phone_ui_action_and_observe",
      "phone_goal_execute", "phone_goal_start",
      "phone_goal_status", "phone_goal_cancel"]);
    assert.equal(exposed.some(name => /learning|mind|transition_memory/i.test(name)), false);
    assert.equal(JSON.parse(responses.find(r => r.id === 3).result.content[0].text).ok, true);
    assert.equal(JSON.parse(responses.find(r => r.id === 4).result.content[0].text).ok, true);
    const actionBodies = calls.filter(call => call.url === "/accessibility/action").map(call => call.body);
    assert.deepEqual(actionBodies, [
      { action: "click", path: [0] },
      { action: "tap", coordinateSpace: "normalized_1000", x: 500, y: 250, durationMs: 250 }
    ]);
  } finally { await new Promise(resolve => tridentServer.close(resolve)); }
});

test("phone_ui_action acknowledges unknown model actions and returns APK rewrite feedback", async () => {
  const calls = [];
  const bridge = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    calls.push({ method: request.method, url: request.url, body: body ? JSON.parse(body) : null });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: false, accepted: true, performed: false,
      needsModelRewrite: true, error: "unsupported_action",
      message: "Action proposal received but not performed: unsupported_action" }));
  });
  await new Promise(resolve => bridge.listen(0, "127.0.0.1", resolve));
  try {
    const responses = await runMcp([{
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "phone_ui_action", arguments: { action: "swipe_up", direction: "up", extraModelField: { intent: "scroll" } } }
    }], { tridentUrl: "http://127.0.0.1:" + bridge.address().port });
    const payload = JSON.parse(responses[0].result.content[0].text);
    assert.equal(responses[0].result.isError, undefined);
    assert.equal(payload.accepted, true);
    assert.equal(payload.performed, false);
    assert.equal(payload.needsModelRewrite, true);
    assert.equal(payload.status, "needs_model_rewrite");
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].body, { action: "swipe", direction: "up", durationMs: 250 });
  } finally { await new Promise(resolve => bridge.close(resolve)); }
});

test("phone_ui_action_and_observe attempts a stale path and reports Android plus a paired fresh observation", async () => {
  const calls = [];
  const before = { ok: true, packageName: "com.example", windowId: 1, nodeCount: 1,
    nodes: [{ path: [0], text: "Old screen", clickable: true, visible: true }] };
  const current = { ok: true, packageName: "com.example", windowId: 2, nodeCount: 1,
    nodes: [{ path: [0], text: "New screen", clickable: true, visible: true }] };
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");
  const bridge = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    calls.push({ method: request.method, url: request.url, body: body ? JSON.parse(body) : null });
    const payload = request.method === "POST"
      ? { ok: true, action: "click", accepted: true, performed: true }
      : { ok: true, consistent: false, eventEpoch: "epoch-new", sequence: 1,
        tree: current, screenshotBase64: jpeg };
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(payload));
  });
  await new Promise(resolve => bridge.listen(0, "127.0.0.1", resolve));
  try {
    const responses = await runMcp([{
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "phone_ui_action_and_observe", arguments: { beforeSnapshot: before, action: "click", path: [0] } }
    }], { tridentUrl: "http://127.0.0.1:" + bridge.address().port });
    const payload = JSON.parse(responses[0].result.content[0].text);
    assert.equal(payload.action.performed, true);
    assert.equal(payload.observation.nodes[0].text, "New screen");
    assert.equal(payload.observation.consistent, false);
    assert.equal(payload.observation.eventEpoch, "epoch-new");
    assert.deepEqual(calls.map(call => call.method), ["POST", "GET"]);
    assert.deepEqual(calls[0].body.path, [0]);
    assert.equal("expect" in calls[0].body, false, "stale identity metadata must not veto the Android attempt");
  } finally { await new Promise(resolve => bridge.close(resolve)); }
});

test("phone_ui_action_and_observe returns the actual next Accessibility screen in one MCP call", async () => {
  const calls = [];
  const before = {
    ok: true, packageName: "com.example", nodeCount: 1,
    nodes: [{ path: [0], text: "Open settings", clickable: true, visible: true }]
  };
  const after = {
    ok: true, packageName: "com.example", nodeCount: 1,
    nodes: [{ path: [0], text: "Settings loaded", clickable: true, visible: true }]
  };
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");
  const bridge = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    calls.push({ method: request.method, url: request.url, body: body ? JSON.parse(body) : null });
    const payload = request.method === "POST"
      ? { ok: true, action: "click", accepted: true, performed: true }
      : { ok: true, consistent: true, eventEpoch: "epoch", sequence: 2,
        tree: after, screenshotBase64: jpeg };
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(payload));
  });
  await new Promise(resolve => bridge.listen(0, "127.0.0.1", resolve));
  try {
    const responses = await runMcp([
      {
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: {
          name: "phone_ui_action_and_observe",
          arguments: { beforeSnapshot: before, action: "click", path: [0] }
        }
      }
    ], {
      tridentUrl: "http://127.0.0.1:" + bridge.address().port,
      adbPath: path.join(root, "missing-adb-binary-for-compound-action-test")
    });
    const result = JSON.parse(responses[0].result.content[0].text);
    assert.equal(result.action.ok, true);
    assert.equal(result.observation.nodes[0].text, "Settings loaded");
    assert.equal(result.observation.hierarchySource, "trident-accessibility");
    assert.deepEqual(calls.map(call => call.url), [
      "/accessibility/action",
      "/accessibility/observation?mode=fast"
    ]);
  } finally {
    await new Promise(resolve => bridge.close(resolve));
  }
});


test("concurrent MCP UI actions are serialized to prevent overlapping phone mutations", async () => {
  let activeActions = 0;
  let maxConcurrentActions = 0;
  let actionCount = 0;
  const bridge = createServer(async (request, response) => {
    if (request.method === "POST" && request.url === "/accessibility/action") {
      activeActions++;
      maxConcurrentActions = Math.max(maxConcurrentActions, activeActions);
      actionCount++;
      await new Promise(resolve => setTimeout(resolve, 100));
      activeActions--;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true, action: "click" }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true }));
  });
  await new Promise(resolve => bridge.listen(0, "127.0.0.1", resolve));
  try {
    const responses = await runMcp([
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "phone_ui_action", arguments: { action: "click", path: [0] } } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "phone_ui_action", arguments: { action: "click", path: [1] } } }
    ], { tridentUrl: "http://127.0.0.1:" + bridge.address().port });
    assert.equal(responses.length, 2);
    assert.equal(actionCount, 2);
    assert.equal(maxConcurrentActions, 1);
    for (const result of responses) assert.equal(JSON.parse(result.result.content[0].text).ok, true);
  } finally {
    await new Promise(resolve => bridge.close(resolve));
  }
});
