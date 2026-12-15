import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { validatePhysicalModelSpec } from "../../../lib/physical-model.ts";
import type { WorkerRecord } from "./types.ts";

export type WorkerPhysicalModel = Pick<WorkerRecord, "physicalModel" | "physicalThinkingLevel">;
const LEVELS = new Set<ThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Display metadata never grants authority or changes the configured worker model. */
export function updateWorkerPhysicalModel(event: unknown, target: WorkerPhysicalModel): void {
  if (!object(event)) return;
  let modelSpec: string | undefined;
  let thinking: unknown;
  if (
    event.type === "entry_appended" &&
    object(event.entry) &&
    event.entry.type === "custom" &&
    event.entry.customType === "virtual-models-route" &&
    object(event.entry.data)
  ) {
    const data = event.entry.data;
    if (data.role !== "worker" || data.status !== "routed") return;
    modelSpec = validatePhysicalModelSpec(data.dispatched);
    thinking = data.effectiveThinking;
  } else if (
    typeof event.type === "string" &&
    ["message_start", "message_update", "message_end"].includes(event.type) &&
    object(event.message)
  ) {
    const message = event.message;
    if (
      message.role !== "assistant" ||
      typeof message.api !== "string" ||
      message.api === "pi-virtual" ||
      typeof message.provider !== "string" ||
      typeof message.model !== "string"
    )
      return;
    modelSpec = validatePhysicalModelSpec(`${message.provider}/${message.model}`);
    thinking = message.thinkingLevel;
  }
  if (!modelSpec) return;
  if (target.physicalModel !== modelSpec) delete target.physicalThinkingLevel;
  target.physicalModel = modelSpec;
  if (typeof thinking === "string" && LEVELS.has(thinking as ThinkingLevel))
    target.physicalThinkingLevel = thinking as ThinkingLevel;
}

export { formatPhysicalModelLabel as physicalWorkerLabel } from "../../../lib/physical-model.ts";
