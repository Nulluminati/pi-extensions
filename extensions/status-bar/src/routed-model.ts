import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { formatPhysicalModelLabel } from "../../../lib/physical-model.ts";
import { ICON_ROUTED } from "./constants.ts";

const VIRTUAL_MODEL_API = "pi-virtual";

/** Label for one successful routed assistant response, or undefined for other messages. */
function routedLabelForMessage(message: AgentMessage | undefined): string | undefined {
  if (message?.role !== "assistant") return undefined;
  if (message.stopReason === "error" || message.stopReason === "aborted") return undefined;
  if (message.api === VIRTUAL_MODEL_API) return undefined;
  if (!message.provider || !message.model) return undefined;
  const label = formatPhysicalModelLabel(`${message.provider}/${message.model}`);
  if (!label) return undefined;
  return `${ICON_ROUTED} ${label}`;
}

/**
 * The routed physical model label for a virtual main model, or undefined when
 * the model is not virtual or no successful physical response landed since the
 * latest model switch.
 *
 * Checks `pendingMessage` first because Pi emits message_end before it persists
 * the assistant message to the branch. Then walks the branch backward and stops
 * at the first model_change entry. Pi's own routedModel does not stop there, so
 * its footer can show the old physical responder after a switch to a virtual
 * model. Failed or aborted responses and messages left on the virtual api are
 * skipped.
 */
export function routedModelLabel(
  model: Pick<Model<Api>, "api"> | undefined,
  branch: readonly SessionEntry[],
  pendingMessage?: AgentMessage,
): string | undefined {
  if (!model || model.api !== VIRTUAL_MODEL_API) return undefined;
  const pendingLabel = routedLabelForMessage(pendingMessage);
  if (pendingLabel) return pendingLabel;
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (!entry) continue;
    if (entry.type === "model_change") return undefined;
    if (entry.type !== "message") continue;
    const label = routedLabelForMessage(entry.message);
    if (label) return label;
  }
  return undefined;
}
