import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import {
  MISSING_MODELS_MESSAGE,
  RETIRED_MODELS_MESSAGE,
} from "../../extensions/synthetic/src/catalog.ts";
import { FETCH_TIMEOUT_MS } from "../../extensions/synthetic/src/constants.ts";
import { STATIC_MODELS } from "../../extensions/synthetic/src/models.ts";
import type { SyntheticModelsResponse } from "../../extensions/synthetic/src/types.ts";
import syntheticExtension from "../../extensions/synthetic/synthetic.ts";
import { createMockCommandContext } from "../mocks/context-mocks.ts";
import { createMockPi } from "../mocks/pi-mocks.ts";
import { getCommandHandler, getEventHandler } from "../mocks/test-helpers.ts";

function mockModelsResponse(models: unknown[]): Response {
  return { ok: true, json: () => Promise.resolve({ data: models }) } as Response;
}

/**
 * session_start returns before its catalog check finishes. Wait one macrotask so
 * the background check settles against the resolved fetch mocks.
 */
function settleStartupChecks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// Ids present in the live catalog snapshot (checked 2026-11). Startup check
// tests use these.
const EXPECTED_MODEL_IDS = [
  "syn:large:text",
  "syn:small:text",
  "syn:large:vision",
  "syn:small:vision",
  "infinite:small:vision",
  "hf:openai/gpt-oss-120b",
  "hf:zai-org/GLM-5.3",
  "hf:zai-org/GLM-5.3-Flash",
  "hf:zai-org/GLM-4.7-Flash",
  "hf:moonshotai/Kimi-K3.1-Pro",
  "hf:Qwen/Qwen3.8-27B",
  "hf:deepseek-ai/DeepSeek-V4.1-Flash-1017",
  "hf:deepseek-ai/DeepSeek-V4.1-Flash-1214",
  "hf:thinkingmachines/Inkling-2-Mini",
  "hf:Amazon-FMR/Ergo",
];

// Ids Synthetic removed from /v1/models (checked 2026-11; same retirement
// evidence as Kimi-K2.7-Code and MiniMax-M3 before them). The static list must
// never register these again while the catalog omits them.
const RETIRED_MODEL_IDS = [
  "hf:zai-org/GLM-5.2",
  "hf:moonshotai/Kimi-K3",
  "hf:Qwen/Qwen3.6-27B",
  "hf:nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-NVFP4",
  "hf:deepseek-ai/DeepSeek-V4.1-Flash",
];

// Reasoning models whose thinking cannot be disabled (probed; see
// ALWAYS_ON_THINKING_MAP in the extension source). off maps to null so pi
// hides the off level instead of sending a value the model ignores.
// syn:small:vision aliases Inkling-2-Mini, so it shares that map.
const ALWAYS_ON_IDS = [
  "hf:openai/gpt-oss-120b",
  "hf:zai-org/GLM-5.3",
  "hf:moonshotai/Kimi-K3.1-Pro",
  "hf:thinkingmachines/Inkling-2-Mini",
  "syn:small:vision",
  "hf:Amazon-FMR/Ergo",
];

describe("synthetic-extension", () => {
  describe("file structure", () => {
    it("keeps one discoverable entrypoint and implementation modules under src", async () => {
      const extensionDir = resolve(import.meta.dirname, "../../extensions/synthetic");
      const rootEntries = await readdir(extensionDir, { withFileTypes: true });
      const rootTypeScriptFiles = rootEntries
        .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
        .map((entry) => entry.name);
      const sourceFiles = await readdir(resolve(extensionDir, "src"));

      expect(rootTypeScriptFiles).toEqual(["synthetic.ts"]);
      expect(sourceFiles.filter((file) => file.endsWith(".ts"))).toHaveLength(6);
    });
  });

  let debugSpy: MockInstance<typeof console.debug>;
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.unstubAllEnvs();
    mockFetch = vi.fn();
    (globalThis as unknown as { fetch: ReturnType<typeof vi.fn> }).fetch = mockFetch;
    vi.stubEnv("SYNTHETIC_API_KEY", "syn_test_key_123");
    // Default: live catalog in sync with the static list (no warning).
    mockFetch.mockResolvedValue(mockModelsResponse(STATIC_MODELS));
    // Capture debug diagnostics so failure-path output stays out of the test log.
    debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});
  });

  afterEach(() => {
    debugSpy.mockRestore();
  });

  // --- static list ---

  it("exposes a static list covering every known model id", () => {
    const ids = STATIC_MODELS.map((m) => m.id).sort();
    for (const id of EXPECTED_MODEL_IDS) {
      expect(ids, `static list missing ${id}`).toContain(id);
    }
  });

  it("registers no id absent from the live catalog", () => {
    const ids = STATIC_MODELS.map((m) => m.id);
    for (const id of RETIRED_MODEL_IDS) {
      expect(ids, `static list registers retired ${id}`).not.toContain(id);
    }
  });

  it("registers each model id once (no duplicate rows in the registry)", () => {
    const ids = STATIC_MODELS.map((m) => m.id);
    const duplicates = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
    expect(duplicates, `duplicate static model ids: ${duplicates.join(", ")}`).toEqual([]);
  });

  it("registers the verified DeepSeek 1017 snapshot with its own identity and thinking map", () => {
    const snapshot = STATIC_MODELS.find(
      (entry) => entry.id === "hf:deepseek-ai/DeepSeek-V4.1-Flash-1017",
    );
    expect(snapshot).toMatchObject({
      name: "DeepSeek-V4.1-Flash-1017",
      api: "openai-completions",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 0.6, output: 1.2, cacheRead: 0.03, cacheWrite: 0 },
      contextWindow: 524288,
      maxTokens: 65536,
      thinkingLevelMap: {
        off: "none",
        minimal: "minimal",
        low: "low",
        medium: "medium",
        high: "high",
        xhigh: "xhigh",
      },
      compat: { supportsReasoningEffort: true },
    });
  });

  it("registers the provider synchronously with the full static model list", async () => {
    const mockPi = createMockPi();
    await syntheticExtension(mockPi);

    expect(mockPi.registerProvider).toHaveBeenCalledTimes(1);
    const [name, config] = mockPi.registerProvider.mock.calls[0];
    expect(name).toBe("synthetic");
    expect(config.baseUrl).toBe("https://api.synthetic.new/openai/v1");
    expect(config.apiKey).toBe("$SYNTHETIC_API_KEY");
    expect(config.api).toBe("openai-completions");
    const ids = (config.models as Array<{ id: string }>).map((m) => m.id);
    expect(ids).toEqual(expect.arrayContaining(EXPECTED_MODEL_IDS));
  });

  it("registers the static list even with no API key configured", async () => {
    vi.stubEnv("SYNTHETIC_API_KEY", undefined);
    const mockPi = createMockPi();
    await syntheticExtension(mockPi);

    expect(mockPi.registerProvider).toHaveBeenCalledTimes(1);
    const config = mockPi.registerProvider.mock.calls[0][1];
    expect((config.models as unknown[]).length).toBeGreaterThan(0);
  });

  it("registers the static list even when the startup fetch throws", async () => {
    mockFetch.mockRejectedValue(new Error("Network error"));
    const mockPi = createMockPi();
    await syntheticExtension(mockPi);

    const config = mockPi.registerProvider.mock.calls[0][1];
    expect((config.models as unknown[]).length).toBeGreaterThan(0);
  });

  // --- thinking level map (the actual bug fix) ---

  it("marks every reasoning model reasoning:true with a thinkingLevelMap", () => {
    const reasoning = STATIC_MODELS.filter((m) => m.reasoning);
    expect(reasoning.length).toBeGreaterThan(0);
    for (const m of reasoning) {
      expect(m.thinkingLevelMap, `${m.id} reasoning but no thinkingLevelMap`).toBeDefined();
    }
  });

  it("exposes xhigh on every reasoning model (gateway accepts the full enum)", () => {
    for (const m of STATIC_MODELS) {
      if (!m.reasoning) continue;
      const map = m.thinkingLevelMap;
      expect(map?.xhigh, `${m.id} should map xhigh to "xhigh"`).toBe("xhigh");
    }
  });

  it("configures GLM-5.3 from live metadata and probed reasoning behavior", () => {
    const glm = STATIC_MODELS.find((m) => m.id === "hf:zai-org/GLM-5.3");
    expect(glm).toEqual(
      expect.objectContaining({
        name: "GLM-5.3",
        reasoning: true,
        input: ["text"],
        cost: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
        contextWindow: 524288,
        maxTokens: 65536,
        // Probed 2026-10: the catalog flags always_on and the disable check
        // shows thinking even at `none`, so off is hidden (unlike its Flash
        // sibling, whose probe showed `none` disables thinking).
        thinkingLevelMap: expect.objectContaining({ off: null, xhigh: "xhigh" }),
      }),
    );
  });

  it("configures DeepSeek-V4.1-Flash-1017 as a distinct vision snapshot of V4.1-Flash", () => {
    // Probed 2026-10: the dated snapshot accepts every pi level and `none`
    // disables thinking, so it keeps the disableable identity map. It returns
    // the thinking block under `reasoning_content`. The undated
    // DeepSeek-V4.1-Flash is retired from the live catalog (checked 2026-11),
    // so only the snapshot stays registered. Probed 2026-12: the gateway also
    // accepts the `max` effort, so this entry maps it instead of clamping down
    // to xhigh.
    const snapshot = STATIC_MODELS.find((m) => m.id === "hf:deepseek-ai/DeepSeek-V4.1-Flash-1017");
    expect(snapshot).toEqual(
      expect.objectContaining({
        name: "DeepSeek-V4.1-Flash-1017",
        reasoning: true,
        thinkingLevelMap: {
          off: "none",
          minimal: "minimal",
          low: "low",
          medium: "medium",
          high: "high",
          xhigh: "xhigh",
          max: "max",
        },
        input: ["text", "image"],
        cost: { input: 0.6, output: 1.2, cacheRead: 0.03, cacheWrite: 0 },
        contextWindow: 524288,
        maxTokens: 65536,
      }),
    );
    expect(STATIC_MODELS.some((m) => m.id === "hf:deepseek-ai/DeepSeek-V4.1-Flash")).toBe(false);
  });

  it("configures DeepSeek-V4.1-Flash-1214 as the 12/14 vision snapshot of V4.1-Flash", () => {
    // Live catalog (checked 2026-12-14): same pricing, context, image input,
    // and effort enum as 1017. Probed 2026-12-14: every pi level and `max`
    // return HTTP 200 and engage thinking, and `none` disables it. The thinking
    // block arrives under `reasoning`.
    const snapshot = STATIC_MODELS.find((m) => m.id === "hf:deepseek-ai/DeepSeek-V4.1-Flash-1214");
    expect(snapshot).toEqual(
      expect.objectContaining({
        name: "DeepSeek-V4.1-Flash-1214",
        api: "openai-completions",
        reasoning: true,
        thinkingLevelMap: {
          off: "none",
          minimal: "minimal",
          low: "low",
          medium: "medium",
          high: "high",
          xhigh: "xhigh",
          max: "max",
        },
        input: ["text", "image"],
        cost: { input: 0.6, output: 1.2, cacheRead: 0.03, cacheWrite: 0 },
        contextWindow: 524288,
        maxTokens: 65536,
        compat: expect.objectContaining({ supportsReasoningEffort: true }),
      }),
    );
  });

  it("labels the syn:* and infinite:* aliases with their target and ranks them below it", () => {
    // Each alias duplicates a concrete model. The label names the target so
    // /model search finds the alias, and rank 1 keeps the alias below the
    // concrete model on fuzzy matches. An exact alias id still resolves to the
    // alias. infinite:small:vision targets a model that is no longer listed
    // and needs the Big plan, so its label says so.
    const aliasLabels: Record<string, string> = {
      "syn:large:text": "tracks DeepSeek-V4.1-Flash-1017",
      "syn:small:text": "tracks GLM-4.7-Flash",
      "syn:large:vision": "tracks Kimi-K3.1-Pro",
      "syn:small:vision": "tracks Inkling-2-Mini",
      "infinite:small:vision": "tracks DeepSeek-V4.1-Flash · Big plan",
    };
    const names = new Set(STATIC_MODELS.filter((m) => m.id.startsWith("hf:")).map((m) => m.name));

    for (const model of STATIC_MODELS) {
      const label = aliasLabels[model.id];
      if (label === undefined) {
        expect(model.label, `${model.id} label`).toBeUndefined();
        expect(model.rank, `${model.id} rank`).toBeUndefined();
        continue;
      }
      expect(model.label, `${model.id} label`).toBe(label);
      expect(model.rank, `${model.id} rank`).toBe(1);
      if (model.id.startsWith("syn:")) {
        const target = label.replace(/^tracks /, "");
        expect(names.has(target), `${model.id} target ${target} must be registered`).toBe(true);
      }
    }
  });

  it("keeps the syn:* alias rows in sync with the live catalog (checked 2026-12)", () => {
    // The live GET /openai/v1/models payload re-aliased the syn:* ids:
    // syn:large:text points at DeepSeek-V4.1-Flash-1017 (text+image, 524K
    // context, 0.6/1.2 per million with 0.03 cache reads), syn:large:vision
    // points at Kimi-K3.1-Pro (2/10 with 0.2 cache reads), and
    // syn:small:vision points at Inkling-2-Mini (text+image, 1M context,
    // 0.08/0.40 with 0.02 cache reads). Inkling still reasons at `none`, so the
    // alias hides the off level like the concrete model.
    const largeText = STATIC_MODELS.find((m) => m.id === "syn:large:text");
    expect(largeText).toEqual(
      expect.objectContaining({
        input: ["text", "image"],
        cost: { input: 0.6, output: 1.2, cacheRead: 0.03, cacheWrite: 0 },
        contextWindow: 524288,
      }),
    );

    const largeVision = STATIC_MODELS.find((m) => m.id === "syn:large:vision");
    expect(largeVision).toEqual(
      expect.objectContaining({
        input: ["text", "image"],
        cost: { input: 2.0, output: 10.0, cacheRead: 0.2, cacheWrite: 0 },
        contextWindow: 524288,
      }),
    );

    const smallVision = STATIC_MODELS.find((m) => m.id === "syn:small:vision");
    expect(smallVision).toEqual(
      expect.objectContaining({
        input: ["text", "image"],
        cost: { input: 0.08, output: 0.4, cacheRead: 0.02, cacheWrite: 0 },
        contextWindow: 1024000,
        thinkingLevelMap: expect.objectContaining({ off: null }),
      }),
    );
  });

  it("configures Kimi-K3.1-Pro as an always-on vision reasoning model", () => {
    // Probed 2026-10: the gateway accepts every pi level, but `none` still
    // produces reasoning tokens, so thinking cannot be disabled and off is
    // hidden. The thinking block arrives under `reasoning`.
    const pro = STATIC_MODELS.find((m) => m.id === "hf:moonshotai/Kimi-K3.1-Pro");
    expect(pro).toMatchObject({
      name: "Kimi-K3.1-Pro",
      api: "openai-completions",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 2.0, output: 10.0, cacheRead: 0.2, cacheWrite: 0 },
      contextWindow: 524288,
      maxTokens: 65536,
      thinkingLevelMap: {
        off: null,
        minimal: "minimal",
        low: "low",
        medium: "medium",
        high: "high",
        xhigh: "xhigh",
      },
      compat: { supportsReasoningEffort: true },
    });
    expect(STATIC_MODELS.some((m) => m.id === "hf:moonshotai/Kimi-K3")).toBe(false);
  });

  it("configures Amazon Ergo as an always-on text reasoning model", () => {
    // Live catalog (checked 2026-11): 524,288 context, 65,536 output,
    // 1/3 per million with 0.03 cache reads, text-only input. Probed
    // 2026-11: the gateway accepts every pi level plus the catalog's `max`
    // sentinel, but `none` still produces reasoning tokens, so thinking
    // cannot be disabled and off is hidden. The thinking block arrives under
    // `reasoning` and usage reports reasoning_tokens under
    // completion_tokens_details.
    const ergo = STATIC_MODELS.find((m) => m.id === "hf:Amazon-FMR/Ergo");
    expect(ergo).toMatchObject({
      name: "Amazon Ergo",
      api: "openai-completions",
      reasoning: true,
      input: ["text"],
      cost: { input: 1.0, output: 3.0, cacheRead: 0.03, cacheWrite: 0 },
      contextWindow: 524288,
      maxTokens: 65536,
      thinkingLevelMap: {
        off: null,
        minimal: "minimal",
        low: "low",
        medium: "medium",
        high: "high",
        xhigh: "xhigh",
      },
      compat: { supportsReasoningEffort: true },
    });
  });

  it("configures Inkling-2-Mini as an always-on vision reasoning model", () => {
    // Live catalog (checked 2026-12): 1,024,000 context, 65,536 output,
    // 0.08/0.40 per million with 0.02 cache reads. Probed 2026-12: the
    // gateway accepts every pi level, but `none` still produces a reasoning
    // block, so thinking cannot be disabled and off is hidden.
    const inkling = STATIC_MODELS.find((m) => m.id === "hf:thinkingmachines/Inkling-2-Mini");
    expect(inkling).toMatchObject({
      name: "Inkling-2-Mini",
      api: "openai-completions",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 0.08, output: 0.4, cacheRead: 0.02, cacheWrite: 0 },
      contextWindow: 1024000,
      maxTokens: 65536,
      thinkingLevelMap: {
        off: null,
        minimal: "minimal",
        low: "low",
        medium: "medium",
        high: "high",
        xhigh: "xhigh",
      },
      compat: { supportsReasoningEffort: true },
    });
  });

  it("startup check does not report Inkling-2-Mini as missing", async () => {
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    await syntheticExtension(mockPi);

    const live = EXPECTED_MODEL_IDS.map((id) => ({
      id,
      always_on: true,
      supported_features: ["tools", "reasoning"],
    }));
    mockFetch.mockResolvedValueOnce(mockModelsResponse(live));

    const handler = getEventHandler(mockPi, "session_start");
    await handler({ type: "session_start", reason: "new" }, mockCtx);
    await settleStartupChecks();

    expect(mockCtx.ui.notify).not.toHaveBeenCalledWith(
      expect.stringContaining("hf:thinkingmachines/Inkling-2-Mini"),
      "warning",
    );
  });

  it("startup check does not report Amazon Ergo as missing", async () => {
    // Regression for the topf card: the live catalog publishes
    // hf:Amazon-FMR/Ergo, so the static list must register it or the startup
    // check warns at every session start.
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    await syntheticExtension(mockPi);

    const live = EXPECTED_MODEL_IDS.map((id) => ({
      id,
      always_on: true,
      supported_features: ["tools", "reasoning"],
    }));
    mockFetch.mockResolvedValueOnce(mockModelsResponse(live));

    const handler = getEventHandler(mockPi, "session_start");
    await handler({ type: "session_start", reason: "new" }, mockCtx);
    await settleStartupChecks();

    expect(mockCtx.ui.notify).not.toHaveBeenCalledWith(
      expect.stringContaining("hf:Amazon-FMR/Ergo"),
      "warning",
    );
  });

  it("maps every disableable reasoning model through the identity map up to xhigh", () => {
    for (const m of STATIC_MODELS) {
      if (!m.reasoning || ALWAYS_ON_IDS.includes(m.id)) continue;
      expect(m.thinkingLevelMap, `${m.id} should carry the identity map`).toMatchObject({
        off: "none",
        minimal: "minimal",
        low: "low",
        medium: "medium",
        high: "high",
        xhigh: "xhigh",
      });
    }
  });

  it("maps max only on models the gateway accepted it for", () => {
    const MAX_PROBED_IDS = [
      "hf:deepseek-ai/DeepSeek-V4.1-Flash-1017",
      "hf:deepseek-ai/DeepSeek-V4.1-Flash-1214",
      "hf:zai-org/GLM-5.3-Flash",
    ];
    for (const m of STATIC_MODELS) {
      if (!m.reasoning || ALWAYS_ON_IDS.includes(m.id)) continue;
      expect(m.thinkingLevelMap?.max, `${m.id} max mapping`).toBe(
        MAX_PROBED_IDS.includes(m.id) ? "max" : undefined,
      );
    }
  });

  it("maps off to null for always-on reasoning models (thinking cannot be disabled)", () => {
    const alwaysOn = STATIC_MODELS.filter((m) => m.reasoning && ALWAYS_ON_IDS.includes(m.id));
    expect(alwaysOn.length).toBe(ALWAYS_ON_IDS.length);
    for (const m of alwaysOn) {
      expect(m.thinkingLevelMap?.off, `${m.id} should map off to null`).toBeNull();
    }
  });

  it("maps off to 'none' for the other reasoning models (thinking is disableable)", () => {
    const disableable = STATIC_MODELS.filter((m) => m.reasoning && !ALWAYS_ON_IDS.includes(m.id));
    expect(disableable.length).toBeGreaterThan(0);
    for (const m of disableable) {
      expect(m.thinkingLevelMap?.off, `${m.id} should map off to "none"`).toBe("none");
    }
  });

  it("marks every non-reasoning model reasoning:false with no thinkingLevelMap", () => {
    // The live catalog (verified 2026-07) lists reasoning support on every
    // always-on, tools-capable model, so there are currently no non-reasoning
    // entries. The guard stays in case the catalog regresses.
    const nonReasoning = STATIC_MODELS.filter((m) => !m.reasoning);
    for (const m of nonReasoning) {
      expect(m.thinkingLevelMap, `${m.id} should not carry a thinkingLevelMap`).toBeUndefined();
    }
  });

  it("sets compat.supportsReasoningEffort true on every model", () => {
    // Provider-wide flag; the actual bug we are fixing had it false, so even the
    // levels pi exposed were no-ops on the wire.
    for (const m of STATIC_MODELS) {
      expect(
        (m.compat as Record<string, unknown> | undefined)?.supportsReasoningEffort,
        `${m.id}`,
      ).toBe(true);
    }
  });

  // --- startup missing-models check ---

  it("registers a session_start handler", async () => {
    const mockPi = createMockPi();
    await syntheticExtension(mockPi);
    expect(mockPi.on).toHaveBeenCalledWith("session_start", expect.any(Function));
  });

  it("startup check warns when the live catalog exposes models not in the static list", async () => {
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    await syntheticExtension(mockPi);

    const live = [
      ...STATIC_MODELS.map((m) => ({ id: m.id, always_on: true })),
      { id: "hf:brandnew/Model-X", always_on: true, supported_features: ["tools"] },
      { id: "hf:brandnew/Model-Y", always_on: true, supported_features: ["tools"] },
    ];
    mockFetch.mockResolvedValueOnce(mockModelsResponse(live));

    const handler = getEventHandler(mockPi, "session_start");
    await handler({ type: "session_start", reason: "new" }, mockCtx);
    await settleStartupChecks();

    expect(mockCtx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("hf:brandnew/Model-X"),
      "warning",
    );
    expect(mockCtx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("hf:brandnew/Model-Y"),
      "warning",
    );
  });

  it("startup check warns when a registered id vanished from the live catalog", async () => {
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    await syntheticExtension(mockPi);

    const live = STATIC_MODELS.map((m) => ({ id: m.id, always_on: true })).slice(0, -1);
    mockFetch.mockResolvedValueOnce(mockModelsResponse(live));

    const handler = getEventHandler(mockPi, "session_start");
    await handler({ type: "session_start", reason: "new" }, mockCtx);
    await settleStartupChecks();

    const vanished = STATIC_MODELS[STATIC_MODELS.length - 1].id;
    expect(mockCtx.ui.notify).toHaveBeenCalledWith(expect.stringContaining(vanished), "warning");
  });

  it("startup check does not warn when the catalog matches the static list", async () => {
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    await syntheticExtension(mockPi);

    const handler = getEventHandler(mockPi, "session_start");
    await handler({ type: "session_start", reason: "new" }, mockCtx);
    await settleStartupChecks();

    const warnings = mockCtx.ui.notify.mock.calls.filter((c) => c[1] === "warning");
    expect(warnings).toEqual([]);
  });

  it("startup check is silent when no API key is configured", async () => {
    vi.stubEnv("SYNTHETIC_API_KEY", undefined);
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    await syntheticExtension(mockPi);

    const handler = getEventHandler(mockPi, "session_start");
    await handler({ type: "session_start", reason: "new" }, mockCtx);
    await settleStartupChecks();

    expect(mockFetch).not.toHaveBeenCalled();
    expect(debugSpy).not.toHaveBeenCalled();
    const warnings = mockCtx.ui.notify.mock.calls.filter((c) => c[1] === "warning");
    expect(warnings).toEqual([]);
  });

  it("startup check logs a diagnostic and skips the warning on network error", async () => {
    mockFetch.mockRejectedValueOnce(new Error("boom"));
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    await syntheticExtension(mockPi);

    const handler = getEventHandler(mockPi, "session_start");
    await handler({ type: "session_start", reason: "new" }, mockCtx);
    await settleStartupChecks();

    expect(debugSpy).toHaveBeenCalledTimes(1);
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining("synthetic"));
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining("boom"));
    const warnings = mockCtx.ui.notify.mock.calls.filter((c) => c[1] === "warning");
    expect(warnings).toEqual([]);
  });

  it("startup check logs a diagnostic with the HTTP status on a non-OK catalog response", async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 503, statusText: "Service Unavailable" });
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    await syntheticExtension(mockPi);

    const handler = getEventHandler(mockPi, "session_start");
    await handler({ type: "session_start", reason: "new" }, mockCtx);
    await settleStartupChecks();

    expect(debugSpy).toHaveBeenCalledTimes(1);
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining("synthetic"));
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining("503"));
    const warnings = mockCtx.ui.notify.mock.calls.filter((c) => c[1] === "warning");
    expect(warnings).toEqual([]);
  });

  it("startup check logs no diagnostic and no warning for a valid empty catalog", async () => {
    // An empty catalog cannot confirm retirement, so it is treated as no
    // signal rather than a mass-retirement warning.
    mockFetch.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ data: [] }) });
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    await syntheticExtension(mockPi);

    const handler = getEventHandler(mockPi, "session_start");
    await handler({ type: "session_start", reason: "new" }, mockCtx);
    await settleStartupChecks();

    expect(debugSpy).not.toHaveBeenCalled();
    const warnings = mockCtx.ui.notify.mock.calls.filter((c) => c[1] === "warning");
    expect(warnings).toEqual([]);
  });

  it("startup check returns before the network answers and settles within one timeout window", async () => {
    vi.useFakeTimers();
    try {
      // A server that accepts the connection and never answers: fetch settles
      // only when its abort signal fires.
      mockFetch.mockImplementation(
        (_url: string, init: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
          }),
      );
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await syntheticExtension(mockPi);

      const handler = getEventHandler(mockPi, "session_start");
      let settled = false;
      void Promise.resolve(handler({ type: "session_start", reason: "new" }, mockCtx)).then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // The background check gives up at the fetch timeout, not before.
      await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS);
      expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining("aborted"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("startup check drops a stale ctx instead of raising an unhandled rejection", async () => {
    const stale = new Error("This extension ctx is stale after session replacement or reload.");
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    await syntheticExtension(mockPi);

    const handler = getEventHandler(mockPi, "session_start");
    await handler({ type: "session_start", reason: "new" }, mockCtx);
    // Pi invalidates the captured ctx after the handler returns.
    Object.defineProperty(mockCtx, "ui", {
      get: () => {
        throw stale;
      },
    });
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      await settleStartupChecks();
      await settleStartupChecks();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("exposes a static message id for the missing-models notice", () => {
    expect(typeof MISSING_MODELS_MESSAGE).toBe("string");
    expect(MISSING_MODELS_MESSAGE.length).toBeGreaterThan(0);
  });

  it("exposes a static message id for the retired-models notice", () => {
    expect(typeof RETIRED_MODELS_MESSAGE).toBe("string");
    expect(RETIRED_MODELS_MESSAGE.length).toBeGreaterThan(0);
  });

  // --- commands ---

  it("registers /synthetic:models command", async () => {
    const mockPi = createMockPi();
    await syntheticExtension(mockPi);
    expect(mockPi.registerCommand).toHaveBeenCalledWith(
      "synthetic:models",
      expect.objectContaining({
        description: expect.stringContaining("Synthetic models"),
        handler: expect.any(Function),
      }),
    );
  });

  it("registers /synthetic:quota command", async () => {
    const mockPi = createMockPi();
    await syntheticExtension(mockPi);
    expect(mockPi.registerCommand).toHaveBeenCalledWith(
      "synthetic:quota",
      expect.objectContaining({
        description: expect.stringContaining("quota"),
        handler: expect.any(Function),
      }),
    );
  });

  it("/synthetic:models displays the static list with capabilities and pricing", async () => {
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    await syntheticExtension(mockPi);

    const handler = getCommandHandler(mockPi, "synthetic:models");
    await handler("", mockCtx);

    expect(mockCtx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("vision"), "info");
    expect(mockCtx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("reasoning"), "info");
    expect(mockCtx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("hf:moonshotai/Kimi-K3.1-Pro"),
      "info",
    );
  });

  it("/synthetic:models shows no fetch on subsequent calls (purely static)", async () => {
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    await syntheticExtension(mockPi);
    const fetchesAfterInit = mockFetch.mock.calls.length;

    const handler = getCommandHandler(mockPi, "synthetic:models");
    await handler("", mockCtx);
    await handler("", mockCtx);

    expect(mockFetch.mock.calls.length).toBe(fetchesAfterInit);
  });

  it("/synthetic:quota fetches from v2/quotas endpoint", async () => {
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    await syntheticExtension(mockPi);

    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          subscription: { limit: 1000, requests: 100, renewsAt: "2026-06-01T00:00:00Z" },
        }),
    });

    const handler = getCommandHandler(mockPi, "synthetic:quota");
    await handler("", mockCtx);

    expect(mockFetch).toHaveBeenCalledWith(
      "https://api.synthetic.new/v2/quotas",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer syn_test_key_123" }),
      }),
    );
    expect(mockCtx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Subscription"), "info");
  });

  it("/synthetic:quota shows error when API key is missing", async () => {
    vi.stubEnv("SYNTHETIC_API_KEY", undefined);
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    await syntheticExtension(mockPi);

    const handler = getCommandHandler(mockPi, "synthetic:quota");
    await handler("", mockCtx);

    expect(mockCtx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("API key not configured"),
      "error",
    );
  });

  it("/synthetic:quota handles fetch errors gracefully", async () => {
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    await syntheticExtension(mockPi);

    mockFetch.mockRejectedValueOnce(new Error("Quota service down"));

    const handler = getCommandHandler(mockPi, "synthetic:quota");
    await handler("", mockCtx);

    expect(mockCtx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Quota service down"),
      "error",
    );
  });

  // --- model_select ---

  it("registers model_select event handler", async () => {
    const mockPi = createMockPi();
    await syntheticExtension(mockPi);
    expect(mockPi.on).toHaveBeenCalledWith("model_select", expect.any(Function));
  });

  it("model_select notifies when a synthetic model is selected", async () => {
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    await syntheticExtension(mockPi);

    const handler = getEventHandler(mockPi, "model_select");
    await handler(
      {
        type: "model_select",
        model: {
          id: "hf:zai-org/GLM-5.3",
          name: "GLM-5.3",
          provider: "synthetic",
        },
        previousModel: undefined,
        source: "set",
      },
      mockCtx,
    );

    expect(mockCtx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Using Synthetic model"),
      "info",
    );
  });

  it("model_select does not notify for non-synthetic models", async () => {
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    await syntheticExtension(mockPi);

    const handler = getEventHandler(mockPi, "model_select");
    await handler(
      {
        type: "model_select",
        model: { id: "gpt-4", provider: "openai" },
        previousModel: undefined,
        source: "set",
      },
      mockCtx,
    );

    expect(mockCtx.ui.notify).not.toHaveBeenCalled();
  });

  // --- helper type sanity (import compiles) ---

  it("SyntheticModelsResponse type import resolves at runtime", () => {
    const sample = { data: [] } satisfies SyntheticModelsResponse;
    expect(sample.data).toEqual([]);
  });
});
