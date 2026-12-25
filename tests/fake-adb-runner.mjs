import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixture = path.join(root, "fixtures", "fake-adb.sh");

function quote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function createFakeAdbRunner() {
  const shell = process.env.PREFIX
    ? path.join(process.env.PREFIX, "bin", "bash")
    : "/bin/bash";
  const directory = mkdtempSync(path.join(os.tmpdir(), "phone-control-fake-adb-"));
  const executable = path.join(directory, "adb");
  writeFileSync(executable, `#!${shell}\nexec ${quote(shell)} ${quote(fixture)} "$@"\n`);
  chmodSync(executable, 0o755);
  return {
    path: executable,
    cleanup() {
      rmSync(directory, { recursive: true, force: true });
    }
  };
}
