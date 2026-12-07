/**
 * scripts/with-test-lock.sh serializes full test runs across worktrees.
 *
 * Several worktrees on one machine can run `npm run check` at once. The
 * wrapper holds one machine-wide lock so the runs queue instead of competing
 * for CPU and failing their timing-sensitive tests.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = join(import.meta.dirname, "..", "..", "scripts", "with-test-lock.sh");
const HAS_FLOCK = spawnSync("sh", ["-c", "command -v flock"]).status === 0;

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "test-lock-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function lockEnv(dir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PI_EXTENSIONS_TEST_LOCK: join(dir, "locks", "test.lock"),
  };
  delete env.PI_EXTENSIONS_TEST_LOCK_HELD;
  return env;
}

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not met within 5 s");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("with-test-lock.sh", () => {
  it("passes the command's exit status through", () => {
    const dir = tempDir();
    const result = spawnSync("sh", [SCRIPT, "sh", "-c", "exit 3"], { env: lockEnv(dir) });
    expect(result.status).toBe(3);
  });

  it.skipIf(!HAS_FLOCK)("makes a second run wait until the first run ends", async () => {
    const dir = tempDir();
    const log = join(dir, "order.log");
    const env = lockEnv(dir);

    const first = spawn(
      "sh",
      [SCRIPT, "sh", "-c", `echo first-start >> "${log}"; sleep 0.5; echo first-end >> "${log}"`],
      { env, stdio: "ignore" },
    );
    const firstDone = new Promise((resolve) => first.on("exit", resolve));
    await waitFor(() => existsSync(log));

    const second = spawnSync("sh", [SCRIPT, "sh", "-c", `echo second >> "${log}"`], { env });
    await firstDone;

    expect(second.status).toBe(0);
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
      "first-start",
      "first-end",
      "second",
    ]);
  });

  it.skipIf(!HAS_FLOCK)("does not wait on itself when a locked run starts another", () => {
    const dir = tempDir();
    const inner = `sh "${SCRIPT}" sh -c "echo nested"`;
    const result = spawnSync("sh", [SCRIPT, "sh", "-c", inner], {
      env: lockEnv(dir),
      encoding: "utf8",
      timeout: 5_000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("nested");
  });

  it("runs the command without a lock when flock is not installed", () => {
    const dir = tempDir();
    const bin = join(dir, "bin");
    spawnSync("mkdir", [bin]);
    for (const tool of ["sh", "mkdir", "dirname"]) {
      const found = spawnSync("sh", ["-c", `command -v ${tool}`], {
        encoding: "utf8",
      }).stdout.trim();
      symlinkSync(found, join(bin, tool));
    }
    const result = spawnSync(join(bin, "sh"), [SCRIPT, "sh", "-c", "echo ran"], {
      env: { ...lockEnv(dir), PATH: bin },
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("ran");
  });
});
