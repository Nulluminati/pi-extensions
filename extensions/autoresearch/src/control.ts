/** Campaign control and reporting (action=status, action=stop). Status works
 *  without an active campaign; stop reverts a pending experiment and marks
 *  the config stopped, keeping config and log for the record. */

import type { AgentToolResult, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { projectStateRelative } from "../../../lib/paths.ts";
import { buildSummary, formatSummary } from "./format.ts";
import { discardExperiment } from "./measure.ts";
import { clearPending, entriesAndPending, loadPending } from "./pending.ts";
import {
  isCampaignOwner,
  loadConfig,
  loadUntrackedSnapshot,
  readLog,
  requireActiveConfig,
  stopConfig,
} from "./store.ts";
import type { InstanceState, PublishFn } from "./types.ts";

// --- Status action ---

export async function statusAction(
  state: InstanceState,
  ctx: ExtensionContext,
  publish: PublishFn,
): Promise<AgentToolResult<unknown>> {
  const cwd = ctx.cwd;
  const config = await loadConfig(cwd);
  if (!config) {
    return {
      content: [{ type: "text", text: "No autoresearch session in this project." }],
      details: { active: false },
    };
  }
  const entries = await entriesAndPending(state, cwd);
  const summary = buildSummary(config, entries);
  const sessionId = ctx.sessionManager.getSessionId();
  // A campaign owned by another session holds state this session may report,
  // but it is not running here: keep the single-session UI cleared instead of
  // advertising a loop nothing drives.
  const owned = isCampaignOwner(config, sessionId);
  publish(ctx, owned ? config : undefined, owned ? entries : []);

  const lines = [formatSummary(summary, entries)];
  if (summary.active && !owned) {
    lines.push(
      `Owned by session ${String(config.ownerSessionId)}: only that session drives the loop. If it has ended, the campaign is stranded. This session can stop it (action=stop), then take ownership (action=init).`,
    );
  }
  return {
    content: [{ type: "text", text: lines.join("\n\n") }],
    details: { summary },
  };
}

// --- Stop action ---

/** Any session may stop a campaign: stop is the release exit for one whose
 *  owner session ended, and the owner's continuation loop then stops on the
 *  next turn because the config reads as stopped. The caller holds the run
 *  lock for the whole revert, so a stop can never land inside the owner's
 *  run or keep. */
export async function stopAction(
  state: InstanceState,
  ctx: ExtensionContext,
  publish: PublishFn,
): Promise<AgentToolResult<unknown>> {
  const cwd = ctx.cwd;
  const config = await requireActiveConfig(cwd);
  await loadPending(state, cwd);
  const entries = await readLog(cwd);
  if (state.pending) {
    // A pending run means uncommitted experiment changes; revert them. The
    // recorded path set scopes the revert, so work this session started after
    // another session's pending run survives. Failures surface instead of
    // being swallowed so state stays honest.
    await discardExperiment(
      cwd,
      await loadUntrackedSnapshot(cwd),
      config.dirtyAtInit,
      state.pending.changes,
    );
    await clearPending(state, cwd);
  }
  const stopped = (await stopConfig(cwd)) ?? { ...config, stopped: true };
  publish(ctx, stopped, entries);
  return {
    content: [
      {
        type: "text",
        text: `Autoresearch stopped. Config and log kept in ${projectStateRelative("autoresearch")}/.`,
      },
    ],
    details: { active: false },
  };
}
