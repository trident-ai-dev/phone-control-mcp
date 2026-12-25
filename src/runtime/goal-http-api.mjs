import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

function json(res, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.length,
    "cache-control": "no-store",
    connection: "close"
  });
  res.end(body);
}

async function readBody(req, maxBytes = 32 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error("Request body is too large"), { status: 413 });
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks, size).toString("utf8");
  try { return text ? JSON.parse(text) : {}; }
  catch { throw Object.assign(new Error("Invalid JSON body"), { status: 400 }); }
}

async function loadToken(tokenFile) {
  const token = (await fs.readFile(tokenFile, "utf8")).trim();
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(token)) throw new Error("The local Trident control token is invalid");
  return token;
}

function authorized(req, token) {
  const supplied = Buffer.from(String(req.headers["x-trident-token"] || ""));
  const expected = Buffer.from(token);
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

export async function startGoalHttpApi({
  manager,
  host = "127.0.0.1",
  port = Number(process.env.PHONE_CONTROL_GOAL_PORT || 18767),
  tokenFile = path.join(os.homedir(), ".config", "trident-adb-smart", "control-token"),
  logger = message => process.stderr.write(message + "\n")
} = {}) {
  if (!manager) throw new TypeError("A GoalSessionManager is required");
  const token = await loadToken(tokenFile);
  const server = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      return json(res, 200, { ok: true, service: "phone-control-goal-agent" });
    }
    if (!authorized(req, token)) return json(res, 403, { ok: false, error: "UNAUTHORIZED" });
    let url;
    try { url = new URL(req.url || "/", "http://127.0.0.1"); }
    catch { return json(res, 400, { ok: false, error: "INVALID_URL" }); }

    if (req.method === "POST" && url.pathname === "/v1/goals") {
      try {
        const body = await readBody(req);
        const task = manager.start(body.goal, {
          maxSteps: body.maxSteps,
          maxDurationMs: body.maxDurationMs,
          reasoningEffort: body.reasoningEffort,
          contentMode: body.contentMode
        });
        return json(res, 202, { ok: true, ...task });
      } catch (error) {
        return json(res, error.status || (error.code === "GOAL_ALREADY_RUNNING" ? 409 : 400), {
          ok: false, error: error.code || "GOAL_START_FAILED", message: String(error.message || error).slice(0, 300),
          ...(error.taskId ? { activeTaskId: error.taskId } : {})
        });
      }
    }

    if (req.method === "GET" && url.pathname === "/v1/goals/active") {
      return json(res, 200, { ok: true, task: manager.active() });
    }

    if (req.method === "GET" && url.pathname === "/v1/goals/recent") {
      const limit = Math.max(1, Math.min(10, Number(url.searchParams.get("limit")) || 5));
      return json(res, 200, { ok: true, tasks: manager.recent(limit) });
    }

    const match = url.pathname.match(/^\/v1\/goals\/([0-9a-f-]{36})(?:\/(cancel))?$/i);
    if (match && req.method === "GET" && !match[2]) {
      const task = manager.status(match[1]);
      return task ? json(res, 200, { ok: true, ...task })
        : json(res, 404, { ok: false, error: "GOAL_NOT_FOUND" });
    }
    if (match && req.method === "POST" && match[2] === "cancel") {
      const result = manager.cancel(match[1]);
      return json(res, result.accepted ? 200 : (result.reason === "task_not_found" ? 404 : 409), {
        ok: result.accepted, ...result
      });
    }
    return json(res, 404, { ok: false, error: "NOT_FOUND" });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const boundPort = address && typeof address === "object" ? address.port : port;
  logger("[PCM] Goal API listening on " + host + ":" + boundPort);
  return {
    host,
    port: boundPort,
    close: () => new Promise(resolve => server.close(resolve))
  };
}
