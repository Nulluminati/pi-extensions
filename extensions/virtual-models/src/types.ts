import type { ClassifierResult } from "@earendil-works/pi-ai";
import type { ModelRouteRequest } from "@earendil-works/pi-coding-agent";

interface ClassifierRecord {
  attempted: boolean;
  status: string;
  provider: string;
  model: string;
  usage?: ClassifierResult["usage"];
}
export interface RouteRecord {
  policyVersion: string;
  role: "main" | "worker";
  selected: string;
  requestReason: ModelRouteRequest["reason"];
  requestedThinking: string;
  effectiveThinking?: string;
  dispatched?: string;
  previous?: string;
  switched?: boolean;
  /** Present only when a fresh choice used the Z.ai peak-hour provider order. */
  peakHours?: boolean;
  reason: string;
  status: "routed" | "paused" | "error";
  latencyMs: number;
  classifier?: ClassifierRecord;
}
