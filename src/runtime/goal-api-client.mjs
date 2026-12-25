import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

const TERMINAL = new Set(["completed", "blocked", "cancelled", "failed"]);

export class GoalApiClient {
  constructor({
    baseUrl = process.env.PHONE_CONTROL_GOAL_URL || "http://127.0.0.1:18767",
    tokenFile = path.join(os.homedir(), ".config", "trident-adb-smart", "control-token"),
    fetchImpl = globalThis.fetch
  } = {}) {
    this.baseUrl = new URL(baseUrl).toString().replace(/\/$/, "");
    this.tokenFile = tokenFile;
    this.fetchImpl = fetchImpl;
    this.tokenPromise = null;
  }

  async token() {
    if (!this.tokenPromise) {
      this.tokenPromise = fs.readFile(this.tokenFile, "utf8")
        .then(value => value.trim())
        .catch(() => "");
    }
    const token = await this.tokenPromise;
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(token)) {
      this.tokenPromise = null;
      const error = new Error("The local Phone Control goal service token is missing");
      error.code = "GOAL_SERVICE_TOKEN_MISSING";
      throw error;
    }
    return token;
  }

  async request(method, pathname, body = undefined) {
    if (typeof this.fetchImpl !== "function") throw new Error("Node.js fetch() is unavailable");
    const token = await this.token();
    let response;
    try {
      response = await this.fetchImpl(this.baseUrl + pathname, {
        method,
        headers: {
          accept: "application/json",
          "x-trident-token": token,
          ...(body === undefined ? {} : { "content-type": "application/json" })
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        cache: "no-store",
        signal: AbortSignal.timeout(5000)
      });
    } catch (cause) {
      const error = new Error("Phone Control goal service is not running in Termux");
      error.code = "GOAL_SERVICE_UNAVAILABLE";
      error.cause = cause;
      throw error;
    }
    const text = await response.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; }
    catch { throw new Error("Phone Control goal service returned invalid JSON"); }
    if (!response.ok || data.ok === false) {
      const error = new Error(data.message || data.error || ("Goal service returned HTTP " + response.status));
      error.code = data.error || "GOAL_SERVICE_ERROR";
      error.status = response.status;
      throw error;
    }
    return data;
  }

  async start(goal, maxSteps = 0, options = {}) {
    return this.request("POST", "/v1/goals", {
      goal, maxSteps,
      maxDurationMs: options.maxDurationMs ?? 0,
      reasoningEffort: options.reasoningEffort,
      contentMode: options.contentMode
    });
  }

  async status(taskId) {
    return this.request("GET", "/v1/goals/" + encodeURIComponent(taskId));
  }

  async cancel(taskId) {
    return this.request("POST", "/v1/goals/" + encodeURIComponent(taskId) + "/cancel", {});
  }

  async execute(goal, maxSteps = 0, { pollMs = 500, timeoutMs = 0, maxDurationMs = 0 } = {}) {
    const started = await this.start(goal, maxSteps, { maxDurationMs });
    const taskId = started.taskId;
    if (!taskId) throw new Error("The goal service did not return a task ID");
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Number.POSITIVE_INFINITY;
    while (Date.now() < deadline) {
      const current = await this.status(taskId);
      if (TERMINAL.has(current.status)) {
        return { taskId, status: current.status, result: current.result || null };
      }
      await new Promise(resolve => setTimeout(resolve, pollMs));
    }
    const error = new Error("Phone goal execution exceeded the MCP wait limit; the task may still be running");
    error.code = "GOAL_EXECUTION_WAIT_TIMEOUT";
    error.taskId = taskId;
    throw error;
  }
}
