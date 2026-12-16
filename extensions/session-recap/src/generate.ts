import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveSmallModel } from "../../../lib/small-model.ts";
import { recordModelUsage } from "../../../lib/usage-record.ts";
import { PROMPT_TRANSCRIPT_MAX_CHARS } from "./constants.ts";
import { fitTranscriptTail } from "./transcript.ts";

export async function generateRecap(
  transcript: string,
  ctx: ExtensionContext,
  signal: AbortSignal | undefined,
  pi: Pick<ExtensionAPI, "appendUsage">,
): Promise<string | undefined> {
  const resolved = await resolveSmallModel(ctx);
  const promptTranscript = fitTranscriptTail(transcript, PROMPT_TRANSCRIPT_MAX_CHARS);

  const prompt = `You produce a single-line recap of what the coding agent just did, so the user can re-enter flow after switching focus back to this session.

Rules:
- Output ONE line, no preamble, no markdown.
- Format: \`recap: <what happened, past tense, concrete>. Next: <one-line next step>.\`
- If there is no meaningful next step, omit the \`Next:\` clause.
- If the transcript shows the turn was aborted or errored, say so explicitly.
- Use file/function names where relevant. Be concrete, not vague.
- Max ~220 characters.

<transcript>
${promptTranscript}
</transcript>`;

  const options: SimpleStreamOptions = {
    ...resolved.auth,
    cacheRetention: "none",
    maxTokens: 256,
  };
  if (resolved.reasoning) {
    options.reasoning = resolved.reasoning;
  }
  if (signal) {
    options.signal = signal;
  }

  // The registry routes a virtual small model before the request.
  const response = await ctx.modelRegistry
    .streamSimple(
      resolved.model,
      {
        systemPrompt: "You write terse, concrete session recaps for a coding agent UI.",
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: prompt }],
            timestamp: Date.now(),
          },
        ],
      },
      options,
    )
    .result();
  recordModelUsage(pi, {
    kind: "session_recap",
    provider: response.provider,
    model: response.model,
    usage: response.usage,
  });

  // The request resolves (does not throw) on provider failures, so the error
  // has to be read from the stop reason. Partial text on an error response is
  // not a valid recap.
  if (response.stopReason === "error") {
    throw new Error(response.errorMessage || "Recap request failed");
  }
  if (response.stopReason === "aborted") return undefined;

  if (!response.content) return undefined;
  const text = response.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n")
    .trim();

  return text ? text.split(/\r?\n/, 1)[0]?.trim() : undefined;
}
