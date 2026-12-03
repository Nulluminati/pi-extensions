import { describe, expect, it } from "vitest";
import type { ProviderChatModelConfig, ProviderClassifierModelConfig } from "../../lib/pi-types.ts";
import { formatProviderModelList } from "../../lib/provider-models.ts";

function makeModel(overrides: Partial<ProviderChatModelConfig> = {}): ProviderChatModelConfig {
  return {
    id: "test-model",
    name: "Test Model",
    reasoning: false,
    input: ["text"],
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4096,
    ...overrides,
  };
}

function makeClassifier(
  overrides: Partial<ProviderClassifierModelConfig> = {},
): ProviderClassifierModelConfig {
  return {
    type: "classifier",
    id: "test-decision",
    name: "Test Decision",
    api: "typesafe-system-one",
    input: ["text"],
    cost: { input: 0.18, output: 0, cacheRead: 0.018, cacheWrite: 0 },
    contextWindow: 32_753,
    ...overrides,
  };
}

describe("formatProviderModelList", () => {
  it("returns a placeholder for an empty list", () => {
    expect(formatProviderModelList([])).toBe("No models available.");
  });

  it("formats one bullet line per model with caps and pricing", () => {
    const text = formatProviderModelList([makeModel()]);

    expect(text).toBe("  • test-model (tools) · in $1.00/out $2.00");
  });

  it("lists vision and reasoning caps before tools", () => {
    const text = formatProviderModelList([
      makeModel({ id: "big-model", reasoning: true, input: ["text", "image"] }),
    ]);

    expect(text).toBe("  • big-model (vision, reasoning, tools) · in $1.00/out $2.00");
  });

  it("renders fractional prices with two decimals", () => {
    const text = formatProviderModelList([
      makeModel({ cost: { input: 0.1, output: 1.256, cacheRead: 0, cacheWrite: 0 } }),
    ]);

    expect(text).toContain("in $0.10/out $1.26");
  });

  it("joins multiple models with newlines in list order", () => {
    const text = formatProviderModelList([
      makeModel({ id: "a-first" }),
      makeModel({ id: "b-second" }),
    ]);
    const lines = text.split("\n");

    expect(lines).toEqual([
      "  • a-first (tools) · in $1.00/out $2.00",
      "  • b-second (tools) · in $1.00/out $2.00",
    ]);
  });

  it("labels decision models with the decision capability instead of reasoning and tools", () => {
    const text = formatProviderModelList([makeClassifier()]);

    expect(text).toBe("  • test-decision (decision) · in $0.18/out $0.00");
    expect(text).not.toContain("tools");
  });

  it("keeps the vision label on decision models that take images", () => {
    const text = formatProviderModelList([makeClassifier({ input: ["text", "image"] })]);

    expect(text).toBe("  • test-decision (vision, decision) · in $0.18/out $0.00");
  });

  it("lists chat and decision models in one catalog in the order given", () => {
    const text = formatProviderModelList([
      makeModel({ id: "chat" }),
      makeClassifier({ id: "decision" }),
    ]);
    const lines = text.split("\n");

    expect(lines).toEqual([
      "  • chat (tools) · in $1.00/out $2.00",
      "  • decision (decision) · in $0.18/out $0.00",
    ]);
  });
});
