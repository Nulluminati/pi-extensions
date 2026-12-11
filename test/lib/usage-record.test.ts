import type { Usage } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { recordModelUsage } from "../../lib/usage-record.ts";

function usage(overrides: Partial<Usage> = {}): Usage {
  return {
    input: 10,
    output: 5,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 15,
    cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
    ...overrides,
  };
}

describe("recordModelUsage", () => {
  it("appends one usage entry with the kind, model, usage, and note", () => {
    const pi = { appendUsage: vi.fn() };
    const reported = usage();
    recordModelUsage(pi, {
      kind: "session_name",
      provider: "openai",
      model: "gpt-5-mini",
      usage: reported,
      note: "title",
    });
    expect(pi.appendUsage).toHaveBeenCalledWith({
      kind: "session_name",
      provider: "openai",
      model: "gpt-5-mini",
      usage: reported,
      note: "title",
    });
  });

  it("leaves the note out when none is given", () => {
    const pi = { appendUsage: vi.fn() };
    recordModelUsage(pi, { kind: "k", provider: "p", model: "m", usage: usage() });
    expect(pi.appendUsage.mock.calls[0]?.[0]).not.toHaveProperty("note");
  });

  it("skips missing usage", () => {
    const pi = { appendUsage: vi.fn() };
    recordModelUsage(pi, { kind: "k", provider: "p", model: "m", usage: undefined });
    expect(pi.appendUsage).not.toHaveBeenCalled();
  });

  it("skips usage with no tokens and no cost", () => {
    const pi = { appendUsage: vi.fn() };
    recordModelUsage(pi, {
      kind: "k",
      provider: "p",
      model: "m",
      usage: usage({
        input: 0,
        output: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      }),
    });
    expect(pi.appendUsage).not.toHaveBeenCalled();
  });

  it("keeps cost-only usage", () => {
    const pi = { appendUsage: vi.fn() };
    recordModelUsage(pi, {
      kind: "k",
      provider: "p",
      model: "m",
      usage: usage({
        input: 0,
        output: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
      }),
    });
    expect(pi.appendUsage).toHaveBeenCalledOnce();
  });

  it("ignores a stale extension API that throws", () => {
    const pi = {
      appendUsage: vi.fn(() => {
        throw new Error("This extension ctx is stale");
      }),
    };
    expect(() =>
      recordModelUsage(pi, { kind: "k", provider: "p", model: "m", usage: usage() }),
    ).not.toThrow();
  });
});
