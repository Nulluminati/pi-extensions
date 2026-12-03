/** Token and cost roll-up from the usage fields on a worker's assistant messages. */

import type { WorkerRecord, WorkerUsage } from "./types.ts";

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** One finite number, or 0: a spool line is untrusted input. */
function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Add one raw pi event's assistant-message usage to the target's running
 * totals, creating them on the first counted message. Anything else — a
 * non-assistant message, an event without usage, a malformed line — leaves
 * the totals untouched, so the same call serves both the parent's live
 * ingest and a finalization scan over the whole spool.
 */
export function accumulateWorkerUsage(event: unknown, target: Pick<WorkerRecord, "usage">): void {
  if (!object(event) || event.type !== "message_end") return;
  const message = event.message;
  if (!object(message) || message.role !== "assistant" || !object(message.usage)) return;
  const usage = message.usage;
  const cost = object(usage.cost) ? usage.cost : undefined;
  const totals: WorkerUsage = target.usage ?? {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
  };
  totals.inputTokens += num(usage.input);
  totals.outputTokens += num(usage.output);
  totals.cacheReadTokens += num(usage.cacheRead);
  totals.cacheWriteTokens += num(usage.cacheWrite);
  totals.costUsd += num(cost?.total);
  target.usage = totals;
}
