/**
 * scripts/check-stamp.sh lets the pre-commit hook skip a repeat full check.
 *
 * `npm run check` records the hash of the working tree after it passes. The
 * hook runs the full check again only when the tree to commit differs from
 * the tree that passed.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = join(import.meta.dirname, "..", "..", "scripts", "check-stamp.sh");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * The environment without the Git variables that a hook exports. Under the
 * pre-commit hook they point at the outer repository, so fixture commands
 * that inherit them write to it instead of the fixture.
 */
function cleanGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.GIT_INDEX_FILE;
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  return env;
}

function git(repo: string, ...args: string[]): void {
  const result = spawnSync("git", args, { cwd: repo, encoding: "utf8", env: cleanGitEnv() });
  if (result.status !== 0) throw new Error(result.stderr);
}

function gitPath(repo: string, name: string): string {
  const result = spawnSync("git", ["rev-parse", "--git-path", name], {
    cwd: repo,
    encoding: "utf8",
    env: cleanGitEnv(),
  });
  if (result.status !== 0) throw new Error(result.stderr);
  return join(repo, result.stdout.trim());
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
  return spawnSync("sh", [SCRIPT, ...args], { cwd: repo, encoding: "utf8", env: cleanGitEnv() });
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
    // The rewrite must change the file's size. A same-size rewrite in the
    // same second as the fixture commit can match the index's cached stat
    // data, and worktree_tree() hashes a copy of the index whose fresh
    // mtime lifts git's racy-clean check, so the change can go unnoticed.
    expect(stamp(repo, "run", "sh", "-c", "echo second > a.txt").status).toBe(0);
    expect(stamp(repo, "fresh").status).toBe(1);
  });

  it("reports a stale tree after an edit, staged or not", () => {
    const repo = repoWithCommit();
    // Different length for the same reason as above: a same-size edit can
    // hide from the stat check on the copied index.
    writeFileSync(join(repo, "a.txt"), "second\n");
    stamp(repo, "run", "true");
    // The edit passed the check but is not staged: the commit would differ.
    expect(stamp(repo, "fresh").status).toBe(1);
    git(repo, "add", "a.txt");
    expect(stamp(repo, "fresh").status).toBe(0);
    writeFileSync(join(repo, "a.txt"), "three\n");
    expect(stamp(repo, "fresh").status).toBe(1);
  });

  it("hashes the content of an edit that keeps the size and the timestamp", () => {
    // A filesystem with coarse timestamps records the same stat for a
    // same-size rewrite in the same second, so the hash must come from the
    // file content and not from the stat data in the index.
    const repo = repoWithCommit();
    const past = new Date(Date.now() - 60_000);
    git(repo, "config", "core.checkStat", "minimal");
    utimesSync(join(repo, "a.txt"), past, past);
    git(repo, "add", "a.txt");
    // A coarse filesystem writes the index in the same tick as its entries,
    // which keeps them racy: `git add` then hashes the file again.
    utimesSync(gitPath(repo, "index"), past, past);

    writeFileSync(join(repo, "a.txt"), "two\n");
    utimesSync(join(repo, "a.txt"), past, past);
    expect(stamp(repo, "run", "true").status).toBe(0);
    // The content changed but the stat did not: the commit would not match.
    expect(stamp(repo, "fresh").status).toBe(1);
    git(repo, "add", "a.txt");
    expect(stamp(repo, "fresh").status).toBe(0);
  });

  it("reports a stale tree when an untracked file appears", () => {
    const repo = repoWithCommit();
    stamp(repo, "run", "true");
    writeFileSync(join(repo, "b.txt"), "new\n");
    expect(stamp(repo, "fresh").status).toBe(1);
  });

  it("runs the command without the hook's Git location variables", () => {
    // A commit in a linked worktree gives its hooks GIT_DIR and GIT_INDEX_FILE.
    // A `git init` in the checked command must not re-initialize the outer
    // repository, which would set core.bare = true on it.
    const outer = repoWithCommit();
    const worktree = mkdtempSync(join(tmpdir(), "check-stamp-wt-"));
    dirs.push(worktree);
    git(outer, "worktree", "add", "--quiet", worktree, "-b", "card");
    const gitDir = join(outer, ".git", "worktrees", basename(worktree));
    const scratch = mkdtempSync(join(tmpdir(), "check-stamp-init-"));
    dirs.push(scratch);
    const env = { ...cleanGitEnv(), GIT_DIR: gitDir, GIT_INDEX_FILE: join(gitDir, "index") };
    const run = spawnSync(
      "sh",
      [SCRIPT, "run", "sh", "-c", `cd "${scratch}" && git init --quiet`],
      {
        cwd: worktree,
        encoding: "utf8",
        env,
      },
    );
    expect(run.status, run.stderr).toBe(0);
    const bare = spawnSync("git", ["config", "--get", "core.bare"], {
      cwd: outer,
      encoding: "utf8",
      env: cleanGitEnv(),
    });
    expect(bare.stdout.trim()).toBe("false");
    expect(spawnSync("sh", [SCRIPT, "fresh"], { cwd: worktree, env }).status).toBe(0);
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
