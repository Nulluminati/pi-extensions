/**
 * scripts/check-stamp.sh lets the pre-commit hook skip a repeat full check.
 *
 * `npm run check` records the hash of the working tree after it passes. The
 * hook runs the full check again only when the tree to commit differs from
 * the tree that passed.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = join(import.meta.dirname, "..", "..", "scripts", "check-stamp.sh");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(repo: string, ...args: string[]): void {
  const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
}

function repoWithCommit(): string {
  const repo = mkdtempSync(join(tmpdir(), "check-stamp-"));
  dirs.push(repo);
  git(repo, "init", "--quiet");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(repo, "add", "a.txt");
  git(repo, "commit", "--quiet", "-m", "init");
  return repo;
}

function stamp(repo: string, ...args: string[]) {
  const env = { ...process.env };
  delete env.GIT_INDEX_FILE;
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  return spawnSync("sh", [SCRIPT, ...args], { cwd: repo, encoding: "utf8", env });
}

describe("check-stamp.sh", () => {
  it("reports a stale tree before any check has passed", () => {
    const repo = repoWithCommit();
    expect(stamp(repo, "fresh").status).toBe(1);
  });

  it("reports a fresh tree after a passing run", () => {
    const repo = repoWithCommit();
    expect(stamp(repo, "run", "true").status).toBe(0);
    expect(stamp(repo, "fresh").status).toBe(0);
  });

  it("passes a failing run's status through and records nothing", () => {
    const repo = repoWithCommit();
    expect(stamp(repo, "run", "sh", "-c", "exit 4").status).toBe(4);
    expect(stamp(repo, "fresh").status).toBe(1);
  });

  it("records nothing when the tree changes during the run", () => {
    const repo = repoWithCommit();
    expect(stamp(repo, "run", "sh", "-c", "echo two > a.txt").status).toBe(0);
    expect(stamp(repo, "fresh").status).toBe(1);
  });

  it("reports a stale tree after an edit, staged or not", () => {
    const repo = repoWithCommit();
    writeFileSync(join(repo, "a.txt"), "two\n");
    stamp(repo, "run", "true");
    // The edit passed the check but is not staged: the commit would differ.
    expect(stamp(repo, "fresh").status).toBe(1);
    git(repo, "add", "a.txt");
    expect(stamp(repo, "fresh").status).toBe(0);
    writeFileSync(join(repo, "a.txt"), "three\n");
    expect(stamp(repo, "fresh").status).toBe(1);
  });

  it("reports a stale tree when an untracked file appears", () => {
    const repo = repoWithCommit();
    stamp(repo, "run", "true");
    writeFileSync(join(repo, "b.txt"), "new\n");
    expect(stamp(repo, "fresh").status).toBe(1);
  });

  it("runs the command outside a Git work tree and reports it stale", () => {
    const dir = mkdtempSync(join(tmpdir(), "check-stamp-nogit-"));
    dirs.push(dir);
    const env = { ...process.env, GIT_CEILING_DIRECTORIES: tmpdir() };
    const run = spawnSync("sh", [SCRIPT, "run", "sh", "-c", "echo ran"], {
      cwd: dir,
      encoding: "utf8",
      env,
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("ran");
    expect(spawnSync("sh", [SCRIPT, "fresh"], { cwd: dir, env }).status).toBe(1);
  });
});
