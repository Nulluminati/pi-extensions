/** `.pi/autoresearch/` file storage: config.json and the append-only log.jsonl. The
 * `.pi/autoresearch/` directory is excluded locally from git during init so keep/revert
 * cycles can never destroy the experiment record. */

import { appendFile, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isNodeError } from "../../../lib/errors.ts";
import { withFileLock } from "../../../lib/file-lock.ts";
import { excludeFromGit } from "../../../lib/git.ts";
import { writeJsonAtomic } from "../../../lib/json-atomic.ts";
import { projectStateDir, projectStateRelative } from "../../../lib/paths.ts";
import { CHECKS_TIMEOUT_MS, MEASURE_TIMEOUT_MS } from "./measure.ts";
import type { AutoConfig, RunEntry } from "./types.ts";

// --- Paths ---

const GIT_EXCLUDE_PATTERN = `${projectStateRelative("autoresearch")}/`;

export function autoDir(cwd: string): string {
  return projectStateDir(cwd, "autoresearch");
}

export function configPath(cwd: string): string {
  return join(autoDir(cwd), "config.json");
}

export function logPath(cwd: string): string {
  return join(autoDir(cwd), "log.jsonl");
}

export function promptPath(cwd: string): string {
  return join(autoDir(cwd), "prompt.md");
}

// --- Config ---

function isActiveConfig(value: unknown): value is AutoConfig {
  if (!value || typeof value !== "object") return false;
  const c = value as Partial<AutoConfig>;
  return (
    typeof c.objective === "string" &&
    typeof c.metric === "string" &&
    (c.direction === "lower" || c.direction === "higher") &&
    typeof c.measure === "string"
  );
}

/** Read a state file, distinguishing "absent" from "broken": only ENOENT (or
 *  ENOTDIR, i.e. a missing parent directory) returns undefined. A corrupt or
 *  unreadable file must fail visibly — treating it as absent would let a
 *  re-init silently overwrite an existing campaign. */
async function readStateFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isNodeError(error) && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
      return undefined;
    }
    throw new Error(`autoresearch state file ${path} is unreadable: ${String(error)}`);
  }
}

export async function saveConfig(cwd: string, config: AutoConfig): Promise<void> {
  await writeJsonAtomic(configPath(cwd), config);
}

/** Lock sibling of config.json for read-modify-write cycles. */
function configLockPath(cwd: string): string {
  return `${configPath(cwd)}.lock`;
}

/**
 * Run a read-modify-write cycle on config.json under the config lock so
 * concurrent mutators (init's check-then-save, stopConfig) serialize
 * instead of saving stale whole-file copies over each other.
 */
export function withConfigLock<T>(cwd: string, fn: () => Promise<T>): Promise<T> {
  return withFileLock(configLockPath(cwd), fn);
}

/** Lock that serializes the actions which mutate the experiment tree. */
function runLockPath(cwd: string): string {
  return join(autoDir(cwd), "run.lock");
}

/** Waiter budget for an action that may queue behind a whole run: the holder
 *  spends up to the checks and measure budgets while it works, and a holder
 *  that died is reclaimed after the lock's stale window. */
export const RUN_LOCK_WAIT_MS = CHECKS_TIMEOUT_MS + MEASURE_TIMEOUT_MS + 30_000;

export interface RunLockOptions {
  /** Total time to wait for the action that holds the lock. Defaults to the
   *  file lock's 30s waiter budget, which suits an action that never queues
   *  behind a whole run. */
  timeoutMs?: number;
}

/**
 * Serialize one tree-mutating action (run, log, stop) against the others.
 * Run, log, and stop all revert, commit, or measure the same worktree, so a
 * stop that arrives from another session must wait for the owner's keep to
 * finish instead of reverting the tree under the commit.
 *
 * The lock covers a whole run, including its checks and measure command. A
 * stop or log passes `timeoutMs: RUN_LOCK_WAIT_MS` so it outlasts a whole run;
 * a run never needs to, because it reports an existing claim before taking
 * the lock. The holder refreshes the lock while it works, and a lock left by
 * a session that ended is reclaimed once the stale window passes, so an
 * abandoned campaign stays stoppable. An action that gives up waiting takes
 * no lock and changes nothing: it reports the conflict and the caller retries.
 *
 * Lock order: always take this lock before the config lock (withConfigLock).
 * init and the continuation loop take the config lock alone; the reverse
 * order would deadlock.
 */
export function withRunLock<T>(
  cwd: string,
  fn: () => Promise<T>,
  options: RunLockOptions = {},
): Promise<T> {
  return withFileLock(runLockPath(cwd), fn, {
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    timeoutMessage: `Timed out waiting for another autoresearch action (run, log, or stop) to finish: it holds ${projectStateRelative("autoresearch")}/run.lock. Retry when it returns.`,
  });
}

/**
 * Stop the active campaign under the config lock, re-reading the file so
 * two racing stoppers (a budget cap in one window, a stall stop in another)
 * serialize instead of saving stale whole-file copies over each other.
 * Returns the stopped config as written, or undefined when no valid config
 * exists on disk (the caller decides its fallback).
 */
export async function stopConfig(cwd: string): Promise<AutoConfig | undefined> {
  return withConfigLock(cwd, async () => {
    const config = await loadConfig(cwd);
    if (!config || config.stopped) return config;
    config.stopped = true;
    await writeJsonAtomic(configPath(cwd), config);
    return config;
  });
}

/**
 * True when a config.json file exists on disk, readable or not, valid or
 * not. Re-init uses this to archive the previous log even when the old
 * config is foreign-shaped (loadConfig reads that as absent), so a new
 * campaign never inherits the previous campaign's log or baseline.
 */
export async function configFileExists(cwd: string): Promise<boolean> {
  try {
    await stat(configPath(cwd));
    return true;
  } catch (error) {
    if (isNodeError(error) && (error.code === "ENOENT" || error.code === "ENOTDIR")) return false;
    throw error;
  }
}

export async function loadConfig(cwd: string): Promise<AutoConfig | undefined> {
  const raw = await readStateFile(configPath(cwd));
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `autoresearch config ${configPath(cwd)} is corrupt (invalid JSON): ${String(error)}`,
    );
  }
  // A foreign shape (older version, hand-edited) is not corruption: treat it
  // as absent rather than failing every subsequent call.
  return isActiveConfig(parsed) ? parsed : undefined;
}

/** True when this session may drive the campaign's loop and orchestration
 *  UI: its owner, or any session for a legacy config without an owner. */
export function isCampaignOwner(
  config: AutoConfig | undefined,
  sessionId: string | undefined,
): boolean {
  if (config === undefined) return true;
  return config.ownerSessionId === undefined || config.ownerSessionId === sessionId;
}

/** A campaign that exists and is not stopped. Ownership is checked
 *  separately: stop works from any session. */
export async function requireActiveConfig(cwd: string): Promise<AutoConfig> {
  const config = await loadConfig(cwd);
  if (!config) {
    throw new Error(
      "No autoresearch session. Use action=init with objective, metric, direction, and measure command.",
    );
  }
  if (config.stopped) {
    throw new Error("This autoresearch session is stopped. Re-init to start a new one.");
  }
  return config;
}

/** A campaign this session may run or log: active, and driven by this
 *  session. An owner session that ended leaves the campaign owned on disk, so
 *  the error names the exit that any session can use — stop releases it. */
export async function requireOwnedConfig(
  cwd: string,
  sessionId: string | undefined,
): Promise<AutoConfig> {
  const config = await requireActiveConfig(cwd);
  if (!isCampaignOwner(config, sessionId)) {
    throw new Error(
      `This autoresearch campaign is owned by another session (${String(config.ownerSessionId)}). Only the owner session can run or log it. Any session can stop it (action=stop); re-init after that takes ownership.`,
    );
  }
  return config;
}

// --- Log ---

function isRunEntry(value: unknown): value is RunEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<RunEntry>;
  return (
    Number.isSafeInteger(entry.run) &&
    (entry.run as number) > 0 &&
    typeof entry.at === "number" &&
    Number.isFinite(entry.at) &&
    // A `pending` run is in flight and never written to the log: the log holds
    // resolved runs only, so an entry claiming `pending` is corrupt.
    ["baseline", "keep", "discard", "checks_failed", "invalid"].includes(entry.status ?? "") &&
    typeof entry.description === "string" &&
    (entry.hypothesis === undefined || typeof entry.hypothesis === "string") &&
    (entry.metric === undefined ||
      (typeof entry.metric === "number" && Number.isFinite(entry.metric))) &&
    (entry.durationMs === undefined ||
      (typeof entry.durationMs === "number" &&
        Number.isFinite(entry.durationMs) &&
        entry.durationMs >= 0)) &&
    (entry.commit === undefined || typeof entry.commit === "string") &&
    (entry.checksFailed === undefined || typeof entry.checksFailed === "boolean")
  );
}

export async function readLog(cwd: string): Promise<RunEntry[]> {
  const raw = await readStateFile(logPath(cwd));
  if (raw === undefined) return [];
  const entries: RunEntry[] = [];
  for (const [index, line] of raw.split("\n").entries()) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new Error(
        `autoresearch log ${logPath(cwd)} line ${index + 1} is corrupt (invalid JSON): ${String(error)}`,
      );
    }
    if (!isRunEntry(parsed)) {
      throw new Error(
        `autoresearch log ${logPath(cwd)} line ${index + 1} is corrupt (invalid run entry).`,
      );
    }
    entries.push(parsed);
  }
  return entries;
}

export async function appendLog(cwd: string, entry: RunEntry): Promise<void> {
  await mkdir(autoDir(cwd), { recursive: true });
  await appendFile(logPath(cwd), `${JSON.stringify(entry)}\n`, "utf8");
}

/** Move the current campaign log aside so a new campaign starts clean. */
export async function archiveLog(cwd: string): Promise<void> {
  try {
    await rename(logPath(cwd), join(autoDir(cwd), `log.${Date.now()}.jsonl`));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
}

export function nextRunNumber(entries: RunEntry[]): number {
  return entries.reduce((max, e) => Math.max(max, e.run), 0) + 1;
}

// --- prompt.md ---

export async function savePrompt(
  cwd: string,
  config: AutoConfig,
  extraNotes?: string,
): Promise<void> {
  await mkdir(autoDir(cwd), { recursive: true });
  const lines = [
    `# Autoresearch: ${config.objective}`,
    "",
    `- Metric: ${config.metric}${config.unit ? ` (${config.unit})` : ""} — ${config.direction === "lower" ? "lower is better" : "higher is better"}`,
    `- Measure command: \`${config.measure}\``,
    config.checks
      ? `- Correctness checks: \`${config.checks}\``
      : "- Correctness checks: none configured",
    config.maxIterations
      ? `- Iteration cap: ${config.maxIterations}`
      : "- Iteration cap: unlimited",
    "",
    extraNotes?.trim() ? `## Notes\n\n${extraNotes.trim()}\n` : "",
  ];
  await writeFile(promptPath(cwd), `${lines.join("\n")}\n`, "utf8");
}

// --- Git hygiene ---

/** Ensure the autoresearch state directory never enters a commit, without
 * touching .gitignore. */
export function excludeAutoFromGit(cwd: string): Promise<boolean> {
  return excludeFromGit(cwd, GIT_EXCLUDE_PATTERN);
}

// --- Untracked baseline snapshot ---

function untrackedSnapshotPath(cwd: string): string {
  return join(autoDir(cwd), "untracked-snapshot.json");
}

/** Untracked files present when the experiment base was captured: discards
 * never remove these and keeps never stage them. Written atomically (tmp +
 * rename) like config.json — a partial snapshot would parse as garbage and
 * let a keep absorb pre-existing untracked work into its commit. */
export async function saveUntrackedSnapshot(cwd: string, files: string[]): Promise<void> {
  await writeJsonAtomic(untrackedSnapshotPath(cwd), files);
}

/** Load the untracked baseline snapshot, or undefined when no snapshot file
 * exists (legacy campaigns). A file that exists but cannot be parsed is a
 * hard error: keeps and discards scope themselves from the snapshot, so
 * guessing a baseline could commit pre-existing work or delete files it
 * should never touch. */
export async function loadUntrackedSnapshot(cwd: string): Promise<string[] | undefined> {
  const path = untrackedSnapshotPath(cwd);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Untracked snapshot ${path} is corrupt (invalid JSON): ${detail}`);
  }
  if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== "string")) {
    throw new Error(`Untracked snapshot ${path} is corrupt (expected a JSON array of file paths).`);
  }
  return parsed;
}
