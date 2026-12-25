import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { GoalSessionManager } from "../src/runtime/goal-agent.mjs";
import { startGoalHttpApi } from "../src/runtime/goal-http-api.mjs";

test("Trident goal API accepts a goal, exposes task status and reports the final result", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pcm-goal-api-"));
  const tokenFile = path.join(directory, "control-token");
  const token = "trident-test-token-0123456789abcdefghijklmnop";
  await fs.writeFile(tokenFile, token);
  const tree = { packageName: "com.example", nodes: [], displayBounds: { left: 0, top: 0, right: 300, bottom: 600 } };
  let plannerSettings;
  const manager = new GoalSessionManager({
    withObservation: callback => callback({
      tree, screenshot: { buffer: Buffer.alloc(48, 1), mimeType: "image/jpeg" }
    }),
    getSnapshot: async () => tree,
    performAction: async () => {},
    plan: async args => {
      plannerSettings = { reasoningEffort: args.reasoningEffort, contentMode: args.contentMode };
      return { status: "complete", result: "Goal completed.", reasoningEffort: args.reasoningEffort };
    }
  });
  const api = await startGoalHttpApi({ manager, tokenFile, port: 0, logger: () => {} });
  const base = "http://127.0.0.1:" + api.port;
  const health = await fetch(base + "/health");
  assert.equal(health.status, 200);
  assert.equal((await health.json()).service, "phone-control-goal-agent");
  const headers = { "x-trident-token": token, "content-type": "application/json" };
  try {
    const denied = await fetch(base + "/v1/goals/active");
    assert.equal(denied.status, 403);

    const submitted = await fetch(base + "/v1/goals", {
      method: "POST", headers, body: JSON.stringify({
        goal: "Open the browser", reasoningEffort: "high", contentMode: "fast"
      })
    });
    assert.equal(submitted.status, 202);
    const started = await submitted.json();
    assert.equal(started.ok, true);
    assert.ok(started.taskId);
    assert.equal(started.reasoningEffort, "high");
    assert.equal(started.contentMode, "fast");

    await manager.tasks.get(started.taskId).promise;
    assert.deepEqual(plannerSettings, { reasoningEffort: "high", contentMode: "fast" });
    const status = await fetch(base + "/v1/goals/" + started.taskId, { headers });
    const current = await status.json();
    assert.equal(current.status, "completed");
    assert.equal(current.result.summary, "Goal completed.");

    const active = await fetch(base + "/v1/goals/active", { headers });
    assert.equal((await active.json()).task, null);

    const recent = await fetch(base + "/v1/goals/recent?limit=3", { headers });
    const recentBody = await recent.json();
    assert.equal(recent.status, 200);
    assert.equal(recentBody.tasks[0].taskId, started.taskId);
    assert.equal(recentBody.tasks[0].result.summary, "Goal completed.");

    const unicodeGoal = "界".repeat(5000);
    const unicodeSubmission = await fetch(base + "/v1/goals", {
      method: "POST", headers, body: JSON.stringify({ goal: unicodeGoal })
    });
    assert.equal(unicodeSubmission.status, 202);
    const unicodeStarted = await unicodeSubmission.json();
    await manager.tasks.get(unicodeStarted.taskId).promise;
    assert.equal(manager.status(unicodeStarted.taskId).status, "completed");
  } finally {
    await api.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});
