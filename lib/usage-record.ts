/**
 * Record model usage that the session's own messages do not carry: a direct
 * small-model call, a classifier request, or a subagent run. Pi counts these
 * `type: "usage"` entries in the footer cost, session stats, and `/session`.
 *
 * Do not use it for usage a tool already returns on its `AgentToolResult`:
 * pi stores that on the toolResult message and counts it there.
 */

import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export interface ModelUsageRecord {
  /** Names the source, e.g. "session_name" or "subagent". */
  kind: string;
  provider: string;
  model: string;
  /** The provider-reported usage; undefined when the provider sent none. */
  usage: Usage | undefined;
  /** Optionally qualifies the source, e.g. a worker id. */
  note?: string;
}

function isEmpty(usage: Usage): boolean {
  return (
    usage.input + usage.output + usage.cacheRead + usage.cacheWrite === 0 &&
    (usage.cost?.total ?? 0) === 0
  );
}

/**
 * Append one usage entry. Missing or empty usage appends nothing. Recording is
 * best effort: a model call can finish after its session was replaced, and the
 * stale extension API then throws. That usage is lost, and the caller goes on.
 */
export function recordModelUsage(
  pi: Pick<ExtensionAPI, "appendUsage">,
  record: ModelUsageRecord,
): void {
  const { kind, provider, model, usage, note } = record;
  if (usage === undefined || isEmpty(usage)) return;
  try {
    pi.appendUsage({ kind, provider, model, usage, ...(note !== undefined ? { note } : {}) });
  } catch {
    // The session that made the call is gone; there is no entry to add to.
  }
}
