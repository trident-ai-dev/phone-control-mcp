import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

test("doctor reports an unavailable PhoneMind service instead of mislabelling it untrained", async () => {
  const bridge = createServer(async (_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      ok: true,
      serviceRunning: true,
      localBridgeListening: true,
      accessibilityConnected: true,
      phoneMind: { ok: false, available: false, trained: false }
    }));
  });
  await new Promise(resolve => bridge.listen(0, "127.0.0.1", resolve));
  try {
    const child = spawn(process.execPath, [path.join(root, "scripts/phone-doctor.mjs")], {
      cwd: root,
      env: {
        ...process.env,
        PHONE_CONTROL_ADB: path.join(root, "fixtures", "fake-adb.sh"),
        PHONE_CONTROL_TRIDENT_URL: "http://127.0.0.1:" + bridge.address().port,
        PHONE_CONTROL_NVIDIA_SECRET_FILES: path.join(root, "missing-doctor-secret.json")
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
      child.on("error", error => { clearTimeout(timer); reject(error); });
      child.on("close", value => { clearTimeout(timer); resolve(value); });
    });
    assert.equal(code, 0, Buffer.concat(stderr).toString("utf8"));
    const report = JSON.parse(Buffer.concat(stdout).toString("utf8"));
    assert.equal(report.ready, true);
    assert.equal(report.phoneMind.ok, false);
    assert.equal(report.status, "PHONE_CONTROL_READY_PHONEMIND_STATUS_UNAVAILABLE");
  } finally {
    await new Promise(resolve => bridge.close(resolve));
  }
});


test("doctor reports ready when Accessibility is healthy but ADB fallback is offline", async () => {
  const bridge = createServer(async (request, response) => {
    const payload = request.url === "/status"
      ? { ok: true, serviceRunning: true, localBridgeListening: true, accessibilityConnected: true,
          phoneMind: { ok: true, trained: true } }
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
        PHONE_CONTROL_NVIDIA_SECRET_FILES: path.join(root, "missing-accessibility-only-secret.json")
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
