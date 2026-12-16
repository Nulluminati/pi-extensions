import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { type AssistantMessage, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import sessionRecapExtension from "../../extensions/session-recap/session-recap.ts";
import {
  fitTranscriptTail,
  OMITTED_TRANSCRIPT_MARKER,
} from "../../extensions/session-recap/src/transcript.ts";
import { __resetWidgetStrip, STRIP_KEY_ABOVE } from "../../lib/widget-strip.ts";
import {
  answerRegistryRequests,
  createMockCommandContext,
  createMockModel,
} from "../mocks/context-mocks.ts";
import { createMockPi } from "../mocks/pi-mocks.ts";
import {
  firstContentText,
  getCommandHandler,
  getEventHandler,
  sessionEntries,
} from "../mocks/test-helpers.ts";

// Small-model requests go through ctx.modelRegistry.streamSimple(...).result().
const completeRequest = vi.fn();

function createContext() {
  const ctx = createMockCommandContext();
  answerRegistryRequests(ctx, completeRequest);
  return ctx;
}

// Helper to set up TTY mocks for focus reporting tests
const ttyRestores: Array<() => void> = [];

function mockTTY(): {
  stdoutWrite: ReturnType<typeof vi.fn>;
  stdinOn: ReturnType<typeof vi.fn>;
  stdinOff: ReturnType<typeof vi.fn>;
  capturedListener: ((chunk: Buffer) => void) | undefined;
  restore: () => void;
} {
  const originalStdin = process.stdin;
  const originalStdout = process.stdout;

  const stdoutWrite = vi.fn(() => true);
  let capturedListener: ((chunk: Buffer) => void) | undefined;

  const stdinOn = vi.fn((event: string, listener: unknown) => {
    if (event === "data") capturedListener = listener as (chunk: Buffer) => void;
    return process.stdin;
  });
  const stdinOff = vi.fn(() => process.stdin);

  Object.defineProperty(process, "stdin", {
    value: { isTTY: true, on: stdinOn, off: stdinOff },
    writable: true,
    configurable: true,
  });
  Object.defineProperty(process, "stdout", {
    value: { isTTY: true, write: stdoutWrite },
    writable: true,
    configurable: true,
  });

  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    Object.defineProperty(process, "stdin", {
      value: originalStdin,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(process, "stdout", {
      value: originalStdout,
      writable: true,
      configurable: true,
    });
  };
  ttyRestores.push(restore);

  return {
    stdoutWrite,
    stdinOn,
    stdinOff,
    get capturedListener() {
      return capturedListener;
    },
    restore,
  };
}

// Helper to build a branch with meaningful assistant activity
function buildMeaningfulBranch(): unknown[] {
  return [
    {
      type: "message",
      message: {
        role: "user",
        content: [{ type: "text", text: "fix the auth bug" }],
      },
    },
    {
      type: "message",
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "I have analyzed the authentication flow and identified the root cause in the token validation middleware. The bug was that expired tokens were not being properly rejected. I updated the middleware to check the expiration timestamp before proceeding. I also added unit tests to verify the fix works correctly across all the edge cases, including expired tokens, malformed tokens, and tokens with invalid signatures. The test suite now passes completely with all green results.",
          },
        ],
      },
    },
  ];
}

describe("session-recap-extension", () => {
  beforeEach(() => {
    __resetWidgetStrip();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.resetAllMocks();
    vi.stubEnv("PI_SMALL_MODEL", "test-provider/test-model");
    vi.stubEnv("PI_SMALL_MODEL_THINKING", "minimal");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    for (const restore of ttyRestores) restore();
    ttyRestores.length = 0;
  });

  describe("file structure", () => {
    it("keeps one discoverable entrypoint and implementation modules under src", async () => {
      const extensionDir = resolve(import.meta.dirname, "../../extensions/session-recap");
      const rootEntries = await readdir(extensionDir, { withFileTypes: true });
      const rootTypeScriptFiles = rootEntries
        .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
        .map((entry) => entry.name);
      const sourceFiles = await readdir(resolve(extensionDir, "src"));

      expect(rootTypeScriptFiles).toEqual(["session-recap.ts"]);
      expect(sourceFiles.filter((file) => file.endsWith(".ts"))).toHaveLength(8);
    });
  });

  it("registers all flags", async () => {
    const mockPi = createMockPi();
    await sessionRecapExtension(mockPi);
    expect(mockPi.registerFlag).toHaveBeenCalledWith(
      "recap-idle-seconds",
      expect.objectContaining({ type: "string", default: "45" }),
    );
    expect(mockPi.registerFlag).toHaveBeenCalledWith(
      "recap-focus-min-seconds",
      expect.objectContaining({ type: "string", default: "3" }),
    );
    expect(mockPi.registerFlag).toHaveBeenCalledWith(
      "recap-disable-focus",
      expect.objectContaining({ type: "boolean", default: false }),
    );
    expect(mockPi.registerFlag).toHaveBeenCalledWith(
      "recap-during-active",
      expect.objectContaining({ type: "boolean", default: false }),
    );
    expect(mockPi.registerFlag).toHaveBeenCalledWith(
      "recap-disable",
      expect.objectContaining({ type: "boolean", default: false }),
    );
    const flagNames = mockPi.registerFlag.mock.calls.map((call: unknown[]) => call[0]);
    expect(flagNames).not.toContain("recap-model");
  });

  it("registers /recap command", async () => {
    const mockPi = createMockPi();
    await sessionRecapExtension(mockPi);
    expect(mockPi.registerCommand).toHaveBeenCalledWith(
      "recap",
      expect.objectContaining({
        description: expect.stringContaining("recap"),
        handler: expect.any(Function),
      }),
    );
  });

  it("registers event handlers", async () => {
    const mockPi = createMockPi();
    await sessionRecapExtension(mockPi);
    expect(mockPi.on).toHaveBeenCalledWith("turn_end", expect.any(Function));
    expect(mockPi.on).toHaveBeenCalledWith("turn_start", expect.any(Function));
    expect(mockPi.on).toHaveBeenCalledWith("input", expect.any(Function));
    expect(mockPi.on).toHaveBeenCalledWith("agent_start", expect.any(Function));
    expect(mockPi.on).toHaveBeenCalledWith("agent_end", expect.any(Function));
    expect(mockPi.on).toHaveBeenCalledWith("session_shutdown", expect.any(Function));
    expect(mockPi.on).toHaveBeenCalledWith("session_start", expect.any(Function));
  });

  it("session_start attaches focus reporting when TTY is available", async () => {
    const tty = mockTTY();
    const mockPi = createMockPi();
    const mockCtx = createContext();
    await sessionRecapExtension(mockPi);

    const handler = getEventHandler(mockPi, "session_start");
    await handler({ type: "session_start", reason: "new" }, mockCtx);

    expect(tty.stdoutWrite).toHaveBeenCalledWith("\x1b[?1004h");
    expect(tty.stdinOn).toHaveBeenCalledWith("data", expect.any(Function));
  });

  it("session_start does not attach focus reporting when disabled", async () => {
    const tty = mockTTY();
    const mockPi = createMockPi();
    mockPi.getFlag = vi.fn((name: string) => {
      if (name === "recap-disable-focus") return true;
      return undefined;
    });
    const mockCtx = createContext();
    await sessionRecapExtension(mockPi);

    const handler = getEventHandler(mockPi, "session_start");
    await handler({ type: "session_start", reason: "new" }, mockCtx);

    expect(tty.stdoutWrite).not.toHaveBeenCalled();
    expect(tty.stdinOn).not.toHaveBeenCalled();
  });

  it("session_start does not attach focus reporting when the recap is disabled", async () => {
    const tty = mockTTY();
    const mockPi = createMockPi();
    mockPi.getFlag = vi.fn((name: string) => {
      if (name === "recap-disable") return true;
      return undefined;
    });
    const mockCtx = createContext();
    await sessionRecapExtension(mockPi);

    const handler = getEventHandler(mockPi, "session_start");
    await handler({ type: "session_start", reason: "new" }, mockCtx);

    expect(tty.stdoutWrite).not.toHaveBeenCalled();
    expect(tty.stdinOn).not.toHaveBeenCalled();
  });

  it("session_start with resume triggers recap after delay", async () => {
    vi.mocked(completeRequest).mockResolvedValueOnce(
      fauxAssistantMessage([{ type: "text", text: "recap: fixed the auth bug" }]),
    );

    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    const handler = getEventHandler(mockPi, "session_start");
    await handler({ type: "session_start", reason: "resume" }, mockCtx);

    // Should not call completeRequest immediately
    expect(completeRequest).not.toHaveBeenCalled();

    // Advance past the 300ms delay
    vi.advanceTimersByTime(400);
    await vi.waitFor(() => expect(completeRequest).toHaveBeenCalled());

    expect(mockCtx.ui.setWidget).toHaveBeenCalledWith(STRIP_KEY_ABOVE, expect.any(Function));

    // Verify the factory renders content with the recap text
    const factory = (mockCtx.ui.setWidget as ReturnType<typeof vi.fn>).mock.calls.find(
      (c: unknown[]) => c[0] === STRIP_KEY_ABOVE && typeof c[1] === "function",
    )?.[1] as ((tui: unknown, theme: unknown) => unknown) | undefined;
    expect(factory).toBeDefined();
    const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
    const component = factory!(null, theme) as { render: (w: number) => string[] };
    const lines = component.render(80);
    expect(lines.some((l: string) => l.includes("recap"))).toBe(true);
  });

  it("session_shutdown before the resume delay cancels the pending recap", async () => {
    vi.mocked(completeRequest).mockResolvedValueOnce(
      fauxAssistantMessage([{ type: "text", text: "recap: fixed the auth bug" }]),
    );

    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    const startHandler = getEventHandler(mockPi, "session_start");
    await startHandler({ type: "session_start", reason: "resume" }, mockCtx);

    // Shutdown before the 300 ms resume delay elapses: the pending recap
    // must never fire on the stale context.
    const shutdownHandler = getEventHandler(mockPi, "session_shutdown");
    await shutdownHandler({ type: "session_shutdown", reason: "quit" }, mockCtx);

    await vi.advanceTimersByTimeAsync(400);
    expect(completeRequest).not.toHaveBeenCalled();
    expect(
      mockCtx.ui.setWidget.mock.calls.some(
        (call: unknown[]) => call[0] === STRIP_KEY_ABOVE && typeof call[1] === "function",
      ),
    ).toBe(false);
  });

  it("input cancels the pending resume recap", async () => {
    vi.mocked(completeRequest).mockResolvedValueOnce(
      fauxAssistantMessage([{ type: "text", text: "recap: fixed the auth bug" }]),
    );

    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    const startHandler = getEventHandler(mockPi, "session_start");
    await startHandler({ type: "session_start", reason: "resume" }, mockCtx);

    // The user types before the 300 ms resume delay elapses: the pending
    // recap must not fire on a session the user has already moved past.
    const inputHandler = getEventHandler(mockPi, "input");
    await inputHandler({ type: "input", text: "continue", source: "interactive" }, mockCtx);

    await vi.advanceTimersByTimeAsync(400);
    expect(completeRequest).not.toHaveBeenCalled();
    expect(
      mockCtx.ui.setWidget.mock.calls.some(
        (call: unknown[]) => call[0] === STRIP_KEY_ABOVE && typeof call[1] === "function",
      ),
    ).toBe(false);
  });

  it("turn_start cancels the pending resume recap", async () => {
    vi.mocked(completeRequest).mockResolvedValueOnce(
      fauxAssistantMessage([{ type: "text", text: "recap: fixed the auth bug" }]),
    );

    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    const startHandler = getEventHandler(mockPi, "session_start");
    await startHandler({ type: "session_start", reason: "resume" }, mockCtx);

    // A queued message starts a turn before the resume delay elapses: the
    // recap must not fire mid-turn.
    const turnStartHandler = getEventHandler(mockPi, "turn_start");
    await turnStartHandler({ type: "turn_start", turnIndex: 1, timestamp: Date.now() });

    await vi.advanceTimersByTimeAsync(400);
    expect(completeRequest).not.toHaveBeenCalled();
    expect(
      mockCtx.ui.setWidget.mock.calls.some(
        (call: unknown[]) => call[0] === STRIP_KEY_ABOVE && typeof call[1] === "function",
      ),
    ).toBe(false);
  });

  it("agent_start cancels the pending resume recap", async () => {
    vi.mocked(completeRequest).mockResolvedValueOnce(
      fauxAssistantMessage([{ type: "text", text: "recap: fixed the auth bug" }]),
    );

    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    const startHandler = getEventHandler(mockPi, "session_start");
    await startHandler({ type: "session_start", reason: "resume" }, mockCtx);

    // The agent starts before the resume delay elapses: the recap must not
    // fire while the turn is running.
    const agentStartHandler = getEventHandler(mockPi, "agent_start");
    await agentStartHandler({ type: "agent_start" }, mockCtx);

    await vi.advanceTimersByTimeAsync(400);
    expect(completeRequest).not.toHaveBeenCalled();
    expect(
      mockCtx.ui.setWidget.mock.calls.some(
        (call: unknown[]) => call[0] === STRIP_KEY_ABOVE && typeof call[1] === "function",
      ),
    ).toBe(false);
  });

  it("turn_end schedules idle recap", async () => {
    vi.mocked(completeRequest).mockResolvedValueOnce(
      fauxAssistantMessage([{ type: "text", text: "recap: updated the middleware" }]),
    );

    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    // Start session
    const sessionStartHandler = getEventHandler(mockPi, "session_start");
    await sessionStartHandler({ type: "session_start", reason: "new" }, mockCtx);

    // Trigger turn_end
    const turnEndHandler = getEventHandler(mockPi, "turn_end");
    await turnEndHandler({ type: "turn_end", turnIndex: 1, message: {}, toolResults: [] }, mockCtx);

    // Should not call immediately
    expect(completeRequest).not.toHaveBeenCalled();

    // Advance past idle seconds (default 45s)
    vi.advanceTimersByTime(46000);
    await vi.waitFor(() => expect(completeRequest).toHaveBeenCalled());

    expect(mockCtx.ui.setWidget).toHaveBeenCalledWith(STRIP_KEY_ABOVE, expect.any(Function));
  });

  it("input clears recap and cancels idle timer", async () => {
    vi.mocked(completeRequest).mockResolvedValueOnce(
      fauxAssistantMessage([{ type: "text", text: "recap: did some work" }]),
    );

    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    // Start session and trigger turn_end
    const sessionStartHandler = getEventHandler(mockPi, "session_start");
    await sessionStartHandler({ type: "session_start", reason: "new" }, mockCtx);

    const turnEndHandler = getEventHandler(mockPi, "turn_end");
    await turnEndHandler({ type: "turn_end", turnIndex: 1, message: {}, toolResults: [] }, mockCtx);

    // User types before idle timer fires
    const inputHandler = getEventHandler(mockPi, "input");
    await inputHandler({ type: "input", text: "hello", source: "interactive" }, mockCtx);

    expect(
      mockCtx.ui.setWidget.mock.calls
        .filter(([key]) => key === STRIP_KEY_ABOVE)
        .every(([, content]) => content === undefined),
    ).toBe(true);

    // Advance timers — completeRequest should NOT be called because timer was cleared
    vi.advanceTimersByTime(60000);
    expect(completeRequest).not.toHaveBeenCalled();
  });

  it("publishes recap:changed on the event bus when the widget shows and clears", async () => {
    vi.mocked(completeRequest).mockResolvedValueOnce(
      fauxAssistantMessage([{ type: "text", text: "recap: did some work" }]),
    );

    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    const sessionStartHandler = getEventHandler(mockPi, "session_start");
    await sessionStartHandler({ type: "session_start", reason: "new" }, mockCtx);

    const turnEndHandler = getEventHandler(mockPi, "turn_end");
    await turnEndHandler({ type: "turn_end", turnIndex: 1, message: {}, toolResults: [] }, mockCtx);

    vi.advanceTimersByTime(46000);
    await vi.waitFor(() =>
      expect(mockPi.events.emit).toHaveBeenCalledWith("recap:changed", { visible: true }),
    );

    const inputHandler = getEventHandler(mockPi, "input");
    await inputHandler({ type: "input", text: "hello", source: "interactive" }, mockCtx);

    expect(mockPi.events.emit).toHaveBeenCalledWith("recap:changed", { visible: false });
  });

  it("agent_start sets active state and clears recap", async () => {
    const mockPi = createMockPi();
    const mockCtx = createContext();
    await sessionRecapExtension(mockPi);

    const agentStartHandler = getEventHandler(mockPi, "agent_start");
    await agentStartHandler({ type: "agent_start" }, mockCtx);

    expect(
      mockCtx.ui.setWidget.mock.calls
        .filter(([key]) => key === STRIP_KEY_ABOVE)
        .every(([, content]) => content === undefined),
    ).toBe(true);
  });

  it("agent_end triggers deferred focus recap", async () => {
    const tty = mockTTY();
    vi.mocked(completeRequest).mockResolvedValueOnce(
      fauxAssistantMessage([{ type: "text", text: "recap: completed the task" }]),
    );

    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    // Start session (attaches focus reporting)
    const sessionStartHandler = getEventHandler(mockPi, "session_start");
    await sessionStartHandler({ type: "session_start", reason: "new" }, mockCtx);

    // Agent starts (active)
    const agentStartHandler = getEventHandler(mockPi, "agent_start");
    await agentStartHandler({ type: "agent_start" }, mockCtx);

    // Simulate focus out while agent is active
    const listener = tty.capturedListener;
    expect(listener).toBeDefined();
    listener!(Buffer.from("\x1b[O"));

    // Agent ends — should trigger deferred focus recap
    const agentEndHandler = getEventHandler(mockPi, "agent_end");
    await agentEndHandler({ type: "agent_end", messages: [] }, mockCtx);

    await vi.waitFor(() => expect(completeRequest).toHaveBeenCalled());
  });

  it("turn_start cancels pending idle recap", async () => {
    vi.mocked(completeRequest).mockResolvedValueOnce(
      fauxAssistantMessage([{ type: "text", text: "recap: some work" }]),
    );

    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    const sessionStartHandler = getEventHandler(mockPi, "session_start");
    await sessionStartHandler({ type: "session_start", reason: "new" }, mockCtx);

    const turnEndHandler = getEventHandler(mockPi, "turn_end");
    await turnEndHandler({ type: "turn_end", turnIndex: 1, message: {}, toolResults: [] }, mockCtx);

    // Another turn starts before idle timer fires
    const turnStartHandler = getEventHandler(mockPi, "turn_start");
    await turnStartHandler({ type: "turn_start", turnIndex: 2, timestamp: Date.now() });

    // Advance timers — should not fire because turn_start cleared it
    vi.advanceTimersByTime(60000);
    expect(completeRequest).not.toHaveBeenCalled();
  });

  it("/recap command generates manual recap", async () => {
    vi.mocked(completeRequest).mockResolvedValueOnce(
      fauxAssistantMessage([{ type: "text", text: "recap: manual recap here" }]),
    );

    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    const handler = getCommandHandler(mockPi, "recap");
    await handler("", mockCtx);

    await vi.waitFor(() => expect(completeRequest).toHaveBeenCalled());
    expect(mockCtx.ui.setWidget).toHaveBeenCalledWith(STRIP_KEY_ABOVE, expect.any(Function));

    // Verify the factory renders content with the recap text
    const factory = (mockCtx.ui.setWidget as ReturnType<typeof vi.fn>).mock.calls.find(
      (c: unknown[]) => c[0] === STRIP_KEY_ABOVE && typeof c[1] === "function",
    )?.[1] as ((tui: unknown, theme: unknown) => unknown) | undefined;
    expect(factory).toBeDefined();
    const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
    const component = factory!(null, theme) as { render: (w: number) => string[] };
    const lines = component.render(80);
    expect(lines.some((l: string) => l.includes("manual recap here"))).toBe(true);
  });

  it("idle recap firing mid-generation does not abort an in-flight /recap", async () => {
    const { gated, release: releaseGeneration } = gateGeneration();
    vi.mocked(completeRequest).mockImplementationOnce(() => gated);

    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    // Slash commands run before the input event, so the idle timer survives
    // typing /recap and can fire while the manual recap is generating.
    const recapDone = getCommandHandler(mockPi, "recap")("", mockCtx);
    await vi.waitFor(() => expect(completeRequest).toHaveBeenCalledTimes(1));

    const turnEndHandler = getEventHandler(mockPi, "turn_end");
    await turnEndHandler({ type: "turn_end", turnIndex: 1, message: {}, toolResults: [] }, mockCtx);
    vi.advanceTimersByTime(46000);

    // The idle trigger must yield to the manual recap, not abort it
    expect(completeRequest).toHaveBeenCalledTimes(1);

    releaseGeneration(fauxAssistantMessage([{ type: "text", text: "recap: manual wins" }]));
    await recapDone;

    expect(mockCtx.ui.setWidget).toHaveBeenCalledWith(STRIP_KEY_ABOVE, expect.any(Function));
  });

  it("/recap with an empty transcript notifies instead of silently doing nothing", async () => {
    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries([]));
    await sessionRecapExtension(mockPi);

    await getCommandHandler(mockPi, "recap")("", mockCtx);

    expect(mockCtx.ui.notify).toHaveBeenCalledWith("Nothing to recap yet.", "info");
    expect(completeRequest).not.toHaveBeenCalled();
  });

  it("/recap reports when generation returns no output", async () => {
    vi.mocked(completeRequest).mockResolvedValueOnce(fauxAssistantMessage([]));

    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    await getCommandHandler(mockPi, "recap")("", mockCtx);

    await vi.waitFor(() => expect(completeRequest).toHaveBeenCalled());
    expect(mockCtx.ui.notify).toHaveBeenCalledWith(
      "Recap generation returned no output.",
      "warning",
    );
    expect(mockCtx.ui.setWidget).not.toHaveBeenCalledWith(STRIP_KEY_ABOVE, expect.any(Function));
  });

  it("/recap reports the provider cause when the request stops with an error", async () => {
    vi.mocked(completeRequest).mockResolvedValueOnce(
      fauxAssistantMessage([], {
        stopReason: "error",
        errorMessage: "429 rate limited by provider",
      }),
    );

    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    await getCommandHandler(mockPi, "recap")("", mockCtx);

    expect(mockCtx.ui.notify).toHaveBeenCalledWith("429 rate limited by provider", "error");
    expect(mockCtx.ui.notify).not.toHaveBeenCalledWith(
      "Recap generation returned no output.",
      expect.anything(),
    );
    expect(mockCtx.ui.setWidget).not.toHaveBeenCalledWith(STRIP_KEY_ABOVE, expect.any(Function));
  });

  it("/recap falls back to a generic cause when the provider error has no message", async () => {
    vi.mocked(completeRequest).mockResolvedValueOnce(
      fauxAssistantMessage([], { stopReason: "error" }),
    );

    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    await getCommandHandler(mockPi, "recap")("", mockCtx);

    expect(mockCtx.ui.notify).toHaveBeenCalledWith("Recap request failed", "error");
  });

  it("/recap returns quietly when the request is aborted", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { gated, release: releaseGeneration } = gateGeneration();
    vi.mocked(completeRequest).mockImplementationOnce(() => gated);

    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    const recapDone = getCommandHandler(mockPi, "recap")("", mockCtx);
    await vi.waitFor(() => expect(completeRequest).toHaveBeenCalled());

    await getEventHandler(mockPi, "input")(
      { type: "input", text: "continue", source: "interactive" },
      mockCtx,
    );
    releaseGeneration(
      fauxAssistantMessage([], { stopReason: "aborted", errorMessage: "Request was aborted" }),
    );
    await recapDone;

    expect(mockCtx.ui.notify).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("/recap drops partial text when the provider stops with an error", async () => {
    vi.mocked(completeRequest).mockResolvedValueOnce(
      fauxAssistantMessage([{ type: "text", text: "recap: half a sentence about the auth bug" }], {
        stopReason: "error",
        errorMessage: "Provider finish_reason: content_filter",
      }),
    );

    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    await getCommandHandler(mockPi, "recap")("", mockCtx);

    expect(mockCtx.ui.notify).toHaveBeenCalledWith(
      "Provider finish_reason: content_filter",
      "error",
    );
    expect(mockCtx.ui.setWidget).not.toHaveBeenCalledWith(STRIP_KEY_ABOVE, expect.any(Function));
  });

  it("/recap still shows when only a custom entry (e.g. todos-state) is appended during generation", async () => {
    const { gated, release: releaseGeneration } = gateGeneration();
    vi.mocked(completeRequest).mockImplementationOnce(() => gated);

    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    const recapDone = getCommandHandler(mockPi, "recap")("", mockCtx);
    await vi.waitFor(() => expect(completeRequest).toHaveBeenCalled());

    // Simulate the todo tool persisting state mid-generation: the leaf
    // advances but no new conversation content appears.
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-2");
    mockCtx.sessionManager.getBranch = vi.fn(() =>
      sessionEntries([
        ...buildMeaningfulBranch(),
        { type: "custom", customType: "todos-state", data: { items: [] } },
      ]),
    );

    releaseGeneration(fauxAssistantMessage([{ type: "text", text: "recap: not stale" }]));
    await recapDone;

    expect(mockCtx.ui.setWidget).toHaveBeenCalledWith(STRIP_KEY_ABOVE, expect.any(Function));
  });

  it("/recap drops the recap when a new message lands during generation", async () => {
    const { gated, release: releaseGeneration } = gateGeneration();
    vi.mocked(completeRequest).mockImplementationOnce(() => gated);

    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    const recapDone = getCommandHandler(mockPi, "recap")("", mockCtx);
    await vi.waitFor(() => expect(completeRequest).toHaveBeenCalled());

    // A new user message means the conversation moved on; the recap is stale.
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-2");
    mockCtx.sessionManager.getBranch = vi.fn(() =>
      sessionEntries([
        ...buildMeaningfulBranch(),
        {
          type: "message",
          id: "msg-3",
          message: { role: "user", content: [{ type: "text", text: "new question" }] },
        },
      ]),
    );

    releaseGeneration(fauxAssistantMessage([{ type: "text", text: "recap: stale" }]));
    await recapDone;

    expect(mockCtx.ui.setWidget).not.toHaveBeenCalledWith(STRIP_KEY_ABOVE, expect.any(Function));
  });

  it("uses the global small model instead of the active model", async () => {
    vi.mocked(completeRequest).mockResolvedValueOnce(
      fauxAssistantMessage([{ type: "text", text: "recap: used the small model" }]),
    );
    const mockPi = createMockPi();
    const mockCtx = createContext();
    const activeModel = mockCtx.model;
    const smallModel = createMockModel({
      id: "small-model",
      provider: "small-provider",
      reasoning: true,
    });
    vi.stubEnv("PI_SMALL_MODEL", "small-provider/small-model");
    mockCtx.modelRegistry.find = vi.fn(() => smallModel);
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    await getCommandHandler(mockPi, "recap")("", mockCtx);
    await vi.waitFor(() => expect(completeRequest).toHaveBeenCalled());

    expect(completeRequest).toHaveBeenCalledWith(
      smallModel,
      expect.anything(),
      expect.objectContaining({ apiKey: "test-key", reasoning: "minimal", maxTokens: 256 }),
    );
    expect(completeRequest).not.toHaveBeenCalledWith(
      activeModel,
      expect.anything(),
      expect.anything(),
    );
  });

  it("sends a virtual small model to the registry without an API key", async () => {
    vi.mocked(completeRequest).mockResolvedValueOnce(
      fauxAssistantMessage([{ type: "text", text: "recap: routed the small model" }]),
    );
    const mockPi = createMockPi();
    const mockCtx = createContext();
    const virtualModel = createMockModel({
      id: "glm-flash-fallback",
      provider: "virtual-models",
      api: "pi-virtual",
      reasoning: true,
    });
    vi.stubEnv("PI_SMALL_MODEL", "virtual-models/glm-flash-fallback");
    mockCtx.modelRegistry.find = vi.fn(() => virtualModel);
    mockCtx.modelRegistry.getApiKeyAndHeaders = vi.fn(async () => ({ ok: true as const }));
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    await getCommandHandler(mockPi, "recap")("", mockCtx);
    await vi.waitFor(() => expect(completeRequest).toHaveBeenCalled());

    const [usedModel, , options] = vi.mocked(completeRequest).mock.calls[0];
    expect(usedModel).toBe(virtualModel);
    expect(options).not.toHaveProperty("apiKey");
    expect(options).toMatchObject({
      sessionId: "test-session",
      reasoning: "minimal",
      maxTokens: 256,
    });
  });

  it("records the recap request's usage in the session", async () => {
    const usage = {
      input: 300,
      output: 30,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 330,
      cost: { input: 0.003, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.004 },
    };
    vi.mocked(completeRequest).mockResolvedValueOnce({
      ...fauxAssistantMessage([{ type: "text", text: "recap: counted the usage" }]),
      provider: "small-provider",
      model: "small-model",
      usage,
    });
    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    await getCommandHandler(mockPi, "recap")("", mockCtx);
    await vi.waitFor(() => expect(mockPi.appendUsage).toHaveBeenCalled());

    expect(mockPi.appendUsage).toHaveBeenCalledOnce();
    expect(mockPi.appendUsage).toHaveBeenCalledWith({
      kind: "session_recap",
      provider: "small-provider",
      model: "small-model",
      usage,
    });
  });

  it("manual recap reports an unavailable global small model without falling back", async () => {
    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.modelRegistry.find = vi.fn(() => undefined);
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    await getCommandHandler(mockPi, "recap")("", mockCtx);
    await vi.waitFor(() =>
      expect(mockCtx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("Global small model not found"),
        "error",
      ),
    );

    expect(completeRequest).not.toHaveBeenCalled();
  });

  it("background idle recap failure notifies once with the cause and keeps logging", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.modelRegistry.find = vi.fn(() => undefined);
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    const sessionStartHandler = getEventHandler(mockPi, "session_start");
    await sessionStartHandler({ type: "session_start", reason: "new" }, mockCtx);
    const turnEndHandler = getEventHandler(mockPi, "turn_end");

    // First idle tick fails: the user sees the cause once.
    await turnEndHandler({ type: "turn_end", turnIndex: 1, message: {}, toolResults: [] }, mockCtx);
    vi.advanceTimersByTime(46000);
    await vi.waitFor(() => expect(consoleError).toHaveBeenCalled());
    expect(mockCtx.ui.notify).toHaveBeenCalledTimes(1);
    expect(mockCtx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Global small model not found"),
      "warning",
    );

    // Later idle ticks keep the diagnostic log but do not re-notify.
    await turnEndHandler({ type: "turn_end", turnIndex: 2, message: {}, toolResults: [] }, mockCtx);
    vi.advanceTimersByTime(46000);
    await vi.waitFor(() => expect(consoleError).toHaveBeenCalledTimes(2));
    expect(mockCtx.ui.notify).toHaveBeenCalledTimes(1);

    consoleError.mockRestore();
  });

  it("background idle recap reports a provider error once and logs it", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(completeRequest).mockResolvedValue(
      fauxAssistantMessage([], {
        stopReason: "error",
        errorMessage: "429 rate limited by provider",
      }),
    );
    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    const sessionStartHandler = getEventHandler(mockPi, "session_start");
    await sessionStartHandler({ type: "session_start", reason: "new" }, mockCtx);
    const turnEndHandler = getEventHandler(mockPi, "turn_end");

    await turnEndHandler({ type: "turn_end", turnIndex: 1, message: {}, toolResults: [] }, mockCtx);
    vi.advanceTimersByTime(46000);
    await vi.waitFor(() => expect(consoleError).toHaveBeenCalled());
    expect(mockCtx.ui.notify).toHaveBeenCalledTimes(1);
    expect(mockCtx.ui.notify).toHaveBeenCalledWith(
      "Session recap failed: 429 rate limited by provider",
      "warning",
    );
    expect(mockCtx.ui.setWidget).not.toHaveBeenCalledWith(STRIP_KEY_ABOVE, expect.any(Function));

    await turnEndHandler({ type: "turn_end", turnIndex: 2, message: {}, toolResults: [] }, mockCtx);
    vi.advanceTimersByTime(46000);
    await vi.waitFor(() => expect(consoleError).toHaveBeenCalledTimes(2));
    expect(mockCtx.ui.notify).toHaveBeenCalledTimes(1);

    consoleError.mockRestore();
  });

  it("a successful recap re-arms the background failure notification", async () => {
    vi.mocked(completeRequest).mockResolvedValue(
      fauxAssistantMessage([{ type: "text", text: "recap: did some work" }]),
    );
    const mockPi = createMockPi();
    const mockCtx = createContext();
    const smallModel = createMockModel({
      id: "small-model",
      provider: "small-provider",
      reasoning: true,
    });
    let modelAvailable = false;
    mockCtx.modelRegistry.find = vi.fn(() => (modelAvailable ? smallModel : undefined));
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    const sessionStartHandler = getEventHandler(mockPi, "session_start");
    await sessionStartHandler({ type: "session_start", reason: "new" }, mockCtx);
    const turnEndHandler = getEventHandler(mockPi, "turn_end");

    // First idle tick fails: notified once.
    await turnEndHandler({ type: "turn_end", turnIndex: 1, message: {}, toolResults: [] }, mockCtx);
    vi.advanceTimersByTime(46000);
    await vi.waitFor(() => expect(mockCtx.ui.notify).toHaveBeenCalledTimes(1));

    // The model becomes available and a recap succeeds.
    modelAvailable = true;
    await turnEndHandler({ type: "turn_end", turnIndex: 2, message: {}, toolResults: [] }, mockCtx);
    vi.advanceTimersByTime(46000);
    await vi.waitFor(() => expect(completeRequest).toHaveBeenCalledTimes(1));
    expect(mockCtx.ui.setWidget).toHaveBeenCalledWith(STRIP_KEY_ABOVE, expect.any(Function));

    // The model disappears again: the next failure notifies a second time.
    modelAvailable = false;
    await turnEndHandler({ type: "turn_end", turnIndex: 3, message: {}, toolResults: [] }, mockCtx);
    vi.advanceTimersByTime(46000);
    await vi.waitFor(() => expect(mockCtx.ui.notify).toHaveBeenCalledTimes(2));
  });

  it("does not generate recap when there is no meaningful activity", async () => {
    vi.mocked(completeRequest).mockResolvedValueOnce(
      fauxAssistantMessage([{ type: "text", text: "recap: no activity" }]),
    );

    const mockPi = createMockPi();
    const mockCtx = createContext();
    // Branch with only a short assistant message (< 50 words)
    mockCtx.sessionManager.getBranch = vi.fn(() =>
      sessionEntries([
        {
          type: "message",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "ok done" }],
          },
        },
      ]),
    );
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    const sessionStartHandler = getEventHandler(mockPi, "session_start");
    await sessionStartHandler({ type: "session_start", reason: "new" }, mockCtx);

    const turnEndHandler = getEventHandler(mockPi, "turn_end");
    await turnEndHandler({ type: "turn_end", turnIndex: 1, message: {}, toolResults: [] }, mockCtx);

    vi.advanceTimersByTime(60000);
    expect(completeRequest).not.toHaveBeenCalled();
  });

  it("session_shutdown detaches focus reporting and clears state", async () => {
    const tty = mockTTY();
    const mockPi = createMockPi();
    const mockCtx = createContext();
    await sessionRecapExtension(mockPi);

    // Start session to attach focus
    const sessionStartHandler = getEventHandler(mockPi, "session_start");
    await sessionStartHandler({ type: "session_start", reason: "new" }, mockCtx);

    expect(tty.stdoutWrite).toHaveBeenCalledWith("\x1b[?1004h");

    // Shutdown
    const shutdownHandler = getEventHandler(mockPi, "session_shutdown");
    await shutdownHandler({ type: "session_shutdown", reason: "quit" }, mockCtx);

    expect(tty.stdoutWrite).toHaveBeenLastCalledWith("\x1b[?1004l");
    expect(tty.stdinOff).toHaveBeenCalled();
    expect(
      mockCtx.ui.setWidget.mock.calls
        .filter(([key]) => key === STRIP_KEY_ABOVE)
        .every(([, content]) => content === undefined),
    ).toBe(true);
  });

  it("focus out during active agent defers recap", async () => {
    const tty = mockTTY();
    vi.mocked(completeRequest).mockResolvedValueOnce(
      fauxAssistantMessage([{ type: "text", text: "recap: completed the task" }]),
    );

    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    // Start session
    const sessionStartHandler = getEventHandler(mockPi, "session_start");
    await sessionStartHandler({ type: "session_start", reason: "new" }, mockCtx);

    // Agent active
    const agentStartHandler = getEventHandler(mockPi, "agent_start");
    await agentStartHandler({ type: "agent_start" }, mockCtx);

    // Focus out
    const listener = tty.capturedListener;
    expect(listener).toBeDefined();
    listener!(Buffer.from("\x1b[O"));

    // Should NOT call completeRequest yet (deferred)
    expect(completeRequest).not.toHaveBeenCalled();

    // Agent ends
    const agentEndHandler = getEventHandler(mockPi, "agent_end");
    await agentEndHandler({ type: "agent_end", messages: [] }, mockCtx);

    // Now it should call
    await vi.waitFor(() => expect(completeRequest).toHaveBeenCalled());
  });

  it("quick focus glance does not show recap", async () => {
    const tty = mockTTY();
    vi.mocked(completeRequest).mockResolvedValueOnce(
      fauxAssistantMessage([{ type: "text", text: "recap: some work done" }]),
    );

    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    const sessionStartHandler = getEventHandler(mockPi, "session_start");
    await sessionStartHandler({ type: "session_start", reason: "new" }, mockCtx);

    // Focus out
    const listener = tty.capturedListener;
    expect(listener).toBeDefined();
    listener!(Buffer.from("\x1b[O"));

    // Wait for recap to be generated
    await vi.waitFor(() => expect(completeRequest).toHaveBeenCalled());

    // Focus back in quickly (< 3s min)
    vi.advanceTimersByTime(1000);
    listener!(Buffer.from("\x1b[I"));

    // Should not show the recap
    // Should not show the recap
    const recapCalls = (mockCtx.ui.setWidget as ReturnType<typeof vi.fn>).mock.calls.filter(
      (call) => call[0] === STRIP_KEY_ABOVE && call[1] !== undefined,
    );
    expect(recapCalls.length).toBe(0);
  });

  it.each(["3s", "-1", "abc"])(
    "invalid recap-focus-min-seconds value %s falls back to the default gate",
    async (invalidValue) => {
      const tty = mockTTY();
      vi.mocked(completeRequest).mockResolvedValueOnce(
        fauxAssistantMessage([{ type: "text", text: "recap: some work done" }]),
      );

      const mockPi = createMockPi();
      mockPi.getFlag = vi.fn((name: string) => {
        if (name === "recap-focus-min-seconds") return invalidValue;
        return undefined;
      });
      const mockCtx = createContext();
      mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
      mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
      await sessionRecapExtension(mockPi);

      const sessionStartHandler = getEventHandler(mockPi, "session_start");
      await sessionStartHandler({ type: "session_start", reason: "new" }, mockCtx);

      const listener = tty.capturedListener;
      expect(listener).toBeDefined();
      listener!(Buffer.from("\x1b[O"));

      await vi.waitFor(() => expect(completeRequest).toHaveBeenCalled());

      // A 1 s glance stays below the 3 s default and must not show the recap
      vi.advanceTimersByTime(1000);
      listener!(Buffer.from("\x1b[I"));

      const recapCalls = (mockCtx.ui.setWidget as ReturnType<typeof vi.fn>).mock.calls.filter(
        (call) => call[0] === STRIP_KEY_ABOVE && call[1] !== undefined,
      );
      expect(recapCalls.length).toBe(0);
    },
  );

  it("a valid recap-focus-min-seconds value below the glance length still shows the recap", async () => {
    const tty = mockTTY();
    vi.mocked(completeRequest).mockResolvedValueOnce(
      fauxAssistantMessage([{ type: "text", text: "recap: some work done" }]),
    );

    const mockPi = createMockPi();
    mockPi.getFlag = vi.fn((name: string) => {
      if (name === "recap-focus-min-seconds") return "1";
      return undefined;
    });
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    const sessionStartHandler = getEventHandler(mockPi, "session_start");
    await sessionStartHandler({ type: "session_start", reason: "new" }, mockCtx);

    const listener = tty.capturedListener;
    expect(listener).toBeDefined();
    listener!(Buffer.from("\x1b[O"));

    await vi.waitFor(() => expect(completeRequest).toHaveBeenCalled());

    // 1 s meets the configured 1 s minimum, so the recap shows
    vi.advanceTimersByTime(1000);
    listener!(Buffer.from("\x1b[I"));

    const recapCalls = (mockCtx.ui.setWidget as ReturnType<typeof vi.fn>).mock.calls.filter(
      (call) => call[0] === STRIP_KEY_ABOVE && call[1] !== undefined,
    );
    expect(recapCalls.length).toBeGreaterThan(0);
  });

  // --- Prompt budget tests ---

  it("sends the newest steps when the turn transcript exceeds the prompt budget", async () => {
    vi.mocked(completeRequest).mockResolvedValueOnce(
      fauxAssistantMessage([{ type: "text", text: "recap: renamed the broker module" }]),
    );

    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildLongTurnBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-long");
    await sessionRecapExtension(mockPi);

    await getCommandHandler(mockPi, "recap")("", mockCtx);
    await vi.waitFor(() => expect(completeRequest).toHaveBeenCalled());

    const prompt = firstContentText(vi.mocked(completeRequest).mock.calls[0][1].messages[0]) ?? "";
    expect(prompt).toContain("ZEBRA_FINAL_STEP");
    expect(prompt).not.toContain("ZEBRA_FIRST_STEP");
    expect(prompt).toContain("[earlier transcript omitted]");
    expect(prompt.length).toBeLessThan(PROMPT_LENGTH_BOUND);
  });

  it("resume recap of a long session covers where the session left off", async () => {
    vi.mocked(completeRequest).mockResolvedValueOnce(
      fauxAssistantMessage([{ type: "text", text: "recap: renamed the broker module" }]),
    );

    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildLongTurnBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-long");
    await sessionRecapExtension(mockPi);

    await getEventHandler(mockPi, "session_start")(
      { type: "session_start", reason: "resume" },
      mockCtx,
    );
    vi.advanceTimersByTime(400);
    await vi.waitFor(() => expect(completeRequest).toHaveBeenCalled());

    const prompt = firstContentText(vi.mocked(completeRequest).mock.calls[0][1].messages[0]) ?? "";
    expect(prompt).toContain("ZEBRA_FINAL_STEP");
    expect(prompt.length).toBeLessThan(PROMPT_LENGTH_BOUND);
  });

  // --- Wrapping tests ---

  it("wraps long recap text via render width", async () => {
    const longRecap = `recap: ${"x".repeat(300)}. Next: do something.`;
    vi.mocked(completeRequest).mockResolvedValueOnce(
      fauxAssistantMessage([{ type: "text", text: longRecap }]),
    );

    const mockPi = createMockPi();
    const mockCtx = createContext();
    mockCtx.sessionManager.getBranch = vi.fn(() => sessionEntries(buildMeaningfulBranch()));
    mockCtx.sessionManager.getLeafId = vi.fn(() => "leaf-1");
    await sessionRecapExtension(mockPi);

    const handler = getCommandHandler(mockPi, "recap");
    await handler("", mockCtx);

    await vi.waitFor(() => expect(completeRequest).toHaveBeenCalled());

    // Check that the factory widget was set
    const widgetCalls = (mockCtx.ui.setWidget as ReturnType<typeof vi.fn>).mock.calls.filter(
      (call: unknown[]) => call[0] === STRIP_KEY_ABOVE && typeof call[1] === "function",
    );
    expect(widgetCalls.length).toBeGreaterThan(0);

    // Verify the factory wraps text at a narrow width
    const factory = widgetCalls[0]![1] as (tui: unknown, theme: unknown) => unknown;
    const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
    const component = factory(null, theme) as { render: (w: number) => string[] };
    const lines = component.render(40);
    // header line + at least one text line
    expect(lines.length).toBeGreaterThanOrEqual(2);
    expect(lines[0]).toContain("recap"); // header
  });
});

// Every assistant step of the long turn is filled to this width, so 40 steps
// push the transcript far past the 12000-character prompt budget.
const LONG_STEP_FILLER = "x".repeat(500);

// The recap prompt holds 12000 characters of transcript plus a fixed rules
// header. The whole prompt stays below this bound when the budget holds.
const PROMPT_LENGTH_BOUND = 13_000;

/** One user turn with 40 long assistant steps and a final step that names the
 *  last change. The final marker only reaches the model when the prompt keeps
 *  the newest transcript lines. */
function buildLongTurnBranch(): unknown[] {
  const branch: unknown[] = [
    {
      id: "entry-user",
      type: "message",
      message: { role: "user", content: [{ type: "text", text: "rename the broker module" }] },
    },
  ];
  for (let i = 0; i < 40; i++) {
    const marker = i === 0 ? "ZEBRA_FIRST_STEP: " : "";
    branch.push({
      id: `entry-step-${i}`,
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: `${marker}step ${i} ${LONG_STEP_FILLER}` },
          { type: "toolCall", name: "bash", arguments: { command: `step-${i}` } },
        ],
      },
    });
  }
  branch.push({
    id: "entry-final",
    type: "message",
    message: {
      role: "assistant",
      content: [
        {
          type: "text",
          text: "ZEBRA_FINAL_STEP: renamed the broker module and the tests pass.",
        },
      ],
    },
  });
  return branch;
}

describe("fitTranscriptTail", () => {
  it("returns a transcript that fits unchanged", () => {
    const transcript = "User: rename it\nAssistant: done";
    expect(fitTranscriptTail(transcript, 1000)).toBe(transcript);
  });

  it("drops whole lines from the front and keeps the newest lines", () => {
    const transcript = Array.from({ length: 10 }, (_, i) => `step-${i} ok`).join("\n");
    const fitted = fitTranscriptTail(transcript, 50);
    expect(fitted).toContain("step-9");
    expect(fitted).toContain("step-8");
    expect(fitted).not.toContain("step-0");
    expect(fitted.split("\n")[0]).toBe(OMITTED_TRANSCRIPT_MARKER);
  });

  it("keeps the tail of a single line that exceeds the budget", () => {
    const transcript = `${"a".repeat(200)}NEWEST`;
    const fitted = fitTranscriptTail(transcript, 60);
    expect(fitted.endsWith("NEWEST")).toBe(true);
    expect(fitted.length).toBeLessThanOrEqual(60);
  });

  it("never returns more than the requested budget", () => {
    const transcript = Array.from({ length: 500 }, (_, i) => `line-${i} ${"x".repeat(80)}`).join(
      "\n",
    );
    expect(fitTranscriptTail(transcript, 12_000).length).toBeLessThanOrEqual(12_000);
    expect(fitTranscriptTail(transcript, 200).length).toBeLessThanOrEqual(200);
  });
});

function gateGeneration(): {
  gated: Promise<AssistantMessage>;
  release: (value: AssistantMessage) => void;
} {
  let release!: (value: AssistantMessage) => void;
  const gated = new Promise<AssistantMessage>((resolve) => {
    release = resolve;
  });
  return { gated, release };
}
