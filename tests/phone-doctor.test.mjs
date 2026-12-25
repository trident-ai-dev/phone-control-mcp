import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createFakeAdbRunner } from "./fake-adb-runner.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

test("doctor reports runtime bridge readiness without requiring an on-device model", async () => {
  const bridge = createServer(async (_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      ok: true,
      serviceRunning: true,
      localBridgeListening: true,
      accessibilityConnected: true,
    }));
  });
  await new Promise(resolve => bridge.listen(0, "127.0.0.1", resolve));
  const fakeAdb = createFakeAdbRunner();
  try {
    const child = spawn(process.execPath, [path.join(root, "scripts/phone-doctor.mjs")], {
      cwd: root,
      env: {
        ...process.env,
        PHONE_CONTROL_ADB: fakeAdb.path,
        PHONE_CONTROL_TRIDENT_URL: "http://127.0.0.1:" + bridge.address().port,
        PHONE_CONTROL_VISION_SECRET_FILES: path.join(root, "missing-doctor-secret.json")
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", chunk => stdout.push(chunk));
    child.stderr.on("data", chunk => stderr.push(chunk));
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("phone doctor timed out"));
      }, 5000);
      child.on("error", error => { clearTimeout(timer); fakeAdb.cleanup(); reject(error); });
      child.on("close", value => { clearTimeout(timer); fakeAdb.cleanup(); resolve(value); });
    });
    assert.equal(code, 0, Buffer.concat(stderr).toString("utf8"));
    const report = JSON.parse(Buffer.concat(stdout).toString("utf8"));
    assert.equal(report.ready, true);
    assert.equal(report.status, "PHONE_CONTROL_READY");
    assert.equal(report.autonomousAgentReady, false);
    assert.equal(report.version, "1.0.2");
    assert.equal(report.tridentVersion, "3.0.3");
  } finally {
    await new Promise(resolve => bridge.close(resolve));
  }
});


test("doctor reports ready when Accessibility is healthy but ADB fallback is offline", async () => {
  const bridge = createServer(async (request, response) => {
    const payload = request.url === "/status"
      ? { ok: true, serviceRunning: true, localBridgeListening: true, accessibilityConnected: true }
      : { ok: true };
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(payload));
  });
  await new Promise(resolve => bridge.listen(0, "127.0.0.1", resolve));
  try {
    const child = spawn(process.execPath, [path.join(root, "scripts/phone-doctor.mjs")], {
      cwd: root,
      env: {
        ...process.env,
        PHONE_CONTROL_ADB: path.join(root, "missing-adb-for-accessibility-only-doctor"),
        PHONE_CONTROL_TRIDENT_URL: "http://127.0.0.1:" + bridge.address().port,
        PHONE_CONTROL_VISION_SECRET_FILES: path.join(root, "missing-accessibility-only-secret.json")
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    const stdout = [];
    child.stdout.on("data", chunk => stdout.push(chunk));
    const code = await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    const report = JSON.parse(Buffer.concat(stdout).toString("utf8"));
    assert.equal(code, 0);
    assert.equal(report.ready, true);
    assert.equal(report.primaryControlReady, true);
    assert.equal(report.adbFallbackReady, false);
    assert.equal(report.status, "PHONE_CONTROL_READY");
  } finally {
    await new Promise(resolve => bridge.close(resolve));
  }
});
