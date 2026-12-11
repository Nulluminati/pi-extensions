/**
 * Handoff Extension
 *
 * Provides a `/handoff` command that summarizes the current session into a
 * compact, continuation-ready prompt, then opens a new Pi session with that
 * prompt pre-filled in the editor.
 *
 * Usage:
 *   /handoff finish the auth refactor and add tests
 *   /handoff                        (drafts a general summary)
 */

import type {
  ExtensionAPI,
  ExtensionContext,
  SessionBeforeSwitchEvent,
  SessionShutdownEvent,
} from "@earendil-works/pi-coding-agent";
import { renderModalFrame } from "../../lib/tui-frame.ts";
import { formatGoalForSessionName, resolveGoal } from "./src/goal.ts";
import {
  generateSummary,
  type SummaryError,
  type SummaryOk,
  type SummaryResult,
} from "./src/summary.ts";
import { buildTranscript, type HandoffEntry } from "./src/transcript.ts";

// --- Constants ---

// Braille spinner frames, advanced on each render tick while the summary is
// being generated. The interval only drives requestRender; the frame index
// advances in render so repaints from any source stay in sync.
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

const SPINNER_INTERVAL_MS = 100;

// --- Types ---

interface HandoffSessionManager {
  appendSessionInfo(name: string): unknown;
}

interface HandoffReplacementContext {
  ui: {
    setEditorText(text: string): void;
    notify(message: string, type: "info" | "warning" | "error"): void;
  };
}

/**
 * Narrow an unknown value from ctx.ui.custom() into a SummaryResult.
 *
 * Modes without custom components resolve custom() to undefined, and a modal
 * can also close without a result. Both count as a cancellation, so nothing
 * downstream reads `.ok` off a non-result.
 */
function toSummaryResult(value: unknown): SummaryResult | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = value as Partial<SummaryOk> & Partial<SummaryError>;
  if (candidate.ok === true && typeof candidate.text === "string") {
    return { ok: true, text: candidate.text };
  }
  if (candidate.ok === false && typeof candidate.error === "string") {
    return { ok: false, error: candidate.error };
  }
  return undefined;
}

// --- Extension ---

export default async function handoffExtension(pi: ExtensionAPI) {
  pi.registerCommand("handoff", {
    description: "Summarize the current session and start a new focused session",
    handler: async (args, ctx) => {
      // Print and JSON modes have no review editor and no new session to open.
      // Pi also takes over process.stdout in those modes and forwards it to
      // stderr, so the summary could not reach stdout. Fail on stderr before
      // spending a model call.
      if (!ctx.hasUI) {
        console.error("handoff needs an interactive session (TUI or RPC mode).");
        return;
      }

      const goal = await resolveGoal(args, ctx);
      if (goal === undefined) return;

      const entries = ctx.sessionManager.getBranch() as HandoffEntry[];
      const transcript = buildTranscript(entries);
      if (!transcript.trim()) {
        ctx.ui.notify("No conversation to hand off.", "error");
        return;
      }

      // Pi invalidates this ctx as soon as the session is replaced (a host
      // switch, /new, fork, or /reload). A replacement during the handoff must
      // cancel the run instead of resuming on the stale ctx, so watch for
      // switches for the lifetime of the command.
      const startSessionId = ctx.sessionManager.getSessionId();
      const cancelController = new AbortController();
      let cancelled = false;
      let settleModal: ((result: SummaryResult | undefined) => void) | undefined;

      // Pi emits both events before the old extension ctx is invalidated, so
      // the cancellation notice reaches the user from the event ctx. The
      // stale command ctx is never touched again after a replacement.
      const cancelHandoff = (
        _event: SessionBeforeSwitchEvent | SessionShutdownEvent,
        eventCtx: ExtensionContext,
      ): void => {
        if (cancelled) return;
        cancelled = true;
        cancelController.abort();
        settleModal?.(undefined);
        eventCtx.ui.notify("Handoff cancelled.", "info");
      };
      const removeBeforeSwitchWatcher = pi.on("session_before_switch", cancelHandoff);
      const removeShutdownWatcher = pi.on("session_shutdown", cancelHandoff);

      // A replacement that bypassed the watchers still invalidates this ctx:
      // the sessionManager getter throws on a stale ctx, and a different id
      // means the session moved. Either way the run stops here.
      const sessionWasReplaced = (): boolean => {
        if (cancelled) return true;
        try {
          return ctx.sessionManager.getSessionId() !== startSessionId;
        } catch {
          return true;
        }
      };

      try {
        // The spinner modal needs a custom component, which only the TUI has.
        // RPC mode reports hasUI but resolves custom() to undefined, so gate
        // the modal on the mode instead of on hasUI.
        let summary: SummaryResult | undefined;
        if (ctx.mode === "tui") {
          // Escape aborts the request through this controller and closes the
          // modal, so a stalled provider cannot block the session.
          const pending = generateSummary(transcript, goal, ctx, pi, cancelController.signal);
          summary = await ctx.ui.custom<SummaryResult | undefined>(
            (tui, theme, keybindings, done) => {
              // Session replacement and dispose() settle the modal through
              // this guard so the handler cannot hang until the request
              // timeout on a session that no longer exists.
              let settled = false;
              settleModal = (result) => {
                if (settled) return;
                settled = true;
                done(result);
              };

              // Resolve the modal when the summary finishes; generation
              // started before the modal opened so no time is lost to the
              // paint. After an Escape or a replacement the promise is
              // already resolved, so this is a no-op.
              void pending.then((result) => settleModal?.(result));

              const t = tui as { requestRender: () => void };
              let frameIndex = 0;
              const tick = setInterval(() => t.requestRender(), SPINNER_INTERVAL_MS);
              tick.unref();

              return {
                render(width: number): string[] {
                  const frame = SPINNER_FRAMES[frameIndex % SPINNER_FRAMES.length] ?? "⠋";
                  frameIndex++;
                  const spinner = theme.fg("accent", frame);
                  const text = theme.fg("dim", "Generating summary…");
                  return renderModalFrame(theme, width, [`${spinner} ${text}`], {
                    title: "Handoff",
                  });
                },
                invalidate(): void {},
                // Escape cancels the handoff and aborts the request; the
                // modal also closes itself when the summary finishes or
                // fails. Other keys are swallowed: the modal is
                // informational.
                handleInput(data: string): void {
                  if (keybindings.matches(data, "tui.select.cancel")) {
                    cancelController.abort();
                    settleModal?.(undefined);
                  }
                },
                dispose(): void {
                  clearInterval(tick);
                  // Pi tears the dialog down without done() on session
                  // replacement; settle so the handler resumes instead of
                  // waiting out the request timeout. Cancellation itself is
                  // decided by the replacement watchers.
                  settleModal?.(undefined);
                },
              };
            },
          );
          summary = toSummaryResult(summary);
        } else {
          summary = await generateSummary(transcript, goal, ctx, pi, cancelController.signal);
        }

        if (sessionWasReplaced()) return;

        if (summary === undefined) {
          ctx.ui.notify("Handoff cancelled.", "info");
          return;
        }

        if (!summary.ok) {
          ctx.ui.notify(summary.error, "error");
          return;
        }

        const editedSummary = await ctx.ui.editor("Review handoff prompt", summary.text);
        if (sessionWasReplaced()) return;

        if (editedSummary === undefined) {
          ctx.ui.notify("Handoff cancelled.", "info");
          return;
        }

        // The watchers come off before the deliberate replacement below so
        // the handoff's own newSession cannot cancel itself.
        removeBeforeSwitchWatcher();
        removeShutdownWatcher();

        const currentSessionFile = ctx.sessionManager.getSessionFile();
        const sessionName = formatGoalForSessionName(goal);

        const newSessionOptions: {
          parentSession?: string;
          setup: (sessionManager: HandoffSessionManager) => Promise<void>;
          withSession: (newCtx: HandoffReplacementContext) => Promise<void>;
        } = {
          setup: async (sessionManager) => {
            sessionManager.appendSessionInfo(sessionName);
          },
          withSession: async (newCtx) => {
            newCtx.ui.setEditorText(editedSummary);
            newCtx.ui.notify("Handoff ready. Press Enter to continue in the new session.", "info");
          },
        };
        if (currentSessionFile) {
          newSessionOptions.parentSession = currentSessionFile;
        }

        const result = await ctx.newSession(newSessionOptions);

        if (result.cancelled) {
          ctx.ui.notify("New session cancelled.", "info");
        }
      } finally {
        removeBeforeSwitchWatcher();
        removeShutdownWatcher();
      }
    },
  });
}
