import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

function runMcp(messages, { tridentUrl = "http://127.0.0.1:1", adbPath = null } = {}) {
  return new Promise((resolve, reject) => {
    const fakeAdb = path.join(root, "fixtures", "fake-adb.sh");
    const child = spawn(process.execPath, [path.join(root, "src/mcp/server.mjs")], {
      cwd: root,
      env: {
        ...process.env,
        PHONE_CONTROL_ADB: adbPath || fakeAdb,
        PHONE_CONTROL_TRIDENT_URL: tridentUrl,
        PHONE_CONTROL_NVIDIA_SECRET_FILES: `${path.join(root, "missing-one.json")}${path.delimiter}${path.join(root, "missing-two.json")}`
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
      reject(error);
    });
    child.on("close", code => {
      clearTimeout(timer);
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
  assert.equal(byId(1).result.serverInfo.version, "0.8.1");

  const actionSchema = byId(2).result.tools.find(tool => tool.name === "phone_ui_action").inputSchema;
  assert.equal(actionSchema.properties.serial.type, "string",
    "direct UI actions must expose the serial already supported by the ADB fallback implementation");

  const exposed = byId(2).result.tools.map(tool => tool.name);
  assert.deepEqual(exposed, [
    "phone_health",
    "phone_vision_status",
    "phone_visual_understanding",
    "phone_snapshot",
    "phone_accessibility_status",
    "phone_accessibility_snapshot",
    "phone_ui_action",
    "phone_ui_action_and_observe",
    "phone_transition_memory_status",
    "phone_learning_start",
    "phone_learning_transition",
    "phone_learning_feedback",
    "phone_learning_review",
    "phone_learning_correct",
    "phone_learning_status",
    "phone_mind_decide",
    "phone_mind_train",
    "phone_mind_auto_training"
  ]);

  const health = JSON.parse(byId(3).result.content[0].text);
  assert.equal(health.ok, true);
  assert.equal(health.adb.devices[0].serial, "MOCKSERIAL");
  assert.equal(health.trident.available, false);
  assert.equal(health.vision.configured, false);

  const snapshot = JSON.parse(byId(4).result.content[0].text);
  assert.equal(snapshot.device.serial, "MOCKSERIAL");
  assert.equal(snapshot.hierarchySource, "uiautomator-fallback");
  assert.equal(snapshot.screenshot.persistedToDisk, false);
  assert.equal(snapshot.screenshot.returnedToCaller, false);
  assert.equal(snapshot.screenshot.bufferErasedAfterCall, true);
  assert.equal(snapshot.hierarchyNodeCount, 1);
  assert.equal(snapshot.elements[0].text, "Mock Home");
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
    if (request.url === "/accessibility/tree/fast") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(tree));
    } else if (request.url === "/accessibility/screenshot") {
      response.writeHead(200, { "content-type": "image/jpeg" });
      response.end(jpeg);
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
    assert.equal(result.screenshot.mimeType, "image/jpeg");
    assert.equal(result.device.serial, null);
  } finally {
    await new Promise(resolve => bridge.close(resolve));
  }
});

test("phone_health returns Trident diagnostics when ADB cannot be spawned", async () => {
  const bridge = createServer(async (request, response) => {
    const payload = request.url === "/status"
      ? { ok: true, available: true, serviceRunning: true, localBridgeListening: true, accessibilityConnected: true }
      : request.url === "/phonemind/status"
        ? { ok: true, trained: false }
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
    assert.equal(health.phoneMind.ok, true);
  } finally {
    await new Promise(resolve => bridge.close(resolve));
  }
});

test("MCP is caller-driven: one Trident action at a time with exact PhoneMind transitions", async () => {
  const calls = [];
  const before = { ok: true, packageName: "com.example", nodes: [{ path: [0], text: "Before", clickable: true }] };
  const after = { ok: true, packageName: "com.example", nodes: [{ path: [0], text: "After" }] };
  const action = { action: "click", path: [0] };
  const tridentServer = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const body = bodyText ? JSON.parse(bodyText) : null;
    calls.push({ method: request.method, url: request.url, body });
    const payload = request.url === "/accessibility/tree/fast" ? before
      : request.url === "/accessibility/action" ? { ok: true, action: "click" }
      : request.url === "/phonemind/learning/transition" ? { ok: true, recorded: true }
      : { ok: true };
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(payload));
  });
  await new Promise(resolve => tridentServer.listen(0, "127.0.0.1", resolve));
  try {
    const port = tridentServer.address().port;
    const responses = await runMcp([
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "phone_accessibility_snapshot", arguments: {} } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "phone_ui_action", arguments: { ...action, recordLearning: false } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "phone_learning_transition", arguments: { before, action, after, actionAccepted: true } } }
    ], { tridentUrl: "http://127.0.0.1:" + port });
    const byId = id => responses.find(response => response.id === id);
    const exposed = byId(1).result.tools.map(tool => tool.name);
    assert.equal(exposed.includes("phone_agent_run"), false);
    assert.equal(exposed.includes("phone_agent_status"), false);
    assert.equal(exposed.includes("phone_agent_cancel"), false);
    assert.equal(exposed.includes("phone_agent_capabilities"), false);
    assert.equal(exposed.includes("phone_learning_transition"), true);
    const observedBefore = JSON.parse(byId(2).result.content[0].text);
    assert.equal(observedBefore.packageName, before.packageName);
    assert.equal(observedBefore.nodes[0].text, before.nodes[0].text);
    assert.equal(observedBefore.hierarchySource, "trident-accessibility");
    assert.equal(JSON.parse(byId(3).result.content[0].text).ok, true);
    assert.equal(JSON.parse(byId(4).result.content[0].text).recorded, true);
    assert.deepEqual(calls.find(call => call.url === "/accessibility/action").body,
      { action: "click", path: [0], recordLearning: false });
    const transitionBody = calls.find(call => call.url === "/phonemind/learning/transition").body;
    assert.equal(transitionBody.before.packageName, before.packageName);
    assert.equal(transitionBody.before.nodes[0].text, "Before");
    assert.equal(transitionBody.after.nodes[0].text, "After");
    assert.deepEqual(transitionBody.action, action);
    assert.equal(transitionBody.actionAccepted, true);
  } finally {
    await new Promise(resolve => tridentServer.close(resolve));
  }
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
  const bridge = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    calls.push({ method: request.method, url: request.url, body: body ? JSON.parse(body) : null });
    const payload = request.method === "POST"
      ? { ok: true, action: "click" }
      : calls.filter(call => call.method === "GET" && call.url === "/accessibility/tree/fast").length === 1
        ? before : after;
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
    assert.equal(result.transition.recorded, true);
    assert.equal(result.prediction.available, false);
    assert.deepEqual(calls.map(call => call.url), [
      "/accessibility/tree/fast",
      "/accessibility/action",
      "/accessibility/tree/fast"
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
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "phone_ui_action", arguments: { action: "click", path: [0], recordLearning: false } } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "phone_ui_action", arguments: { action: "click", path: [1], recordLearning: false } } }
    ], { tridentUrl: "http://127.0.0.1:" + bridge.address().port });
    assert.equal(responses.length, 2);
    assert.equal(actionCount, 2);
    assert.equal(maxConcurrentActions, 1);
    for (const result of responses) assert.equal(JSON.parse(result.result.content[0].text).ok, true);
  } finally {
    await new Promise(resolve => bridge.close(resolve));
  }
});
