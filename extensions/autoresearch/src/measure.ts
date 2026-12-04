/** Measurement and git operations for the autoresearch loop. */

import { exec as execCb } from "node:child_process";
import { rm } from "node:fs/promises";
import { sep } from "node:path";
import { promisify } from "node:util";
import { execPlatformHint, runExec } from "../../../lib/exec.ts";
import { cleanGitEnv, runGit, runGitBytes, runGitInput, splitNulPaths } from "../../../lib/git.ts";
import { isProjectStatePath } from "../../../lib/paths.ts";
import type { PendingChanges } from "./types.ts";

const execAsync = promisify(execCb);

// --- Constants ---

export const MEASURE_TIMEOUT_MS = 600_000;
export const CHECKS_TIMEOUT_MS = 300_000;

const NUL = Buffer.from([0]);

// --- Path spelling ---

/**
 * Does a stored path spelling name the same file as a path read from git?
 * Persisted campaign state holds paths in whatever spelling the writing
 * version used, and git path bytes have two possible string forms: UTF-8
 * (one character where the bytes are a valid sequence) and latin-1 (one
 * character per byte). A stored entry matches the current path when either
 * reading of it reproduces the current path's latin-1 bytes.
 */
function storedPathMatches(current: string, stored: string): boolean {
  const bytes = Buffer.from(current, "latin1");
  return bytes.equals(Buffer.from(stored, "latin1")) || bytes.equals(Buffer.from(stored, "utf8"));
}

// --- Metric parsing ---

/**
 * Parse the configured metric out of measure output. Recognized forms:
 * - `METRIC name=value` lines (anywhere in output)
 * - `name=value` where name matches the configured metric
 * - fallback: the last bare number in the output, but only when the output
 *   contains no METRIC-tagged lines at all
 */
export function parseMetric(output: string, metric: string): number | undefined {
  const lines = output.split("\n");
  for (const line of lines) {
    const tagged = line.match(/^\s*METRIC\s+(.+)$/);
    if (tagged?.[1]) {
      // Split on the first "=" only: values may carry further "=" signs or
      // trailing unit text ("METRIC time=42 ms"). Only a line whose name
      // matches the configured metric exactly (case-sensitive) counts —
      // `METRIC memory=500` must not be read as the latency metric, and a
      // name that merely extends it ("latencyness") must not match either.
      const eq = tagged[1].indexOf("=");
      if (eq === -1) continue;
      const name = tagged[1].slice(0, eq).trim();
      if (name !== metric) continue;
      const rest = tagged[1].slice(eq + 1);
      const numeric = rest.match(/^\s*([-+]?[0-9]+(?:\.[0-9]+)?(?:[eE][-+]?[0-9]+)?)/);
      if (numeric?.[1]) {
        const value = Number.parseFloat(numeric[1]);
        if (Number.isFinite(value)) return value;
      }
    }
  }
  for (const line of lines) {
    const re = new RegExp(
      `^\\s*${metric.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=\\s*(-?[0-9.eE+]+)`,
    );
    const m = line.match(re);
    if (m?.[1]) {
      const value = Number.parseFloat(m[1]);
      if (Number.isFinite(value)) return value;
    }
  }
  // The last-number fallback only applies when the output carries no METRIC
  // tags: if tagged lines exist but none matches the configured metric,
  // guessing an unrelated number would corrupt the campaign log.
  if (!lines.some((line) => /^\s*METRIC\b/.test(line))) {
    const numbers = output.match(/-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/g);
    if (numbers && numbers.length > 0) {
      const last = numbers[numbers.length - 1];
      if (last !== undefined) {
        const value = Number.parseFloat(last);
        if (Number.isFinite(value)) return value;
      }
    }
  }
  return undefined;
}

// --- Command execution ---

export interface CommandOutcome {
  ok: boolean;
  /** Full diagnostic output, including the process error when execution fails. */
  output: string;
  /** Process stdout and stderr only; safe to inspect for a reported metric. */
  metricOutput: string;
  durationMs: number;
}

export async function runCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
): Promise<CommandOutcome> {
  const result = await runExec(command, { cwd, timeoutMs, maxBuffer: 16 * 1024 * 1024 });
  // Keep stdout and stderr as separate lines: concatenating them can merge
  // a stdout metric with digits at the start of stderr.
  const metricOutput = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
  return {
    ok: result.ok,
    output: result.ok
      ? metricOutput
      : [metricOutput, result.error, execPlatformHint()].filter(Boolean).join("\n").trim(),
    metricOutput,
    durationMs: result.durationMs,
  };
}

// --- Git ---

export async function isGitRepo(cwd: string): Promise<boolean> {
  try {
    const stdout = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
    return stdout.trim() === "true";
  } catch (error) {
    // A missing git binary is not repo absence — surface it (init maps the
    // tag to an install hint) instead of reporting "not a repository".
    if ((error as NodeJS.ErrnoException).code === "GIT_BINARY_MISSING") throw error;
    return false;
  }
}

export interface ChangedFiles {
  tracked: string[];
  untracked: string[];
}

/**
 * Worktree paths with uncommitted changes (modified, renamed, deleted, or
 * untracked files), NUL-safe and relative to cwd. Ignored files — including
 * the campaign's own `.pi/autoresearch/` when locally excluded — are not
 * reported.
 *
 * Git prints path names as raw bytes. A name that is not valid UTF-8
 * (latin-1, cp1252, shift-jis) cannot survive a text decode — it becomes
 * U+FFFD, and every git or fs call replaying it then fails — so paths travel
 * through this module as latin-1 strings: one character per byte. Every git
 * or fs call converts back with `Buffer.from(path, "latin1")`.
 */
export async function changedFiles(cwd: string): Promise<ChangedFiles> {
  const out = await runGitBytes(cwd, ["status", "--porcelain", "-z", "--untracked-files=all"]);
  const tokens = splitNulPaths(out);
  const tracked = new Set<string>();
  const untracked = new Set<string>();
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry) continue;
    const status = entry.toString("latin1", 0, 2);
    const path = entry.subarray(3).toString("latin1");
    if (!path) continue;
    if (status === "??") untracked.add(path);
    else tracked.add(path);
    // Renames and copies carry the original path as the next NUL token.
    if (status.includes("R") || status.includes("C")) {
      i += 1;
      const original = tokens[i];
      if (original) tracked.add(original.toString("latin1"));
    }
  }
  return {
    tracked: [...tracked].sort(),
    untracked: [...untracked].sort(),
  };
}

/**
 * Untracked files (file-level, NUL-safe) relative to cwd.
 */
export async function listUntracked(cwd: string): Promise<string[]> {
  return (await changedFiles(cwd)).untracked;
}

/**
 * Commit the current experiment's changes only: tracked worktree changes plus
 * untracked files created after the campaign's baseline snapshot. Files that
 * existed before the experiment — unrelated tracked edits, untracked state, or
 * tracked files already dirty when the campaign started (`dirtyAtInit`) — are
 * never staged. Returns the short commit id.
 */
export async function commitExperiment(
  cwd: string,
  message: string,
  baselineUntracked?: string[],
  dirtyAtInit?: string[],
): Promise<string> {
  const { tracked, untracked } = await changedFiles(cwd);
  const baseline = baselineUntracked ?? [];
  const preExisting = dirtyAtInit ?? [];
  const paths = [
    ...new Set([
      ...tracked.filter((p) => !preExisting.some((s) => storedPathMatches(p, s))),
      // Project state created mid-campaign (.pi/...) is infrastructure, not
      // an experiment change; init already exempts it from the clean-tree
      // check, so a keep must not commit it either.
      ...untracked.filter(
        (p) => !baseline.some((s) => storedPathMatches(p, s)) && !isProjectStatePath(p),
      ),
    ]),
  ];
  if (paths.length === 0) throw new Error("No experiment changes to commit.");
  // Node argv is text, so a path that is not valid UTF-8 cannot be named on
  // the command line; the list reaches git as NUL-separated bytes on stdin
  // instead. Literal pathspecs keep a name like `:!notes` staging as the
  // path it is rather than being read as pathspec magic.
  await runGitInput(
    cwd,
    ["--literal-pathspecs", "add", "--pathspec-from-file=-", "--pathspec-file-nul"],
    Buffer.concat(paths.flatMap((path) => [Buffer.from(path, "latin1"), NUL])),
  );
  // Message passed via env to avoid shell-quoting bugs. Git env must be
  // sanitized: inherited GIT_INDEX_FILE (e.g. under lint-staged) makes this
  // commit build its tree from the outer repo's index. The timeout keeps a
  // hanging pre-commit hook from stalling the tool forever.
  await execAsync('git commit -q -m "$AR_MSG"', {
    cwd,
    env: { ...cleanGitEnv(), AR_MSG: message },
    timeout: CHECKS_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  });
  const id = await runGit(cwd, ["rev-parse", "--short", "HEAD"]);
  return id.trim();
}

/**
 * Revert the current experiment: tracked changes are restored from HEAD, and
 * untracked files created after the campaign's baseline snapshot are removed.
 * Pre-existing work — unrelated tracked edits, untracked files captured in
 * the baseline, or tracked files already dirty when the campaign started
 * (`dirtyAtInit`) — is never touched. Untracked project state under the
 * config dir (`.pi/…`) written by other Pi extensions during the campaign is
 * infrastructure, never an experiment change: init exempts it from the
 * clean-tree check and a keep never stages it, so a discard never removes
 * it. State the experiment itself created under the config dir also
 * survives, and the log and checks paths re-baseline it as pre-existing.
 * A missing snapshot (legacy campaigns) leaves untracked files alone for
 * the same reason.
 *
 * `scope` narrows the revert to the paths the pending run recorded. A stop
 * from a session that did not run the experiment passes it, so work that
 * session started afterwards survives the revert.
 */
export async function discardExperiment(
  cwd: string,
  baselineUntracked?: string[],
  dirtyAtInit?: string[],
  scope?: PendingChanges,
): Promise<void> {
  const { tracked, untracked } = await changedFiles(cwd);
  const preExisting = dirtyAtInit ?? [];
  const scopedTracked = scope?.tracked;
  const restore = tracked.filter(
    (p) =>
      !preExisting.some((s) => storedPathMatches(p, s)) &&
      (scopedTracked === undefined || scopedTracked.some((s) => storedPathMatches(p, s))),
  );
  if (restore.length > 0) {
    // Restore both index and worktree so an experiment that staged a new file
    // is discarded just as safely as an unstaged edit or deletion. The path
    // list travels as bytes on stdin for the same reason the keep's add does.
    await runGitInput(
      cwd,
      [
        "--literal-pathspecs",
        "restore",
        "--source=HEAD",
        "--staged",
        "--worktree",
        "--pathspec-from-file=-",
        "--pathspec-file-nul",
      ],
      Buffer.concat(restore.flatMap((path) => [Buffer.from(path, "latin1"), NUL])),
    );
  }
  if (baselineUntracked === undefined) return;
  const baseline = baselineUntracked;
  const scopedUntracked = scope?.untracked;
  for (const rel of untracked) {
    if (baseline.some((s) => storedPathMatches(rel, s))) continue;
    if (scopedUntracked !== undefined && !scopedUntracked.some((s) => storedPathMatches(rel, s)))
      continue;
    // Project state (.pi/...) is infrastructure, not an experiment change;
    // the recorded scope can contain it, so the check runs even when scoped.
    if (isProjectStatePath(rel)) continue;
    // A Buffer passes the name's raw bytes through: re-encoding the joined
    // string would mangle either the name or any non-ASCII in cwd itself.
    await rm(
      Buffer.concat([
        Buffer.from(cwd, "utf8"),
        Buffer.from(sep, "utf8"),
        Buffer.from(rel, "latin1"),
      ]),
      { force: true },
    );
  }
}
