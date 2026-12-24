import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { withUiActionLock } from "../src/runtime/ui-action-lock.mjs";

test("UI action lease serializes overlapping operations across callers", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pcm-ui-lock-"));
  const lockPath = path.join(directory, "ui.lock");
  let firstStartedResolve;
  let releaseFirstResolve;
  const firstStarted = new Promise(resolve => { firstStartedResolve = resolve; });
  const firstMayFinish = new Promise(resolve => { releaseFirstResolve = resolve; });
  const order = [];
  try {
    const first = withUiActionLock(async () => {
      order.push("first-start");
      firstStartedResolve();
      await firstMayFinish;
      order.push("first-end");
    }, { lockPath });
    await firstStarted;
    const second = withUiActionLock(async () => { order.push("second"); }, { lockPath });
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.deepEqual(order, ["first-start"]);
    releaseFirstResolve();
    await Promise.all([first, second]);
    assert.deepEqual(order, ["first-start", "first-end", "second"]);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("UI action lease removes a lock owned by a dead process", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pcm-ui-lock-"));
  const lockPath = path.join(directory, "ui.lock");
  try {
    await fs.writeFile(lockPath, JSON.stringify({ pid: 2147483647, token: "stale" }));
    const result = await withUiActionLock(async () => "ran", { lockPath });
    assert.equal(result, "ran");
    await assert.rejects(fs.stat(lockPath), error => error.code === "ENOENT");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
