import test from "node:test";
import assert from "node:assert/strict";
import { launchAndVerifyForeground } from "../src/runtime/foreground-launch.mjs";

test("launchAndVerifyForeground waits through stale snapshots until the requested app is foregrounded", async () => {
  const packages = ["com.android.settings", "com.android.settings", "dev.trident.adbsmart"];
  const actions = [];
  const waits = [];
  const result = await launchAndVerifyForeground({
    packageName: "dev.trident.adbsmart",
    launch: async target => {
      actions.push(target);
      return { ok: true, launched: true, packageName: target.packageName };
    },
    snapshot: async () => ({ packageName: packages.shift() || "dev.trident.adbsmart" }),
    sleep: async ms => { waits.push(ms); }
  });
  assert.equal(result.ok, true);
  assert.equal(result.foregroundConfirmed, true);
  assert.deepEqual(actions, [{ packageName: "dev.trident.adbsmart" }]);
  assert.deepEqual(waits, [100, 100]);
});

test("launchAndVerifyForeground rejects a launch that never reaches foreground", async () => {
  const result = await launchAndVerifyForeground({
    packageName: "dev.trident.adbsmart",
    launch: async () => ({ ok: true, launched: true, packageName: "dev.trident.adbsmart" }),
    snapshot: async () => ({ packageName: "com.android.settings" }),
    sleep: async () => {},
    attempts: 3
  });
  assert.equal(result.ok, false);
  assert.equal(result.foregroundConfirmed, false);
  assert.equal(result.foregroundPackage, "com.android.settings");
  assert.equal(result.error, "launch_not_foreground");
});

test("launchAndVerifyForeground preserves failures returned by the Trident launch API", async () => {
  const result = await launchAndVerifyForeground({
    packageName: "dev.trident.adbsmart",
    launch: async () => ({ ok: false, error: "not_installed" }),
    snapshot: async () => ({ packageName: "com.android.settings" }),
    sleep: async () => {}
  });
  assert.deepEqual(result, { ok: false, error: "not_installed" });
});


test("launchAndVerifyForeground rejects app-name resolution responses that are ok but unavailable", async () => {
  const result = await launchAndVerifyForeground({
    appName: "Trident",
    launch: async () => ({ ok: true, available: false, reason: "registered_intent_or_launchable_app_not_found" }),
    snapshot: async () => ({ packageName: "com.android.settings" }),
    sleep: async () => {}
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, "app_not_available");
});
