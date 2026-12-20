import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, type StopReason } from "@earendil-works/pi-ai";
import type { ExtensionVirtualModel, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import extension from "../../extensions/virtual-models/virtual-models.ts";
import { createMockContext, createMockModel } from "../mocks/context-mocks.ts";
import { createMockPi } from "../mocks/pi-mocks.ts";
import { sessionEntries } from "../mocks/test-helpers.ts";

const targets = {
  "glm-flash-fallback": [
    "zai/glm-5.3-flash",
    "synthetic/hf:zai-org/GLM-5.3-Flash",
    "opencode-go/glm-5.3-flash",
  ],
  "deepseek-flash-fallback": [
    "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1214",
    "opencode-go/deepseek-v4.1-flash",
  ],
} as const;
type Profile = keyof typeof targets;
const profiles = Object.keys(targets) as Profile[];
const specs = [...Object.values(targets).flat(), "openai-codex/gpt-6.1-sol"];
function model(spec: string, api = "openai-completions") {
  const slash = spec.indexOf("/");
  return createMockModel({
    provider: spec.slice(0, slash),
    id: spec.slice(slash + 1),
    name: spec,
    api,
    reasoning: true,
    input: ["text"],
    contextWindow: 500000,
    maxTokens: 4096,
    thinkingLevelMap: {
      off: null,
      minimal: null,
      low: "low",
      medium: null,
      high: "high",
      xhigh: null,
      max: null,
    },
  });
}
function assistant(id: string, spec: string, error?: string, stopReason?: StopReason) {
  const physical = model(spec);
  return {
    type: "message",
    id,
    message: {
      ...fauxAssistantMessage(
        stopReason === "length" ? "partially streamed response" : error ? "" : "completed",
      ),
      provider: physical.provider,
      model: physical.id,
      stopReason: stopReason ?? (error ? ("error" as const) : ("stop" as const)),
      ...(error ? { errorMessage: error } : {}),
    },
  };
}
function boundary(outcome: "error" | "aborted" | "completed" = "error") {
  return {
    type: "agent_before_settle" as const,
    outcome,
    entries: [],
    continue: false,
    context: {
      contextEntries: [],
      contextMessages: [],
      llmMessages: [],
      pendingMessages: [],
      canContinue: false,
    },
  };
}
async function boot(
  profile: Profile = "glm-flash-fallback",
  worker = false,
  entries: unknown[] = [],
) {
  vi.stubEnv("PI_WORKER", worker ? "1" : "");
  const pi = createMockPi();
  const ctx = createMockContext();
  const virtual = model(`virtual-models/${profile}`, "pi-virtual");
  ctx.model = virtual;
  const pool = specs.map((spec) => model(spec));
  ctx.modelRegistry.getAvailable.mockReturnValue(pool);
  ctx.modelRegistry.find.mockImplementation((provider, id) =>
    pool.find((item) => item.provider === provider && item.id === id),
  );
  ctx.modelRegistry.classify.mockRejectedValue(
    new Error("Fixed-family profiles must not call Jev"),
  );
  ctx.sessionManager.getBranch.mockReturnValue(sessionEntries(entries));
  await extension(pi);
  const router = pi.registerVirtualModel.mock.calls
    .map(([definition]) => definition)
    .find((definition) => definition.id === profile) as ExtensionVirtualModel | undefined;
  const recover = pi.on.mock.calls.find(([name]) => name === "agent_before_settle")?.[1];
  if (!recover) throw new Error("Missing recovery handler");
  function route(overrides: Partial<ModelRouteRequest> = {}) {
    if (!router) throw new Error(`Missing fixed-family router: ${profile}`);
    return router.route(
      {
        model: virtual,
        thinkingLevel: "medium",
        reason: "user",
        messages: [
          { role: "user", content: "Review architecture and security constraints", timestamp: 1 },
        ],
        ...overrides,
      },
      ctx,
    );
  }
  return { pi, ctx, pool, route, recover };
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.stubEnv("PI_VIRTUAL_MODEL_TRACE", "");
  // Pin the clock off-peak so Z.ai leads the GLM chain at any wall-clock time.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-07T12:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("fixed-family fallback virtual models", () => {
  it("registers both families and worker-auto without retaining pilot routers or changing defaults", async () => {
    const { pi } = await boot();
    expect(pi.registerVirtualModel.mock.calls.map(([definition]) => definition.id)).toEqual([
      "glm-flash-fallback",
      "deepseek-flash-fallback",
      "worker-auto-v1",
    ]);
    expect(
      pi.registerVirtualModel.mock.calls.slice(0, 2).map(([definition]) => definition.name),
    ).toEqual(["GLM Flash provider fallback", "DeepSeek Flash provider fallback"]);
    expect(pi.setModel).not.toHaveBeenCalled();
    expect(pi.setThinkingLevel).not.toHaveBeenCalled();
    expect(pi.setActiveTools).not.toHaveBeenCalled();
  });

  it("advertises text and image input for every virtual model", async () => {
    const { pi } = await boot();
    for (const [definition] of pi.registerVirtualModel.mock.calls) {
      expect(definition.input, definition.id).toEqual(["text", "image"]);
    }
  });

  describe.each(profiles)("%s", (profile) => {
    const chain = targets[profile];
    const primary = chain[0];
    const alternate = chain[1];
    const state = (modelSpec: string) => ({ policyVersion: profile, modelSpec });

    it.each([false, true])(
      "uses the preferred provider with no classifier (worker=%s)",
      async (worker) => {
        const { route, ctx, pi } = await boot(profile, worker);
        const result = await route();
        expect(`${result.model.provider}/${result.model.id}`).toBe(primary);
        expect(result.thinkingLevel).toBe("high");
        expect(result.state).toEqual(state(primary));
        expect(ctx.modelRegistry.findOfType).not.toHaveBeenCalled();
        expect(ctx.modelRegistry.classify).not.toHaveBeenCalled();
        expect(pi.appendEntry).toHaveBeenCalledWith(
          "virtual-models-route",
          expect.objectContaining({
            selected: `virtual-models/${profile}`,
            dispatched: primary,
            role: worker ? "worker" : "main",
            effectiveThinking: "high",
          }),
        );
      },
    );

    it("skips absent credentials and virtual destinations in provider order", async () => {
      const { route, ctx, pool } = await boot(profile);
      ctx.modelRegistry.getAvailable.mockReturnValue([
        model(primary, "pi-virtual"),
        ...pool.filter((item) => `${item.provider}/${item.id}` !== primary),
      ]);
      const result = await route();
      expect(`${result.model.provider}/${result.model.id}`).toBe(alternate);
    });

    it.each(["continuation", "user", "direct"] as const)(
      "retains a healthy alternate for %s requests",
      async (reason) => {
        const { route, ctx } = await boot(profile);
        const result = await route({ reason, state: state(alternate) });
        expect(`${result.model.provider}/${result.model.id}`).toBe(alternate);
        expect(ctx.modelRegistry.classify).not.toHaveBeenCalled();
      },
    );

    it("ignores another profile's restored state and physical previous model", async () => {
      const { route } = await boot(profile);
      const result = await route({
        reason: "continuation",
        state: { policyVersion: "other", modelSpec: "openai-codex/gpt-6.1-sol" },
        previous: { model: model("openai-codex/gpt-6.1-sol") },
      });
      expect(`${result.model.provider}/${result.model.id}`).toBe(primary);
    });

    it.each([false, true])(
      "recovers quota in the same family and omits only the failed response (worker=%s)",
      async (worker) => {
        const failure = assistant("quota", primary, "weekly usage limit reached");
        const { route, ctx, recover } = await boot(profile, worker, [failure]);
        const recovery = await recover(boundary(), ctx);
        expect(recovery).toMatchObject({
          continue: true,
          entries: expect.arrayContaining([
            { type: "context_edit", targetId: "quota", replacement: null },
            expect.objectContaining({
              type: "custom",
              data: expect.objectContaining({
                policyVersion: profile,
                from: primary,
                to: alternate,
              }),
            }),
          ]),
        });
        const result = await route({ reason: "user", state: state(primary) });
        expect(`${result.model.provider}/${result.model.id}`).toBe(alternate);
        expect(ctx.modelRegistry.classify).not.toHaveBeenCalled();
      },
    );

    it("retries one temporary failure and switches after the second consecutive failure", async () => {
      const first = assistant("first", primary, "503 service unavailable");
      const { route, ctx, recover } = await boot(profile, false, [first]);
      expect(await recover(boundary(), ctx)).toMatchObject({ continue: true });
      expect((await route({ reason: "continuation", state: state(primary) })).model).toMatchObject(
        model(primary),
      );
      ctx.sessionManager.getBranch.mockReturnValue(
        sessionEntries([first, assistant("second", primary, "503 service unavailable")]),
      );
      expect(await recover(boundary(), ctx)).toMatchObject({ continue: true });
      const result = await route({ reason: "continuation", state: state(primary) });
      expect(`${result.model.provider}/${result.model.id}`).toBe(alternate);
    });

    it("exhausts the complete provider chain without switching family or invoking Jev", async () => {
      const failures = chain.map((spec, index) =>
        assistant(`quota-${index}`, spec, "weekly usage limit reached"),
      );
      const { route, ctx, recover } = await boot(profile, false, failures);
      expect(await recover(boundary(), ctx)).toMatchObject({ continue: false });
      await expect(
        route({ reason: "continuation", state: state(chain[chain.length - 1] ?? primary) }),
      ).rejects.toThrow(/exhausted|credentials/);
      expect(ctx.modelRegistry.classify).not.toHaveBeenCalled();
    });

    it("keeps the exhausted pool inside the failure sequence until the user prompts again", async () => {
      const failures = chain.flatMap((spec, index) => [
        assistant(`transient-${index}-a`, spec, "503 service unavailable"),
        assistant(`transient-${index}-b`, spec, "503 service unavailable"),
      ]);
      const { route, ctx } = await boot(profile, false, failures);
      const last = chain[chain.length - 1] ?? primary;
      await expect(route({ reason: "continuation", state: state(last) })).rejects.toThrow(
        /exhausted|credentials/,
      );
      // The next user message starts a new failure sequence on every endpoint in the family.
      ctx.sessionManager.getBranch.mockReturnValue(
        sessionEntries([
          ...failures,
          {
            type: "message",
            id: "next-prompt",
            message: { role: "user", content: "Carry on", timestamp: 2 },
          },
        ]),
      );
      const recovered = await route({ reason: "user", state: state(primary) });
      expect(`${recovered.model.provider}/${recovered.model.id}`).toBe(primary);
      expect(recovered.state).toEqual(state(primary));
    });

    it("keeps a quota exclusion across user prompts", async () => {
      const entries = [
        assistant("quota", primary, "weekly usage limit reached"),
        {
          type: "message",
          id: "next-prompt",
          message: { role: "user", content: "Carry on", timestamp: 2 },
        },
      ];
      const { route } = await boot(profile, false, entries);
      const result = await route({ reason: "user", state: state(primary) });
      expect(`${result.model.provider}/${result.model.id}`).toBe(alternate);
    });

    it("keeps a temporary exclusion when the branch holds no later user message", async () => {
      const entries = [
        assistant("first", primary, "503 service unavailable"),
        assistant("second", primary, "503 service unavailable"),
      ];
      const { route } = await boot(profile, false, entries);
      // The reset key is a user message in the branch, not request.reason: Pi reports "user"
      // for a recovery continuation in the same turn, which must keep the exclusion.
      const result = await route({ reason: "user", state: state(primary) });
      expect(`${result.model.provider}/${result.model.id}`).toBe(alternate);
    });

    it("restarts the consecutive temporary-failure count at a new user prompt", async () => {
      const entries = [
        assistant("first", primary, "503 service unavailable"),
        assistant("second", primary, "503 service unavailable"),
        {
          type: "message",
          id: "next-prompt",
          message: { role: "user", content: "Carry on", timestamp: 2 },
        },
      ];
      const { route, ctx } = await boot(profile, false, entries);
      const recovered = await route({ reason: "user", state: state(primary) });
      expect(`${recovered.model.provider}/${recovered.model.id}`).toBe(primary);
      const third = assistant("third", primary, "503 service unavailable");
      ctx.sessionManager.getBranch.mockReturnValue(sessionEntries([...entries, third]));
      const result = await route({
        reason: "retry",
        state: state(primary),
        failed: { model: model(primary), message: third.message },
      });
      expect(`${result.model.provider}/${result.model.id}`).toBe(primary);
    });

    it.each([
      "401 unauthorized",
      "403 permission denied",
      "unexpected certificate parsing error",
      "maximum context length is 100 tokens",
    ])("does not recover %s", async (error) => {
      const { ctx, recover } = await boot(profile, false, [assistant("failed", primary, error)]);
      expect(await recover(boundary(), ctx)).toBeUndefined();
    });

    it.each(["aborted", "completed"] as const)("does not recover %s outcomes", async (outcome) => {
      const { ctx, recover } = await boot(profile, false, [
        assistant("failed", primary, "weekly usage limit reached"),
      ]);
      expect(await recover(boundary(outcome), ctx)).toBeUndefined();
    });

    it("stops cancellation before dispatch or recovery", async () => {
      const { route, ctx, recover } = await boot(profile, false, [
        assistant("quota", primary, "weekly usage limit reached"),
      ]);
      const controller = new AbortController();
      controller.abort();
      await expect(route({ signal: controller.signal })).rejects.toThrow(/cancelled/);
      expect(await recover(boundary(), { ...ctx, signal: controller.signal })).toBeUndefined();
    });

    it("does not retry an unrecorded or unsupported failure", async () => {
      const { route } = await boot(profile);
      await expect(route({ reason: "retry" })).rejects.toThrow(/recorded failed physical dispatch/);
    });

    it("retries Pi's compact-and-retry on the failed provider after a context overflow", async () => {
      const failed = assistant("overflow", primary, "maximum context length is 100 tokens");
      const { route, ctx } = await boot(profile, false, [failed]);
      const result = await route({
        reason: "retry",
        state: state(primary),
        failed: { model: model(primary), message: failed.message },
      });
      expect(`${result.model.provider}/${result.model.id}`).toBe(primary);
      expect(result.state).toEqual(state(primary));
      expect(ctx.modelRegistry.classify).not.toHaveBeenCalled();
    });

    it("retries Pi's compact-and-retry on the failed provider after a truncated response", async () => {
      const failed = assistant("truncated", primary, undefined, "length");
      const { route, ctx } = await boot(profile, false, [failed]);
      const result = await route({
        reason: "retry",
        state: state(primary),
        failed: { model: model(primary), message: failed.message },
      });
      expect(`${result.model.provider}/${result.model.id}`).toBe(primary);
      expect(ctx.modelRegistry.classify).not.toHaveBeenCalled();
    });

    it("continues Pi's compact-and-retry down the provider chain when the failed provider is unavailable", async () => {
      const failed = assistant("overflow", primary, "maximum context length is 100 tokens");
      const { route, ctx, pool } = await boot(profile, false, [failed]);
      ctx.modelRegistry.getAvailable.mockReturnValue(
        pool.filter((item) => `${item.provider}/${item.id}` !== primary),
      );
      const result = await route({
        reason: "retry",
        state: state(primary),
        failed: { model: model(primary), message: failed.message },
      });
      expect(`${result.model.provider}/${result.model.id}`).toBe(alternate);
    });

    it("does not retry a failed attempt that stopped normally", async () => {
      const stopped = assistant("completed", primary);
      const { route } = await boot(profile, false, [stopped]);
      await expect(
        route({
          reason: "retry",
          state: state(primary),
          failed: { model: model(primary), message: stopped.message },
        }),
      ).rejects.toThrow(/does not retry this failure category/);
    });
  });

  describe("during Z.ai peak hours", () => {
    const zai = "zai/glm-5.3-flash";
    const syntheticGlm = "synthetic/hf:zai-org/GLM-5.3-Flash";
    const goGlm = "opencode-go/glm-5.3-flash";
    const state = (modelSpec: string) => ({ policyVersion: "glm-flash-fallback", modelSpec });
    // Monday 15:00 Singapore time.
    beforeEach(() => vi.setSystemTime(new Date("2026-12-07T07:00:00Z")));

    it("starts a new GLM session on Synthetic and records peakHours", async () => {
      const { route, pi } = await boot();
      const result = await route();
      expect(`${result.model.provider}/${result.model.id}`).toBe(syntheticGlm);
      expect(pi.appendEntry).toHaveBeenCalledWith(
        "virtual-models-route",
        expect.objectContaining({
          dispatched: syntheticGlm,
          reason: "provider-choice",
          peakHours: true,
        }),
      );
    });

    it("starts a new GLM session on Z.ai off-peak without peakHours", async () => {
      vi.setSystemTime(new Date("2026-12-07T12:00:00Z"));
      const { route, pi } = await boot();
      const result = await route();
      expect(`${result.model.provider}/${result.model.id}`).toBe(zai);
      const entry = pi.appendEntry.mock.calls.find(([type]) => type === "virtual-models-route");
      expect(entry?.[1]).toMatchObject({ dispatched: zai });
      expect(entry?.[1]).not.toHaveProperty("peakHours");
    });

    it("falls back to Z.ai when Synthetic and OpenCode Go have no quota", async () => {
      const { route } = await boot("glm-flash-fallback", false, [
        assistant("quota-synthetic", syntheticGlm, "weekly usage limit reached"),
        assistant("quota-go", goGlm, "weekly usage limit reached"),
      ]);
      const result = await route({ reason: "continuation", state: state(goGlm) });
      expect(`${result.model.provider}/${result.model.id}`).toBe(zai);
    });

    it.each(["user", "continuation"] as const)(
      "keeps a healthy Z.ai session on Z.ai for %s requests",
      async (reason) => {
        const { route, pi } = await boot();
        const result = await route({ reason, state: state(zai) });
        expect(`${result.model.provider}/${result.model.id}`).toBe(zai);
        const entry = pi.appendEntry.mock.calls.find(([type]) => type === "virtual-models-route");
        expect(entry?.[1]).toMatchObject({ reason: "sticky" });
        expect(entry?.[1]).not.toHaveProperty("peakHours");
      },
    );

    it("keeps a healthy Synthetic session on Synthetic after peak hours end", async () => {
      vi.setSystemTime(new Date("2026-12-07T10:00:00Z"));
      const { route } = await boot();
      const result = await route({ reason: "user", state: state(syntheticGlm) });
      expect(`${result.model.provider}/${result.model.id}`).toBe(syntheticGlm);
    });

    it("recovers a Synthetic quota failure on OpenCode Go before Z.ai", async () => {
      const { ctx, recover } = await boot("glm-flash-fallback", false, [
        assistant("quota", syntheticGlm, "weekly usage limit reached"),
      ]);
      const recovery = await recover(boundary(), ctx);
      expect(recovery).toMatchObject({
        continue: true,
        entries: expect.arrayContaining([
          expect.objectContaining({
            data: expect.objectContaining({ from: syntheticGlm, to: goGlm, peakHours: true }),
          }),
        ]),
      });
    });

    it("routes a provider fallback to OpenCode Go before Z.ai", async () => {
      const { route, pi } = await boot("glm-flash-fallback", false, [
        assistant("quota", syntheticGlm, "weekly usage limit reached"),
      ]);
      const result = await route({ reason: "continuation", state: state(syntheticGlm) });
      expect(`${result.model.provider}/${result.model.id}`).toBe(goGlm);
      expect(pi.appendEntry).toHaveBeenCalledWith(
        "virtual-models-route",
        expect.objectContaining({ reason: "provider-fallback", peakHours: true }),
      );
    });

    it("does not change the DeepSeek order", async () => {
      const { route, pi } = await boot("deepseek-flash-fallback");
      const result = await route();
      expect(`${result.model.provider}/${result.model.id}`).toBe(
        targets["deepseek-flash-fallback"][0],
      );
      const entry = pi.appendEntry.mock.calls.find(([type]) => type === "virtual-models-route");
      expect(entry?.[1]).not.toHaveProperty("peakHours");
    });
  });

  describe("with an unwritable trace path", () => {
    const unwritable = "/proc/does-not-exist/trace";
    let reported: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      vi.stubEnv("PI_VIRTUAL_MODEL_TRACE", unwritable);
      reported = vi.spyOn(console, "error").mockImplementation(() => {});
    });
    afterEach(() => reported.mockRestore());

    it("still routes the fixed-family fallback", async () => {
      const { route, pi } = await boot();
      const result = await route();
      expect(`${result.model.provider}/${result.model.id}`).toBe("zai/glm-5.3-flash");
      expect(pi.appendEntry).toHaveBeenCalledWith(
        "virtual-models-route",
        expect.objectContaining({ dispatched: "zai/glm-5.3-flash", status: "routed" }),
      );
    });

    it("still records the session loadout and provider usage", async () => {
      const { pi, ctx } = await boot();
      const usage = pi.on.mock.calls.find(([name]) => name === "provider_stream_event")?.[1];
      const startup = pi.on.mock.calls.find(([name]) => name === "session_start")?.[1];
      if (!usage || !startup) throw new Error("Missing measurement handler");
      await startup({ type: "session_start", reason: "startup" }, ctx);
      await usage(
        {
          type: "provider_stream_event",
          provider: "zai",
          api: "openai-completions",
          model: "glm-5.3-flash",
          data: { usage: { total_tokens: 10 } },
        },
        ctx,
      );
      expect(pi.appendEntry).toHaveBeenCalledWith(
        "virtual-models-loadout",
        expect.objectContaining({ role: "main" }),
      );
      expect(pi.appendEntry).toHaveBeenCalledWith(
        "virtual-models-provider_usage",
        expect.objectContaining({ model: "glm-5.3-flash", usage: { total_tokens: 10 } }),
      );
    });

    it("keeps the routing error when the trace file cannot be written", async () => {
      const { route, ctx, pi } = await boot();
      ctx.modelRegistry.getAvailable.mockReturnValue([]);
      const error = await Promise.resolve(route()).then(
        () => undefined,
        (reason: Error) => reason,
      );
      expect(error?.message).toMatch(/glm provider pool exhausted/);
      expect(error?.message).not.toMatch(/ENOENT/);
      expect(pi.appendEntry).toHaveBeenCalledWith(
        "virtual-models-route",
        expect.objectContaining({ status: "error", reason: "provider-routing-stopped" }),
      );
    });

    it("reports the write failure once for the whole process", async () => {
      const { route, pi, ctx } = await boot();
      await route();
      const startup = pi.on.mock.calls.find(([name]) => name === "session_start")?.[1];
      if (!startup) throw new Error("Missing startup handler");
      await startup({ type: "session_start", reason: "startup" }, ctx);
      expect(reported).toHaveBeenCalledTimes(1);
      expect(reported.mock.calls[0]?.[0]).toMatch(/^\[virtual-models] trace write failed/);
    });
  });

  describe("with a failing session append", () => {
    let reported: ReturnType<typeof vi.spyOn>;
    let traceDir: string;

    beforeEach(() => {
      reported = vi.spyOn(console, "error").mockImplementation(() => {});
      traceDir = mkdtempSync(join(tmpdir(), "virtual-models-trace-"));
      vi.stubEnv("PI_VIRTUAL_MODEL_TRACE", join(traceDir, "trace"));
    });
    afterEach(() => {
      rmSync(traceDir, { recursive: true, force: true });
      vi.unstubAllEnvs();
      reported.mockRestore();
    });

    function failAppends(pi: Awaited<ReturnType<typeof boot>>["pi"]) {
      pi.appendEntry.mockImplementation(() => {
        throw new Error("ENOSPC: no space left on device, write");
      });
    }

    it("still routes the fixed-family fallback", async () => {
      const { route, pi } = await boot();
      failAppends(pi);
      const result = await route();
      expect(`${result.model.provider}/${result.model.id}`).toBe("zai/glm-5.3-flash");
    });

    it("still records the session loadout and provider usage", async () => {
      const { pi, ctx } = await boot();
      failAppends(pi);
      const usage = pi.on.mock.calls.find(([name]) => name === "provider_stream_event")?.[1];
      const startup = pi.on.mock.calls.find(([name]) => name === "session_start")?.[1];
      if (!usage || !startup) throw new Error("Missing measurement handler");
      await startup({ type: "session_start", reason: "startup" }, ctx);
      await usage(
        {
          type: "provider_stream_event",
          provider: "zai",
          api: "openai-completions",
          model: "glm-5.3-flash",
          data: { usage: { total_tokens: 10 } },
        },
        ctx,
      );
      expect(pi.appendEntry).toHaveBeenCalledTimes(2);
    });

    it("reports the write failure once for the whole process", async () => {
      const { route, pi, ctx } = await boot();
      failAppends(pi);
      await route();
      const startup = pi.on.mock.calls.find(([name]) => name === "session_start")?.[1];
      if (!startup) throw new Error("Missing startup handler");
      await startup({ type: "session_start", reason: "startup" }, ctx);
      expect(reported).toHaveBeenCalledTimes(1);
      expect(reported.mock.calls[0]?.[0]).toMatch(/^\[virtual-models] session write failed/);
    });
  });

  it("does not collect provider usage or loadouts without tracing or a virtual selection", async () => {
    const { pi, ctx } = await boot();
    ctx.model = undefined;
    const usage = pi.on.mock.calls.find(([name]) => name === "provider_stream_event")?.[1];
    const startup = pi.on.mock.calls.find(([name]) => name === "session_start")?.[1];
    if (!usage || !startup) throw new Error("Missing measurement handler");
    await usage(
      {
        type: "provider_stream_event",
        provider: "zai",
        api: "openai-completions",
        model: "glm-5.3-flash",
        data: { usage: { total_tokens: 10 } },
      },
      ctx,
    );
    await startup({ type: "session_start", reason: "startup" }, ctx);
    expect(pi.appendEntry).not.toHaveBeenCalled();
  });

  it("records the effective loadout without tool descriptions or credentials", async () => {
    const { pi, ctx } = await boot();
    pi.getActiveTools.mockReturnValue(["read", "bash"]);
    pi.getAllTools.mockReturnValue([]);
    const startup = pi.on.mock.calls.find(([name]) => name === "session_start")?.[1];
    if (!startup) throw new Error("Missing startup handler");
    await startup({ type: "session_start", reason: "startup" }, ctx);
    expect(pi.appendEntry).toHaveBeenCalledWith(
      "virtual-models-loadout",
      expect.objectContaining({ activeTools: ["bash", "read"], role: "main" }),
    );
  });
});
