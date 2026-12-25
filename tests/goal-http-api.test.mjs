import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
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

  test("authenticated vision API discovers models, saves a provider, and reports its status", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pcm-vision-api-"));
    const tokenFile = path.join(directory, "control-token");
    const visionConfigFile = path.join(directory, "vision-provider.json");
    const token = "trident-vision-api-token-0123456789abcdefgh";
    await fs.writeFile(tokenFile, token);

    const provider = createServer((req, res) => {
      assert.equal(req.url, "/v1/models");
      assert.equal(req.headers.authorization, "Bearer provider-test-key");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "vision-model", modalities: ["text", "image"] }] }));
    });
    await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve));
    let refreshCount = 0;
    const vision = {
      status: async () => ({ configured: true, provider: "OpenAI-compatible provider", model: "vision-model" }),
      refreshProviderConfig: async () => { refreshCount++; }
    };
    const api = await startGoalHttpApi({
      manager: {}, vision, tokenFile, visionConfigFile, port: 0, logger: () => {}
    });
    const base = "http://127.0.0.1:" + api.port;
    const headers = { "x-trident-token": token, "content-type": "application/json" };
    try {
      const denied = await fetch(base + "/v1/vision/status");
      assert.equal(denied.status, 403);

      const modelsResponse = await fetch(base + "/v1/vision/models", {
        method: "POST", headers,
        body: JSON.stringify({
          provider: "openai-compatible",
          baseUrl: `http://127.0.0.1:${provider.address().port}/v1`,
          apiKey: "provider-test-key"
        })
      });
      assert.equal(modelsResponse.status, 200);
      assert.deepEqual((await modelsResponse.json()).models.map(model => model.id), ["vision-model"]);

      const savedResponse = await fetch(base + "/v1/vision/config", {
        method: "POST", headers,
        body: JSON.stringify({
          mode: "api", provider: "openai-compatible",
          baseUrl: `http://127.0.0.1:${provider.address().port}/v1`,
          apiKey: "provider-test-key", model: "vision-model"
        })
      });
      assert.equal(savedResponse.status, 200);
      assert.equal((await savedResponse.json()).config.model, "vision-model");
      assert.equal(refreshCount, 1);

      const statusResponse = await fetch(base + "/v1/vision/status", { headers });
      const status = await statusResponse.json();
      assert.equal(status.config.mode, "api");
      assert.equal(status.config.model, "vision-model");
      assert.equal(status.provider, "OpenAI-compatible provider");
    } finally {
      await api.close();
      await new Promise(resolve => provider.close(resolve));
      await fs.rm(directory, { recursive: true, force: true });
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
