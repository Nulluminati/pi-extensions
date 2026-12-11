import { resolve } from "node:path";
import type { ClassifierApi, ClassifierModel, ClassifierResult } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPiSession, type PiSession } from "../harness/pi-session.ts";

let harness: PiSession | undefined;

beforeEach(() => {
  vi.stubEnv("NEURALWATT_API_KEY", "nw_test_key");
});

afterEach(async () => {
  await harness?.dispose();
  harness = undefined;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function catalogResponse(ids: string[]): Response {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    json: () => Promise.resolve({ data: ids.map((id) => ({ id })) }),
  } as Response;
}

function decisionResponse(): Response {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    json: () =>
      Promise.resolve({
        id: "decision-1",
        answers: {
          positive: {
            type: "noul",
            noul: 0.97,
            probabilities: { yes: 0.97, no: 0.03 },
            confidence: 0.9,
          },
        },
        usage: { input_tokens: 100, output_tokens: 1 },
      }),
  } as Response;
}

describe("neuralwatt decision models in a real Pi session", () => {
  it("registers the decision models as classifiers and classifies through /v1/systemone", async () => {
    async function respond(url: string | URL | Request, _init?: RequestInit): Promise<Response> {
      const href = String(url);
      if (href.endsWith("/models")) return catalogResponse(["bison-1", "mammoth-1", "nw-decision"]);
      if (href.endsWith("/systemone")) return decisionResponse();
      throw new Error(`unexpected fetch: ${href}`);
    }
    const fetchMock = vi.fn(respond);
    vi.stubGlobal("fetch", fetchMock);

    let classifierIds: string[] = [];
    let chatIds: string[] = [];
    let classifyResult: ClassifierResult | undefined;

    // Probe extension: reads Pi's real registry during session_start, which
    // Pi awaits, so the values are ready when createPiSession returns.
    const probe = (pi: ExtensionAPI) => {
      pi.on("session_start", async (_event, ctx) => {
        classifierIds = ctx.modelRegistry
          .getModelsOfType("classifier", "neuralwatt")
          .map((model) => model.id);
        chatIds = ctx.modelRegistry
          .getAll()
          .filter((model) => model.provider === "neuralwatt")
          .map((model) => model.id);
        const model: ClassifierModel<ClassifierApi> | undefined = ctx.modelRegistry.getModelOfType(
          "classifier",
          "neuralwatt",
          "mammoth-1",
        );
        if (!model) return;
        classifyResult = await ctx.modelRegistry.classify(model, {
          state: { text: "I love it." },
          questions: {
            positive: {
              type: "bool",
              instructions: "Is this text positive?",
              criteria: { true: "positive", false: "not positive" },
            },
          },
        });
      });
    };

    harness = await createPiSession({
      // Load the extension through Pi's own loader, so its pi-ai imports resolve
      // the same way they do in a real session.
      extensionPaths: [resolve(import.meta.dirname, "../../extensions/neuralwatt/neuralwatt.ts")],
      extensions: [probe],
    });

    expect(classifierIds.sort()).toEqual(["bison-1", "mammoth-1", "nw-decision"]);
    expect(chatIds).not.toContain("bison-1");
    expect(chatIds).not.toContain("mammoth-1");
    expect(chatIds).not.toContain("nw-decision");

    expect(classifyResult?.stopReason).toBe("stop");
    expect(classifyResult?.answers.positive).toEqual({ type: "bool", probability: 0.97 });

    const systemOneCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/systemone"));
    expect(systemOneCall).toBeDefined();
    const init = systemOneCall?.[1];
    expect(JSON.parse(String(init?.body))).toEqual(
      expect.objectContaining({
        model: "mammoth-1",
        questions: expect.objectContaining({ positive: expect.objectContaining({ type: "noul" }) }),
      }),
    );
  });
});
