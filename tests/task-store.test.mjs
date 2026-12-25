import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { TaskStore } from "../src/runtime/task-store.mjs";

test("task store restores durable memory, verified work and pending action without screenshots", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pcm-task-store-"));
  try {
    const store = await new TaskStore({ directory }).init();
    const task = {
      id: "a36a25da-5d14-4e58-8f4f-4d3f9938de10",
      goal: "Complete a multi-stage phone workflow",
      status: "running", phase: "executing", progress: "Working",
      step: 407, maxSteps: 0, maxDurationMs: 0, deadlineAt: null,
      reasoningEffort: "max", contentMode: "auto",
      startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      actionTrace: [{ action: "click", success: true, target: "Continue",
        resolvedPath: [1, 2], nearbyContext: "parent Settings; previous Display; next About phone" }],
      context: {
        goal: "Complete a multi-stage phone workflow",
        currentPackage: "com.example.workflow",
        progressNote: "Phase three is done. Continue to final confirmation.",
        memorySummary: "The first two workflow stages are complete and independently verified. The current app is the third-stage app. Next, verify the final result; do not repeat earlier stages.",
        facts: ["phase1: completed", "phase2: independently verified", "identity: destination selected"],
        lastEventSequence: 144,
        taskPlan: {
          objective: "Complete workflow",
          requirements: [{ id: "result", description: "Requested outcome is achieved", successCriteria: "Final state is confirmed" }],
          steps: [{ id: "step1", description: "Complete first phase" }, { id: "step2", description: "Confirm second phase" }]
        },
        ledger: {
          schemaVersion: 1, objective: "Complete workflow",
          requirements: [{
            id: "result", description: "Requested outcome is achieved",
            successCriteria: "Final state is confirmed", status: "verified",
            evidence: ["The final result screen is visible"],
            claimedEvidence: "Planner previously claimed success"
          }],
          items: [{
            id: "item1", label: "First distinct completed item", status: "verified",
            evidence: "The item result is visible", plannerClaim: true,
            claimedEvidence: "Item completion was observed"
          }],
          steps: [{ id: "step1", description: "Complete first phase", status: "verified" }]
        },
        journal: [{ at: new Date().toISOString(), kind: "observation", note: "Detected app transition" }],
        pendingAction: { action: "click", target: "Continue", expectedEffect: "Open next workflow step",
          resolvedPath: [1, 2], nearbyContext: "parent Settings; previous Display; next About phone" },
        screenshot: Buffer.from("SCREENSHOT-BYTES"),
        lastActions: [{ action: "click", target: "Continue", success: true, stateChanged: true,
          resolvedPath: [1, 2], nearbyContext: "parent Settings; previous Display; next About phone" }],
        actionCount: 11, decisionCount: 407, successfulActions: 10, plannerMs: 200, actionMs: 2, snapshotMs: 5
      }
    };
    await store.save(task);
    const savedPath = path.join(directory, task.id + ".json");
    const text = await fs.readFile(savedPath, "utf8");
    const value = JSON.parse(text);
    assert.equal(value.goal, task.goal);
    assert.equal(value.maxSteps, 0);
    assert.equal(value.maxDurationMs, 0);
    assert.equal(value.deadlineAt, "");
    assert.equal(value.step, 407);
    assert.equal(value.memorySummary, task.context.memorySummary);
    assert.equal(value.progressNote, task.context.progressNote);
    assert.equal(value.currentPackage, "com.example.workflow");
    assert.deepEqual(value.facts, task.context.facts);
    assert.equal(value.lastEventSequence, 144);
    assert.equal(value.ledger.requirements[0].status, "verified");
    assert.equal(value.ledger.requirements[0].evidence[0], "The final result screen is visible");
    assert.equal(value.ledger.items[0].status, "verified");
    assert.equal(value.pendingAction.action, "click");
    assert.deepEqual(value.pendingAction.resolvedPath, [1, 2]);
    assert.equal(value.pendingAction.nearbyContext, "parent Settings; previous Display; next About phone");
    assert.deepEqual(value.actionTrace[0].resolvedPath, [1, 2]);
    assert.equal(value.actionTrace[0].nearbyContext, "parent Settings; previous Display; next About phone");
    assert.equal(value.recentActions[0].target, "Continue");
    assert.deepEqual(value.recentActions[0].resolvedPath, [1, 2]);
    assert.equal(value.recentActions[0].nearbyContext, "parent Settings; previous Display; next About phone");
    assert.equal(text.includes("SCREENSHOT-BYTES"), false);
    const active = await store.loadActive();
    assert.equal(active.length, 1);
    assert.equal(active[0].taskId, task.id);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("task store serializes rapid concurrent checkpoints and preserves the newest state", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pcm-task-queue-"));
  try {
    const store = new TaskStore({ directory });
    const task = {
      id: "b36a25da-5d14-4e58-8f4f-4d3f9938de10",
      goal: "Test checkpoints", status: "running", phase: "planning",
      context: { goal: "Test checkpoints", journal: [], lastActions: [], actionCount: 0 }
    };
    const writes = [];
    for (let i = 0; i < 12; i++) {
      task.step = i;
      task.context.decisionCount = i;
      writes.push(store.save(task));
    }
    await Promise.all(writes);
    const saved = JSON.parse(await fs.readFile(path.join(directory, task.id + ".json"), "utf8"));
    assert.equal(saved.step, 11);
    assert.equal(saved.counters.decisionCount, 11);
    assert.equal(saved.maxSteps, 0);
    assert.equal(saved.maxDurationMs, 0);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("task store surfaces inaccessible recovery paths instead of treating them as empty", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pcm-task-store-invalid-"));
  try {
    const store = await new TaskStore({ directory }).init();
    await fs.rmdir(directory);
    await fs.writeFile(directory, "not a directory");
    await assert.rejects(store.loadActive(), error => error.code === "ENOTDIR");
    await assert.rejects(store.metrics(), error => error.code === "ENOTDIR");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("task store surfaces record read errors instead of silently skipping them", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pcm-task-store-record-"));
  try {
    const store = await new TaskStore({ directory }).init();
    await fs.mkdir(path.join(directory, "c36a25da-5d14-4e58-8f4f-4d3f9938de10.json"));
    await assert.rejects(store.loadActive(), error => error.code === "EISDIR");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
