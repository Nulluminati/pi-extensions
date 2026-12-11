import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import handoffExtension from "../../extensions/handoff/handoff.ts";
import { generateSummary } from "../../extensions/handoff/src/summary.ts";
import { createMockCommandContext, createMockModel } from "../mocks/context-mocks.ts";
import { mockFn } from "../mocks/mock-types.ts";
import { createMockPi } from "../mocks/pi-mocks.ts";
import {
  fakeKeybindings,
  fakeTui,
  firstContentText,
  fixtureAs,
  getCommandHandler,
  getEventHandler,
  sessionEntries,
} from "../mocks/test-helpers.ts";

// test/setup/pi-coding-agent.ts stubs the package; the session manager is real.
const { SessionManager } = await vi.importActual<typeof import("@earendil-works/pi-coding-agent")>(
  "@earendil-works/pi-coding-agent",
);

vi.mock("@earendil-works/pi-ai/compat", () => ({
  completeSimple: vi.fn(),
}));

function buildBranch(): unknown[] {
  return [
    {
      type: "message",
      message: {
        role: "user",
        content: [{ type: "text", text: "Refactor the auth middleware" }],
      },
    },
    {
      type: "message",
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "I moved the token validation into a dedicated function and added unit tests.",
          },
        ],
      },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "bash",
        content: [{ type: "text", text: "Tests passed" }],
      },
    },
  ];
}

async function runHandoff(
  mockPi: ReturnType<typeof createMockPi>,
  mockCtx: ReturnType<typeof createMockCommandContext>,
  args: string,
) {
  await handoffExtension(mockPi);
  const handler = getCommandHandler(mockPi, "handoff");
  await handler(args, mockCtx);
}

describe("handoff-extension", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("PI_SMALL_MODEL", "test-provider/test-model");
    vi.stubEnv("PI_SMALL_MODEL_THINKING", "minimal");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe("file structure", () => {
    it("keeps one discoverable entrypoint and implementation modules under src", async () => {
      const extensionDir = resolve(import.meta.dirname, "../../extensions/handoff");
      const rootEntries = await readdir(extensionDir, { withFileTypes: true });
      const rootTypeScriptFiles = rootEntries
        .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
        .map((entry) => entry.name);
      const sourceFiles = await readdir(resolve(extensionDir, "src"));

      expect(rootTypeScriptFiles).toEqual(["handoff.ts"]);
      expect(sourceFiles.filter((file) => file.endsWith(".ts"))).toHaveLength(3);
    });
  });

  it("registers /handoff command", async () => {
    const mockPi = createMockPi();
    await handoffExtension(mockPi);
    expect(mockPi.registerCommand).toHaveBeenCalledTimes(1);
    expect(mockPi.registerCommand).toHaveBeenCalledWith(
      "handoff",
      expect.objectContaining({
        description: "Summarize the current session and start a new focused session",
        handler: expect.any(Function),
      }),
    );
  });

  it("drafts a summary when called without a goal", async () => {
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    mockCustomResolvesOnDone(mockCtx);
    const setupSessionManager = SessionManager.inMemory();
    vi.spyOn(setupSessionManager, "appendSessionInfo");
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildBranch()));
    mockCtx.sessionManager.getSessionFile = vi.fn(() => "/sessions/old.json");
    mockCtx.ui.editor = vi.fn(() => Promise.resolve("edited summary"));
    mockCtx.newSession = vi.fn(
      async (options: Parameters<ExtensionCommandContext["newSession"]>[0]) => {
        await options?.setup?.(setupSessionManager);
        return { cancelled: false };
      },
    );

    const { completeSimple } = await import("@earendil-works/pi-ai/compat");
    vi.mocked(completeSimple).mockResolvedValue(
      fauxAssistantMessage([{ type: "text", text: "summary text" }]),
    );

    await runHandoff(mockPi, mockCtx, "");

    // Only the loading modal opens — no goal prompt.
    expect(mockCtx.ui.custom).toHaveBeenCalledTimes(1);
    expect(mockCtx.ui.editor).toHaveBeenCalledWith("Review handoff prompt", "summary text");
    // The summary prompt omits the goal line and steers from the transcript.
    const request = firstContentText(vi.mocked(completeSimple).mock.calls[0][1].messages[0]) ?? "";
    expect(request).not.toContain("Goal for the new session");
    // The session falls back to the generic name.
    expect(setupSessionManager.appendSessionInfo).toHaveBeenCalledWith("Handoff session");
  });

  it("errors when goal exceeds max length", async () => {
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();

    await runHandoff(mockPi, mockCtx, "x".repeat(4001));

    expect(mockCtx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("too long"), "warning");
    expect(mockCtx.newSession).not.toHaveBeenCalled();
  });

  it("errors when the global small model is unavailable without using the active model", async () => {
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    mockCustomResolvesOnDone(mockCtx);
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildBranch()));
    mockCtx.modelRegistry.find = vi.fn(() => undefined);

    await runHandoff(mockPi, mockCtx, "finish the refactor");

    expect(mockCtx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Global small model not found"),
      "error",
    );
    const { completeSimple } = await import("@earendil-works/pi-ai/compat");
    expect(completeSimple).not.toHaveBeenCalled();
  });

  it("errors when there is no conversation to hand off", async () => {
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries([]));

    await runHandoff(mockPi, mockCtx, "finish the refactor");

    expect(mockCtx.ui.notify).toHaveBeenCalledWith("No conversation to hand off.", "error");
  });

  it("shows an inline loading modal while the summary is generating", async () => {
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildBranch()));
    mockCtx.sessionManager.getSessionFile = vi.fn(() => "/sessions/old.json");
    mockCtx.ui.editor = vi.fn(() => Promise.resolve("edited summary"));

    let modalComponent: { render(width: number): string[] } | undefined;
    // biome-ignore lint/suspicious/noExplicitAny: test mock
    mockCtx.ui.custom = mockFn((factory: any) => {
      return new Promise((resolve) => {
        modalComponent = factory(fakeTui(), mockCtx.ui.theme, {}, resolve);
      });
    });

    const { completeSimple } = await import("@earendil-works/pi-ai/compat");
    vi.mocked(completeSimple).mockResolvedValue(
      fauxAssistantMessage([{ type: "text", text: "summary text" }]),
    );

    await runHandoff(mockPi, mockCtx, "finish the refactor");

    expect(modalComponent).toBeDefined();
    const rendered = modalComponent?.render(80).join("\n") ?? "";
    expect(rendered).toContain("Handoff");
    expect(rendered).toContain("Generating summary…");
    expect(mockCtx.ui.setStatus).not.toHaveBeenCalled();
    expect(mockCtx.ui.editor).toHaveBeenCalledWith("Review handoff prompt", "summary text");
  });

  it("prioritizes recent transcript segments when the transcript exceeds the budget", async () => {
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    mockCustomResolvesOnDone(mockCtx);
    mockCtx.sessionManager.getBranch = vi.fn(() =>
      sessionEntries([
        {
          type: "message",
          message: {
            role: "user",
            content: [{ type: "text", text: `EARLY_MARKER ${"x".repeat(1200)}` }],
          },
        },
        ...Array.from({ length: 35 }, (_, index) => ({
          type: "message",
          message: {
            role: "assistant",
            content: [
              {
                type: "text",
                text: `${index === 15 ? "MID_BUDGET_MARKER" : `middle-${index}`} ${"x".repeat(1200)}`,
              },
            ],
          },
        })),
        {
          type: "message",
          message: {
            role: "user",
            content: [{ type: "text", text: "RECENT_MARKER finish this work" }],
          },
        },
      ]),
    );
    mockCtx.ui.editor = vi.fn(() => Promise.resolve(undefined));

    const { completeSimple } = await import("@earendil-works/pi-ai/compat");
    vi.mocked(completeSimple).mockResolvedValue(
      fauxAssistantMessage([{ type: "text", text: "summary text" }]),
    );

    await runHandoff(mockPi, mockCtx, "finish the refactor");

    const request = firstContentText(vi.mocked(completeSimple).mock.calls[0][1].messages[0]) ?? "";
    const transcript = request.match(
      /<conversation_transcript>\n([\s\S]*)\n<\/conversation_transcript>/,
    )?.[1];
    expect(transcript).toBeDefined();
    expect(transcript).toContain("RECENT_MARKER");
    expect(transcript).toContain("MID_BUDGET_MARKER");
    expect(transcript).not.toContain("EARLY_MARKER");
    expect(transcript?.length).toBeLessThanOrEqual(36000);
  });

  it("joins multiple text blocks in one message with newlines", async () => {
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    mockCustomResolvesOnDone(mockCtx);
    mockCtx.sessionManager.getBranch = vi.fn(() =>
      sessionEntries([
        {
          type: "message",
          message: {
            role: "user",
            content: [
              { type: "text", text: "First part." },
              { type: "text", text: "Second part." },
            ],
          },
        },
        {
          type: "message",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Done." }],
          },
        },
      ]),
    );
    mockCtx.ui.editor = vi.fn(() => Promise.resolve(undefined));

    const { completeSimple } = await import("@earendil-works/pi-ai/compat");
    vi.mocked(completeSimple).mockResolvedValue(
      fauxAssistantMessage([{ type: "text", text: "summary text" }]),
    );

    await runHandoff(mockPi, mockCtx, "finish the refactor");

    const request = firstContentText(vi.mocked(completeSimple).mock.calls[0][1].messages[0]) ?? "";
    const transcript = request.match(
      /<conversation_transcript>\n([\s\S]*)\n<\/conversation_transcript>/,
    )?.[1];
    expect(transcript).toContain("User: First part.\nSecond part.");
  });

  it("performs a full handoff with the global small model in UI mode", async () => {
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    mockCustomResolvesOnDone(mockCtx);
    const activeModel = mockCtx.model;
    const smallModel = createMockModel({
      id: "small-model",
      name: "Small Model",
      provider: "small-provider",
      reasoning: true,
    });
    vi.stubEnv("PI_SMALL_MODEL", "small-provider/small-model");
    mockCtx.modelRegistry.find = vi.fn(() => smallModel);
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildBranch()));
    mockCtx.sessionManager.getSessionFile = vi.fn(() => "/sessions/old.json");
    mockCtx.ui.editor = vi.fn(() => Promise.resolve("edited summary"));

    const { completeSimple } = await import("@earendil-works/pi-ai/compat");
    vi.mocked(completeSimple).mockResolvedValue(
      fauxAssistantMessage([{ type: "text", text: "summary text" }]),
    );

    await runHandoff(mockPi, mockCtx, "finish the refactor");

    expect(completeSimple).toHaveBeenCalledWith(
      smallModel,
      expect.objectContaining({
        systemPrompt: expect.stringContaining("handoff summaries"),
        messages: [
          expect.objectContaining({
            role: "user",
            content: [{ type: "text", text: expect.stringContaining("finish the refactor") }],
          }),
        ],
      }),
      expect.objectContaining({ apiKey: "test-key", maxTokens: 2048, reasoning: "minimal" }),
    );
    expect(completeSimple).not.toHaveBeenCalledWith(
      activeModel,
      expect.anything(),
      expect.anything(),
    );

    expect(mockCtx.ui.editor).toHaveBeenCalledWith("Review handoff prompt", "summary text");
    expect(mockCtx.newSession).toHaveBeenCalledWith(
      expect.objectContaining({
        parentSession: "/sessions/old.json",
        setup: expect.any(Function),
        withSession: expect.any(Function),
      }),
    );
    expect(mockPi.setSessionName).not.toHaveBeenCalled();
  });

  it("records the summary request's usage in the old session before the new one starts", async () => {
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    mockCustomResolvesOnDone(mockCtx);
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildBranch()));
    mockCtx.ui.editor = vi.fn(() => Promise.resolve("edited summary"));
    const usage = {
      input: 900,
      output: 120,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1020,
      cost: { input: 0.009, output: 0.003, cacheRead: 0, cacheWrite: 0, total: 0.012 },
    };
    const { completeSimple } = await import("@earendil-works/pi-ai/compat");
    vi.mocked(completeSimple).mockResolvedValue({
      ...fauxAssistantMessage([{ type: "text", text: "summary text" }]),
      provider: "small-provider",
      model: "small-model",
      usage,
    });

    await runHandoff(mockPi, mockCtx, "finish the refactor");

    expect(mockPi.appendUsage).toHaveBeenCalledOnce();
    expect(mockPi.appendUsage).toHaveBeenCalledWith({
      kind: "handoff_summary",
      provider: "small-provider",
      model: "small-model",
      usage,
    });
    expect(mockPi.appendUsage.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(mockCtx.newSession).mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("records the usage of a summary request that returns no text", async () => {
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    mockCustomResolvesOnDone(mockCtx);
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildBranch()));
    const { completeSimple } = await import("@earendil-works/pi-ai/compat");
    vi.mocked(completeSimple).mockResolvedValue({
      ...fauxAssistantMessage([]),
      provider: "small-provider",
      model: "small-model",
      usage: {
        input: 900,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 900,
        cost: { input: 0.009, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.009 },
      },
    });

    await runHandoff(mockPi, mockCtx, "finish the refactor");

    expect(mockCtx.newSession).not.toHaveBeenCalled();
    expect(mockPi.appendUsage).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "handoff_summary", model: "small-model" }),
    );
  });

  it("uses only replacement-session APIs after creating the new session", async () => {
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    mockCustomResolvesOnDone(mockCtx);
    const replacementCtx = {
      ...createMockCommandContext(),
      sendMessage: vi.fn(),
      sendUserMessage: vi.fn(),
    };
    const setupSessionManager = SessionManager.inMemory();
    vi.spyOn(setupSessionManager, "appendSessionInfo");
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildBranch()));
    mockCtx.sessionManager.getSessionFile = vi.fn(() => "/sessions/old.json");
    mockCtx.ui.editor = vi.fn(() => Promise.resolve("edited summary"));
    mockCtx.ui.notify = vi.fn(() => {
      throw new Error("stale command ctx");
    });
    mockPi.setSessionName = vi.fn(() => {
      throw new Error("stale extension API");
    });
    mockCtx.newSession = vi.fn(
      async (options: Parameters<ExtensionCommandContext["newSession"]>[0]) => {
        await options?.setup?.(setupSessionManager);
        await options?.withSession?.(replacementCtx);
        return { cancelled: false };
      },
    );

    const { completeSimple } = await import("@earendil-works/pi-ai/compat");
    vi.mocked(completeSimple).mockResolvedValue(
      fauxAssistantMessage([{ type: "text", text: "summary text" }]),
    );

    await expect(runHandoff(mockPi, mockCtx, "finish the refactor")).resolves.toBeUndefined();

    expect(setupSessionManager.appendSessionInfo).toHaveBeenCalledWith("Finish the refactor");
    expect(replacementCtx.ui.setEditorText).toHaveBeenCalledWith("edited summary");
    expect(replacementCtx.ui.notify).toHaveBeenCalledWith(
      "Handoff ready. Press Enter to continue in the new session.",
      "info",
    );
    expect(mockPi.setSessionName).not.toHaveBeenCalled();
    expect(mockCtx.ui.notify).not.toHaveBeenCalled();
  });

  // Pi takes over process.stdout in non-interactive modes and forwards it to
  // stderr, so an extension cannot print the summary to stdout.
  it.each(["print", "json"] as const)(
    "reports that handoff needs an interactive session in %s mode",
    async (mode) => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      mockCtx.hasUI = false;
      mockCtx.mode = mode;
      mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildBranch()));

      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const { completeSimple } = await import("@earendil-works/pi-ai/compat");

      await runHandoff(mockPi, mockCtx, "finish the refactor");

      expect(errorSpy).toHaveBeenCalledWith(
        "handoff needs an interactive session (TUI or RPC mode).",
      );
      expect(logSpy).not.toHaveBeenCalled();
      expect(completeSimple).not.toHaveBeenCalled();
      expect(mockCtx.newSession).not.toHaveBeenCalled();
      expect(mockPi.setSessionName).not.toHaveBeenCalled();

      logSpy.mockRestore();
      errorSpy.mockRestore();
    },
  );

  it("cancels when the editor is dismissed", async () => {
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    mockCustomResolvesOnDone(mockCtx);
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildBranch()));
    mockCtx.ui.editor = vi.fn(() => Promise.resolve(undefined));

    const { completeSimple } = await import("@earendil-works/pi-ai/compat");
    vi.mocked(completeSimple).mockResolvedValue(
      fauxAssistantMessage([{ type: "text", text: "summary text" }]),
    );

    await runHandoff(mockPi, mockCtx, "finish the refactor");

    expect(mockCtx.ui.notify).toHaveBeenCalledWith("Handoff cancelled.", "info");
    expect(mockCtx.newSession).not.toHaveBeenCalled();
  });

  it("notifies on LLM error and does not create a session", async () => {
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    mockCustomResolvesOnDone(mockCtx);
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildBranch()));

    const { completeSimple } = await import("@earendil-works/pi-ai/compat");
    vi.mocked(completeSimple).mockRejectedValue(new Error("rate limited"));

    await runHandoff(mockPi, mockCtx, "finish the refactor");

    expect(mockCtx.ui.notify).toHaveBeenCalledWith(
      "Failed to generate handoff summary: rate limited",
      "error",
    );
    expect(mockCtx.newSession).not.toHaveBeenCalled();
  });

  it("notifies when the model returns empty content", async () => {
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    mockCustomResolvesOnDone(mockCtx);
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildBranch()));

    const { completeSimple } = await import("@earendil-works/pi-ai/compat");
    vi.mocked(completeSimple).mockResolvedValue(fauxAssistantMessage([]));

    await runHandoff(mockPi, mockCtx, "finish the refactor");

    expect(mockCtx.ui.notify).toHaveBeenCalledWith(
      "Model returned an empty handoff summary.",
      "error",
    );
  });

  it("notifies with the provider error when the request fails", async () => {
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    mockCustomResolvesOnDone(mockCtx);
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildBranch()));

    const { completeSimple } = await import("@earendil-works/pi-ai/compat");
    vi.mocked(completeSimple).mockResolvedValue(
      fauxAssistantMessage([], {
        stopReason: "error",
        errorMessage: "401 Unauthorized: invalid api key",
      }),
    );

    await runHandoff(mockPi, mockCtx, "finish the refactor");

    expect(mockCtx.ui.notify).toHaveBeenCalledWith(
      "Failed to generate handoff summary: 401 Unauthorized: invalid api key",
      "error",
    );
    expect(mockCtx.newSession).not.toHaveBeenCalled();
  });

  it("notifies with the stop reason when an aborted request has no error message", async () => {
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    mockCustomResolvesOnDone(mockCtx);
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildBranch()));

    const { completeSimple } = await import("@earendil-works/pi-ai/compat");
    vi.mocked(completeSimple).mockResolvedValue(
      fauxAssistantMessage([], { stopReason: "aborted" }),
    );

    await runHandoff(mockPi, mockCtx, "finish the refactor");

    expect(mockCtx.ui.notify).toHaveBeenCalledWith(
      "Failed to generate handoff summary: aborted",
      "error",
    );
    expect(mockCtx.newSession).not.toHaveBeenCalled();
  });

  describe("non-TUI dialog modes", () => {
    // rpc-mode.js implements ui.custom() as `async custom() { return undefined; }`
    // while hasUI stays true, so the modal must be gated on ctx.mode.
    function mockCtxWithoutCustomModal() {
      const mockCtx = createMockCommandContext();
      mockCtx.mode = "rpc";
      mockCtx.ui.custom = mockFn(async () => undefined);
      mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildBranch()));
      mockCtx.sessionManager.getSessionFile = vi.fn(() => "/sessions/old.json");
      mockCtx.ui.editor = vi.fn(() => Promise.resolve("edited summary"));
      mockCtx.newSession = vi.fn(() => Promise.resolve({ cancelled: false }));
      return mockCtx;
    }

    it("completes the handoff in RPC mode without the custom modal", async () => {
      const mockPi = createMockPi();
      const mockCtx = mockCtxWithoutCustomModal();

      const { completeSimple } = await import("@earendil-works/pi-ai/compat");
      vi.mocked(completeSimple).mockResolvedValue(
        fauxAssistantMessage([{ type: "text", text: "summary text" }]),
      );

      await expect(runHandoff(mockPi, mockCtx, "finish the refactor")).resolves.toBeUndefined();

      expect(mockCtx.ui.custom).not.toHaveBeenCalled();
      expect(mockCtx.ui.editor).toHaveBeenCalledWith("Review handoff prompt", "summary text");
      expect(mockCtx.newSession).toHaveBeenCalledWith(
        expect.objectContaining({ parentSession: "/sessions/old.json" }),
      );
    });

    it("reports a summary error in RPC mode without throwing", async () => {
      const mockPi = createMockPi();
      const mockCtx = mockCtxWithoutCustomModal();

      const { completeSimple } = await import("@earendil-works/pi-ai/compat");
      vi.mocked(completeSimple).mockRejectedValue(new Error("rate limited"));

      await expect(runHandoff(mockPi, mockCtx, "finish the refactor")).resolves.toBeUndefined();

      expect(mockCtx.ui.notify).toHaveBeenCalledWith(
        "Failed to generate handoff summary: rate limited",
        "error",
      );
      expect(mockCtx.ui.editor).not.toHaveBeenCalled();
      expect(mockCtx.newSession).not.toHaveBeenCalled();
    });

    it("treats a missing custom result in TUI mode as a cancellation", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      // A mode that reports hasUI but resolves custom() to undefined.
      mockCtx.ui.custom = mockFn(async () => undefined);
      mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildBranch()));

      const { completeSimple } = await import("@earendil-works/pi-ai/compat");
      vi.mocked(completeSimple).mockResolvedValue(
        fauxAssistantMessage([{ type: "text", text: "summary text" }]),
      );

      await expect(runHandoff(mockPi, mockCtx, "finish the refactor")).resolves.toBeUndefined();

      expect(mockCtx.ui.notify).toHaveBeenCalledWith("Handoff cancelled.", "info");
      expect(mockCtx.ui.editor).not.toHaveBeenCalled();
      expect(mockCtx.newSession).not.toHaveBeenCalled();
    });
  });

  describe("summary timeout and cancellation", () => {
    it("bounds the request with a timeout signal and timeoutMs", async () => {
      const mockCtx = createMockCommandContext();
      const { completeSimple } = await import("@earendil-works/pi-ai/compat");
      vi.mocked(completeSimple).mockResolvedValue(
        fauxAssistantMessage([{ type: "text", text: "summary text" }]),
      );

      const result = await generateSummary("transcript", "goal", mockCtx, createMockPi());

      expect(result).toEqual({ ok: true, text: "summary text" });
      const options = vi.mocked(completeSimple).mock.calls[0][2];
      expect(options?.signal).toBeInstanceOf(AbortSignal);
      expect(options?.signal?.aborted).toBe(false);
      expect(options?.timeoutMs).toBe(60_000);
    });

    it("aborts the request after 60 seconds and reports a timeout", async () => {
      vi.useFakeTimers();
      const mockCtx = createMockCommandContext();
      const { completeSimple } = await import("@earendil-works/pi-ai/compat");
      vi.mocked(completeSimple).mockImplementation(
        (_model, _messages, options) =>
          new Promise((resolve) => {
            options?.signal?.addEventListener("abort", () => {
              resolve(fauxAssistantMessage([], { stopReason: "aborted" }));
            });
          }),
      );

      const pending = generateSummary("transcript", "goal", mockCtx, createMockPi());
      await vi.advanceTimersByTimeAsync(60_000);
      const result = await pending;

      expect(result).toEqual({
        ok: false,
        error: "Failed to generate handoff summary: request timed out after 60 seconds",
      });
    });

    it("aborts the request when the caller cancels, without reporting a timeout", async () => {
      const mockCtx = createMockCommandContext();
      const cancel = new AbortController();
      const { completeSimple } = await import("@earendil-works/pi-ai/compat");
      vi.mocked(completeSimple).mockImplementation(
        (_model, _messages, options) =>
          new Promise((resolve) => {
            const settleAborted = () => {
              resolve(fauxAssistantMessage([], { stopReason: "aborted" }));
            };
            // Real adapters check signal.aborted at call time; a listener on an
            // already-aborted signal never fires.
            if (options?.signal?.aborted) {
              settleAborted();
              return;
            }
            options?.signal?.addEventListener("abort", settleAborted);
          }),
      );

      const pending = generateSummary("transcript", "goal", mockCtx, createMockPi(), cancel.signal);
      cancel.abort();
      const result = await pending;

      expect(result).toEqual({
        ok: false,
        error: "Failed to generate handoff summary: aborted",
      });
    });

    it("cancels a stuck summary modal on Escape and aborts the request", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildBranch()));
      const keybindings = fakeKeybindings(
        (data, keybinding) => keybinding === "tui.select.cancel" && data === "\x1b",
      );
      let modalComponent: { handleInput(data: string): void; dispose?(): void } | undefined;
      // biome-ignore lint/suspicious/noExplicitAny: test mock
      mockCtx.ui.custom = mockFn((factory: any) => {
        return new Promise((resolve) => {
          modalComponent = factory(fakeTui(), mockCtx.ui.theme, keybindings, resolve);
        });
      });

      const { completeSimple } = await import("@earendil-works/pi-ai/compat");
      vi.mocked(completeSimple).mockImplementation(
        (_model, _messages, options) =>
          new Promise((resolve) => {
            const settleAborted = () => {
              resolve(fauxAssistantMessage([], { stopReason: "aborted" }));
            };
            // Real adapters check signal.aborted at call time; a listener on an
            // already-aborted signal never fires.
            if (options?.signal?.aborted) {
              settleAborted();
              return;
            }
            options?.signal?.addEventListener("abort", settleAborted);
          }),
      );

      const handlerRun = runHandoff(mockPi, mockCtx, "finish the refactor");
      await vi.waitFor(() => expect(modalComponent).toBeDefined());
      modalComponent?.handleInput("\x1b");
      await handlerRun;
      modalComponent?.dispose?.();

      expect(mockCtx.ui.notify).toHaveBeenCalledWith("Handoff cancelled.", "info");
      expect(mockCtx.ui.editor).not.toHaveBeenCalled();
      expect(mockCtx.newSession).not.toHaveBeenCalled();
      const options = vi.mocked(completeSimple).mock.calls[0][2];
      expect(options?.signal?.aborted).toBe(true);
    });
  });

  it("notifies when new session is cancelled", async () => {
    const mockPi = createMockPi();
    const mockCtx = createMockCommandContext();
    mockCustomResolvesOnDone(mockCtx);
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildBranch()));
    mockCtx.sessionManager.getSessionFile = vi.fn(() => "/sessions/old.json");
    mockCtx.ui.editor = vi.fn(() => Promise.resolve("edited summary"));
    mockCtx.newSession = vi.fn(() => Promise.resolve({ cancelled: true }));

    const { completeSimple } = await import("@earendil-works/pi-ai/compat");
    vi.mocked(completeSimple).mockResolvedValue(
      fauxAssistantMessage([{ type: "text", text: "summary text" }]),
    );

    await runHandoff(mockPi, mockCtx, "finish the refactor");

    expect(mockCtx.ui.notify).toHaveBeenCalledWith("New session cancelled.", "info");
  });

  describe("session replacement during handoff", () => {
    // Pi fires session_before_switch / session_shutdown on the extension's pi.on
    // handlers while the command handler is suspended on a dialog or request.
    // The ctx passed to those handlers is still valid; the captured command ctx
    // is invalidated moments later and every later ctx.ui.* access throws.
    const STALE_CTX_ERROR = "This extension ctx is stale after session replacement or reload.";

    async function fireSessionReplacement(
      mockPi: ReturnType<typeof createMockPi>,
      eventCtx: ExtensionContext,
    ): Promise<void> {
      const beforeSwitch = getEventHandler(mockPi, "session_before_switch");
      await beforeSwitch({ type: "session_before_switch", reason: "new" }, eventCtx);
      const shutdown = getEventHandler(mockPi, "session_shutdown");
      await shutdown({ type: "session_shutdown", reason: "new" }, eventCtx);
    }

    function replacementEventCtx(): ExtensionContext {
      return fixtureAs<ExtensionContext>({ ui: { notify: vi.fn() } });
    }

    async function pendUntilAborted(): Promise<void> {
      const { completeSimple } = await import("@earendil-works/pi-ai/compat");
      vi.mocked(completeSimple).mockImplementation(
        (_model, _messages, options) =>
          new Promise((resolve) => {
            const settleAborted = () => {
              resolve(fauxAssistantMessage([], { stopReason: "aborted" }));
            };
            // Real adapters check signal.aborted at call time; a listener on an
            // already-aborted signal never fires.
            if (options?.signal?.aborted) {
              settleAborted();
              return;
            }
            options?.signal?.addEventListener("abort", settleAborted);
          }),
      );
    }

    it("registers replacement watchers for the command lifetime and removes them before creating the new session", async () => {
      const mockPi = createMockPi();
      const offs: Array<Mock<() => void>> = [];
      mockPi.on = mockFn(() => {
        const off = vi.fn();
        offs.push(off);
        return off;
      });
      const mockCtx = createMockCommandContext();
      mockCustomResolvesOnDone(mockCtx);
      mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildBranch()));
      mockCtx.sessionManager.getSessionFile = vi.fn(() => "/sessions/old.json");
      mockCtx.ui.editor = vi.fn(() => Promise.resolve("edited summary"));

      const { completeSimple } = await import("@earendil-works/pi-ai/compat");
      vi.mocked(completeSimple).mockResolvedValue(
        fauxAssistantMessage([{ type: "text", text: "summary text" }]),
      );

      await runHandoff(mockPi, mockCtx, "finish the refactor");

      expect(mockPi.on).toHaveBeenCalledWith("session_before_switch", expect.any(Function));
      expect(mockPi.on).toHaveBeenCalledWith("session_shutdown", expect.any(Function));
      expect(offs).toHaveLength(2);
      const firstUnsubCall = Math.min(...offs.map((off) => off.mock.invocationCallOrder[0]));
      expect(firstUnsubCall).toBeLessThan(
        vi.mocked(mockCtx.newSession).mock.invocationCallOrder[0],
      );
    });

    it("cancels the handoff when the session is replaced while the summary modal is open", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildBranch()));
      // Pi's resetExtensionUI disposes the inline dialog during teardown
      // without calling done(). The mock holds the component so the test can
      // dispose it at the same point in the sequence.
      let modalComponent: { dispose?(): void } | undefined;
      // biome-ignore lint/suspicious/noExplicitAny: test mock
      mockCtx.ui.custom = mockFn((factory: any) => {
        return new Promise((resolve) => {
          modalComponent = factory(fakeTui(), mockCtx.ui.theme, {}, resolve);
        });
      });
      const eventCtx = replacementEventCtx();
      const { completeSimple } = await import("@earendil-works/pi-ai/compat");
      await pendUntilAborted();

      const handlerRun = runHandoff(mockPi, mockCtx, "finish the refactor");
      await vi.waitFor(() => expect(modalComponent).toBeDefined());

      // Pi's replacement sequence: extension events fire first, then
      // resetExtensionUI disposes the dialog without done().
      await fireSessionReplacement(mockPi, eventCtx);
      modalComponent?.dispose?.();

      // The watcher aborts the request instead of letting it run to the timeout.
      const options = vi.mocked(completeSimple).mock.calls[0][2];
      expect(options?.signal?.aborted).toBe(true);

      await expect(handlerRun).resolves.toBeUndefined();

      expect(eventCtx.ui.notify).toHaveBeenCalledWith("Handoff cancelled.", "info");
      expect(mockCtx.ui.editor).not.toHaveBeenCalled();
      expect(mockCtx.newSession).not.toHaveBeenCalled();
    });

    it("settles the modal when Pi disposes it without done() so the handler does not wait for the request", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildBranch()));
      // Pi's resetExtensionUI: dispose the inline dialog, never call done().
      // biome-ignore lint/suspicious/noExplicitAny: test mock
      mockCtx.ui.custom = mockFn((factory: any) => {
        return new Promise((resolve) => {
          const component = factory(fakeTui(), mockCtx.ui.theme, {}, resolve);
          component.dispose?.();
        });
      });
      // The request never settles; the handler must not wait for it.
      const { completeSimple } = await import("@earendil-works/pi-ai/compat");
      vi.mocked(completeSimple).mockImplementation(() => new Promise(() => {}));

      await expect(runHandoff(mockPi, mockCtx, "finish the refactor")).resolves.toBeUndefined();

      expect(mockCtx.ui.notify).toHaveBeenCalledWith("Handoff cancelled.", "info");
      expect(mockCtx.ui.editor).not.toHaveBeenCalled();
      expect(mockCtx.newSession).not.toHaveBeenCalled();
    });

    it("cancels the handoff when the session is replaced while the review editor is open", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      mockCtx.mode = "rpc";
      mockCtx.ui.custom = mockFn(async () => undefined);
      mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildBranch()));
      mockCtx.sessionManager.getSessionFile = vi.fn(() => "/sessions/old.json");
      // After the replacement the captured command ctx is stale: every later
      // access throws instead of failing silently.
      const staleError = new Error(STALE_CTX_ERROR);
      mockCtx.ui.notify = vi.fn(() => {
        throw staleError;
      });
      mockCtx.newSession = vi.fn(async () => {
        throw staleError;
      });
      let resolveEditor: (value: string | undefined) => void = () => {};
      mockCtx.ui.editor = vi.fn(
        () =>
          new Promise<string | undefined>((resolve) => {
            resolveEditor = resolve;
          }),
      );
      const eventCtx = replacementEventCtx();

      const { completeSimple } = await import("@earendil-works/pi-ai/compat");
      vi.mocked(completeSimple).mockResolvedValue(
        fauxAssistantMessage([{ type: "text", text: "summary text" }]),
      );

      const handlerRun = runHandoff(mockPi, mockCtx, "finish the refactor");
      await vi.waitFor(() => expect(mockCtx.ui.editor).toHaveBeenCalled());

      // The client replaces the session, then answers the editor request.
      await fireSessionReplacement(mockPi, eventCtx);
      resolveEditor("EDITED HANDOFF PROMPT");

      await expect(handlerRun).resolves.toBeUndefined();

      expect(eventCtx.ui.notify).toHaveBeenCalledWith("Handoff cancelled.", "info");
      expect(mockCtx.newSession).not.toHaveBeenCalled();
    });

    it("aborts the summary request when the session is replaced during generation", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      mockCtx.mode = "rpc";
      mockCtx.ui.custom = mockFn(async () => undefined);
      mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildBranch()));
      const eventCtx = replacementEventCtx();
      const { completeSimple } = await import("@earendil-works/pi-ai/compat");
      await pendUntilAborted();

      const handlerRun = runHandoff(mockPi, mockCtx, "finish the refactor");
      await vi.waitFor(() => expect(completeSimple).toHaveBeenCalled());

      await fireSessionReplacement(mockPi, eventCtx);

      const options = vi.mocked(completeSimple).mock.calls[0][2];
      expect(options?.signal?.aborted).toBe(true);

      await expect(handlerRun).resolves.toBeUndefined();

      expect(eventCtx.ui.notify).toHaveBeenCalledWith("Handoff cancelled.", "info");
      expect(mockCtx.ui.editor).not.toHaveBeenCalled();
      expect(mockCtx.newSession).not.toHaveBeenCalled();
    });

    it("stops without using the session context when the session id changed without an event", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      mockCustomResolvesOnDone(mockCtx);
      mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildBranch()));
      // First read captures the id at command start, the second re-checks it
      // after the modal; the third read (after the review editor) sees a
      // replacement the watchers missed.
      let sessionIdReads = 0;
      mockCtx.sessionManager.getSessionId = vi.fn(() => {
        sessionIdReads += 1;
        return sessionIdReads <= 2 ? "test-session" : "replaced-session";
      });
      mockCtx.ui.editor = vi.fn(() => Promise.resolve("edited summary"));
      const staleError = new Error(STALE_CTX_ERROR);
      mockCtx.newSession = vi.fn(async () => {
        throw staleError;
      });

      const { completeSimple } = await import("@earendil-works/pi-ai/compat");
      vi.mocked(completeSimple).mockResolvedValue(
        fauxAssistantMessage([{ type: "text", text: "summary text" }]),
      );

      await expect(runHandoff(mockPi, mockCtx, "finish the refactor")).resolves.toBeUndefined();

      expect(mockCtx.newSession).not.toHaveBeenCalled();
      expect(mockCtx.ui.editor).toHaveBeenCalledWith("Review handoff prompt", "summary text");
    });
  });
});

/**
 * Mock ui.custom so the loading modal's factory runs immediately and the
 * modal promise resolves when the component calls done — i.e. when the
 * pending summary generation settles. Pi disposes the component when the
 * dialog closes (done → restoreEditor → dispose), so the mock calls dispose
 * after resolve; the spinner interval is cleared either way.
 */
function mockCustomResolvesOnDone(mockCtx: ReturnType<typeof createMockCommandContext>): void {
  // biome-ignore lint/suspicious/noExplicitAny: test mock
  mockCtx.ui.custom = mockFn((factory: any) => {
    return new Promise((resolve) => {
      const component = factory(fakeTui(), mockCtx.ui.theme, {}, (result: unknown) => {
        resolve(result);
        component?.dispose?.();
      });
    });
  });
}
