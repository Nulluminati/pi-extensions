/** Campaign initialization (action=init): worktree safety checks, config
 *  creation, baseline measurement, and the untracked snapshot that scopes
 *  later keeps and discards. */

import type { AgentToolResult, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { displayPath, runGit } from "../../../lib/git.ts";
import { isProjectStatePath, projectStateRelative } from "../../../lib/paths.ts";
import { buildSummary, formatSummary } from "./format.ts";
import {
  changedFiles,
  isGitRepo,
  listUntracked,
  MEASURE_TIMEOUT_MS,
  parseMetric,
  runCommand,
} from "./measure.ts";
import { clearPending, loadPending } from "./pending.ts";
import {
  appendLog,
  archiveLog,
  configFileExists,
  excludeAutoFromGit,
  loadConfig,
  nextRunNumber,
  readLog,
  saveConfig,
  savePrompt,
  saveUntrackedSnapshot,
  withConfigLock,
} from "./store.ts";
import type {
  AutoConfig,
  AutoresearchParams,
  InstanceState,
  PublishFn,
  RunEntry,
} from "./types.ts";

// --- Helpers ---

/** True when git currently ignores a file inside the campaign state
 *  directory. The local exclude is the only thing standing between
 *  keep/revert cycles and the campaign record, which now spans the whole
 *  run via pending.json, so init verifies it instead of trusting the
 *  write. */
async function isAutoDirIgnored(cwd: string): Promise<boolean> {
  try {
    await runGit(cwd, [
      "check-ignore",
      "-q",
      `${projectStateRelative("autoresearch")}/pending.json`,
    ]);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "GIT_BINARY_MISSING") throw error;
    // Exit 1 (not ignored) and any other git failure both mean the record
    // is not protected.
    return false;
  }
}

// --- Init action ---

export async function initAction(
  state: InstanceState,
  params: AutoresearchParams,
  ctx: ExtensionContext,
  publish: PublishFn,
): Promise<AgentToolResult<unknown>> {
  const cwd = ctx.cwd;
  const objective = typeof params.objective === "string" ? params.objective.trim() : "";
  const metric = typeof params.metric === "string" ? params.metric.trim() : "";
  const direction =
    params.direction === "higher" ? "higher" : params.direction === "lower" ? "lower" : undefined;
  const measure = typeof params.measure === "string" ? params.measure.trim() : "";
  if (!objective) throw new Error("init requires objective.");
  if (!metric) throw new Error("init requires metric.");
  if (!direction) throw new Error("init requires direction (lower or higher).");
  if (!measure) throw new Error("init requires measure (shell command that prints the metric).");
  // Worktree safety first: the clean-tree precondition protects user
  // data from keep/discard, so it must win over config-state errors
  // (a corrupt config still refuses init — just with the tree error
  // when both are wrong).
  let inRepo: boolean;
  try {
    inRepo = await isGitRepo(cwd);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "GIT_BINARY_MISSING") {
      throw new Error(
        "autoresearch requires git, but the git binary was not found on PATH. Install git (e.g. 'brew install git' on macOS, 'dnf install git' on Fedora) and re-run init.",
      );
    }
    throw error;
  }
  if (!inRepo) {
    throw new Error(
      "autoresearch requires a git repository (keeps are commits, discards are reverts).",
    );
  }
  const dirty = await changedFiles(cwd);
  // Tracked changes always block: keeps stage worktree changes and
  // discards restore tracked files from HEAD, so any pre-existing
  // tracked edit — even under the config dir — could be committed or
  // wiped by the loop. Only untracked extension-state files (missions,
  // messenger, …) are exempt; they are never staged or restored.
  const blocking = [
    ...dirty.tracked,
    ...dirty.untracked.filter((path) => !isProjectStatePath(path)),
  ];
  if (blocking.length > 0) {
    // Paths arrive as latin-1 byte strings; a valid UTF-8 name must read
    // as the text the user wrote, not as mojibake.
    const shown = blocking.slice(0, 10).map(displayPath).join("\n");
    const more = blocking.length > 10 ? `\n…and ${blocking.length - 10} more` : "";
    throw new Error(
      `autoresearch requires a clean worktree. Commit or stash these changes first:\n${shown}${more}`,
    );
  }
  // Campaign-state checks come after worktree safety: an active session
  // refuses re-init, a corrupt config fails visibly (never silently
  // overwritten), and a stopped session archives its log.
  // The check and the save below form a read-modify-write cycle on
  // config.json, so hold the config lock across both: two concurrent
  // inits then serialize and the second sees the first's active campaign
  // instead of clobbering it (stopConfig takes the same lock).
  const config = await withConfigLock(cwd, async () => {
    const existing = await loadConfig(cwd);
    if (existing && !existing.stopped) {
      throw new Error(
        "An active autoresearch session exists. Stop it (action=stop) before re-initializing.",
      );
    }
    // Re-init must not erase an unreadable or corrupt pending experiment.
    await loadPending(state, cwd);
    // Exclude the campaign state from git before anything else can depend
    // on it, and refuse to start when the exclude does not take effect:
    // an unprotected record could be destroyed by revert cycles and shows
    // up in the clean-status checks many campaigns gate on.
    await excludeAutoFromGit(cwd);
    if (!(await isAutoDirIgnored(cwd))) {
      throw new Error(
        `Could not exclude ${projectStateRelative("autoresearch")}/ from git locally (check .git/info/exclude). Refusing to start an unprotected campaign.`,
      );
    }
    if (existing?.stopped || (await configFileExists(cwd))) {
      // A stop only deactivates the campaign; archive its log so the new
      // campaign starts with a clean baseline and run numbering. A file that
      // exists but reads as absent (foreign shape) gets the same treatment:
      // the old log must never leak into the new campaign's baseline.
      await archiveLog(cwd);
    }
    const config: AutoConfig = {
      objective,
      metric,
      ...(typeof params.unit === "string" && params.unit.trim()
        ? { unit: params.unit.trim() }
        : {}),
      direction,
      measure,
      ...(typeof params.checks === "string" && params.checks.trim()
        ? { checks: params.checks.trim() }
        : {}),
      ...(typeof params.maxIterations === "number" && params.maxIterations > 0
        ? { maxIterations: params.maxIterations }
        : {}),
      // Only this session's agent_end continues the loop; other sessions
      // in the project see the state (widget, fallback status) but are
      // never hijacked into driving someone else's experiment.
      ...(ctx.sessionManager.getSessionId()
        ? { ownerSessionId: ctx.sessionManager.getSessionId() }
        : {}),
      createdAt: Date.now(),
      // Defensive record of tracked files already dirty when the
      // campaign started (normally empty: the precondition above refuses
      // to start on tracked changes). Keeps never stage these files and
      // discards never restore them.
      ...(dirty.tracked.length > 0 ? { dirtyAtInit: dirty.tracked } : {}),
    };
    await saveConfig(cwd, config);
    return config;
  });
  await savePrompt(cwd, config, typeof params.notes === "string" ? params.notes : undefined);
  await clearPending(state, cwd);

  // Baseline measurement of the current state.
  const measured = await runCommand(measure, cwd, MEASURE_TIMEOUT_MS);
  // Parse the full retained output: a measure command may print the
  // metric and still exit non-zero (or overflow a buffer).
  const metricValue = parseMetric(measured.metricOutput, metric);
  const entries = await readLog(cwd);
  const baselineEntry: RunEntry = {
    run: nextRunNumber(entries),
    at: Date.now(),
    status: metricValue === undefined ? "invalid" : "baseline",
    description: "baseline (state at init)",
    ...(metricValue !== undefined ? { metric: metricValue } : {}),
    durationMs: measured.durationMs,
  };
  await appendLog(cwd, baselineEntry);
  entries.push(baselineEntry);
  // Baseline the untracked file set so discards can scope themselves to
  // experiment-created files instead of wiping all untracked work.
  await saveUntrackedSnapshot(cwd, await listUntracked(cwd));

  publish(ctx, config, entries);

  return {
    content: [
      {
        type: "text",
        text: `Autoresearch initialized. Baseline: ${baselineEntry.metric ?? "unparseable — check the measure command output"}. ${formatSummary(buildSummary(config, entries), entries)}`,
      },
    ],
    details: { config, baseline: baselineEntry },
  };
}
