/** Pending measurement between `run` and `log`: held in the instance state and
 *  mirrored to pending.json so a reload or fresh instance can still log (or
 *  must discard) a mid-experiment run. */

import { randomBytes } from "node:crypto";
import { type FileHandle, link, mkdir, open, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { isNodeError } from "../../../lib/errors.ts";
import { writeJsonAtomic } from "../../../lib/json-atomic.ts";
import { autoDir, readLog } from "./store.ts";
import type { InstanceState, PendingChanges, PendingMeasurement, RunEntry } from "./types.ts";

// --- Constants ---

const PENDING_FILE = "pending.json";

/** Exclusive-create attempts for the claim's staging file before giving up;
 *  mirrors writeJsonAtomic's bounded temp-name redraw. */
const CLAIM_TEMP_ATTEMPTS = 3;

// --- Pending measurement ---

function isPendingChanges(value: unknown): value is PendingChanges {
  if (!value || typeof value !== "object") return false;
  const changes = value as Partial<PendingChanges>;
  return (
    Array.isArray(changes.tracked) &&
    changes.tracked.every((path) => typeof path === "string") &&
    Array.isArray(changes.untracked) &&
    changes.untracked.every((path) => typeof path === "string")
  );
}

function isPendingMeasurement(value: unknown): value is PendingMeasurement {
  if (!value || typeof value !== "object") return false;
  const pending = value as Partial<PendingMeasurement>;
  return (
    Number.isSafeInteger(pending.run) &&
    (pending.run as number) > 0 &&
    typeof pending.description === "string" &&
    (pending.durationMs === undefined ||
      (typeof pending.durationMs === "number" &&
        Number.isFinite(pending.durationMs) &&
        pending.durationMs >= 0)) &&
    (pending.metric === undefined ||
      (typeof pending.metric === "number" && Number.isFinite(pending.metric))) &&
    (pending.hypothesis === undefined || typeof pending.hypothesis === "string") &&
    (pending.changes === undefined || isPendingChanges(pending.changes))
  );
}

/** Rehydrate a pending measurement left on disk by a reload or fresh instance. */
export async function loadPending(state: InstanceState, cwd: string): Promise<void> {
  const path = join(autoDir(cwd), PENDING_FILE);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (isNodeError(error) && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
      // Absent on disk means no pending run anywhere: drop any stale
      // in-memory copy so this instance neither refuses `run` for a run
      // another instance already resolved nor logs it twice.
      state.pending = undefined;
      return;
    }
    throw new Error(`autoresearch pending state ${path} is unreadable: ${String(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `autoresearch pending state ${path} is corrupt (invalid JSON); repair it before continuing: ${String(error)}`,
    );
  }
  if (!isPendingMeasurement(parsed)) {
    throw new Error(
      `autoresearch pending state ${path} is corrupt (invalid measurement); repair it before continuing.`,
    );
  }
  state.pending = parsed;
}

/**
 * Claim the pending slot before a run's checks or measure command start:
 * create pending.json with an exclusive create so exactly one of several
 * concurrent runs wins. The claim holds only what is known before measuring
 * (run number, description, hypothesis); savePending rewrites it with the
 * measured data once the measure command finishes. Returns false when
 * another run already holds the claim — the caller fails that run with the
 * "already pending" error.
 */
export async function claimPending(
  state: InstanceState,
  cwd: string,
  claim: PendingMeasurement,
): Promise<boolean> {
  const dir = autoDir(cwd);
  const path = join(dir, PENDING_FILE);
  await mkdir(dir, { recursive: true });
  let tmp = "";
  let handle: FileHandle | undefined;
  for (let attempt = 0; attempt < CLAIM_TEMP_ATTEMPTS; attempt += 1) {
    tmp = `${path}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      // "wx" = exclusive create: never truncates an existing temp file.
      handle = await open(tmp, "wx");
      break;
    } catch (error) {
      // A colliding temp name is redrawn; anything else fails visibly.
      if (isNodeError(error) && error.code === "EEXIST") continue;
      throw new Error(`autoresearch pending state ${path} could not be claimed: ${String(error)}`);
    }
  }
  if (!handle) {
    throw new Error(
      `Could not create a temp file for ${path}: ${CLAIM_TEMP_ATTEMPTS} exclusive-create attempts all hit an existing file`,
    );
  }
  // Stage the fsynced record under a unique temp name and link it onto
  // pending.json: link is an all-or-nothing create, so racing claimers
  // cannot both win, and the complete content exists before the name does —
  // a crash can never leave an empty or torn pending.json that would brick
  // run, log, and stop until manual repair.
  try {
    try {
      await handle.writeFile(JSON.stringify(claim, null, 2), "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await link(tmp, path);
    } finally {
      // The temp name is a duplicate directory entry after a winning link
      // and a stray file after a lost one; remove it either way.
      await unlink(tmp).catch(() => {});
    }
  } catch (error) {
    await unlink(tmp).catch(() => {});
    if (isNodeError(error) && error.code === "EEXIST") return false;
    throw new Error(
      `autoresearch pending state ${path} could not be claimed: ${String(error)} Claiming needs hard-link support (link(2)); filesystems without it (some network mounts and container overlays) cannot hold a pending claim.`,
    );
  }
  state.pending = claim;
  return true;
}

export async function entriesAndPending(state: InstanceState, cwd: string): Promise<RunEntry[]> {
  const entries = await readLog(cwd);
  await loadPending(state, cwd);
  if (state.pending) {
    entries.push({
      run: state.pending.run,
      at: Date.now(),
      status: "pending", // in flight: replaced by keep or discard at log time
      description: `[pending] ${state.pending.description}`,
      ...(state.pending.hypothesis !== undefined ? { hypothesis: state.pending.hypothesis } : {}),
      ...(state.pending.metric !== undefined ? { metric: state.pending.metric } : {}),
      ...(state.pending.durationMs !== undefined ? { durationMs: state.pending.durationMs } : {}),
    });
  }
  return entries;
}

export async function savePending(state: InstanceState, cwd: string): Promise<void> {
  if (state.pending) {
    await writeJsonAtomic(join(autoDir(cwd), PENDING_FILE), state.pending);
  }
}

export async function clearPending(state: InstanceState, cwd: string): Promise<void> {
  state.pending = undefined;
  const path = join(autoDir(cwd), PENDING_FILE);
  await unlink(path).catch((error) => {
    // A pending file that is already gone needs no clearing. Anything else
    // (EISDIR, EACCES) must surface instead of claiming the state is clear.
    if (!isNodeError(error) || error.code !== "ENOENT") {
      throw new Error(`autoresearch pending state ${path} could not be cleared: ${String(error)}`);
    }
  });
}
