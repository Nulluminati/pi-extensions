import { describe, expect, it } from "vitest";
import { formatPhysicalModelLabel, validatePhysicalModelSpec } from "../../lib/physical-model.ts";

describe("physical model helpers", () => {
  it("validates provider/model specs", () => {
    expect(validatePhysicalModelSpec("synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1214")).toBe(
      "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1214",
    );
    expect(validatePhysicalModelSpec("opencode-go/deepseek-v4.1-flash")).toBe(
      "opencode-go/deepseek-v4.1-flash",
    );
  });

  it("rejects virtual, missing, and malformed specs", () => {
    expect(validatePhysicalModelSpec("virtual-models/deepseek-flash-fallback")).toBeUndefined();
    expect(validatePhysicalModelSpec("")).toBeUndefined();
    expect(validatePhysicalModelSpec(undefined)).toBeUndefined();
    expect(validatePhysicalModelSpec("not-a-spec")).toBeUndefined();
    expect(validatePhysicalModelSpec(`synthetic/${"x".repeat(512)}`)).toBeUndefined();
  });

  it("formats a Hugging Face model as Name (provider)", () => {
    expect(formatPhysicalModelLabel("synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1214")).toBe(
      "DeepSeek-V4.1-Flash-1214 (synthetic)",
    );
  });

  it("formats a plain model id as Name (provider)", () => {
    expect(formatPhysicalModelLabel("opencode-go/deepseek-v4.1-flash")).toBe(
      "deepseek-v4.1-flash (opencode-go)",
    );
  });

  it("returns undefined for invalid or virtual specs", () => {
    expect(formatPhysicalModelLabel("virtual-models/deepseek-flash-fallback")).toBeUndefined();
    expect(formatPhysicalModelLabel("not-a-spec")).toBeUndefined();
    expect(formatPhysicalModelLabel(undefined)).toBeUndefined();
  });
});
