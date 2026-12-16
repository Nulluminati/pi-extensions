import type { TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveSmallModel } from "../../../lib/small-model.ts";
import { recordModelUsage } from "../../../lib/usage-record.ts";
import { SUMMARIZE_GUIDANCE } from "./constants.ts";
import type { BtwLiveState, BtwThreadState } from "./types.ts";

// --- Handoff ---

// Character cap for the transcript slice sent to the summarizer model.
const SUMMARIZE_TRANSCRIPT_MAX_CHARS = 12000;

// Flatten the side thread into a plain transcript for handoff/summary.
function flattenThreadForHandoff(thread: BtwThreadState): string {
  return thread.messages
    .map((m) => {
      if (m.role === "user") return `User: ${m.content}`;
      if (m.role === "assistant") {
        const text = m.content
          .filter((b): b is TextContent => b.type === "text")
          .map((b) => b.text)
          .join("");
        return `Side: ${text}`;
      }
      return `Tool(${m.toolName}) result: ${m.content
        .filter((b): b is TextContent => b.type === "text")
        .map((b) => b.text)
        .join("")}`;
    })
    .join("\n\n");
}

export function buildHandoffContent(
  thread: BtwThreadState,
  instructions: string,
  mode: "full" | "summary",
  summary: string,
): string {
  const header =
    mode === "full"
      ? "From a side conversation (full thread)"
      : "From a side conversation (summary)";
  const intro = instructions
    ? `User instructions for the main agent: ${instructions}\n\n`
    : "User instructions for the main agent: (none — incorporate as you see fit)\n\n";
  if (mode === "full") {
    return `${header}\n\n${intro}${flattenThreadForHandoff(thread)}`;
  }
  return `${header}\n\n${intro}${summary}`;
}

export async function runSummarize(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state: BtwLiveState,
  instructions: string,
  signal?: AbortSignal,
): Promise<string | null> {
  state.lastError = null;
  let resolved: Awaited<ReturnType<typeof resolveSmallModel>>;
  try {
    resolved = await resolveSmallModel(ctx);
  } catch (error) {
    ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
    return null;
  }
  const transcript = flattenThreadForHandoff(state.thread);
  if (!transcript.trim()) return null;
  const steer = instructions ? `\n\nSteer the summary: ${instructions}` : "";
  const prompt = `${SUMMARIZE_GUIDANCE}${steer}\n\nSide conversation transcript:\n${transcript.slice(0, SUMMARIZE_TRANSCRIPT_MAX_CHARS)}`;
  try {
    // The registry routes a virtual small model before the request.
    const response = await ctx.modelRegistry
      .streamSimple(
        resolved.model,
        {
          messages: [
            { role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() },
          ],
        },
        {
          ...resolved.auth,
          ...(resolved.reasoning ? { reasoning: resolved.reasoning } : {}),
          ...(signal ? { signal } : {}),
        },
      )
      .result();
    recordModelUsage(pi, {
      kind: "btw_summary",
      provider: response.provider,
      model: response.model,
      usage: response.usage,
    });
    // The request resolves (does not throw) on provider failures, so the
    // error has to be read from the stop reason before the content.
    if (response.stopReason === "error") {
      state.lastError = response.errorMessage || "provider error";
      return null;
    }
    if (response.stopReason === "aborted") return null;
    const text = response.content
      .filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => c.text)
      .join("\n")
      .trim();
    return text || null;
  } catch (error) {
    // Keep the cause so the caller can surface it instead of a generic warning.
    state.lastError = error instanceof Error ? error.message : String(error);
    return null;
  }
}
