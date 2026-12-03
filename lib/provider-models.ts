/**
 * Formatting for a provider extension's static model catalog, as shown by the
 * `/provider:models` commands.
 */

import type { ProviderChatModelConfig, ProviderClassifierModelConfig } from "./pi-types.ts";

/**
 * Whether a catalog entry is a decision (classifier) model. Decision models
 * answer typed questions instead of chat, so they carry different capability
 * labels.
 */
function isClassifierModel(
  model: ProviderChatModelConfig | ProviderClassifierModelConfig,
): model is ProviderClassifierModelConfig {
  return model.type === "classifier";
}

export function formatProviderModelList(
  models: Array<ProviderChatModelConfig | ProviderClassifierModelConfig>,
): string {
  if (models.length === 0) return "No models available.";
  return models
    .map((m) => {
      const caps: string[] = [];
      if (m.input.includes("image")) caps.push("vision");
      if (isClassifierModel(m)) {
        caps.push("decision");
      } else {
        if (m.reasoning) caps.push("reasoning");
        caps.push("tools");
      }
      const capStr = ` (${caps.join(", ")})`;
      const price = ` · in $${m.cost.input.toFixed(2)}/out $${m.cost.output.toFixed(2)}`;
      return `  • ${m.id}${capStr}${price}`;
    })
    .join("\n");
}
