import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

const DEFAULT_LOCK_PATH = path.join(os.tmpdir(), "phone-control-mcp-ui-action.lock");

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function staleOwner(lockPath) {
  try {
    const raw = await fs.readFile(lockPath, "utf8");
    const owner = JSON.parse(raw);
    if (await processIsAlive(Number(owner?.pid))) return false;
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return true;
    try {
      const stat = await fs.stat(lockPath);
      return Date.now() - stat.mtimeMs > 30000;
    } catch (statError) {
      return statError?.code === "ENOENT";
    }
  }
}

async function acquire(lockPath, { timeoutMs, retryMs, signal }) {
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (signal?.aborted) {
      const error = new Error("UI action was cancelled while waiting for the phone");
      error.name = "AbortError";
      error.code = "UI_ACTION_CANCELLED";
      throw error;
    }
    const token = randomUUID();
    let handle;
    try {
      handle = await fs.open(lockPath, "wx", 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }), "utf8");
      return async () => {
        try {
          const current = JSON.parse(await fs.readFile(lockPath, "utf8"));
          if (current.token === token) await fs.unlink(lockPath);
        } catch (error) {
          if (error?.code !== "ENOENT") throw error;
        } finally {
          await handle.close().catch(() => {});
        }
      };
    } catch (error) {
      await handle?.close().catch(() => {});
      if (error?.code !== "EEXIST") throw error;
      if (await staleOwner(lockPath)) {
        await fs.unlink(lockPath).catch(unlinkError => {
          if (unlinkError?.code !== "ENOENT") throw unlinkError;
        });
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const timeout = new Error("Timed out waiting for the phone UI action lease");
        timeout.code = "UI_ACTION_LOCK_TIMEOUT";
        throw timeout;
      }
      await delay(Math.min(retryMs, remaining));
    }
  }
}

export async function withUiActionLock(operation, {
  lockPath = process.env.PHONE_CONTROL_UI_ACTION_LOCK_PATH || DEFAULT_LOCK_PATH,
  timeoutMs = 30000,
  retryMs = 12,
  signal
} = {}) {
  if (typeof operation !== "function") throw new TypeError("withUiActionLock requires an operation");
  const release = await acquire(lockPath, { timeoutMs, retryMs, signal });
  try {
    if (signal?.aborted) {
      const error = new Error("UI action was cancelled before dispatch");
      error.name = "AbortError";
      error.code = "UI_ACTION_CANCELLED";
      throw error;
    }
    return await operation();
  } finally {
    await release();
  }
}
