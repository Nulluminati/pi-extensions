import type {
  ClassifierAnswer,
  ClassifierApi,
  ClassifierContext,
  ClassifierModel,
  ClassifierOptions,
  ClassifierQuestion,
  ClassifierResult,
  ProviderHeaders,
  Usage,
} from "@earendil-works/pi-ai";
import { calculateCost } from "@earendil-works/pi-ai/models";
import { createTimeoutController } from "../../../lib/fetch-timeout.ts";
import {
  FETCH_TIMEOUT_MS,
  NEURALWATT_CLIENT_HEADERS,
  NEURALWATT_SYSTEMONE_ENDPOINT,
} from "./constants.ts";
import type { NeuralwattDecisionResponse } from "./types.ts";

/**
 * Neuralwatt decision models answer typed questions about JSON state on
 * POST /v1/systemone. They never chat: /v1/chat/completions rejects their ids
 * with HTTP 400. The wire format is TypeSafe's System One protocol with one
 * difference: the gateway names the yes/no question type `noul`, not `bool`.
 *
 * Pi's built-in `typesafe-system-one` implementation is not reachable from an
 * extension, because Pi resolves `@earendil-works/pi-ai` imports to a fixed set
 * of virtual modules that does not include api implementations. An external
 * provider therefore supplies its own `classify`, which is what this module is.
 */

/** Wire form of a question; `bool` questions travel as `noul`. */
type WireQuestion =
  | { type: "noul"; instructions: string; criteria: { true: string; false: string } }
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] };

/** The `bool` criterion keys the gateway reads as the two options. */
function toWireQuestion(question: ClassifierQuestion): WireQuestion {
  if (question.type === "bool") {
    return { type: "noul", instructions: question.instructions, criteria: question.criteria };
  }
  return question;
}

/** Merge header sources, dropping the null values pi uses to suppress a default. */
function mergeHeaders(...sources: Array<ProviderHeaders | undefined>): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const source of sources) {
    for (const [name, value] of Object.entries(source ?? {})) {
      if (value !== null) merged[name] = value;
    }
  }
  return merged;
}

function requiredNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Neuralwatt decision response returned an invalid ${field}`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseProbabilities(value: unknown, id: string): Record<string, number> {
  if (!isRecord(value)) {
    throw new Error(`Neuralwatt decision response returned invalid probabilities for ${id}`);
  }
  const entries = Object.entries(value).map(
    ([label, probability]) =>
      [label, requiredNumber(probability, `probability for ${id}.${label}`)] as const,
  );
  return Object.fromEntries(entries);
}

/** Read one answer, rejecting a shape the model's question type does not accept. */
function parseAnswer(id: string, question: ClassifierQuestion, value: unknown): ClassifierAnswer {
  if (!isRecord(value)) {
    throw new Error(`Neuralwatt decision response did not answer ${id}`);
  }
  if (question.type === "choice") {
    if (value.type !== "choice" || typeof value.choice !== "string") {
      throw new Error(`Neuralwatt decision response did not return a choice for ${id}`);
    }
    return {
      type: "choice",
      choice: value.choice,
      probabilities: parseProbabilities(value.probabilities, id),
      confidence: requiredNumber(value.confidence, `confidence for ${id}`),
    };
  }
  if (question.type === "score") {
    if (value.type !== "score") {
      throw new Error(`Neuralwatt decision response did not return a score for ${id}`);
    }
    return {
      type: "score",
      score: requiredNumber(value.score, `score for ${id}`),
      confidence: requiredNumber(value.confidence, `confidence for ${id}`),
    };
  }
  if (value.type !== "noul") {
    throw new Error(`Neuralwatt decision response did not return a yes/no answer for ${id}`);
  }
  return { type: "bool", probability: requiredNumber(value.noul, `probability for ${id}`) };
}

function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Usage priced from the model's catalog entry. The gateway reports
 * `{input_tokens, output_tokens}`; a response without counts leaves the result
 * without usage rather than failing it.
 */
function parseUsage(
  value: NeuralwattDecisionResponse["usage"],
  model: ClassifierModel<ClassifierApi>,
): Usage | undefined {
  if (!value || (value.input_tokens === undefined && value.output_tokens === undefined)) {
    return undefined;
  }
  const input = tokenCount(value.input_tokens);
  const output = tokenCount(value.output_tokens);
  const usage: Usage = {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  usage.cost = calculateCost(model, usage);
  return usage;
}

/**
 * Run one Neuralwatt decision request. Never throws: an error sets
 * `stopReason: "error"` and `errorMessage`, matching the classifier contract.
 */
export async function classifyDecision(
  model: ClassifierModel<ClassifierApi>,
  context: ClassifierContext,
  options?: ClassifierOptions,
): Promise<ClassifierResult> {
  const result: ClassifierResult = {
    api: model.api,
    provider: model.provider,
    model: model.id,
    answers: {},
    stopReason: "stop",
    timestamp: Date.now(),
  };

  const { signal, cleanup } = createTimeoutController({
    timeoutMs: options?.timeoutMs ?? FETCH_TIMEOUT_MS,
    signal: options?.signal,
  });
  try {
    const apiKey = options?.apiKey;
    if (!apiKey) throw new Error(`No API key for provider: ${model.provider}`);
    if (context.images?.length) {
      throw new Error(`Neuralwatt decision model ${model.id} does not accept images`);
    }

    const questions = Object.fromEntries(
      Object.entries(context.questions).map(([id, question]) => [id, toWireQuestion(question)]),
    );
    const payload = { model: model.id, state: context.state, questions };
    const transformed = await options?.onPayload?.(payload, model);
    const body = transformed ?? payload;

    const requestFetch = options?.fetch ?? fetch;
    const response = await requestFetch(NEURALWATT_SYSTEMONE_ENDPOINT, {
      method: "POST",
      headers: mergeHeaders(
        NEURALWATT_CLIENT_HEADERS,
        { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        options?.headers,
      ),
      body: JSON.stringify(body),
      signal,
    });
    await options?.onResponse?.(
      { status: response.status, headers: Object.fromEntries(response.headers) },
      model,
    );
    if (!response.ok) {
      throw new Error(`Neuralwatt System One API returned ${response.status}`);
    }

    const data = (await response.json()) as NeuralwattDecisionResponse;
    if (typeof data.id === "string" && data.id) result.responseId = data.id;
    // Set before parsing answers: a request with malformed answers was still billed.
    const usage = parseUsage(data.usage, model);
    if (usage) result.usage = usage;
    result.answers = Object.fromEntries(
      Object.entries(context.questions).map(([id, question]) => [
        id,
        parseAnswer(id, question, data.answers?.[id]),
      ]),
    );
    return result;
  } catch (error) {
    result.stopReason = options?.signal?.aborted ? "aborted" : "error";
    result.errorMessage = `Neuralwatt System One API error: ${
      error instanceof Error ? error.message : String(error)
    }`;
    return result;
  } finally {
    cleanup();
  }
}

/** Classifier implementation registered on the extension's provider config. */
export const NEURALWATT_CLASSIFIERS = {
  "typesafe-system-one": { classify: classifyDecision },
} as const;
