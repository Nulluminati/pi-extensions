import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import workerModelExtension from "../../extensions/worker-model/worker-model.ts";
import { createMockCommandContext, createMockModel } from "../mocks/context-mocks.ts";
import { mockFn } from "../mocks/mock-types.ts";
import { createMockPi } from "../mocks/pi-mocks.ts";
import { fakeTui, getCommandHandler } from "../mocks/test-helpers.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true });
  temporaryDirectories.length = 0;
});

function configPath(): string {
  const directory = mkdtempSync(join(tmpdir(), "worker-model-test-"));
  temporaryDirectories.push(directory);
  return join(directory, "worker-model.json");
}

/** Registry lookup over a fixed list, so find() and getAvailable() agree. */
function findInList(models: Model<Api>[]) {
  return vi.fn((provider: string, model: string) =>
    models.find((entry) => entry.provider === provider && entry.id === model),
  );
}

describe("worker-model-extension", () => {
  it("registers the worker-model command", async () => {
    const pi = createMockPi();
    await workerModelExtension(pi);

    expect(pi.registerCommand).toHaveBeenCalledWith(
      "worker-model",
      expect.objectContaining({ description: expect.any(String), handler: expect.any(Function) }),
    );
  });

  it("filters the model picker and publishes the selected worker model", async () => {
    const path = configPath();
    vi.stubEnv("PI_WORKER_MODEL_CONFIG", path);
    vi.stubEnv("PI_WORKER_MODEL", "");
    writeFileSync(path, JSON.stringify({ provider: "opencode-go", model: "glm-5.3-flash" }));
    const pi = createMockPi();
    const ctx = createMockCommandContext();
    const flashModel = createMockModel({
      id: "glm-5.3-flash",
      name: "GLM 5.3 Flash",
      provider: "opencode-go",
      reasoning: true,
    });
    const haikuModel = createMockModel({
      id: "claude-haiku-4-5",
      name: "Claude Haiku 4.5",
      provider: "anthropic",
      reasoning: true,
      input: ["text", "image"] as ("text" | "image")[],
      contextWindow: 200_000,
      maxTokens: 64_000,
    });
    ctx.modelRegistry.getAvailable = vi.fn(() => [flashModel, haikuModel]);
    ctx.modelRegistry.find = findInList([flashModel, haikuModel]);

    let initialRender = "";
    ctx.ui.custom = mockFn(
      (factory) =>
        new Promise((resolve) => {
          const component = factory(
            fakeTui(),
            ctx.ui.theme,
            { matches: matchesPickerKey },
            resolve,
          );
          initialRender = component.render(100).join("\n");
          for (const character of "haiku") component.handleInput(character);
          component.render(100);
          component.handleInput("\r");
        }),
    );
    await workerModelExtension(pi);

    await getCommandHandler(pi, "worker-model")("", ctx);

    expect(initialRender.split("\n")[0]).toContain("╭── Worker Model ");
    expect(initialRender).toContain("opencode-go/glm-5.3-flash");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      provider: "anthropic",
      model: "claude-haiku-4-5",
      thinkingLevel: "high",
    });
  });

  it("sets a model and thinking level directly from command arguments", async () => {
    const path = configPath();
    vi.stubEnv("PI_WORKER_MODEL_CONFIG", path);
    vi.stubEnv("PI_WORKER_MODEL", "");
    const pi = createMockPi();
    const ctx = createMockCommandContext();
    ctx.modelRegistry.getAvailable = vi.fn(() => (ctx.model ? [ctx.model] : []));
    ctx.modelRegistry.find = vi.fn((provider: string, model: string) =>
      provider === "synthetic" && model === "hf:zai-org/GLM-5.3-Flash"
        ? createMockModel({ provider: "synthetic", id: "hf:zai-org/GLM-5.3-Flash" })
        : undefined,
    );
    await workerModelExtension(pi);

    await getCommandHandler(pi, "worker-model")("synthetic/hf:zai-org/GLM-5.3-Flash xhigh", ctx);

    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      provider: "synthetic",
      model: "hf:zai-org/GLM-5.3-Flash",
      thinkingLevel: "xhigh",
    });
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "Global worker model set to synthetic/hf:zai-org/GLM-5.3-Flash (xhigh).",
      "info",
    );
  });

  it("uses the standard selector outside TUI mode", async () => {
    const path = configPath();
    vi.stubEnv("PI_WORKER_MODEL_CONFIG", path);
    vi.stubEnv("PI_WORKER_MODEL", "");
    const pi = createMockPi();
    const ctx = createMockCommandContext();
    ctx.mode = "rpc";
    ctx.modelRegistry.getAvailable = vi.fn(() => (ctx.model ? [ctx.model] : []));
    ctx.ui.select = vi.fn(async (_title, options) => options[0]);
    await workerModelExtension(pi);

    await getCommandHandler(pi, "worker-model")("", ctx);

    expect(ctx.ui.select).toHaveBeenCalledWith("Select Global Worker Model", [
      "test-provider/test-model",
    ]);
    expect(ctx.ui.custom).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      provider: "test-provider",
      model: "test-model",
      thinkingLevel: "high",
    });
  });

  it("reports the missing config when only the thinking level is requested", async () => {
    const path = configPath();
    vi.stubEnv("PI_WORKER_MODEL_CONFIG", path);
    vi.stubEnv("PI_WORKER_MODEL", "");
    const pi = createMockPi();
    const ctx = createMockCommandContext();
    await workerModelExtension(pi);

    await getCommandHandler(pi, "worker-model")("thinking high", ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("not configured"), "error");
    expect(() => readFileSync(path)).toThrow();
  });

  it("changes only the thinking level with the thinking subcommand", async () => {
    const path = configPath();
    vi.stubEnv("PI_WORKER_MODEL_CONFIG", path);
    vi.stubEnv("PI_WORKER_MODEL", "");
    writeFileSync(
      path,
      JSON.stringify({ provider: "opencode-go", model: "deepseek-flash", thinkingLevel: "low" }),
    );
    const pi = createMockPi();
    const ctx = createMockCommandContext();
    ctx.modelRegistry.find = vi.fn((provider: string, model: string) =>
      provider === "opencode-go" && model === "deepseek-flash"
        ? createMockModel({ provider: "opencode-go", id: "deepseek-flash" })
        : undefined,
    );
    await workerModelExtension(pi);

    await getCommandHandler(pi, "worker-model")("thinking high", ctx);

    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      provider: "opencode-go",
      model: "deepseek-flash",
      thinkingLevel: "high",
    });
  });

  it("rejects a model that is not in the registry and keeps the saved config", async () => {
    const path = configPath();
    vi.stubEnv("PI_WORKER_MODEL_CONFIG", path);
    vi.stubEnv("PI_WORKER_MODEL", "");
    const saved = {
      provider: "synthetic",
      model: "hf:zai-org/GLM-5.3-Flash",
      thinkingLevel: "high",
    };
    writeFileSync(path, JSON.stringify(saved));
    const pi = createMockPi();
    const ctx = createMockCommandContext();
    ctx.modelRegistry.find = vi.fn(() => undefined);
    await workerModelExtension(pi);

    await getCommandHandler(pi, "worker-model")("ghost-provider/ghost-model", ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "Global worker model not found: ghost-provider/ghost-model. Run /worker-model to replace it.",
      "error",
    );
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(saved);
  });

  it("rejects a model that does not accept text", async () => {
    const path = configPath();
    vi.stubEnv("PI_WORKER_MODEL_CONFIG", path);
    vi.stubEnv("PI_WORKER_MODEL", "");
    const pi = createMockPi();
    const ctx = createMockCommandContext();
    ctx.modelRegistry.find = vi.fn(() =>
      createMockModel({ provider: "image-provider", id: "image-only", input: ["image"] }),
    );
    await workerModelExtension(pi);

    await getCommandHandler(pi, "worker-model")("image-provider/image-only", ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "Global worker model image-provider/image-only does not accept text. Run /worker-model to replace it.",
      "error",
    );
    expect(() => readFileSync(path)).toThrow();
  });

  it("rejects a model without credentials and keeps the saved config", async () => {
    const path = configPath();
    vi.stubEnv("PI_WORKER_MODEL_CONFIG", path);
    vi.stubEnv("PI_WORKER_MODEL", "");
    const saved = {
      provider: "synthetic",
      model: "hf:zai-org/GLM-5.3-Flash",
      thinkingLevel: "high",
    };
    writeFileSync(path, JSON.stringify(saved));
    const pi = createMockPi();
    const ctx = createMockCommandContext();
    ctx.modelRegistry.find = findInList([
      createMockModel({ provider: "synthetic", id: "hf:zai-org/GLM-5.3-Flash" }),
    ]);
    ctx.modelRegistry.getApiKeyAndHeaders = vi.fn(() =>
      Promise.resolve({ ok: false, error: "Missing API key" }),
    );
    await workerModelExtension(pi);

    await getCommandHandler(pi, "worker-model")("synthetic/hf:zai-org/GLM-5.3-Flash", ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "No credentials for global worker model synthetic/hf:zai-org/GLM-5.3-Flash. Configure its provider first.",
      "error",
    );
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(saved);
  });

  it("accepts a virtual model that resolves auth without an API key", async () => {
    const path = configPath();
    vi.stubEnv("PI_WORKER_MODEL_CONFIG", path);
    vi.stubEnv("PI_WORKER_MODEL", "");
    const pi = createMockPi();
    const ctx = createMockCommandContext();
    ctx.modelRegistry.find = findInList([
      createMockModel({ provider: "virtual-models", id: "worker-auto-v1", api: "pi-virtual" }),
    ]);
    // A virtual model's auth resolves as { auth: {}, source: "virtual" }.
    ctx.modelRegistry.getApiKeyAndHeaders = vi.fn(() => Promise.resolve({ ok: true }));
    await workerModelExtension(pi);

    await getCommandHandler(pi, "worker-model")("virtual-models/worker-auto-v1", ctx);

    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      provider: "virtual-models",
      model: "worker-auto-v1",
      thinkingLevel: "high",
    });
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "Global worker model set to virtual-models/worker-auto-v1 (high).",
      "info",
    );
  });

  it("rejects a virtual model whose auth fails", async () => {
    const path = configPath();
    vi.stubEnv("PI_WORKER_MODEL_CONFIG", path);
    vi.stubEnv("PI_WORKER_MODEL", "");
    const pi = createMockPi();
    const ctx = createMockCommandContext();
    ctx.modelRegistry.find = findInList([
      createMockModel({ provider: "virtual-models", id: "worker-auto-v1", api: "pi-virtual" }),
    ]);
    ctx.modelRegistry.getApiKeyAndHeaders = vi.fn(() =>
      Promise.resolve({ ok: false, error: "Virtual model auth failed" }),
    );
    await workerModelExtension(pi);

    await getCommandHandler(pi, "worker-model")("virtual-models/worker-auto-v1", ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "No credentials for global worker model virtual-models/worker-auto-v1. Configure its provider first.",
      "error",
    );
    expect(() => readFileSync(path)).toThrow();
  });

  it("rejects an unknown model when only the thinking level changes", async () => {
    const path = configPath();
    vi.stubEnv("PI_WORKER_MODEL_CONFIG", path);
    vi.stubEnv("PI_WORKER_MODEL", "");
    const saved = { provider: "opencode-go", model: "deepseek-flash", thinkingLevel: "low" };
    writeFileSync(path, JSON.stringify(saved));
    const pi = createMockPi();
    const ctx = createMockCommandContext();
    ctx.modelRegistry.find = vi.fn(() => undefined);
    await workerModelExtension(pi);

    await getCommandHandler(pi, "worker-model")("thinking high", ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "Global worker model not found: opencode-go/deepseek-flash. Run /worker-model to replace it.",
      "error",
    );
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(saved);
  });

  it("warns and keeps the config when PI_WORKER_MODEL overrides it", async () => {
    const path = configPath();
    vi.stubEnv("PI_WORKER_MODEL_CONFIG", path);
    vi.stubEnv("PI_WORKER_MODEL", "opencode-go/glm-5.3-flash");
    const pi = createMockPi();
    const ctx = createMockCommandContext();
    await workerModelExtension(pi);

    await getCommandHandler(pi, "worker-model")("synthetic/other", ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("PI_WORKER_MODEL is overriding"),
      "warning",
    );
    expect(() => readFileSync(path)).toThrow();
  });

  it("status reports the configured model or the unconfigured error", async () => {
    const path = configPath();
    vi.stubEnv("PI_WORKER_MODEL_CONFIG", path);
    vi.stubEnv("PI_WORKER_MODEL", "");
    const pi = createMockPi();
    const ctx = createMockCommandContext();
    await workerModelExtension(pi);

    await getCommandHandler(pi, "worker-model")("status", ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("not configured"), "error");

    const { saveWorkerModelConfig } = await import("../../lib/worker-model.ts");
    await saveWorkerModelConfig(
      { provider: "synthetic", model: "hf:zai-org/GLM-5.3-Flash", thinkingLevel: "high" },
      path,
    );

    await getCommandHandler(pi, "worker-model")("status", ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "Global worker model is synthetic/hf:zai-org/GLM-5.3-Flash (high, config).",
      "info",
    );
  });
});

function matchesPickerKey(data: string, keybinding: string): boolean {
  const keys: Record<string, string[]> = {
    "tui.select.up": ["\u001b[A"],
    "tui.select.down": ["\u001b[B"],
    "tui.select.confirm": ["\r"],
    "tui.select.cancel": ["\u001b"],
  };
  return (keys[keybinding] ?? []).includes(data);
}
