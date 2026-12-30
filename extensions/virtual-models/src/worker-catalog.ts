import type { ModelChoice } from "./policy.ts";

/** Provider order is an explicit preference within a model family, not a semantic routing heuristic. */
export const WORKER_TARGETS = {
  sol: ["openai-codex/gpt-6.1-sol"],
  deepseek: [
    "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1214",
    "opencode-go/deepseek-v4.1-flash",
  ],
  glm: ["zai/glm-5.3-flash", "synthetic/hf:zai-org/GLM-5.3-Flash", "opencode-go/glm-5.3-flash"],
} as const satisfies Record<ModelChoice, readonly string[]>;

/**
 * Z.ai charges more subscription quota during its peak hours: Monday to Friday, 14:00-18:00
 * Singapore Standard Time (UTC+8, no daylight saving), per https://docs.z.ai/devpack/overview.
 * In UTC this is Monday to Friday, from 06:00 inclusive to 10:00 exclusive.
 */
const ZAI_PEAK_UTC = { firstHour: 6, endHour: 10 } as const;

export function isZaiPeakHours(now: Date): boolean {
  const day = now.getUTCDay();
  const hour = now.getUTCHours();
  return day >= 1 && day <= 5 && hour >= ZAI_PEAK_UTC.firstHour && hour < ZAI_PEAK_UTC.endHour;
}

/**
 * Wall clock for route decisions. PI_VIRTUAL_MODELS_NOW pins it to an ISO timestamp so
 * runtime tests that spawn Pi and worker processes are independent of the host clock.
 */
export function routingNow(): Date {
  const fixed = process.env.PI_VIRTUAL_MODELS_NOW?.trim();
  if (!fixed) return new Date();
  const now = new Date(fixed);
  if (Number.isNaN(now.getTime())) throw new Error(`Invalid PI_VIRTUAL_MODELS_NOW: ${fixed}`);
  return now;
}

/** True when the peak-hour order differs from `WORKER_TARGETS` for this family. */
export function usesPeakOrder(family: ModelChoice, now: Date): boolean {
  return family === "glm" && isZaiPeakHours(now);
}

/** `WORKER_TARGETS` is the off-peak order. During Z.ai peak hours, GLM tries Z.ai last. */
export function providerOrder(family: ModelChoice, now: Date): readonly string[] {
  const targets: readonly string[] = WORKER_TARGETS[family];
  if (!usesPeakOrder(family, now)) return targets;
  const isZai = (modelSpec: string) => modelSpec.startsWith("zai/");
  return [...targets.filter((modelSpec) => !isZai(modelSpec)), ...targets.filter(isZai)];
}

export const FAMILY_FALLBACKS = [
  { id: "glm-flash-fallback", name: "GLM Flash provider fallback", family: "glm" },
  {
    id: "deepseek-flash-fallback",
    name: "DeepSeek Flash provider fallback",
    family: "deepseek",
  },
] as const;

export const WORKER_PHYSICAL_MODELS: readonly string[] = Object.values(WORKER_TARGETS).flat();

export function workerFamily(modelSpec: string): ModelChoice | undefined {
  for (const family of Object.keys(WORKER_TARGETS) as ModelChoice[]) {
    if ((WORKER_TARGETS[family] as readonly string[]).includes(modelSpec)) return family;
  }
  return undefined;
}
