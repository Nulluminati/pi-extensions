/** Shared hard-timeout bound for worker timers.
 *  Node clamps a setTimeout delay above 2^31-1 ms down to 1 ms
 *  (TimeoutOverflowWarning), so a larger timeout would kill the worker right
 *  after spawn or adoption. The plan gate refuses requests above this
 *  ceiling; the adoption arming site clamps to it. */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/** Largest whole-seconds request the ceiling accepts; used in refusal text. */
const MAX_TIMEOUT_S = Math.floor(MAX_TIMEOUT_MS / 1000);

/** Refuse a timeout Node cannot arm: setTimeout clamps delays above
 *  MAX_TIMEOUT_MS to 1 ms, which would kill the worker immediately. The
 *  source names the refused parameter so the caller can fix that input. */
export function assertArmableTimeoutMs(timeoutMs: number, source: string): void {
  if (timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(
      `${source} exceeds the ${MAX_TIMEOUT_S} s timeout ceiling (the largest delay setTimeout can arm); did you pass milliseconds instead of seconds?`,
    );
  }
}
