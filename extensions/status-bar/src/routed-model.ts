import type { Api, Model } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { formatPhysicalModelLabel } from "../../../lib/physical-model.ts";
import { ICON_ROUTED } from "./constants.ts";

const VIRTUAL_MODEL_API = "pi-virtual";

/**
 * The routed physical model label for a virtual main model, or undefined when
 * the model is not virtual or no successful physical response landed since the
 * latest model switch.
 *
 * Walks the branch backward and stops at the first model_change entry. Pi's own
 * routedModel does not stop there, so its footer can show the old physical
 * responder after a switch to a virtual model. Failed or aborted responses and
 * messages left on the virtual api are skipped.
 */
export function routedModelLabel(
  model: Pick<Model<Api>, "api"> | undefined,
  branch: readonly SessionEntry[],
): string | undefined {
  if (!model || model.api !== VIRTUAL_MODEL_API) return undefined;
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (!entry) continue;
    if (entry.type === "model_change") return undefined;
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role !== "assistant") continue;
    if (message.stopReason === "error" || message.stopReason === "aborted") continue;
    if (message.api === VIRTUAL_MODEL_API) continue;
    const label = formatPhysicalModelLabel(`${message.provider}/${message.model}`);
    if (!label) continue;
    return `${ICON_ROUTED} ${label}`;
  }
  return undefined;
}
