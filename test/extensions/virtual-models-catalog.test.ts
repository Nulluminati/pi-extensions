import { describe, expect, it } from "vitest";
import {
  isZaiPeakHours,
  providerOrder,
  WORKER_TARGETS,
} from "../../extensions/virtual-models/src/worker-catalog.ts";

const peak = new Date("2026-12-07T07:00:00Z");
const offPeak = new Date("2026-12-07T12:00:00Z");

describe("Z.ai peak hours", () => {
  it.each([
    ["2026-12-07T05:59:59Z", false],
    ["2026-12-07T06:00:00Z", true],
    ["2026-12-07T09:59:59Z", true],
    ["2026-12-07T10:00:00Z", false],
    ["2026-12-11T08:00:00Z", true],
    ["2026-12-12T07:00:00Z", false],
    ["2026-12-13T07:00:00Z", false],
  ])("treats %s as peak=%s (Monday to Friday, 14:00-18:00 UTC+8)", (time, expected) => {
    expect(isZaiPeakHours(new Date(time))).toBe(expected);
  });
});

describe("provider order", () => {
  it("moves Z.ai to the end of the GLM chain during peak hours", () => {
    expect(providerOrder("glm", peak)).toEqual([
      "synthetic/hf:zai-org/GLM-5.3-Flash",
      "opencode-go/glm-5.3-flash",
      "zai/glm-5.3-flash",
    ]);
  });

  it("keeps Z.ai first off-peak", () => {
    expect(providerOrder("glm", offPeak)).toEqual(WORKER_TARGETS.glm);
  });

  it.each(["deepseek", "sol"] as const)(
    "does not change the %s order during peak hours",
    (family) => {
      expect(providerOrder(family, peak)).toEqual(WORKER_TARGETS[family]);
    },
  );
});
