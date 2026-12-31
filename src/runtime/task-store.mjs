import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

function clean(value, max = 500) {
  return typeof value === "string" ? value.replace(/[\r\n\t]+/g, " ").trim().slice(0, max) : "";
}

function scrub(value, max = 220) {
  return clean(value, max)
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]")
    .replace(/\b(?:\+?91[ -]?)?[6-9]\d{9}\b/g, "[phone]")
    .replace(/\b\d{12}\b/g, "[id-number]");
}

async function readDirectory(directory) {
  try { return await fs.readdir(directory); }
  catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

function serializedLocation(item) {
  const result = {};
  for (const key of ["resolvedPath", "proposedPath"]) {
    const value = item?.[key];
    if (Array.isArray(value) && value.length <= 32
        && value.every(part => Number.isSafeInteger(part) && part >= 0)) {
      result[key] = value.slice();
    }
  }
  const nearbyContext = scrub(item?.nearbyContext, 160);
  if (nearbyContext) result.nearbyContext = nearbyContext;
  return result;
}

function serializeTask(task) {
  const context = task.context || {};
  const recentActions = (context.lastActions || []).slice(-12).map(item => ({
    action: clean(item.action, 40),
    target: scrub(item.target, 100),
    ...serializedLocation(item),
    success: item.success === true,
    stateChanged: item.stateChanged === true,
    effectStatus: clean(item.effectStatus, 40),
    app: clean(item.app, 160)
  }));
  const actionTrace = (task.actionTrace || []).slice(-24).map(item => ({
    action: clean(item.action, 40),
    target: scrub(item.target, 100),
    ...serializedLocation(item),
    success: item.success === true,
    executed: item.executed !== false,
    status: clean(item.status, 40),
    stateChanged: item.stateChanged === true
  }));
  const taskPlan = context.taskPlan ? {
    objective: clean(context.taskPlan.objective, 1000),
    itemTarget: Number(context.taskPlan.itemTarget) || 0,
    itemUnit: clean(context.taskPlan.itemUnit, 80),
    requirements: (context.taskPlan.requirements || []).slice(0, 256).map(item => ({
      id: clean(item.id, 48),
      description: clean(item.description, 240),
      successCriteria: clean(item.successCriteria, 320)
    })),
    steps: (context.taskPlan.steps || []).slice(0, 500).map(item => ({
      id: clean(item.id, 48), description: clean(item.description, 240)
    }))
  } : null;
  const ledger = context.ledger ? {
    schemaVersion: 1,
    objective: clean(context.ledger.objective, 1000),
    itemTarget: Number(context.ledger.itemTarget) || 0,
    itemUnit: clean(context.ledger.itemUnit, 80),
    items: (context.ledger.items || []).slice(-1000).map(item => ({
      id: clean(item.id, 48),
      label: clean(item.label, 160),
      status: ["verified", "claimed"].includes(item.status) ? item.status : "open",
      evidence: clean(item.evidence, 320),
      plannerClaim: item.plannerClaim === true,
      claimedEvidence: clean(item.claimedEvidence, 320),
      observation: clean(item.observation, 220),
      updatedAt: clean(item.updatedAt, 40)
    })),
    requirements: (context.ledger.requirements || []).slice(0, 256).map(item => ({
      id: clean(item.id, 48),
      description: clean(item.description, 240),
      successCriteria: clean(item.successCriteria, 320),
      status: ["verified", "claimed"].includes(item.status) ? item.status : "open",
      evidence: Array.isArray(item.evidence) ? item.evidence.slice(-3).map(value => clean(value, 320)) : [],
      plannerClaim: item.plannerClaim === true,
      claimedEvidence: clean(item.claimedEvidence, 320),
      lastObservation: clean(item.lastObservation, 220),
      updatedAt: clean(item.updatedAt, 40)
    })),
    steps: (context.ledger.steps || []).slice(0, 500).map(item => ({
      id: clean(item.id, 48),
      description: clean(item.description, 240),
      status: item.status === "verified" ? "verified" : "open"
    }))
  } : null;
  return {
    schemaVersion: 1,
    taskId: task.id,
    goal: clean(task.goal || context.goal, 5000),
    status: clean(task.status, 24),
    phase: clean(task.phase, 32),
    progress: scrub(task.progress),
    step: Number(task.step) || 0,
    maxSteps: Number(task.maxSteps) || 0,
    maxDurationMs: Number(task.maxDurationMs) || 0,
    deadlineAt: clean(task.deadlineAt, 40),
    progressNote: clean(context.progressNote, 1000),
    memorySummary: clean(context.memorySummary, 6000),
    currentPackage: clean(context.currentPackage, 180),
    facts: (context.facts || []).slice(-40).map(value => clean(value, 180)).filter(Boolean),
    lastEventSequence: Number(context.lastEventSequence) || 0,
    lastEventEpoch: clean(context.lastEventEpoch, 100),
    reasoningEffort: clean(task.reasoningEffort, 20),
    contentMode: clean(task.contentMode, 20),
    startedAt: task.startedAt,
    updatedAt: task.updatedAt,
    taskPlan,
    ledger,
    journal: (context.journal || []).slice(-64).map(item => ({
      at: clean(item.at, 40),
      kind: clean(item.kind, 32),
      note: scrub(item.note),
      step: Number(item.step) || 0
    })),
    recentActions,
    actionTrace,
    pendingAction: context.pendingAction ? {
      action: clean(context.pendingAction.action, 40),
      target: scrub(context.pendingAction.target),
      expectedEffect: scrub(context.pendingAction.expectedEffect),
      beforeFingerprint: clean(context.pendingAction.beforeFingerprint, 100),
      ...serializedLocation(context.pendingAction),
      awaitingObservation: context.pendingAction.awaitingObservation === true,
      createdAt: clean(context.pendingAction.createdAt, 40)
    } : null,
    counters: {
      actionCount: Number(context.actionCount) || 0,
      decisionCount: Number(context.decisionCount) || 0,
      successfulActions: Number(context.successfulActions) || 0,
      plannerMs: Number(context.plannerMs) || 0,
      actionMs: Number(context.actionMs) || 0,
      snapshotMs: Number(context.snapshotMs) || 0,
      auditCount: Number(context.auditCount) || 0,
      auditRejectedCount: Number(context.auditRejectedCount) || 0,
      verifiedActionCount: Number(context.verifiedActionCount) || 0
    }
  };
}

export class TaskStore {
  constructor({ directory = path.join(os.homedir(), ".local", "share", "phone-control-mcp", "tasks") } = {}) {
    this.directory = directory;
    this.queues = new Map();
    this.initialized = false;
    this.initPromise = null;
  }

  async init() {
    if (this.initialized) return this;
    if (!this.initPromise) {
      this.initPromise = (async () => {
        await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
        try { await fs.chmod(this.directory, 0o700); } catch { }
        this.initialized = true;
      })().finally(() => { this.initPromise = null; });
    }
    await this.initPromise;
    return this;
  }

  async save(task) {
    if (!task?.id) return;
    const snapshot = serializeTask(task);
    const previous = this.queues.get(task.id) || Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      await this.init();
      const target = path.join(this.directory, task.id + ".json");
      const temporary = target + ".tmp-" + process.pid;
      const handle = await fs.open(temporary, "w", 0o600);
      try {
        // Write to a temporary file and rename atomically. Skipping fsync on
        // every checkpoint avoids a disk flush per goal step; the rename still
        // keeps the saved record complete and readable after a daemon restart.
        await handle.writeFile(JSON.stringify(snapshot), "utf8");
      } finally {
        await handle.close();
      }
      await fs.rename(temporary, target);
      try { await fs.chmod(target, 0o600); } catch { }
    });
    this.queues.set(task.id, next);
    try { await next; } finally {
      if (this.queues.get(task.id) === next) this.queues.delete(task.id);
    }
  }

  async loadActive() {
    await this.init();
    const names = await readDirectory(this.directory);
    const records = [];
    for (const name of names) {
      if (!/^[0-9a-f-]{36}\.json$/i.test(name)) continue;
      let text;
      try { text = await fs.readFile(path.join(this.directory, name), "utf8"); }
      catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      let value;
      try {
        value = JSON.parse(text);
      } catch {
        continue;
      }
      if (value?.schemaVersion !== 1 || !value.taskId || !value.goal) continue;
      if (["queued", "running"].includes(value.status)) records.push(value);
    }
    return records.sort((a, b) => String(a.updatedAt).localeCompare(String(b.updatedAt)));
  }

  async remove(taskId) {
    const target = path.join(this.directory, String(taskId || "") + ".json");
    await fs.rm(target, { force: true });
  }

  async metrics() {
    await this.init();
    const names = await readDirectory(this.directory);
    return { directory: this.directory, records: names.filter(name => name.endsWith(".json")).length };
  }
}

export { serializeTask };
