/** Token and cost roll-up from the usage fields on a worker's assistant messages. */

import type { ModelUsageRecord } from "../../../lib/usage-record.ts";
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

/**
 * The parent session's usage record for a worker's totals. A worker runs in
 * its own session, so the parent's messages never carry its spend. The
 * physical model names the record when the stream reported one; a worker that
 * changed models mid-run is attributed to the last one. Per-component costs
 * are not kept on the roll-up, so only the total cost is set.
 */
export function workerUsageRecord(record: WorkerRecord): ModelUsageRecord | undefined {
  const usage = record.usage;
  if (usage === undefined) return undefined;
  const spec = record.physicalModel ?? record.model;
  const slash = spec.indexOf("/");
  return {
    kind: "subagent",
    provider: slash === -1 ? "" : spec.slice(0, slash),
    model: slash === -1 ? spec : spec.slice(slash + 1),
    note: `worker ${record.id} (${record.name})`,
    usage: {
      input: usage.inputTokens,
      output: usage.outputTokens,
      cacheRead: usage.cacheReadTokens,
      cacheWrite: usage.cacheWriteTokens,
      totalTokens:
        usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: usage.costUsd },
    },
  };
}
