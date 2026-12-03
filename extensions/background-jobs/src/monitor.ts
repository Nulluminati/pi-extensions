/**
 * Monitor engine: polls a command on an interval until a condition holds
 * (or a deadline / broken-poll threshold fires), then wakes the agent.
 * Polls are scheduled recursively AFTER each poll completes, with an
 * in-flight guard, so they never overlap regardless of how long exec takes.
 * The deadline is enforced by a single timer armed at start, so the timeout
 * fires on time even when a poll is in flight or the next tick would land
 * past it; each next poll is clamped to the remaining time.
 */

import { appendBuffer, slugify } from "./format.ts";
import { createJob, finalizeJob, type JobRegistry } from "./registry.ts";
import type { Job, JobEvents, SatisfyOn } from "./types.ts";

export const DEFAULT_MONITOR_INTERVAL_S = 10;
export const DEFAULT_MONITOR_TIMEOUT_S = 600;
export const MIN_MONITOR_INTERVAL_S = 1; // floor; sub-second polls flood commands
export const MONITOR_POLL_FAIL_THRESHOLD = 3; // consecutive broken polls -> abort
// Node clamps setTimeout delays above 2147483647 ms (about 24.8 days) to
// 1ms, which would fire the deadline instantly after start.
export const MAX_MONITOR_TIMEOUT_S = 2147483;

/** Land each next poll this far inside the deadline so its expiry never ties the deadline timer's. */
const SCHED_MARGIN_MS = 1;

export interface StartMonitorOptions {
  registry: JobRegistry;
  command: string;
  cwd: string;
  satisfyOn: SatisfyOn;
  pattern?: RegExp | undefined;
  patternSource?: string | undefined;
  intervalSeconds?: number | undefined;
  timeoutSeconds?: number | undefined;
  label?: string | undefined;
  exec: (
    command: string,
    args: string[],
    options: { timeout?: number; cwd?: string; signal?: AbortSignal },
  ) => Promise<{
    stdout?: string;
    stderr?: string;
    code?: number | null;
  }>;
  events: JobEvents;
}

interface ExecResult {
  stdout?: string;
  stderr?: string;
  code?: number | null;
}

export function startMonitor(options: StartMonitorOptions): Job {
  const { registry, command, satisfyOn, events } = options;
  const label = options.label ?? slugify(command);
  const rawInterval = options.intervalSeconds ?? DEFAULT_MONITOR_INTERVAL_S;
  const intervalSeconds =
    Number.isFinite(rawInterval) && rawInterval >= MIN_MONITOR_INTERVAL_S
      ? rawInterval
      : DEFAULT_MONITOR_INTERVAL_S;
  const rawTimeout = options.timeoutSeconds ?? DEFAULT_MONITOR_TIMEOUT_S;
  const timeoutSeconds =
    Number.isFinite(rawTimeout) && rawTimeout > 0 && rawTimeout <= MAX_MONITOR_TIMEOUT_S
      ? rawTimeout
      : DEFAULT_MONITOR_TIMEOUT_S;

  const job = createJob(registry, {
    kind: "monitor",
    label,
    command,
    intervalSeconds,
    timeoutSeconds,
    deadline: Date.now() + timeoutSeconds * 1000,
    abortController: new AbortController(),
    satisfyOn,
    ...(options.pattern ? { pattern: options.pattern } : {}),
    ...(options.patternSource ? { patternSourceString: options.patternSource } : {}),
  });

  const evaluate = (out: string, code: number | null | undefined): boolean => {
    switch (satisfyOn) {
      case "exit_zero":
        return code === 0;
      case "exit_nonzero":
        return code !== 0 && code != null;
      case "stdout_matches":
        return options.pattern ? options.pattern.test(out) : false;
      case "stdout_not_matches":
        return options.pattern ? !options.pattern.test(out) : false;
      default:
        return false;
    }
  };

  const clearTimers = (): void => {
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = undefined;
    }
    if (job.deadlineTimer) {
      clearTimeout(job.deadlineTimer);
      job.deadlineTimer = undefined;
    }
  };

  const finalizeTimeout = (): void => {
    clearTimers();
    // Kill any in-flight poll; its output is still appended to the buffer
    // when it unwinds.
    job.abortController?.abort();
    job.status = "timeout";
    events.notify("warning", `monitor #${job.id} "${label}" timed out after ${timeoutSeconds}s`);
    // A poll still running at the deadline is dropped un-evaluated: do not
    // claim the condition failed, and point at the buffer where its output
    // will land.
    events.wake(
      job.polling
        ? `[monitor #${job.id} "${label}" timed out after ${timeoutSeconds}s; a poll was still running at the deadline and its output is kept in the job buffer. Read it with the jobs tool (action=tail, jobId=${job.id}).`
        : `[monitor #${job.id} "${label}" timed out after ${timeoutSeconds}s without satisfying ${satisfyOn}. Read the last poll with the jobs tool (action=tail, jobId=${job.id}).`,
    );
    finalizeJob(registry, job);
    events.onChange();
  };

  // One-shot timeout authority: armed at start so the deadline fires on time
  // even when a poll is in flight or overdue. An in-flight poll finishes
  // later; the status guard in tick drops its result.
  job.deadlineTimer = setTimeout(
    () => {
      clearTimers();
      if (job.status !== "running") return; // satisfied/aborted/cancelled earlier
      finalizeTimeout();
    },
    Math.max(0, (job.deadline ?? 0) - Date.now()),
  );

  const tick = async (): Promise<void> => {
    if (job.status !== "running" || job.polling) return;
    job.polling = true;
    let result: ExecResult;
    try {
      // Route through /bin/sh -c explicitly: exec uses spawn with shell:false,
      // so anything with shell syntax (pipelines, redirects, &&) would fail.
      result = (await options.exec("/bin/sh", ["-c", command], {
        timeout: Math.max(5, intervalSeconds) * 1000,
        cwd: options.cwd,
        ...(job.abortController ? { signal: job.abortController.signal } : {}),
      })) as ExecResult;
    } catch (err) {
      result = { stderr: (err as Error).message, code: null };
    }
    job.polling = false;
    // Keep the result even when the job went terminal mid-poll: the buffer
    // must show what the last poll produced and the exit code stays honest.
    const out = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    appendBuffer(job, out);
    job.exitCode = result.code ?? undefined;
    if (job.status !== "running") return; // cancelled/timed out mid-poll; result kept above

    // A structurally-broken poll can never satisfy — abort with a diagnostic
    // instead of running to the deadline. Broken means the shell itself could
    // not run the command, which the shell reports as exit code 127 plus a
    // not-found marker in stderr ("command not found" on bash; dash prints
    // "not found"). Exit 127 alone is not enough: bash also exits 127 with
    // "No such file or directory" when the command is a path that does not
    // exist yet, and that is a normal pending poll (waiting on a file that
    // appears later) which must keep polling until the deadline.
    const commandMissing =
      result.code === 127 && /(?:command )?not found/i.test(result.stderr ?? "");
    job.pollFailures = commandMissing ? (job.pollFailures ?? 0) + 1 : 0;
    if ((job.pollFailures ?? 0) >= MONITOR_POLL_FAIL_THRESHOLD) {
      clearTimers();
      job.status = "timeout";
      const hint =
        "every poll exited 127 and reported a not-found marker in stderr. The poll command likely references a missing or mistyped binary";
      events.notify("error", `monitor #${job.id} "${label}" aborting: ${hint}.`);
      events.wake(
        `[monitor #${job.id} "${label}" aborted after ${job.pollFailures} consecutive broken polls: ${hint}. Read the last poll with the jobs tool (action=tail, jobId=${job.id}).`,
      );
      finalizeJob(registry, job);
      events.onChange();
      return;
    }

    if (evaluate(result.stdout ?? "", result.code)) {
      clearTimers();
      job.status = "satisfied";
      events.notify("info", `monitor #${job.id} "${label}" satisfied (${satisfyOn})`);
      // Trusted wake: no command output.
      events.wake(
        `[monitor #${job.id} "${label}" satisfied: ${satisfyOn}, exit ${result.code ?? "?"}]. Read the result with the jobs tool (action=tail, jobId=${job.id}).`,
      );
      finalizeJob(registry, job);
      events.onChange();
      return;
    }

    // Post-poll race guard: the deadline timer finalizes first in practice;
    // this covers the sub-millisecond window where this continuation ran
    // before the timer callback. Keep it so that race never starts a poll.
    if (Date.now() >= (job.deadline ?? 0)) {
      finalizeTimeout();
      return;
    }

    // Schedule the NEXT poll only after this one finished -> no overlap.
    // Clamp to the remaining time so no poll lands past the deadline, and
    // land SCHED_MARGIN_MS inside it so this timer's expiry never ties the
    // deadline timer's (Node breaks equal-expiry ties by insertion order;
    // do not depend on it).
    const remaining = (job.deadline ?? 0) - Date.now();
    if (remaining <= SCHED_MARGIN_MS) return; // the deadline timer fires the monitor out
    job.timer = setTimeout(
      () => void tick(),
      Math.min(intervalSeconds * 1000, remaining - SCHED_MARGIN_MS),
    );
  };

  // First tick immediately so short conditions resolve fast.
  void tick();

  events.onChange();
  return job;
}
