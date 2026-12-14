import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  loadSmallModelConfig,
  parseSmallModelSpec,
  resolveSmallModel,
  resolveSmallModelConfigPath,
  saveSmallModelConfig,
} from "../../lib/small-model.ts";
import { createMockCommandContext, createMockModel } from "../mocks/context-mocks.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true });
  temporaryDirectories.length = 0;
});

describe("small-model config", () => {
  it("parses provider/model specs while preserving slashes in model ids", () => {
    expect(parseSmallModelSpec("openrouter/anthropic/claude-haiku")).toEqual({
      provider: "openrouter",
      model: "anthropic/claude-haiku",
    });
  });

  it.each(["", "synthetic", "/model", "provider/"])("rejects invalid model spec %j", (spec) => {
    expect(parseSmallModelSpec(spec)).toBeUndefined();
  });

  it("uses the Pi agent directory by default", () => {
    expect(resolveSmallModelConfigPath({}, "/home/zero/.pi/agent")).toBe(
      "/home/zero/.pi/agent/small-model.json",
    );
  });

  it("uses a trimmed PI_SMALL_MODEL_CONFIG override", () => {
    expect(
      resolveSmallModelConfigPath({ PI_SMALL_MODEL_CONFIG: "  /tmp/pi-small.json  " }, "/ignored"),
    ).toBe("/tmp/pi-small.json");
  });

  it("loads and validates the global config file", () => {
    const path = temporaryConfigPath();
    writeFileSync(
      path,
      JSON.stringify({
        provider: "synthetic",
        model: "syn:small:text",
        thinkingLevel: "minimal",
      }),
    );

    expect(loadSmallModelConfig({ configPath: path, env: {} })).toEqual({
      config: {
        provider: "synthetic",
        model: "syn:small:text",
        thinkingLevel: "minimal",
      },
      source: "config",
    });
  });

  it("uses PI_SMALL_MODEL as a process-level override", () => {
    const path = temporaryConfigPath();
    writeFileSync(
      path,
      JSON.stringify({ provider: "synthetic", model: "syn:small:text", thinkingLevel: "low" }),
    );

    expect(
      loadSmallModelConfig({
        configPath: path,
        env: {
          PI_SMALL_MODEL: "openrouter/google/gemini-flash",
          PI_SMALL_MODEL_THINKING: "off",
        },
      }),
    ).toEqual({
      config: {
        provider: "openrouter",
        model: "google/gemini-flash",
        thinkingLevel: "off",
      },
      source: "environment",
    });
  });

  it("honors PI_SMALL_MODEL_THINKING without PI_SMALL_MODEL", () => {
    const path = temporaryConfigPath();
    writeFileSync(
      path,
      JSON.stringify({ provider: "synthetic", model: "syn:small:text", thinkingLevel: "high" }),
    );

    expect(
      loadSmallModelConfig({
        configPath: path,
        env: { PI_SMALL_MODEL_THINKING: "off" },
      }),
    ).toEqual({
      config: {
        provider: "synthetic",
        model: "syn:small:text",
        thinkingLevel: "off",
      },
      source: "config",
    });
  });

  it("keeps the configured thinking level when only PI_SMALL_MODEL is set", () => {
    const path = temporaryConfigPath();
    writeFileSync(
      path,
      JSON.stringify({ provider: "synthetic", model: "syn:small:text", thinkingLevel: "off" }),
    );

    expect(
      loadSmallModelConfig({
        configPath: path,
        env: { PI_SMALL_MODEL: "p/m" },
      }),
    ).toEqual({
      config: { provider: "p", model: "m", thinkingLevel: "off" },
      source: "environment",
    });
  });

  it("uses the default level when PI_SMALL_MODEL is set and no config file exists", () => {
    const path = temporaryConfigPath();

    expect(loadSmallModelConfig({ configPath: path, env: { PI_SMALL_MODEL: "p/m" } })).toEqual({
      config: { provider: "p", model: "m", thinkingLevel: "minimal" },
      source: "environment",
    });
  });

  it("treats an empty PI_SMALL_MODEL_THINKING as unset", () => {
    const path = temporaryConfigPath();
    writeFileSync(
      path,
      JSON.stringify({ provider: "synthetic", model: "syn:small:text", thinkingLevel: "low" }),
    );

    expect(
      loadSmallModelConfig({
        configPath: path,
        env: { PI_SMALL_MODEL: "p/m", PI_SMALL_MODEL_THINKING: "  " },
      }).config.thinkingLevel,
    ).toBe("low");
  });

  it("rejects an invalid PI_SMALL_MODEL value even when a config file exists", () => {
    const path = temporaryConfigPath();
    writeFileSync(
      path,
      JSON.stringify({ provider: "synthetic", model: "syn:small:text", thinkingLevel: "low" }),
    );

    expect(() =>
      loadSmallModelConfig({ configPath: path, env: { PI_SMALL_MODEL: "nonsense" } }),
    ).toThrow(`Invalid PI_SMALL_MODEL value "nonsense"`);
  });

  it("rejects an invalid PI_SMALL_MODEL_THINKING value before reading the file", () => {
    const path = temporaryConfigPath();

    expect(() =>
      loadSmallModelConfig({
        configPath: path,
        env: { PI_SMALL_MODEL_THINKING: "extreme" },
      }),
    ).toThrow(`Invalid PI_SMALL_MODEL_THINKING value "extreme"`);
  });

  it("does not read the config file when both environment variables are set", () => {
    const path = temporaryConfigPath();

    expect(
      loadSmallModelConfig({
        configPath: path,
        env: { PI_SMALL_MODEL: "p/m", PI_SMALL_MODEL_THINKING: "low" },
      }),
    ).toEqual({
      config: { provider: "p", model: "m", thinkingLevel: "low" },
      source: "environment",
    });
  });

  it("reports a missing config with an actionable error", () => {
    const path = temporaryConfigPath();

    expect(() => loadSmallModelConfig({ configPath: path, env: {} })).toThrow("Run /smallmodel");
  });

  it("rejects malformed config without silently falling back", () => {
    const path = temporaryConfigPath();
    writeFileSync(path, JSON.stringify({ provider: "synthetic", model: "" }));

    expect(() => loadSmallModelConfig({ configPath: path, env: {} })).toThrow(
      "Invalid global small model config",
    );
  });

  it("writes config atomically with owner-only permissions", () => {
    const path = temporaryConfigPath();

    saveSmallModelConfig(
      { provider: "synthetic", model: "syn:small:text", thinkingLevel: "minimal" },
      path,
    );

    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      provider: "synthetic",
      model: "syn:small:text",
      thinkingLevel: "minimal",
    });
  });
});

describe("resolveSmallModel", () => {
  it("resolves the configured text model and credentials", async () => {
    const path = configuredPath();
    const ctx = createMockCommandContext();
    const smallModel = createMockModel({
      id: "syn:small:text",
      provider: "synthetic",
      reasoning: true,
    });
    ctx.modelRegistry.find = vi.fn(() => smallModel);
    ctx.modelRegistry.getApiKeyAndHeaders = vi.fn(async () => ({
      ok: true as const,
      apiKey: "small-key",
      headers: { "x-test": "yes" },
      env: { SYNTHETIC_API_KEY: "small-key" },
    }));

    const resolved = await resolveSmallModel(ctx, { configPath: path, env: {} });

    expect(ctx.modelRegistry.find).toHaveBeenCalledWith("synthetic", "syn:small:text");
    expect(ctx.modelRegistry.getApiKeyAndHeaders).toHaveBeenCalledWith(smallModel);
    expect(resolved).toEqual({
      model: smallModel,
      auth: {
        apiKey: "small-key",
        headers: { "x-test": "yes" },
        env: { SYNTHETIC_API_KEY: "small-key" },
      },
      config: {
        provider: "synthetic",
        model: "syn:small:text",
        thinkingLevel: "minimal",
      },
      source: "config",
      reasoning: "minimal",
    });
  });

  it("adds per-session routing headers for an OpenCode small model", async () => {
    const path = modelConfigPath("opencode-go", "glm-5.3-flash");
    const ctx = createMockCommandContext();
    const smallModel = createMockModel({
      id: "glm-5.3-flash",
      provider: "opencode-go",
      baseUrl: "https://opencode.ai/zen/go/v1",
    });
    ctx.modelRegistry.find = vi.fn(() => smallModel);
    ctx.modelRegistry.getApiKeyAndHeaders = vi.fn(async () => ({
      ok: true as const,
      apiKey: "opencode-key",
      headers: { "x-auth-source": "oauth" },
    }));
    ctx.sessionManager.getSessionId = vi.fn(() => "session-123");

    const resolved = await resolveSmallModel(ctx, { configPath: path, env: {} });

    expect(resolved.auth.headers).toEqual({
      "x-opencode-session": "session-123",
      "x-opencode-client": "pi",
      "x-auth-source": "oauth",
    });
  });

  it("adds OpenCode headers for a custom provider using the OpenCode host", async () => {
    const path = modelConfigPath("custom", "flash");
    const ctx = createMockCommandContext();
    ctx.modelRegistry.find = vi.fn(() =>
      createMockModel({
        id: "flash",
        provider: "custom",
        baseUrl: "https://opencode.ai/custom/v1",
      }),
    );
    ctx.sessionManager.getSessionId = vi.fn(() => "session-custom");

    const resolved = await resolveSmallModel(ctx, { configPath: path, env: {} });

    expect(resolved.auth.headers).toEqual({
      "x-opencode-session": "session-custom",
      "x-opencode-client": "pi",
    });
  });

  it("preserves explicitly configured OpenCode header overrides", async () => {
    const path = modelConfigPath("opencode", "free-model");
    const ctx = createMockCommandContext();
    ctx.modelRegistry.find = vi.fn(() =>
      createMockModel({
        id: "free-model",
        provider: "opencode",
        baseUrl: "https://opencode.ai/zen/v1",
      }),
    );
    ctx.modelRegistry.getApiKeyAndHeaders = vi.fn(async () => ({
      ok: true as const,
      apiKey: "opencode-key",
      headers: {
        "x-opencode-session": "configured-session",
        "x-opencode-client": "configured-client",
      },
    }));

    const resolved = await resolveSmallModel(ctx, { configPath: path, env: {} });

    expect(resolved.auth.headers).toEqual({
      "x-opencode-session": "configured-session",
      "x-opencode-client": "configured-client",
    });
  });

  it("does not fall back to the active model when the configured model is missing", async () => {
    const ctx = createMockCommandContext();
    ctx.modelRegistry.find = vi.fn(() => undefined);

    await expect(resolveSmallModel(ctx, { configPath: configuredPath(), env: {} })).rejects.toThrow(
      "Global small model not found",
    );
    expect(ctx.modelRegistry.getApiKeyAndHeaders).not.toHaveBeenCalled();
  });

  it("tells the user to unset PI_SMALL_MODEL when the environment model is missing", async () => {
    const ctx = createMockCommandContext();
    ctx.modelRegistry.find = vi.fn(() => undefined);

    const result = resolveSmallModel(ctx, {
      configPath: configuredPath(),
      env: { PI_SMALL_MODEL: "missing/nope" },
    });

    await expect(result).rejects.toThrow(
      "Global small model not found: missing/nope. Unset PI_SMALL_MODEL or set it to a registered model.",
    );
  });

  it("keeps the /smallmodel advice when the saved config names a missing model", async () => {
    const ctx = createMockCommandContext();
    ctx.modelRegistry.find = vi.fn(() => undefined);

    await expect(resolveSmallModel(ctx, { configPath: configuredPath(), env: {} })).rejects.toThrow(
      "Run /smallmodel to replace it.",
    );
  });

  it("rejects a configured model that cannot accept text", async () => {
    const ctx = createMockCommandContext();
    ctx.modelRegistry.find = vi.fn(() => createMockModel({ input: ["image"] }));

    await expect(resolveSmallModel(ctx, { configPath: configuredPath(), env: {} })).rejects.toThrow(
      "does not accept text",
    );
  });

  it("does not fall back when the configured model has no credentials", async () => {
    const ctx = createMockCommandContext();
    ctx.modelRegistry.find = vi.fn(() =>
      createMockModel({
        id: "syn:small:text",
        provider: "synthetic",
      }),
    );
    ctx.modelRegistry.getApiKeyAndHeaders = vi.fn(async () => ({
      ok: false,
      error: "no key",
    }));

    await expect(resolveSmallModel(ctx, { configPath: configuredPath(), env: {} })).rejects.toThrow(
      "No credentials for global small model",
    );
  });

  it("accepts a virtual model whose provider resolves no API key", async () => {
    const ctx = createMockCommandContext();
    const virtualModel = createMockModel({
      id: "glm-flash-fallback",
      provider: "virtual-models",
      api: "pi-virtual",
      reasoning: true,
    });
    ctx.modelRegistry.find = vi.fn(() => virtualModel);
    ctx.modelRegistry.getApiKeyAndHeaders = vi.fn(async () => ({ ok: true as const }));

    const resolved = await resolveSmallModel(ctx, {
      configPath: modelConfigPath("virtual-models", "glm-flash-fallback"),
      env: {},
    });

    expect(resolved.model).toBe(virtualModel);
    expect(resolved.auth).toEqual({ sessionId: "test-session" });
    expect(resolved.reasoning).toBe("minimal");
  });

  it("passes the session id so a routed OpenCode model gets its session header", async () => {
    const ctx = createMockCommandContext();
    ctx.sessionManager.getSessionId = vi.fn(() => "session-1");
    ctx.modelRegistry.find = vi.fn(() =>
      createMockModel({ id: "glm-flash-fallback", provider: "virtual-models", api: "pi-virtual" }),
    );
    ctx.modelRegistry.getApiKeyAndHeaders = vi.fn(async () => ({ ok: true as const }));

    const resolved = await resolveSmallModel(ctx, {
      configPath: modelConfigPath("virtual-models", "glm-flash-fallback"),
      env: {},
    });

    expect(resolved.auth).toEqual({ sessionId: "session-1" });
  });

  it("rejects the worker-only virtual model", async () => {
    const ctx = createMockCommandContext();
    ctx.modelRegistry.find = vi.fn(() =>
      createMockModel({ id: "worker-auto-v1", provider: "virtual-models", api: "pi-virtual" }),
    );
    ctx.modelRegistry.getApiKeyAndHeaders = vi.fn(async () => ({ ok: true as const }));

    await expect(
      resolveSmallModel(ctx, {
        configPath: modelConfigPath("virtual-models", "worker-auto-v1"),
        env: {},
      }),
    ).rejects.toThrow(
      "Global small model virtual-models/worker-auto-v1 routes only in worker sessions. Run /smallmodel to replace it.",
    );
  });

  it("rejects a virtual model whose provider auth fails", async () => {
    const ctx = createMockCommandContext();
    ctx.modelRegistry.find = vi.fn(() =>
      createMockModel({ id: "glm-flash-fallback", provider: "virtual-models", api: "pi-virtual" }),
    );
    ctx.modelRegistry.getApiKeyAndHeaders = vi.fn(async () => ({
      ok: false as const,
      error: "no auth",
    }));

    await expect(
      resolveSmallModel(ctx, {
        configPath: modelConfigPath("virtual-models", "glm-flash-fallback"),
        env: {},
      }),
    ).rejects.toThrow("No credentials for global small model");
  });

  it("omits reasoning for a non-reasoning model", async () => {
    const ctx = createMockCommandContext();
    ctx.modelRegistry.find = vi.fn(() =>
      createMockModel({
        id: "syn:small:text",
        provider: "synthetic",
        reasoning: false,
      }),
    );

    const resolved = await resolveSmallModel(ctx, { configPath: configuredPath(), env: {} });

    expect(resolved.reasoning).toBeUndefined();
  });

  it("omits reasoning when PI_SMALL_MODEL_THINKING turns thinking off for a saved model", async () => {
    const path = temporaryConfigPath();
    writeFileSync(
      path,
      JSON.stringify({ provider: "synthetic", model: "syn:small:text", thinkingLevel: "high" }),
    );
    const ctx = createMockCommandContext();
    ctx.modelRegistry.find = vi.fn(() =>
      createMockModel({
        id: "syn:small:text",
        provider: "synthetic",
        reasoning: true,
      }),
    );

    const resolved = await resolveSmallModel(ctx, {
      configPath: path,
      env: { PI_SMALL_MODEL_THINKING: "off" },
    });

    expect(resolved.config.thinkingLevel).toBe("off");
    expect(resolved.reasoning).toBeUndefined();
    expect(resolved.source).toBe("config");
  });

  it("omits reasoning when the thinking level is off", async () => {
    const path = temporaryConfigPath();
    writeFileSync(
      path,
      JSON.stringify({ provider: "synthetic", model: "syn:small:text", thinkingLevel: "off" }),
    );
    const ctx = createMockCommandContext();
    ctx.modelRegistry.find = vi.fn(() =>
      createMockModel({
        id: "syn:small:text",
        provider: "synthetic",
        reasoning: true,
      }),
    );

    const resolved = await resolveSmallModel(ctx, { configPath: path, env: {} });

    expect(resolved.config.thinkingLevel).toBe("off");
    expect(resolved.reasoning).toBeUndefined();
  });
});

function temporaryConfigPath(): string {
  const directory = mkdtempSync(join(tmpdir(), "pi-small-model-"));
  temporaryDirectories.push(directory);
  return join(directory, "small-model.json");
}

function configuredPath(): string {
  return modelConfigPath("synthetic", "syn:small:text");
}

function modelConfigPath(provider: string, model: string): string {
  const path = temporaryConfigPath();
  writeFileSync(
    path,
    JSON.stringify({
      provider,
      model,
      thinkingLevel: "minimal",
    }),
  );
  return path;
}
