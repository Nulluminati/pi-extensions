/**
 * Worker runner: spawns a child `pi --mode json --no-session -p <task>`
 * process in its own process group and enforces a hard timeout.
 *
 * The child's stdout and stderr are files in the worker directory, not pipes
 * to the parent: the child writes its own JSON event stream to the spool
 * (`streams/<id>.jsonl`) and its stderr to `streams/<id>.stderr.log`, so
 * output survives the parent's death and any session can read it. The
 * spawning parent tails the spool for live activity; finalization (status
 * inference, patch capture, terminal persistence, wake) is a shared
 * disk-based operation (`finalizeWorker`) that the parent, an adopting
 * session, or a janitor sweep can all perform — idempotently.
 *
 * Wake-ups are trusted messages (ids and status words only); worker output
 * lives in the spool and is read via the workers tool.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { appendFile, mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { Duplex } from "node:stream";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { cleanGitEnv } from "../../../lib/git.ts";
import { projectStateRelative } from "../../../lib/paths.ts";
import { isProcessAlive } from "../../../lib/presence-shards.ts";
import { isRecycledPid, processStartTime } from "../../../lib/process-identity.ts";
import {
  attachParentApprovalChannel,
  WORKER_APPROVAL_FD_ENV_VAR,
} from "../../../lib/worker-approval.ts";
import {
  BLOCKER_MARKER_TYPE,
  parseBlockerMarker,
  WORKER_STREAM_ENV_VAR,
  type WorkerBlocker,
} from "../../../lib/worker-blocker.ts";
import { updateWorkerPhysicalModel, type WorkerPhysicalModel } from "./physical-model.ts";
import { abortReason, SetupHookCancelled } from "./provision/hook.ts";
import type { ProvisionStatus } from "./provision/types.ts";
import { stderrLogPath, streamPath, patchPath as workerPatchPath } from "./store.ts";
import {
  assistantTextFromContent,
  STREAM_SUMMARY_CHARS,
  summarizeStreamValue,
} from "./stream-values.ts";
import { MAX_TIMEOUT_MS } from "./timeout.ts";

import type { WorkerActivity, WorkerEvents, WorkerRecord, WorkerUsage } from "./types.ts";
import { accumulateWorkerUsage } from "./usage.ts";
import { captureWorktreePatch } from "./worktree.ts";

export {
  assistantTextFromContent,
  STREAM_SUMMARY_CHARS,
  summarizeStreamValue,
} from "./stream-values.ts";

// --- Constants ---

export const CANCEL_GRACE_MS = 4_000;
/** How often the parent tails the spool for live activity. */
const INGEST_POLL_MS = 400;
const STDERR_TAIL_BYTES = 4 * 1024;
/** Tail reads are bounded: the tail display never loads more than this
 *  much of a spool, however much the child wrote; finalization streams the
 *  whole spool with bounded memory instead. */
export const STREAM_TAIL_BYTES = 512 * 1024;

/** Parent-appended markers in the raw spool (distinguishable from pi JSON
 *  events, which never use the `workers_` type prefix). */
interface AgentSpoolMarker {
  type: "workers_start" | "workers_end";
  at: number;
  task?: string;
  status?: WorkerRecord["status"];
  error?: string;
}

// --- Spool IO ---

async function appendSpoolLine(cwd: string, workerId: string, event: AgentSpoolMarker) {
  await mkdir(join(streamPath(cwd, workerId), ".."), { recursive: true }).catch(() => {});
  await appendFile(streamPath(cwd, workerId), `${JSON.stringify(event)}\n`, "utf8").catch(() => {});
}

/** Last `bytes` of a file, split into complete lines (a trailing partial
 *  line without a newline is still returned). A first line cut by the
 *  window boundary is dropped, not parsed; `truncated` reports whether
 *  the window cut earlier bytes off the file, so a caller can tell an
 *  absent event from an unreadable one. */
async function readTailLines(
  path: string,
  bytes: number,
): Promise<{ lines: string[]; truncated: boolean }> {
  let handle: import("node:fs/promises").FileHandle;
  try {
    handle = await open(path, "r");
  } catch {
    return { lines: [], truncated: false };
  }
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    const text = buffer.toString("utf8");
    const lines = text.split("\n");
    // Drop the trailing empty piece from a final newline; keep a partial
    // last line (no trailing newline) as a line of its own.
    if (lines[lines.length - 1] === "") lines.pop();
    // Drop a possibly-partial first line unless it is the file's first.
    if (start > 0 && lines.length > 0) lines.shift();
    return { lines, truncated: start > 0 };
  } finally {
    await handle.close().catch(() => {});
  }
}

// --- Ingestion (live activity + usage) ---

/**
 * Ingest one raw pi JSON event line from the spool: track live activity on
 * the record (last tool + running tool count), physical model, and token/cost usage.
 * The final assistant text is NOT tracked here — it is extracted from the
 * spool at finalization, so it works identically for adopted workers whose
 * parent never saw the output.
 */
export function ingestStreamEvent(jsonLine: string, record: WorkerRecord): "blocker" | undefined {
  let event: {
    type?: string;
    message?: { role?: string };
    toolName?: string;
    args?: unknown;
  };
  try {
    event = JSON.parse(jsonLine);
  } catch {
    return undefined;
  }
  // Spool lines are untrusted: a line of JSON null parses "successfully"
  // but has no fields to read.
  if (typeof event !== "object" || event === null) return undefined;

  updateWorkerPhysicalModel(event, record);

  // Blocker marker from the worker's report_blocker tool: recorded on the
  // live record; the caller wakes the parent (once). The reason stays here
  // — the wake carries ids and status words only.
  if (event.type === BLOCKER_MARKER_TYPE) {
    const blocker = parseBlockerMarker(jsonLine);
    if (blocker === undefined) return undefined;
    record.blocker = blocker; // last report wins
    return "blocker";
  }

  if (event.type === "tool_execution_start" && typeof event.toolName === "string") {
    const detail = summarizeStreamValue(event.args);
    const activity: WorkerActivity = {
      tool: event.toolName,
      ...(detail !== undefined ? { detail } : {}),
      toolCount: (record.activity?.toolCount ?? 0) + 1,
      at: Date.now(),
    };
    record.activity = activity;
    return;
  }

  if (event.type !== "message_end" || event.message?.role !== "assistant") return undefined;
  accumulateWorkerUsage(event, record);
}

// --- Parsing ---

/** Own text of one line's assistant message: undefined when the line is not
 *  an assistant message_end, otherwise its text block text ("" when it has
 *  none, e.g. a message cut off during thinking or a tool call). */
export function extractAssistantOwnText(jsonLine: string): string | undefined {
  try {
    const event = JSON.parse(jsonLine) as {
      type?: string;
      message?: { role?: string; content?: unknown };
    };
    if (event.type !== "message_end" || event.message?.role !== "assistant") return undefined;
    return assistantTextFromContent(event.message.content);
  } catch {
    return undefined;
  }
}

/**
 * Extract the last assistant text from a pi JSON event stream. Each line is
 * a JSON event; we keep the text of the most recent assistant message_end so
 * the final response wins. A message with no text keeps the previous text.
 */
export function extractAssistantText(jsonLine: string, current: string): string {
  return extractAssistantOwnText(jsonLine) || current;
}

/** Stop reason and provider error detail of one line's assistant message.
 *  Undefined when the line is not an assistant message_end or carries no
 *  stopReason field (older event formats), so absence never implies
 *  failure or truncation. stopReason "length" marks the model output
 *  limit; "error" marks a provider failure, with `errorMessage` naming
 *  the cause when the message carries one. */
export function extractAssistantSettlement(
  jsonLine: string,
): { stopReason: string; errorMessage?: string } | undefined {
  try {
    const event = JSON.parse(jsonLine) as {
      type?: string;
      message?: { role?: string; stopReason?: unknown; errorMessage?: unknown };
    };
    if (event.type !== "message_end" || event.message?.role !== "assistant") return undefined;
    const stopReason = event.message.stopReason;
    if (typeof stopReason !== "string") return undefined;
    return {
      stopReason,
      ...(typeof event.message.errorMessage === "string" && event.message.errorMessage.trim() !== ""
        ? { errorMessage: event.message.errorMessage }
        : {}),
    };
  } catch {
    return undefined;
  }
}

/** How much one streaming read pulls from the spool, and the largest
 *  single line the scan retains. Only this chunk plus one pending line
 *  ever sit in memory; a line beyond the cap (an oversized tool result,
 *  never a finalization-relevant event) is skipped. */
const STREAM_SCAN_CHUNK_BYTES = 256 * 1024;
const STREAM_SCAN_MAX_LINE_BYTES = 4 * STREAM_TAIL_BYTES;

/** Stream a spool file as complete lines without loading it whole: memory
 *  stays bounded however much the child wrote, so trailing oversized
 *  events cannot hide the final assistant message from finalization. A
 *  trailing partial line without a newline is still yielded, matching
 *  readTailLines; lines beyond the per-line cap are skipped. */
export async function* streamSpoolLines(path: string): AsyncGenerator<string> {
  let handle: import("node:fs/promises").FileHandle;
  try {
    handle = await open(path, "r");
  } catch {
    return;
  }
  try {
    const chunk = Buffer.alloc(STREAM_SCAN_CHUNK_BYTES);
    let pending = Buffer.alloc(0);
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      pending =
        pending.length === 0
          ? Buffer.from(chunk.subarray(0, bytesRead))
          : Buffer.concat([pending, chunk.subarray(0, bytesRead)]);
      if (pending.length > STREAM_SCAN_MAX_LINE_BYTES) {
        // No newline within the cap: skip the oversized line's bytes up to
        // its newline (or the buffer end; the tail fails to parse anyway).
        const newline = pending.indexOf(0x0a);
        pending = pending.subarray(newline === -1 ? pending.length : newline + 1);
      }
      let start = 0;
      for (;;) {
        const newline = pending.indexOf(0x0a, start);
        if (newline === -1) break;
        yield pending.toString("utf8", start, newline);
        start = newline + 1;
      }
      pending = pending.subarray(start);
    }
    if (pending.length > 0) yield pending.toString("utf8");
  } finally {
    await handle.close().catch(() => {});
  }
}

/** Everything finalization needs from a spool, folded in one streaming
 *  pass over every line: the report text and native settlement (raw
 *  format), the parent end marker, the native abort flag, the last
 *  reported blocker, the physical model, and the token/cost totals. The
 *  scan sees the whole spool, so trailing oversized events cannot push the
 *  final assistant message out of sight. */
async function scanSpool(
  path: string,
  streamFormat: WorkerRecord["streamFormat"],
): Promise<{
  outputText: string;
  outputTruncated: boolean;
  settlement?: { stopReason: string; errorMessage?: string };
  endMark: { status?: string; error?: string };
  runAborted: boolean;
  blocker?: WorkerBlocker;
  physical: WorkerPhysicalModel;
  usage: WorkerUsage | undefined;
}> {
  const physical: WorkerPhysicalModel = {};
  const usageTarget: Pick<WorkerRecord, "usage"> = {};
  let ownText = "";
  let report = "";
  let settlement: { stopReason: string; errorMessage?: string } | undefined;
  let endMark: { status?: string; error?: string } = {};
  let runAborted = false;
  let blocker: WorkerBlocker | undefined;
  for await (const line of streamSpoolLines(path)) {
    // Blocker markers: the last report wins.
    const marker = parseBlockerMarker(line);
    if (marker !== undefined) blocker = marker;
    if (streamFormat === "raw") {
      const own = extractAssistantOwnText(line);
      if (own !== undefined) {
        ownText = own;
        if (own) report = own;
        settlement = extractAssistantSettlement(line);
      }
    } else {
      // Legacy parent-projected spool events carry text directly.
      try {
        const event = JSON.parse(line) as { kind?: string; text?: unknown };
        if (event.kind === "assistant" && typeof event.text === "string" && event.text) {
          report = event.text;
        }
      } catch {}
    }
    try {
      const event = JSON.parse(line) as {
        type?: string;
        status?: unknown;
        error?: unknown;
        aborted?: unknown;
      };
      if (streamFormat === "raw") {
        updateWorkerPhysicalModel(event, physical);
        accumulateWorkerUsage(event, usageTarget);
      }
      if (event.type === "workers_end") {
        // The end marker is terminal: the last one wins.
        endMark = {
          ...(typeof event.status === "string" ? { status: event.status } : {}),
          ...(typeof event.error === "string" ? { error: event.error } : {}),
        };
      } else if (event.type === "agent_settled" && typeof event.aborted === "boolean") {
        // The latest native settlement determines whether Pi cancelled.
        runAborted = event.aborted;
      }
    } catch {}
  }
  const outputTruncated = settlement?.stopReason === "length";
  return {
    outputText: outputTruncated ? ownText : report,
    outputTruncated,
    ...(settlement !== undefined ? { settlement } : {}),
    endMark,
    runAborted,
    physical,
    usage: usageTarget.usage,
    ...(blocker !== undefined ? { blocker } : {}),
  };
}

/** Read only the end of stderr so a noisy worker cannot exhaust memory
 *  during finalization. Keep the last error text, not the start of the tail. */
async function readStderrTail(cwd: string, workerId: string): Promise<string> {
  const handle = await open(stderrLogPath(cwd, workerId), "r").catch(() => undefined);
  if (handle === undefined) return "";
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, STDERR_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, size - length);
    const tail = buffer.subarray(0, bytesRead).toString("utf8").trim().slice(-STREAM_SUMMARY_CHARS);
    return summarizeStreamValue(tail) ?? tail;
  } finally {
    await handle.close().catch(() => {});
  }
}

/** Read the last `bytes` of a worker's spool as complete lines. Used by
 *  the tail action so display never loads an unbounded file. */
export async function readSpoolLines(
  cwd: string,
  workerId: string,
  bytes = STREAM_TAIL_BYTES,
): Promise<string[]> {
  return (await readTailLines(streamPath(cwd, workerId), bytes)).lines;
}

// --- Finalization (shared by parent, adopter, janitor) ---

export interface FinalizeOptions {
  cwd: string;
  record: WorkerRecord;
  /** Status decided by the killer/timeout path; otherwise inferred. */
  statusOverride?: WorkerRecord["status"];
  /** Error detail for an overridden status (e.g. the timeout duration). */
  errorOverride?: string;
  /** Exit code, when the finalizer is the spawning parent. */
  exitCode?: number | null;
  /** Isolated worktree; patch captured for completed, timeout, and
   *  output-limit failed outcomes. */
  worktree?: { path: string; branch: string };
  events?: WorkerEvents;
  /** Terminal persistence (transcript entry + record file for the owner;
   *  record file only for non-owners). */
  onRecord?(record: WorkerRecord): Promise<unknown>;
}

/**
 * Terminalize a worker from its on-disk artifacts. Idempotent: a record
 * already terminal is returned untouched. Status inference: an explicit
 * override (cancel/timeout) wins; an end marker in the spool is honored;
 * an aborted native settlement means cancelled. A final assistant message
 * settled with stopReason "error" (provider failure) means failed, with
 * the message's errorMessage — then the stderr tail — as the detail. A
 * final assistant message stopped at the output limit (stopReason
 * "length") means failed with the output-limit cause: its own partial
 * text is kept on the record (a truncated message with no text stores
 * none) and an isolated worktree's patch is still captured. Otherwise a
 * final assistant report means completed and its absence means failed
 * (with the stderr tail as the error detail). The spool is streamed in
 * one bounded-memory pass over every line, so no event is invisible:
 * a spool without a readable report means the worker never wrote one.
 */
export async function finalizeWorker(options: FinalizeOptions): Promise<WorkerRecord> {
  const { cwd, record, statusOverride, errorOverride, exitCode, events, onRecord } = options;
  if (record.status !== "running") return record;
  // Patch capture location: an explicit worktree (spawning parent) or the
  // record's own worktree reference (adoption/janitor finalization).
  const worktree =
    options.worktree ??
    (record.worktree !== undefined
      ? { path: record.worktree, branch: record.branch ?? "" }
      : undefined);

  const scan = await scanSpool(streamPath(cwd, record.id), record.streamFormat);
  const outputText = scan.outputText;
  const outputTruncated = scan.outputTruncated;
  const settlement = scan.settlement;
  const endMark = scan.endMark;
  if (scan.physical.physicalModel !== undefined) {
    record.physicalModel = scan.physical.physicalModel;
    if (scan.physical.physicalThinkingLevel !== undefined)
      record.physicalThinkingLevel = scan.physical.physicalThinkingLevel;
    else delete record.physicalThinkingLevel;
  }

  // Usage is accumulated in memory by the spawning parent's spool poller,
  // which an adopter (janitor, resumed session, adopted deadline) never ran.
  // The scan read every line, so its total covers at least what the poller
  // saw: take it whenever it exists, and a total the parent froze at spawn
  // (or lost when the poller skipped spool bytes) can never win. Replacing,
  // never adding, keeps competing finalizers idempotent.
  if (scan.usage !== undefined) record.usage = scan.usage;

  // A blocker reported while nobody was watching (adoption, janitor sweep)
  // lives in the spool; recover it so the terminal record keeps the why.
  if (scan.blocker !== undefined) record.blocker = scan.blocker;

  let status: WorkerRecord["status"];
  let error: string | undefined;
  if (statusOverride !== undefined) {
    status = statusOverride;
    error = errorOverride ?? (statusOverride === "cancelled" ? "cancelled by user" : undefined);
  } else if (endMark.status !== undefined) {
    status = endMark.status as WorkerRecord["status"];
    error = endMark.error;
  } else if (scan.runAborted) {
    status = "cancelled";
    error = "worker run aborted";
  } else if (settlement?.stopReason === "error") {
    // A provider failure is a failed run even when partial text streamed
    // out; the message's own detail names the cause when present.
    status = "failed";
    error =
      summarizeStreamValue(settlement.errorMessage) ??
      ((await readStderrTail(cwd, record.id)) || "provider request failed");
  } else if (outputTruncated) {
    // The run settled on the model output limit: the report is partial by
    // definition, so the outcome is failed with the cause named, however
    // clean the child's exit was.
    status = "failed";
    error = "worker hit the output limit (stopReason: length); the final report is incomplete";
  } else if (outputText !== "") {
    status = "completed";
  } else {
    status = "failed";
    error = (await readStderrTail(cwd, record.id)) || "worker exited without producing a report";
  }

  record.status = status;
  record.endedAt = Date.now();
  if (exitCode !== undefined) record.exitCode = exitCode;
  if (outputText !== "") record.outputText = outputText;
  else delete record.outputText;
  if (error !== undefined) record.error = error;
  else delete record.error;

  let patchCaptured = false;
  if (
    worktree !== undefined &&
    (status === "completed" || status === "timeout" || (status === "failed" && outputTruncated))
  ) {
    const patchPath = workerPatchPath(cwd, record.id);
    try {
      await captureWorktreePatch(worktree.path, patchPath);
      record.patchPath = patchPath;
      patchCaptured = true;
    } catch (err) {
      // Capture refuses before storing a patch. Point the record at the
      // absent patch path so collect and retention treat the worktree as
      // the only remaining copy of the worker's changes and keep it for
      // recovery. Keep an earlier terminal error (e.g. the timeout reason)
      // and append the patch failure instead of overwriting it.
      record.patchPath = patchPath;
      const patchError = `patch capture failed: ${(err as Error).message}`;
      record.error = record.error !== undefined ? `${record.error}; ${patchError}` : patchError;
    }
  }

  await appendSpoolLine(cwd, record.id, {
    type: "workers_end",
    at: record.endedAt,
    status,
    ...((error !== undefined && summarizeStreamValue(error) !== undefined
      ? { error: summarizeStreamValue(error) }
      : {}) as Partial<AgentSpoolMarker>),
  });

  if (onRecord) {
    try {
      await onRecord(record);
    } catch (err) {
      console.error(`[workers] terminal record persistence failed: ${(err as Error).message}`);
      events?.notify(
        "error",
        `worker ${record.name} (${record.id}) finished but its record could not be persisted: ${(err as Error).message}`,
      );
    }
  }

  if (events) {
    if (status === "completed") {
      events.wake(
        `[worker ${record.name} (${record.id}) finished]. Use the workers tool (action=status, id=${record.id}) to read its report${patchCaptured ? " and (action=collect) to apply its patch" : ""}.`,
      );
    } else if (status === "failed") {
      events.notify(
        "error",
        `worker ${record.name} (${record.id}) failed: ${error ?? "unknown error"}`,
      );
      events.wake(
        `[worker ${record.name} (${record.id}) failed${outputTruncated ? " (output limit)" : ""}]. Use the workers tool (action=status, id=${record.id}) for details${patchCaptured ? " and (action=collect) to apply its patch" : ""}.`,
      );
    } else if (status === "timeout") {
      events.notify("warning", `worker ${record.name} (${record.id}) timed out`);
      events.wake(
        `[worker ${record.name} (${record.id}) timed out]. Use the workers tool (action=status, id=${record.id}) for details.`,
      );
    }
  }
  return record;
}

// --- Process-group kill (works with or without a ChildProcess handle) ---

/** Kill a worker's whole process group, escalating to SIGKILL. Does not
 *  wait for an exit event: callers poll liveness or rely on close.
 *  Non-positive or non-integer pids are refused: kill(-pid) on pid <= 0
 *  degenerates to a broadcast (kill(-1)) or an unintended target. */
export async function killPidTree(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return; // Already gone.
    }
  }
  const deadline = Date.now() + CANCEL_GRACE_MS;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Gone between check and kill; nothing to do.
    }
  }
}

// --- Adopted deadline ---

/** Hard-timeout detail for a record carrying a persisted deadline: the
 *  spawning parent's exact message, recovered from the record's own
 *  startedAt/deadlineAt pair so adoption renders the same cause. */
function adoptedTimeoutDetail(record: WorkerRecord): string {
  const timeoutMs = Math.max(0, (record.deadlineAt ?? record.startedAt) - record.startedAt);
  return `worker exceeded ${Math.round(timeoutMs / 1000)}s timeout`;
}

export interface AdoptedTimeoutOptions {
  cwd: string;
  /** Terminal persistence for the adopted worker (transcript entry + record
   *  file for owned workers; record file only for orphans). */
  onRecord?(record: WorkerRecord): Promise<unknown>;
  /** Wake/notify channel, when the adopter owns the worker. */
  events?: WorkerEvents;
  /** Called synchronously when the deadline fires, before any signal is
   *  sent: the adopter stops its exit poller so the natural-death path
   *  (completed/failed inferred from the spool) cannot win the race against
   *  the timeout terminal save. */
  beforeKill?(): void;
  /** Called after the deadline terminal save settles: the adopter refreshes
   *  its widget and status line. */
  onSettled?(): void;
}

/**
 * Arm an adopted worker's persisted hard timeout — the durable counterpart
 * of the spawning parent's in-memory timer. A record without a deadline
 * (created before deadlines were persisted) is never retroactively timed
 * out: the disposer is a no-op. Otherwise the remaining time — not the
 * original full timeout — is armed; when it elapses the worker's process
 * group is killed and the record is terminalized as "timeout" with the
 * same detail the parent would have written. Returns a disposer clearing
 * the armed timer; a timer that already fired cannot be recalled, but
 * finalizeWorker refuses a record that the adopter's own exit watcher has
 * already terminalized.
 */
export function armAdoptedTimeout(
  record: WorkerRecord,
  options: AdoptedTimeoutOptions,
): () => void {
  if (record.deadlineAt === undefined) return () => {};
  // Clamp to the armable ceiling: a pre-fix record, a backwards clock step,
  // or a clock-ahead host can leave a remaining delay above 2^31-1 ms, which
  // Node would clamp to 1 ms and kill the worker right after adoption.
  const remaining = Math.min(MAX_TIMEOUT_MS, Math.max(0, record.deadlineAt - Date.now()));
  const timer = setTimeout(() => {
    // Synchronous, before any signal: from here on the exit poller must be
    // out of the way, or its natural-death inference could terminalize the
    // record as completed/failed while the kill is still in flight.
    options.beforeKill?.();
    void (async () => {
      if (record.status !== "running") return;
      // Only the stamped process may be signalled: a pid whose start time
      // differs from the record's stamp was recycled to an unrelated
      // process, and the worker is already gone.
      if (record.pid !== undefined && !(await isRecycledPid(record.pid, record.processStartedAt))) {
        await killPidTree(record.pid);
      }
      await finalizeWorker({
        cwd: options.cwd,
        record,
        statusOverride: "timeout",
        errorOverride: adoptedTimeoutDetail(record),
        ...(options.events !== undefined ? { events: options.events } : {}),
        ...(options.onRecord !== undefined ? { onRecord: options.onRecord } : {}),
      });
      options.onSettled?.();
    })().catch((error) => {
      // Enforcement must never surface as an unhandled rejection. A later
      // janitor sweep can recover a record that remains running on disk.
      console.error(
        `[workers] adopted worker ${record.id} deadline enforcement failed: ${(error as Error).message}`,
      );
    });
  }, remaining);
  timer.unref?.();
  return () => {
    clearTimeout(timer);
  };
}

// --- Task composition ---

/**
 * Spawn-time ENVIRONMENT block appended to the task prompt: the provision
 * status plus the report_blocker instruction, so a worker blocked by a
 * missing environment tool reports the exact gap instead of trying to
 * install anything. The record's `task` keeps the original text; only the
 * spawned `-p` argument carries the block.
 */
export function composeWorkerTask(task: string, provision: ProvisionStatus | undefined): string {
  if (provision === undefined) return task;
  const status =
    provision.detail !== undefined ? `${provision.state} — ${provision.detail}` : provision.state;
  return `${task}\n\nENVIRONMENT: Provision: ${status}. If your task cannot proceed because something in this environment is missing, call report_blocker with the exact missing tool instead of trying to install anything.`;
}

// --- Runner ---

export interface StartWorkerOptions {
  cwd: string;
  task: string;
  model: string;
  thinkingLevel: ThinkingLevel;
  name: string;
  timeoutMs: number;
  workerId: string;
  /** Extra `-e` extension paths loaded by the worker session. Worker tools
   *  route through worker-sandbox (loaded via extensionPaths); nothing here
   *  names a runtime. */
  extensionPaths: string[];
  /** Effective parent command list, passed as a flag so missing enforcement fails startup. */
  bashAllow?: string;
  /** Route the worker's built-in tools through the worker sandbox. */
  sandbox?: boolean;
  /** Investigation-only worker: read-only tools and filesystem. */
  readOnly?: boolean;
  /** Isolated worktree; when set the captured patch is stored on the record. */
  worktree?: { path: string; branch: string };
  /** Owning session identity, stamped on the record so artifact files can
   *  be classified after the session ends. */
  parentPid?: number;
  parentProcessStartedAt?: string;
  parentSessionId?: string;
  /** Provisioning outcome for this worker; appended to the task prompt as
   *  the ENVIRONMENT block and stamped on the record. */
  provision?: ProvisionStatus;
  /** Caller's abort signal: checked during preparation and directly before
   *  spawn. An abort before spawn rejects without creating a worker. */
  signal?: AbortSignal;
  events: WorkerEvents;
  /** Terminal persistence callback (transcript entry + record file). */
  onRecord(worker: WorkerRecord): Promise<unknown>;
}

export interface RunningWorker {
  record: WorkerRecord;
  /** Undefined when the spawn failed before a child existed; finalization
   *  then settles `done` with the failure. */
  child: ChildProcess | undefined;
  done: Promise<WorkerRecord>;
  cancel(): Promise<void>;
}

export async function startWorker(options: StartWorkerOptions): Promise<RunningWorker> {
  const { events } = options;
  const task = composeWorkerTask(options.task, options.provision);
  const startedAt = Date.now();
  const args = ["--mode", "json", "--no-session", "--no-extensions", "-p", task];
  if (options.model) args.push("--model", options.model);
  args.push("--thinking", options.thinkingLevel);
  for (const ext of options.extensionPaths) args.push("-e", ext);
  // The equals form preserves empty values and values starting with - or @.
  if (options.bashAllow !== undefined) args.push(`--bash-allow=${options.bashAllow}`);
  if (options.readOnly) args.push("--worker-readonly");

  const spoolFile = streamPath(options.cwd, options.workerId);
  const stderrFile = stderrLogPath(options.cwd, options.workerId);

  const record: WorkerRecord = {
    id: options.workerId,
    name: options.name,
    task: options.task,
    model: options.model,
    thinkingLevel: options.thinkingLevel,
    ...(options.parentPid !== undefined ? { parentPid: options.parentPid } : {}),
    ...(options.parentProcessStartedAt !== undefined
      ? { parentProcessStartedAt: options.parentProcessStartedAt }
      : {}),
    ...(options.parentSessionId !== undefined ? { parentSessionId: options.parentSessionId } : {}),
    cwd: options.worktree?.path ?? options.cwd,
    ...(options.worktree !== undefined
      ? { worktree: options.worktree.path, branch: options.worktree.branch }
      : {}),
    ...(options.provision !== undefined ? { provision: options.provision } : {}),
    status: "running",
    startedAt,
    // The durable counterpart of the in-memory timeout timer below: an
    // adopter re-arms the remaining time once this process is gone.
    deadlineAt: startedAt + options.timeoutMs,
    streamFormat: "raw",
  };

  // The child's stdout and stderr ARE the worker-directory files, so output
  // survives this process's death and any session can read or finalize it.
  // A separate fd carries approval requests only, never task output.
  // The parent tails the spool file for live activity.
  const childRef: { value?: ChildProcess } = {};
  let approvalChannel: ReturnType<typeof attachParentApprovalChannel> | undefined;
  let spawnError: Error | undefined;
  const assertNotAborted = () => {
    if (options.signal?.aborted)
      throw new SetupHookCancelled(
        abortReason(options.signal, "cancelled before the worker started"),
      );
  };
  const started = (async (): Promise<ChildProcess> => {
    assertNotAborted();
    await mkdir(join(spoolFile, ".."), { recursive: true });
    assertNotAborted();
    const taskSummary = summarizeStreamValue(options.task);
    await appendSpoolLine(options.cwd, options.workerId, {
      type: "workers_start",
      at: Date.now(),
      ...(taskSummary !== undefined ? { task: taskSummary } : {}),
    });
    assertNotAborted();
    const spoolHandle = await open(spoolFile, "a");
    let stderrHandle: import("node:fs/promises").FileHandle | undefined;
    try {
      stderrHandle = await open(stderrFile, "a");
      assertNotAborted();
      const child = spawn(workerBinary(), args, {
        cwd: options.worktree?.path ?? options.cwd,
        env: {
          ...cleanGitEnv(),
          PI_WORKER: "1",
          PI_WORKER_READONLY: options.readOnly ? "1" : "0",
          [WORKER_APPROVAL_FD_ENV_VAR]: "3",
          // Stable messenger identity: the worker is addressable in the mesh
          // by its workers-registry name instead of a generated themed name.
          PI_MESSENGER_NAME: options.name,
          // Shared registry and inbox; the child still uses its worktree cwd
          // for file tools and reservation path normalization.
          PI_MESSENGER_PROJECT_ROOT: options.cwd,
          // Blocker channel: the worker-side report_blocker tool appends
          // workers_blocker markers to this spool; the poller below ingests
          // them and wakes this session once, ids and status words only.
          [WORKER_STREAM_ENV_VAR]: spoolFile,
        },
        detached: true,
        // The child holds its own dups of these descriptors; the parent closes
        // its copies right after spawn.
        stdio: ["ignore", spoolHandle.fd, stderrHandle.fd, "pipe"],
      });
      // Track the child before any setup step below: one of them can throw
      // with a live, detached child, and the catch must still reach it.
      childRef.value = child;
      const approvalStream = child.stdio[3];
      if (approvalStream instanceof Duplex) {
        approvalChannel = attachParentApprovalChannel(
          approvalStream,
          (request, signal) =>
            events.requestApproval?.(
              { id: record.id, name: record.name, cwd: record.cwd },
              request,
              signal,
            ) ?? Promise.resolve({ error: "Parent approval handler unavailable" }),
        );
      }
      // Exit wiring BEFORE any await: the child may outpace handle cleanup.
      wireChildEvents(child);
      return child;
    } finally {
      await spoolHandle.close().catch(() => {});
      await stderrHandle?.close().catch(() => {});
    }
  })().catch(async (error: Error) => {
    // Spawn-time failures (unreadable paths, ENOSPC on the spool) must not
    // reject into the completion chain: finalize as failed instead.
    spawnError = error;
    // A setup step after spawn (approval channel, exit wiring) can throw with
    // a live, detached child. The failed record holds no slot, so nothing
    // else could ever find or cancel that child: kill it here and keep its
    // pid, which names the process the record stopped.
    approvalChannel?.close();
    const child = childRef.value;
    if (child?.pid !== undefined) {
      record.pid = child.pid;
      // Stamp the start time while the pid still names the child: a failed
      // record with pid-only identity would read a recycled pid as alive. An
      // unreadable stamp is no obstacle here, because this path also stops
      // the process before the record is persisted.
      const stamp = await processStartTime(child.pid);
      if (stamp !== undefined) record.processStartedAt = stamp;
      await killPidTree(child.pid);
    }
    return undefined as unknown as ChildProcess;
  });

  if (childRef.value?.pid !== undefined) record.pid = childRef.value.pid;

  // Live activity: tail the spool the child is writing. Poll (not watch) is
  // deliberate — watch events are unreliable across platforms and the read
  // is idempotent from a byte offset.
  let ingestOffset = 0;
  let ingestBuffer = "";
  let lastActivityToolCount = 0;
  let lastActivityModel = record.physicalModel;
  let lastActivityThinking = record.physicalThinkingLevel;
  // A blocker wakes the parent exactly once, however many reports arrive.
  let blockerWakeSent = false;
  // A failed poll retries the same bytes every interval; log the first
  // failure only, or a persistent failure floods the log.
  let pollFailureLogged = false;
  const ingestTimer = setInterval(() => {
    void ingestNewSpoolBytes(spoolFile)
      .then((ingested) => {
        if (ingested === undefined) return;
        const [newBytes, nextOffset, skipped] = ingested;
        ingestOffset = nextOffset;
        if (skipped) ingestBuffer = "";
        const lines = `${ingestBuffer}${newBytes}`.split("\n");
        ingestBuffer = (lines.pop() ?? "").slice(-STREAM_TAIL_BYTES);
        if (skipped) lines.shift();
        for (const line of lines) {
          if (!line.trim()) continue;
          if (ingestStreamEvent(line, record) === "blocker" && !blockerWakeSent) {
            blockerWakeSent = true;
            events.wake(
              `[worker ${record.name} (${record.id}) reported a blocker]. Use the workers tool (action=status, id=${record.id}) for details. If environmental, fix ${projectStateRelative("provision-worktree")} or ${projectStateRelative("sandbox.json")} in the parent checkout and re-delegate.`,
            );
          }
        }
        // The widget refreshes on activity or physical target changes (throttled by the root).
        const toolCount = record.activity?.toolCount ?? 0;
        if (
          toolCount !== lastActivityToolCount ||
          record.physicalModel !== lastActivityModel ||
          record.physicalThinkingLevel !== lastActivityThinking
        ) {
          lastActivityToolCount = toolCount;
          lastActivityModel = record.physicalModel;
          lastActivityThinking = record.physicalThinkingLevel;
          events.onActivity();
        }
        // One bad poll iteration must never reject unhandled: Node exits the
        // process on an unhandled rejection, which would end the parent
        // session instead of skipping the line.
      })
      .catch((error: Error) => {
        if (pollFailureLogged) return;
        pollFailureLogged = true;
        console.error(
          `[workers] spool ingest failed for ${record.name} (${record.id}): ${error.message}`,
        );
      });
  }, INGEST_POLL_MS);
  ingestTimer.unref?.();

  async function ingestNewSpoolBytes(path: string): Promise<[string, number, boolean] | undefined> {
    let handle: import("node:fs/promises").FileHandle;
    try {
      handle = await open(path, "r");
    } catch {
      return undefined;
    }
    try {
      const { size } = await handle.stat();
      if (size <= ingestOffset) return undefined;
      const start = Math.max(ingestOffset, size - STREAM_TAIL_BYTES);
      const buffer = Buffer.alloc(size - start);
      await handle.read(buffer, 0, buffer.length, start);
      return [buffer.toString("utf8"), size, start > ingestOffset];
    } finally {
      await handle.close().catch(() => {});
    }
  }

  let cancelRequested = false;
  let timedOut = false;
  let finishPromise: Promise<WorkerRecord> | undefined;

  /** Single-flight completion: the first terminal status wins. An undefined
   *  override lets finalizeWorker infer completed vs failed from the spool
   *  (no report → failed with the stderr tail as detail). */
  const finish = (
    statusOverride?: WorkerRecord["status"],
    errorOverride?: string,
  ): Promise<WorkerRecord> => {
    if (!finishPromise) {
      finishPromise = (async () => {
        clearInterval(ingestTimer);
        // Drain any spool bytes the poller has not ingested yet so the
        // activity snapshot in the terminal save is current.
        const ingested = await ingestNewSpoolBytes(spoolFile);
        if (ingested !== undefined) {
          const [bytes, , skipped] = ingested;
          const lines = `${skipped ? "" : ingestBuffer}${bytes}`.split("\n");
          if (skipped) lines.shift();
          for (const line of lines) {
            if (line.trim()) ingestStreamEvent(line, record);
          }
          ingestBuffer = "";
        }
        const child = await started;
        if (spawnError !== undefined || child === undefined) {
          record.status = "failed";
          record.endedAt = Date.now();
          record.error = spawnError?.message ?? "worker failed to spawn";
          // A pid on the record means the child existed: the catch above
          // closed it out, so the failure happened during setup, not at spawn.
          const outcome =
            record.pid !== undefined ? "failed during setup after spawn" : "failed to spawn";
          await options.onRecord(record);
          events.notify(
            "error",
            `worker ${record.name} (${record.id}) ${outcome}: ${record.error}`,
          );
          return record;
        }
        return finalizeWorker({
          cwd: options.cwd,
          record,
          ...(statusOverride !== undefined ? { statusOverride } : {}),
          ...(errorOverride !== undefined ? { errorOverride } : {}),
          ...(options.worktree !== undefined ? { worktree: options.worktree } : {}),
          exitCode: child.exitCode,
          events,
          onRecord: options.onRecord,
        });
      })();
    }
    return finishPromise;
  };

  // The child's exit triggers finalization; its output is already on disk.
  // resolveDone is declared before the spawn so the wiring below can be
  // attached synchronously: a fast child can exit before the spawn IIFE's
  // handle-cleanup awaits resolve, and a listener attached only in .then
  // would miss 'close' entirely (done would never settle). The Promise
  // executor runs synchronously, so resolveDone is assigned before any
  // caller can observe `done`.
  let resolveDone: ((record: WorkerRecord) => void) | undefined;
  const done = new Promise<WorkerRecord>((resolve) => {
    resolveDone = resolve;
  });
  function settle(record: WorkerRecord): void {
    resolveDone?.(record);
  }

  /** Finalize from an event handler: settle `done` even when finalization
   *  itself fails (spool scan, end-marker write). An unhandled rejection
   *  here would exit the parent session, and an unsettled `done` would
   *  hang the caller's tool call. */
  const finishAndSettle = (
    statusOverride?: WorkerRecord["status"],
    errorOverride?: string,
  ): void => {
    finish(statusOverride, errorOverride)
      .then(settle)
      .catch((error: Error) => {
        console.error(
          `[workers] finalize failed for ${record.name} (${record.id}): ${error.message}`,
        );
        settle(record);
      });
  };

  /** Attach exit/timeout wiring to the child. Synchronous, called directly
   *  after spawn returns — never after an await. */
  function wireChildEvents(child: ChildProcess): void {
    const timeoutSeconds = Math.round(options.timeoutMs / 1000);
    const timer = setTimeout(() => {
      timedOut = true;
      approvalChannel?.close();
      // A spawn failure leaves child.pid undefined; killing is impossible
      // and killPidTree refuses non-positive pids anyway.
      if (child.pid !== undefined) void killPidTree(child.pid);
    }, options.timeoutMs);
    timer.unref?.();
    child.once("exit", () => approvalChannel?.close());
    child.on("close", () => {
      approvalChannel?.close();
      clearTimeout(timer);
      const timedOutError = `worker exceeded ${timeoutSeconds}s timeout`;
      finishAndSettle(
        cancelRequested ? "cancelled" : timedOut ? "timeout" : undefined,
        timedOut && !cancelRequested ? timedOutError : undefined,
      );
    });
    child.on("error", (err) => {
      approvalChannel?.close();
      clearTimeout(timer);
      // The error override reaches finalizeWorker before persistence and
      // notification, so the saved record, the notify, and the caller all
      // carry the same cause.
      finishAndSettle("failed", err.message);
    });
  }

  const cancel = async (): Promise<void> => {
    if (record.status !== "running") {
      // Terminal status precedes persistence; callers must not remove artifacts during the write.
      await finishPromise;
      return;
    }
    cancelRequested = true;
    approvalChannel?.close();
    const child = await started;
    // A failed spawn resolves `started` to undefined: nothing to signal, and
    // finish settles the failed record once below.
    if (child !== undefined && child.pid !== undefined) await killPidTree(child.pid);
    await finish("cancelled");
  };

  // The pid must be on the record before the caller's initial persist:
  // adoption, orphan detection, and pid-based kill all key off it.
  const child = await started;
  if (spawnError instanceof SetupHookCancelled) {
    clearInterval(ingestTimer);
    throw spawnError;
  }
  if (child === undefined) finishAndSettle("failed", spawnError?.message);
  if (child !== undefined && child.pid !== undefined) {
    record.pid = child.pid;
    // The child's start time completes its durable identity (pid + stamp):
    // an adopter that treats an alive pid with a different stamp as dead can
    // never signal the pid's later, unrelated owner.
    const stamp = await processStartTime(child.pid);
    if (stamp !== undefined) {
      record.processStartedAt = stamp;
    } else {
      // The record keeps pid-only identity (the deliberate legacy
      // behavior); say so, because the gap is otherwise invisible.
      console.error(
        `[workers] worker ${record.id} (pid ${child.pid}) is live, but its start time is unreadable; its record keeps pid-only identity`,
      );
    }
  }
  return {
    record,
    child,
    done,
    cancel,
  };
}

/** Worker binary override (tests point this at a fixture script). */
function workerBinary(): string {
  return process.env.PI_WORKER_COMMAND?.trim() || "pi";
}
