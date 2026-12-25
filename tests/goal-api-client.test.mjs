import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { GoalApiClient } from "../src/runtime/goal-api-client.mjs";

async function withToken(callback) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pcm-goal-client-"));
  const tokenFile = path.join(directory, "control-token");
  await fs.writeFile(tokenFile, "trident-test-token-0123456789abcdefghijklmnop");
  try { await callback(tokenFile); }
  finally { await fs.rm(directory, { recursive: true, force: true }); }
}

test("GoalApiClient uses one authenticated loopback task API for start/status/cancel", async () => {
  await withToken(async tokenFile => {
    const requests = [];
    const client = new GoalApiClient({
      tokenFile,
      fetchImpl: async (url, options) => {
        requests.push({ url, options });
        return new Response(JSON.stringify({ ok: true, taskId: "task-123", status: "running" }), {
          status: 200, headers: { "content-type": "application/json" }
        });
      }
    });
    await client.start("Open Chrome");
    await client.status("task-123");
    await client.cancel("task-123");
    assert.deepEqual(requests.map(item => new URL(item.url).pathname), [
      "/v1/goals", "/v1/goals/task-123", "/v1/goals/task-123/cancel"
    ]);
    assert.ok(requests.every(item => item.options.headers["x-trident-token"].startsWith("trident-")));
  });
});

test("GoalApiClient execute waits silently and returns only the compact terminal result", async () => {
  await withToken(async tokenFile => {
    let statusCalls = 0;
    const client = new GoalApiClient({
      tokenFile,
      fetchImpl: async (_url, options) => {
        if (options.method === "POST") {
          return new Response(JSON.stringify({ ok: true, taskId: "task-456" }), { status: 202 });
        }
        statusCalls++;
        const finished = statusCalls > 1;
        return new Response(JSON.stringify({
          ok: true,
          taskId: "task-456",
          status: finished ? "completed" : "running",
          ...(finished ? { result: { summary: "Chrome opened.", actionCount: 1, elapsedMs: 1200 } } : {})
        }), { status: 200 });
      }
    });
    const result = await client.execute("Open Chrome", 12, { pollMs: 1, timeoutMs: 1000 });
    assert.equal(result.status, "completed");
    assert.equal(result.result.summary, "Chrome opened.");
    assert.equal("events" in result, false);
    assert.equal(statusCalls, 2);
  });
});

test("GoalApiClient reports a clear service-unavailable error when the daemon is down", async () => {
  await withToken(async tokenFile => {
    const client = new GoalApiClient({
      tokenFile,
      fetchImpl: async () => { throw new Error("ECONNREFUSED"); }
    });
    await assert.rejects(client.start("Open Chrome"), error => error.code === "GOAL_SERVICE_UNAVAILABLE");
  });
});

test("GoalApiClient retries token loading after the token file becomes available", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pcm-goal-client-token-retry-"));
  const tokenFile = path.join(directory, "control-token");
  try {
    const client = new GoalApiClient({
      tokenFile,
      fetchImpl: async () => new Response(JSON.stringify({ ok: true, taskId: "task-retry" }), {
        status: 202, headers: { "content-type": "application/json" }
      })
    });
    await assert.rejects(client.start("Open Chrome"), error => error.code === "GOAL_SERVICE_TOKEN_MISSING");
    await fs.writeFile(tokenFile, "trident-test-token-0123456789abcdefghijklmnop");
    const result = await client.start("Open Chrome");
    assert.equal(result.taskId, "task-retry");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
