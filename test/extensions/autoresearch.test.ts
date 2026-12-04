import { exec, execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import autoresearchExtension from "../../extensions/autoresearch/autoresearch.ts";
import { buildSummary } from "../../extensions/autoresearch/src/format.ts";
import {
  CHECKS_TIMEOUT_MS,
  changedFiles,
  parseMetric,
  runCommand,
} from "../../extensions/autoresearch/src/measure.ts";
import { clearPending } from "../../extensions/autoresearch/src/pending.ts";
import { AUTORESEARCH_PARAMETERS } from "../../extensions/autoresearch/src/schemas.ts";
import { bestEntry, iterationCount, spreadScore } from "../../extensions/autoresearch/src/stats.ts";
import {
  autoDir,
  loadConfig,
  loadUntrackedSnapshot,
  readLog,
  saveUntrackedSnapshot,
} from "../../extensions/autoresearch/src/store.ts";
import type { RunEntry } from "../../extensions/autoresearch/src/types.ts";
import { cleanGitEnv, runGitBytes } from "../../lib/git.ts";
import { projectStateRelative } from "../../lib/paths.ts";
import { __resetWidgetStrip, STRIP_KEY_ABOVE } from "../../lib/widget-strip.ts";
import { createMockContext, type MockContext } from "../mocks/context-mocks.ts";
import { createMockPi, type MockPi } from "../mocks/pi-mocks.ts";
import { contentText } from "../mocks/test-helpers.ts";

const execFileAsync = promisify(execFile);
const execAsync = promisify(exec);
const gitOpts = (cwd: string) => ({ cwd, env: cleanGitEnv() });

// Pass-through spy on exec so tests can assert the options passed to child
// processes (e.g. the git commit timeout) while everything still really runs.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const spied = vi.fn(actual.exec);
  // Node's exec carries a custom promisify symbol that vi.fn drops; reattach
  // an equivalent so promisify(exec) still resolves {stdout, stderr}, while
  // calls keep flowing through the spy so tests can inspect them.
  const promisified = (command: string, options?: Parameters<typeof actual.exec>[1]) =>
    new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      spied(command, options, (error, stdout, stderr) => {
        if (error) {
          Object.assign(error, { stdout, stderr });
          reject(error);
        } else {
          resolve({ stdout: String(stdout), stderr: String(stderr) });
        }
      });
    });
  return {
    ...actual,
    exec: Object.assign(spied, {
      [Symbol.for("nodejs.util.promisify.custom")]: promisified,
    }),
  };
});

async function initGitRepo(cwd: string): Promise<void> {
  await execFileAsync("git", ["init", "-q"], gitOpts(cwd));
  await execFileAsync("git", ["config", "user.email", "test@example.com"], gitOpts(cwd));
  await execFileAsync("git", ["config", "user.name", "Test"], gitOpts(cwd));
  await writeFile(join(cwd, "code.txt"), "v1\n");
  await writeFile(join(cwd, "metric.txt"), "100\n");
  await execFileAsync("git", ["add", "."], gitOpts(cwd));
  await execFileAsync("git", ["commit", "-qm", "init"], gitOpts(cwd));
}

/** Resolve true when `promise` settles within `ms`, false while it is still
 *  pending. Tests use it to prove an action is blocked on the run lock
 *  instead of entering the tree in the middle of another action. */
async function settledWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      timeout,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Hold the run lock from a stand-in action so a test can land an action on a
 *  busy lock. The real waiter budget is a whole run (RUN_LOCK_WAIT_MS), so the
 *  mocked withRunLock forces a short one. */
async function busyRunLock(cwd: string, waitMs: number) {
  const store = await import("../../extensions/autoresearch/src/store.ts");
  const realWithRunLock = store.withRunLock;
  const spy = vi
    .spyOn(store, "withRunLock")
    .mockImplementation((lockCwd, fn, options) =>
      realWithRunLock(lockCwd, fn, { ...options, timeoutMs: waitMs }),
    );
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const reached = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const holder = realWithRunLock(cwd, async () => {
    entered();
    await gate;
  });
  await reached;
  return {
    holder,
    restore: async () => {
      release();
      await holder.catch(() => {});
      spy.mockRestore();
    },
  };
}

describe("autoresearch-extension", () => {
  let cwd: string;
  let mockPi: MockPi;
  let mockCtx: MockContext;

  const executeTool = async (params: Record<string, unknown>) => {
    const tool = mockPi.registerTool.mock.calls[0][0];
    return tool.execute("call-1", params as never, undefined, undefined, mockCtx);
  };

  const getEventHandler = (eventType: string, pi: MockPi = mockPi) => {
    for (const call of pi.on.mock.calls) {
      if (call[0] === eventType) return call[1];
    }
    throw new Error(`handler for ${eventType} not found`);
  };

  const initSession = async (extra: Record<string, unknown> = {}) => {
    return executeTool({
      action: "init",
      objective: "Make the code faster",
      metric: "time",
      direction: "lower",
      measure: "cat metric.txt",
      ...extra,
    });
  };

  const runAndLog = async (
    metricValue: string,
    status: "keep" | "discard",
    description: string,
  ) => {
    await writeFile(join(cwd, "code.txt"), `changed for ${description}\n`);
    await writeFile(join(cwd, "metric.txt"), `${metricValue}\n`);
    const run = await executeTool({
      action: "run",
      description,
      hypothesis: "smaller is faster",
    });
    expect(run.details.pending.metric).toBe(Number(metricValue));
    return executeTool({ action: "log", status, description });
  };

  // Isolate git's ignore sources so project-state scenarios see a
  // host-independent `git status`: /dev/null for global config, no system
  // config, and an empty XDG dir for the default ignore file. Returns the
  // XDG dir so the caller can remove it (vi.unstubAllEnvs does not).
  const stubIsolatedGitEnv = async (): Promise<string> => {
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    const emptyXdgConfig = await mkdtemp(join(tmpdir(), "autoresearch-xdg-"));
    vi.stubEnv("XDG_CONFIG_HOME", emptyXdgConfig);
    return emptyXdgConfig;
  };

  beforeEach(async () => {
    __resetWidgetStrip();
    cwd = await mkdtemp(join(tmpdir(), "autoresearch-test-"));
    await initGitRepo(cwd);
    mockPi = createMockPi() as MockPi;
    mockCtx = createMockContext();
    (mockCtx as { cwd: string }).cwd = cwd;
    await autoresearchExtension(mockPi);
    // Initialize per-turn state the agent_end handler relies on.
    await getEventHandler("session_start")({ type: "session_start", reason: "startup" }, mockCtx);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true });
  });

  it("init refuses to run outside a git repository", async () => {
    const plain = await mkdtemp(join(tmpdir(), "autoresearch-plain-"));
    try {
      (mockCtx as { cwd: string }).cwd = plain;
      await expect(initSession()).rejects.toThrow(/git repository/);
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  });

  it("init names the missing git binary instead of repo absence", async () => {
    const empty = await mkdtemp(join(tmpdir(), "autoresearch-nogit-path-"));
    try {
      vi.stubEnv("PATH", empty);
      await expect(initSession()).rejects.toThrow(/not found on PATH/);
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });

  it("init records the baseline and writes .pi/autoresearch files", async () => {
    const res = await initSession();
    expect(contentText(res)).toContain("Baseline: 100");

    const config = await loadConfig(cwd);
    expect(config?.metric).toBe("time");
    expect(config?.stopped).toBeUndefined();
    const entries = await readLog(cwd);
    expect(entries).toHaveLength(1);
    expect(entries[0].status).toBe("baseline");
    expect(entries[0].metric).toBe(100);

    const stateDir = join(cwd, CONFIG_DIR_NAME, "autoresearch");
    expect(existsSync(join(stateDir, "config.json"))).toBe(true);
    expect(existsSync(join(stateDir, "log.jsonl"))).toBe(true);
    expect(existsSync(join(stateDir, "untracked-snapshot.json"))).toBe(true);
    const prompt = await readFile(join(stateDir, "prompt.md"), "utf8");
    expect(prompt).toContain("Make the code faster");
    expect(existsSync(join(cwd, ".auto"))).toBe(false);

    // Footer status uses the shared themed status line.
    expect(mockCtx.ui.setStatus).toHaveBeenCalledWith(
      "autoresearch",
      expect.stringContaining("Autoresearch:"),
    );

    // .pi/autoresearch/ is excluded from git locally.
    const exclude = await readFile(join(cwd, ".git/info/exclude"), "utf8");
    expect(exclude.split("\n")).toContain(`${projectStateRelative("autoresearch")}/`);
    expect(exclude.split("\n")).not.toContain(".auto/");
  });

  it("init rejects a second active session", async () => {
    await initSession();
    await expect(initSession()).rejects.toThrow(/already exists|active autoresearch/);
  });

  it("init refuses to start when the local git exclude does not take effect", async () => {
    // Isolate git's ignore sources: this host's global excludes file also
    // ignores the state directory, which would mask the broken local one.
    const emptyXdgConfig = await stubIsolatedGitEnv();
    try {
      // The exclude file is a symlink to /dev/null: the pattern write
      // vanishes silently, so the campaign state would stay visible to git.
      const excludePath = join(cwd, ".git", "info", "exclude");
      await rm(excludePath, { force: true });
      await symlink("/dev/null", excludePath);
      await expect(initSession()).rejects.toThrow(/exclude/i);
      // No campaign exists for the unprotected state directory.
      expect(await loadConfig(cwd)).toBeUndefined();
    } finally {
      await rm(emptyXdgConfig, { recursive: true, force: true });
    }
  });

  it("concurrent inits serialize on the config lock so only one campaign wins", async () => {
    // Gate both inits at the worktree probe and stub it to an instant
    // resolve, so they reach the config check-then-save cycle in the same
    // tick. Without the lock both pass the check and the second save
    // clobbers the first campaign (same shape as messenger's concurrent
    // claimIdentity test).
    const measure = await import("../../extensions/autoresearch/src/measure.ts");
    let arrived = 0;
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const isGitRepoSpy = vi.spyOn(measure, "isGitRepo").mockResolvedValue(true);
    const changedFilesSpy = vi.spyOn(measure, "changedFiles").mockImplementation(async () => {
      arrived += 1;
      if (arrived === 2) releaseGate();
      await gate;
      return { tracked: [], untracked: [] };
    });
    try {
      const results = await Promise.allSettled([
        initSession(),
        initSession({ objective: "Second concurrent objective" }),
      ]);

      const fulfilled = results.filter((result) => result.status === "fulfilled");
      const rejected = results.filter((result) => result.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      const reason = (rejected[0] as PromiseRejectedResult).reason as Error;
      expect(reason.message).toMatch(/active autoresearch session exists/i);

      // The surviving campaign is whole: active, owned by one objective,
      // with a single baseline run — not a blend of both inits.
      const config = await loadConfig(cwd);
      expect(config?.stopped).toBeUndefined();
      expect(["Make the code faster", "Second concurrent objective"]).toContain(config?.objective);
      expect((await readLog(cwd)).map((entry) => entry.status)).toEqual(["baseline"]);
    } finally {
      isGitRepoSpy.mockRestore();
      changedFilesSpy.mockRestore();
    }
  });

  it("init rejects tracked pre-existing work without writing campaign state", async () => {
    // A modified tracked file predates the campaign; a later discard must not
    // reset it and a later keep must not commit it.
    await writeFile(join(cwd, "code.txt"), "pre-existing edit\n");

    await expect(initSession()).rejects.toThrow(/clean worktree/i);

    // The pre-existing edit is preserved and no state was written.
    expect(await readFile(join(cwd, "code.txt"), "utf8")).toBe("pre-existing edit\n");
    expect(existsSync(join(cwd, CONFIG_DIR_NAME, "autoresearch"))).toBe(false);
    const exclude = await readFile(join(cwd, ".git/info/exclude"), "utf8").catch(() => "");
    expect(exclude).not.toContain(`${projectStateRelative("autoresearch")}/`);
  });

  it("init names a dirty UTF-8 file as the text the user wrote", async () => {
    // Git reports the name as bytes; the error must decode a valid UTF-8
    // name instead of showing its latin-1 mojibake form.
    await writeFile(join(cwd, "café.txt"), "pre-existing\n");

    const error = (await initSession().catch((error: unknown) => error)) as Error;
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain("café.txt");
    expect(error.message).not.toContain("cafÃ©");
  });

  it("init rejects a tracked config-dir file that is dirty", async () => {
    // A tracked file under the config dir predates the campaign: letting init
    // proceed would let a later discard restore it from HEAD and destroy it.
    const trackedConfig = join(cwd, CONFIG_DIR_NAME, "autoresearch", "config.json");
    await mkdir(join(cwd, CONFIG_DIR_NAME, "autoresearch"), { recursive: true });
    await writeFile(trackedConfig, "{}\n");
    // -f: a global gitignore commonly lists the config dir, but the point of
    // this test is a TRACKED file under it.
    await execFileAsync("git", ["add", "-f", "."], gitOpts(cwd));
    await execFileAsync("git", ["commit", "-qm", "track a config-dir file"], gitOpts(cwd));
    await writeFile(trackedConfig, "edited\n");

    await expect(initSession()).rejects.toThrow(/clean worktree/i);

    expect(await readFile(trackedConfig, "utf8")).toBe("edited\n");
    expect(existsSync(join(cwd, CONFIG_DIR_NAME, "autoresearch", "log.jsonl"))).toBe(false);
  });

  it("keep does not stage a tracked file that was dirty before the campaign", async () => {
    await initSession();
    await seedDirtyAtInit(cwd, ["code.txt"]);
    await writeFile(join(cwd, "code.txt"), "foreign edit\n");
    await writeFile(join(cwd, "metric.txt"), "90\n");

    await executeTool({ action: "run", description: "experiment on metric only" });
    const log = await executeTool({
      action: "log",
      status: "keep",
      description: "experiment on metric only",
    });
    expect(contentText(log)).toContain("Kept (commit");

    const shown = await execFileAsync(
      "git",
      ["show", "--pretty=", "--name-only", "HEAD"],
      gitOpts(cwd),
    );
    const committed = shown.stdout.split("\n").filter(Boolean);
    expect(committed).toContain("metric.txt");
    expect(committed).not.toContain("code.txt");
    expect(await readFile(join(cwd, "code.txt"), "utf8")).toBe("foreign edit\n");
  });

  it("keep does not stage project state created mid-campaign", async () => {
    await initSession();
    await writeFile(join(cwd, "metric.txt"), "90\n");

    await executeTool({ action: "run", description: "experiment that makes state" });
    // Infrastructure, not an experiment change: the sandbox policy file is
    // project state under the config dir and must never enter a commit.
    await writeFile(join(cwd, CONFIG_DIR_NAME, "sandbox.json"), "{}\n");
    const log = await executeTool({
      action: "log",
      status: "keep",
      description: "experiment that makes state",
    });
    expect(contentText(log)).toContain("Kept (commit");

    const shown = await execFileAsync(
      "git",
      ["show", "--pretty=", "--name-only", "HEAD"],
      gitOpts(cwd),
    );
    const committed = shown.stdout.split("\n").filter(Boolean);
    expect(committed).toContain("metric.txt");
    expect(committed).not.toContain(join(CONFIG_DIR_NAME, "sandbox.json"));
  });

  it("discard does not restore a tracked file that was dirty before the campaign", async () => {
    await initSession();
    await seedDirtyAtInit(cwd, ["code.txt"]);
    await writeFile(join(cwd, "code.txt"), "foreign edit\n");
    await writeFile(join(cwd, "metric.txt"), "120\n");

    await executeTool({ action: "run", description: "slower experiment" });
    await executeTool({ action: "log", status: "discard", description: "slower experiment" });

    // The experiment's tracked change is reverted; the foreign edit survives.
    expect(await readFile(join(cwd, "metric.txt"), "utf8")).toContain("100");
    expect(await readFile(join(cwd, "code.txt"), "utf8")).toBe("foreign edit\n");
  });

  it("init refuses to overwrite a corrupt config.json and reports the path", async () => {
    const stateDir = join(cwd, CONFIG_DIR_NAME, "autoresearch");
    await mkdir(stateDir, { recursive: true });
    await writeFile(join(stateDir, "config.json"), "{ not json");

    await expect(initSession()).rejects.toThrow(/config\.json/);
    expect(await readFile(join(stateDir, "config.json"), "utf8")).toBe("{ not json");
  });

  it("a config.json with a foreign shape is treated as absent, not corrupt", async () => {
    const stateDir = join(cwd, CONFIG_DIR_NAME, "autoresearch");
    await mkdir(stateDir, { recursive: true });
    await writeFile(join(stateDir, "config.json"), JSON.stringify({ hello: "world" }));

    const status = await executeTool({ action: "status" });
    expect(contentText(status)).toContain("No autoresearch session");
  });

  it("a missing config.json still reads as no session", async () => {
    await initSession();
    await rm(join(cwd, CONFIG_DIR_NAME, "autoresearch", "config.json"));

    const status = await executeTool({ action: "status" });
    expect(contentText(status)).toContain("No autoresearch session");
  });

  it("an unreadable config.json throws with the file path", async () => {
    // Root ignores file permissions, making the chmod scenario ineffective.
    if (process.getuid?.() === 0) return;
    await initSession();
    const path = join(cwd, CONFIG_DIR_NAME, "autoresearch", "config.json");
    await chmod(path, 0o000);
    try {
      await expect(executeTool({ action: "status" })).rejects.toThrow(/config\.json/);
    } finally {
      await chmod(path, 0o644);
    }
  });

  it("init ignores untracked state under .pi/", async () => {
    // Other pi extensions park their state under .pi/; it must not block init.
    await mkdir(join(cwd, CONFIG_DIR_NAME, "missions"), { recursive: true });
    await writeFile(join(cwd, CONFIG_DIR_NAME, "missions", "x.json"), "{}");

    const res = await initSession();
    expect(contentText(res)).toContain("Baseline: 100");
    expect(existsSync(join(cwd, CONFIG_DIR_NAME, "missions", "x.json"))).toBe(true);
  });

  it("init rejects pre-existing untracked work", async () => {
    await writeFile(join(cwd, "scratch.txt"), "agent state that must survive\n");

    await expect(initSession()).rejects.toThrow(/clean worktree/i);

    expect(await readFile(join(cwd, "scratch.txt"), "utf8")).toBe(
      "agent state that must survive\n",
    );
    expect(existsSync(join(cwd, CONFIG_DIR_NAME, "autoresearch"))).toBe(false);
  });

  it("keep commits the change and records the improvement", async () => {
    await initSession();
    const log = await runAndLog("90", "keep", "narrow the loop");

    expect(contentText(log)).toContain("Kept (commit");
    const entries = await readLog(cwd);
    const kept = entries.find((e) => e.status === "keep");
    expect(kept?.metric).toBe(90);
    expect(kept?.commit).toBeTruthy();
    expect(await readFile(join(cwd, "metric.txt"), "utf8")).toContain("90");

    const gitLog = await execFileAsync("git", ["log", "--oneline"], gitOpts(cwd));
    expect(gitLog.stdout).toContain("autoresearch");
  });

  it("discard reverts the current experiment without removing baseline files", async () => {
    // The measure command creates a cache file alongside the metric; the
    // campaign baseline must protect it from later discards.
    await initSession({ measure: "touch baseline-cache.txt; cat metric.txt" });
    expect(existsSync(join(cwd, "baseline-cache.txt"))).toBe(true);

    await writeFile(join(cwd, "code.txt"), "experiment edit\n");
    await writeFile(join(cwd, "experiment-only.txt"), "made by the experiment\n");
    await executeTool({ action: "run", description: "adds a file", hypothesis: "h" });
    await executeTool({ action: "log", status: "discard", description: "adds a file" });

    expect(existsSync(join(cwd, "baseline-cache.txt"))).toBe(true);
    expect(existsSync(join(cwd, "experiment-only.txt"))).toBe(false);
    // Tracked files revert to the committed experiment base.
    expect(await readFile(join(cwd, "code.txt"), "utf8")).toBe("v1\n");
  });

  it("discard removes a new file staged during the experiment", async () => {
    await initSession();
    await writeFile(join(cwd, "staged-experiment.txt"), "temporary\n");
    await execFileAsync("git", ["add", "staged-experiment.txt"], gitOpts(cwd));

    await executeTool({ action: "run", description: "staged file" });
    await executeTool({ action: "log", status: "discard", description: "staged file" });

    expect(existsSync(join(cwd, "staged-experiment.txt"))).toBe(false);
    const status = await execFileAsync("git", ["status", "--porcelain"], gitOpts(cwd));
    expect(status.stdout).toBe("");
  });

  it("discard removes an experiment file with a non-UTF-8 name", async () => {
    // The rm must carry the raw name bytes too: a decoded name misses the
    // file, and force:true would skip the removal silently.
    await initSession();
    const latinName = Buffer.concat([Buffer.from(cwd), Buffer.from("/caf\xe9.txt", "latin1")]);
    await writeFile(latinName, "made by the experiment\n");
    await writeFile(join(cwd, "code.txt"), "experiment edit\n");
    await executeTool({ action: "run", description: "creates a latin-1 named file" });
    await executeTool({
      action: "log",
      status: "discard",
      description: "creates a latin-1 named file",
    });

    expect(existsSync(latinName)).toBe(false);
    expect(await readFile(join(cwd, "code.txt"), "utf8")).toBe("v1\n");
  });

  it("discard restores a tracked file with a non-UTF-8 name", async () => {
    // A tracked file named with a raw 0xe9 byte must travel through the
    // restore's stdin pathspec list byte for byte; the rm path never sees it.
    const latinName = Buffer.concat([Buffer.from(cwd), Buffer.from("/caf\xe9.txt", "latin1")]);
    await writeFile(latinName, "original\n");
    await execAsync(
      "printf 'caf\\351.txt' | git add --pathspec-from-file=- --pathspec-file-nul",
      gitOpts(cwd),
    );
    await execAsync('git commit -qm "latin-1 tracked file"', gitOpts(cwd));
    await initSession();

    await writeFile(latinName, "experiment edit\n");
    await executeTool({ action: "run", description: "edits a latin-1 named tracked file" });
    await executeTool({
      action: "log",
      status: "discard",
      description: "edits a latin-1 named tracked file",
    });

    expect((await readFile(latinName)).toString("latin1")).toBe("original\n");
  });

  it("discard protects a pre-existing UTF-8 name stored by an earlier version", async () => {
    // Campaign state written before the byte-path change decoded git output
    // as UTF-8: the snapshot holds café.txt, while changedFiles now reports
    // the same C3 A9 bytes as latin-1 cafÃ©.txt. The baseline match must
    // accept both spellings or the discard deletes the pre-existing file.
    await initSession();
    await writeFile(join(cwd, "café.txt"), "pre-existing work\n");
    await writeFile(join(cwd, "code.txt"), "experiment edit\n");
    await writeFile(join(autoDir(cwd), "untracked-snapshot.json"), JSON.stringify(["café.txt"]));

    await executeTool({ action: "run", description: "edits code beside pre-existing work" });
    await executeTool({
      action: "log",
      status: "discard",
      description: "edits code beside pre-existing work",
    });

    expect(await readFile(join(cwd, "café.txt"), "utf8")).toBe("pre-existing work\n");
    expect(await readFile(join(cwd, "code.txt"), "utf8")).toBe("v1\n");
  });

  it("the untracked snapshot round-trips a non-UTF-8 name and discard honors it", async () => {
    // The baseline protection rides on JSON.stringify/parse preserving the
    // latin-1 spelling; pin the round trip and the protection end to end.
    await initSession();
    await saveUntrackedSnapshot(cwd, ["caf\xe9.txt"]);
    expect(await loadUntrackedSnapshot(cwd)).toEqual(["caf\xe9.txt"]);

    const latinName = Buffer.concat([Buffer.from(cwd), Buffer.from("/caf\xe9.txt", "latin1")]);
    await writeFile(latinName, "baselined before the run\n");
    await writeFile(join(cwd, "code.txt"), "experiment edit\n");
    await executeTool({ action: "run", description: "edits code beside a baselined file" });
    await executeTool({
      action: "log",
      status: "discard",
      description: "edits code beside a baselined file",
    });

    expect((await readFile(latinName)).toString("latin1")).toBe("baselined before the run\n");
    expect(await readFile(join(cwd, "code.txt"), "utf8")).toBe("v1\n");
  });

  it("discard keeps project state created mid-campaign", async () => {
    const emptyXdgConfig = await stubIsolatedGitEnv();
    try {
      await initSession();
      await mkdir(join(cwd, CONFIG_DIR_NAME, "missions"), { recursive: true });
      await writeFile(join(cwd, CONFIG_DIR_NAME, "missions", "m1.json"), "{}");

      await writeFile(join(cwd, "code.txt"), "experiment edit\n");
      await executeTool({ action: "run", description: "experiment alongside other extensions" });
      // The removal loop only sees paths git reports; fail loudly here
      // rather than passing vacuously when an ignore rule hides the path.
      expect((await changedFiles(cwd)).untracked).toContain(
        projectStateRelative("missions/m1.json"),
      );
      await executeTool({
        action: "log",
        status: "discard",
        description: "experiment alongside other extensions",
      });

      expect(existsSync(join(cwd, CONFIG_DIR_NAME, "missions", "m1.json"))).toBe(true);
      // The experiment's own tracked change is still reverted.
      expect(await readFile(join(cwd, "code.txt"), "utf8")).toBe("v1\n");
      // The log path re-baselines what the discard left behind, so the
      // surviving state is protected as pre-existing from here on.
      expect(await loadUntrackedSnapshot(cwd)).toContain(projectStateRelative("missions/m1.json"));
    } finally {
      await rm(emptyXdgConfig, { recursive: true, force: true });
    }
  });

  it("keep commits only the current experiment changes", async () => {
    // The baseline contains the measure command's side artifact; a keep must
    // not absorb it even though the experiment ran the same command again.
    await initSession({ measure: "touch unrelated.txt; cat metric.txt" });
    expect(existsSync(join(cwd, "unrelated.txt"))).toBe(true);

    await writeFile(join(cwd, "code.txt"), "second experiment\n");
    await writeFile(join(cwd, "experiment.txt"), "created by second experiment\n");
    await executeTool({ action: "run", description: "second experiment" });
    const log = await executeTool({
      action: "log",
      status: "keep",
      description: "second experiment",
    });
    expect(contentText(log)).toContain("Kept (commit");

    const shown = await execFileAsync(
      "git",
      ["show", "--pretty=", "--name-only", "HEAD"],
      gitOpts(cwd),
    );
    const committed = shown.stdout.split("\n").filter(Boolean);
    expect(committed).toContain("code.txt");
    expect(committed).toContain("experiment.txt");
    expect(committed).not.toContain("unrelated.txt");
    expect(existsSync(join(cwd, "unrelated.txt"))).toBe(true);
  });

  it("keep stages an experiment file whose name reads as pathspec magic", async () => {
    // Git reads a leading ':' as pathspec magic; the stdin add runs with
    // --literal-pathspecs, so the name must stage as the path it is.
    await initSession();
    await writeFile(join(cwd, ":!notes.txt"), "created by the experiment\n");
    await executeTool({ action: "run", description: "creates a pathspec-magic name" });
    const log = await executeTool({
      action: "log",
      status: "keep",
      description: "creates a pathspec-magic name",
    });
    expect(contentText(log)).toContain("Kept (commit");

    const tree = await runGitBytes(cwd, ["ls-tree", "-r", "--name-only", "-z", "HEAD"]);
    expect(tree.toString("latin1")).toContain(":!notes.txt");
    const status = await execFileAsync("git", ["status", "--porcelain"], gitOpts(cwd));
    expect(status.stdout).toBe("");
  });

  it("keep commits an experiment file with a non-UTF-8 name", async () => {
    // A latin-1 file name (raw 0xe9 byte) has no UTF-8 string form: a text
    // decode turns it into U+FFFD and the staged pathspec no longer matches.
    await initSession();
    await writeFile(
      Buffer.concat([Buffer.from(cwd), Buffer.from("/caf\xe9.txt", "latin1")]),
      "created by the experiment\n",
    );
    await executeTool({ action: "run", description: "creates a latin-1 named file" });
    const log = await executeTool({
      action: "log",
      status: "keep",
      description: "creates a latin-1 named file",
    });
    expect(contentText(log)).toContain("Kept (commit");

    // The commit carries the raw bytes of the name, not a U+FFFD mangling.
    const tree = await runGitBytes(cwd, ["ls-tree", "-r", "--name-only", "-z", "HEAD"]);
    expect(tree.includes(0xe9)).toBe(true);
    expect(tree.toString("latin1")).toContain("caf\xe9.txt");
    // The commit consumed the experiment's change: the worktree is clean.
    const status = await execFileAsync("git", ["status", "--porcelain"], gitOpts(cwd));
    expect(status.stdout).toBe("");
  });

  it("session reload restores a pending experiment so log can finish it", async () => {
    await initSession();
    await writeFile(join(cwd, "code.txt"), "pending edit\n");
    await executeTool({ action: "run", description: "pending experiment" });
    const pendingPath = join(cwd, CONFIG_DIR_NAME, "autoresearch", "pending.json");
    expect(existsSync(pendingPath)).toBe(true);
    // The file must be parseable JSON so a reloaded instance can rehydrate it.
    const pendingOnDisk = JSON.parse(await readFile(pendingPath, "utf8")) as {
      description?: string;
    };
    expect(pendingOnDisk.description).toBe("pending experiment");

    // Simulate a reload: a fresh extension instance over the same cwd.
    const mockPi2 = createMockPi() as MockPi;
    const mockCtx2 = createMockContext();
    (mockCtx2 as { cwd: string }).cwd = cwd;
    await autoresearchExtension(mockPi2);
    await getEventHandler("session_start", mockPi2)(
      { type: "session_start", reason: "reload" },
      mockCtx2,
    );
    const tool2 = mockPi2.registerTool.mock.calls[0][0];
    const log = await tool2.execute(
      "call-relog",
      { action: "log", status: "discard", description: "pending experiment" } as never,
      undefined,
      undefined,
      mockCtx2,
    );

    expect(contentText(log)).toContain("Discarded");
    expect(await readFile(join(cwd, "code.txt"), "utf8")).toBe("v1\n");
    expect(existsSync(join(cwd, CONFIG_DIR_NAME, "autoresearch", "pending.json"))).toBe(false);
  });

  it("session start clears stale in-memory pending when the file is gone", async () => {
    // Instance A holds a pending run in memory; another instance resolves it
    // and removes pending.json from disk. A's next session_start must drop
    // its stale copy, or A refuses every new run as "already pending".
    await initSession();
    await writeFile(join(cwd, "code.txt"), "stale pending edit\n");
    await executeTool({ action: "run", description: "stale pending experiment" });
    const pendingPath = join(cwd, CONFIG_DIR_NAME, "autoresearch", "pending.json");
    expect(existsSync(pendingPath)).toBe(true);

    // The other instance resolves the run and clears the file.
    await writeFile(join(cwd, "code.txt"), "v1\n");
    await rm(pendingPath);

    await getEventHandler("session_start", mockPi)(
      { type: "session_start", reason: "reload" },
      mockCtx,
    );

    await expect(
      executeTool({ action: "run", description: "fresh experiment" }),
    ).resolves.toMatchObject({
      content: [expect.objectContaining({ type: "text" })],
    });
    expect(existsSync(pendingPath)).toBe(true);
  });

  it("session shutdown clears the status line and lifecycle state", async () => {
    await initSession();
    await writeFile(join(cwd, "code.txt"), "pending edit\n");
    await executeTool({ action: "run", description: "pending experiment" });

    const shutdown = getEventHandler("session_shutdown");
    await shutdown({ type: "session_shutdown", reason: "reload" }, mockCtx);
    expect(mockCtx.ui.setStatus).toHaveBeenLastCalledWith("autoresearch", undefined);
    expect(mockCtx.ui.setWidget).toHaveBeenLastCalledWith(STRIP_KEY_ABOVE, undefined);
    expect(mockPi.events.emit).toHaveBeenLastCalledWith("autoresearch:state", {
      active: false,
      iterations: 0,
    });

    // Even without a session_start, running again must rehydrate and refuse.
    await expect(executeTool({ action: "run", description: "again" })).rejects.toThrow(/pending/i);
  });

  it("status reports without an active campaign and after stop", async () => {
    const fresh = await executeTool({ action: "status" });
    expect(contentText(fresh)).toContain("No autoresearch session");
    expect(fresh.details.active).toBe(false);

    await initSession();
    await executeTool({ action: "stop" });
    const stopped = await executeTool({ action: "status" });
    expect(contentText(stopped)).toContain("STOPPED");
    expect(stopped.details.summary.active).toBe(false);
  });

  it("re-init refuses to overwrite a corrupt pending file from a stopped campaign", async () => {
    await initSession();
    await executeTool({ action: "stop" });
    const path = join(cwd, CONFIG_DIR_NAME, "autoresearch", "pending.json");
    const logPath = join(cwd, CONFIG_DIR_NAME, "autoresearch", "log.jsonl");
    const originalLog = await readFile(logPath, "utf8");
    await writeFile(path, "{ invalid");

    await expect(initSession()).rejects.toThrow(/pending\.json.*corrupt/i);
    expect(await readFile(path, "utf8")).toBe("{ invalid");
    expect(await readFile(logPath, "utf8")).toBe(originalLog);
    expect((await loadConfig(cwd))?.stopped).toBe(true);
  });

  it("re-init after stop starts a fresh campaign log", async () => {
    await initSession();
    await runAndLog("90", "keep", "first campaign");
    await executeTool({ action: "stop" });

    await initSession();
    const entries = await readLog(cwd);
    expect(entries).toHaveLength(1);
    expect(entries[0].status).toBe("baseline");
    expect(entries[0].metric).toBe(90);

    // The previous campaign log is archived, not merged into the new one.
    const archived = await readdir(join(cwd, CONFIG_DIR_NAME, "autoresearch"));
    expect(archived.some((name) => name.startsWith("log.") && name !== "log.jsonl")).toBe(true);
  });

  it("init works in a linked git worktree", async () => {
    const parent = await mkdtemp(join(tmpdir(), "autoresearch-wt-"));
    const wt = join(parent, "wt");
    try {
      await execFileAsync("git", ["worktree", "add", "--detach", "-q", wt, "HEAD"], gitOpts(cwd));
      (mockCtx as { cwd: string }).cwd = wt;

      const res = await initSession();
      expect(contentText(res)).toContain("Baseline: 100");

      const excludePath = (
        await execFileAsync("git", ["rev-parse", "--git-path", "info/exclude"], gitOpts(wt))
      ).stdout.trim();
      const exclude = await readFile(excludePath, "utf8");
      expect(exclude.split("\n")).toContain(`${projectStateRelative("autoresearch")}/`);
    } finally {
      await execFileAsync("git", ["worktree", "remove", "--force", wt], gitOpts(cwd)).catch(
        () => {},
      );
      await rm(parent, { recursive: true, force: true });
    }
  });

  it("parses retained metric output even when the measure command exits non-zero", async () => {
    const res = await initSession({ measure: "printf 'METRIC time=42\\n'; exit 3" });

    expect(contentText(res)).toContain("Baseline: 42");
    let entries = await readLog(cwd);
    expect(entries[0].status).toBe("baseline");
    expect(entries[0].metric).toBe(42);

    const run = await executeTool({ action: "run", description: "failed command with result" });
    expect(contentText(run)).toContain("time=42");
    await executeTool({ action: "log", status: "discard" });
    entries = await readLog(cwd);
    expect(entries[1].metric).toBe(42);
  });

  it("does not mistake a process error code for a reported metric", async () => {
    const res = await initSession({ measure: "exit 3" });

    expect(contentText(res)).toContain("unparseable");
    const entries = await readLog(cwd);
    expect(entries[0].status).toBe("invalid");
    expect(entries[0].metric).toBeUndefined();
  });

  it("keeps stdout and stderr separate when parsing the metric", async () => {
    await initSession({ measure: "printf 'time=17'; printf '0000 errors' >&2" });

    const entries = await readLog(cwd);
    expect(entries[0].metric).toBe(17);
  });

  it("discard reverts the working tree", async () => {
    await initSession();
    // First establish a committed state that differs from baseline.
    await runAndLog("90", "keep", "keep this");
    const log = await runAndLog("120", "discard", "too slow");

    expect(contentText(log)).toContain("Discarded");
    expect(await readFile(join(cwd, "metric.txt"), "utf8")).toContain("90");
    const entries = await readLog(cwd);
    expect(entries.filter((e) => e.status === "discard")).toHaveLength(1);
  });

  it("failing checks revert automatically and log checks_failed", async () => {
    await initSession({ checks: "! grep -q BROKEN code.txt" });
    await writeFile(join(cwd, "code.txt"), "BROKEN\n");
    await writeFile(join(cwd, "metric.txt"), "50\n");

    const run = await executeTool({ action: "run", description: "cheat the metric" });
    expect(contentText(run)).toContain("CHECKS FAILED");
    // Working tree reverted to committed state.
    expect(await readFile(join(cwd, "code.txt"), "utf8")).toBe("v1\n");
    const entries = await readLog(cwd);
    expect(entries[entries.length - 1].status).toBe("checks_failed");
  });

  it("measure failure tells the agent to discard the pending run before fixing", async () => {
    await initSession();
    await writeFile(join(cwd, "metric.txt"), "not a number\n");

    const run = await executeTool({ action: "run", description: "unparseable metric" });
    expect(contentText(run)).toContain("status=discard");
    expect(contentText(run)).toContain("reverts the working-tree changes");
  });

  it("corrupt pending JSON blocks run, log, stop, and status without changing experiment files", async () => {
    await initSession();
    await writeFile(join(cwd, "code.txt"), "orphaned experiment\n");
    const path = join(cwd, CONFIG_DIR_NAME, "autoresearch", "pending.json");
    await writeFile(path, "{ invalid");
    for (const action of ["run", "log", "stop", "status"] as const) {
      await expect(executeTool({ action, description: "next", status: "discard" })).rejects.toThrow(
        /pending\.json.*corrupt/i,
      );
    }
    expect(await readFile(path, "utf8")).toBe("{ invalid");
    expect(await readFile(join(cwd, "code.txt"), "utf8")).toBe("orphaned experiment\n");
    expect((await loadConfig(cwd))?.stopped).toBeUndefined();
  });

  it.each([
    "null",
    "{}",
    '{"run":2,"description":"test","durationMs":null}',
    '{"run":2,"description":"test","durationMs":4,"metric":"not a number"}',
    '{"run":2,"description":"test","durationMs":4,"changes":{"tracked":"nope"}}',
    '{"run":2,"description":"test","durationMs":4,"changes":{"tracked":[],"untracked":[3]}}',
  ])("rejects wrong-shaped pending state: %s", async (content) => {
    await initSession();
    const path = join(cwd, CONFIG_DIR_NAME, "autoresearch", "pending.json");
    await writeFile(path, content);
    await expect(executeTool({ action: "run", description: "next" })).rejects.toThrow(
      /pending\.json.*corrupt/i,
    );
    expect(await readFile(path, "utf8")).toBe(content);
  });

  it("unreadable pending state fails closed rather than becoming a missing run", async () => {
    if (process.getuid?.() === 0) return;
    await initSession();
    const path = join(cwd, CONFIG_DIR_NAME, "autoresearch", "pending.json");
    await writeFile(path, '{"run":2,"description":"test","durationMs":1}');
    await chmod(path, 0o000);
    try {
      await expect(executeTool({ action: "run", description: "next" })).rejects.toThrow(
        /pending\.json.*unreadable/i,
      );
    } finally {
      await chmod(path, 0o644);
    }
  });

  it("detects damaged pending state even when a measurement is cached in memory", async () => {
    await initSession();
    await executeTool({ action: "run", description: "cached" });
    const path = join(cwd, CONFIG_DIR_NAME, "autoresearch", "pending.json");
    await writeFile(path, "{ invalid");
    await expect(executeTool({ action: "log", status: "discard" })).rejects.toThrow(
      /pending\.json.*corrupt/i,
    );
  });

  it("a second run while a measurement is pending still throws", async () => {
    await initSession();
    await executeTool({ action: "run", description: "first run" });
    await expect(executeTool({ action: "run", description: "second run" })).rejects.toThrow(
      "A run is already pending. Log it (action=log) before running again.",
    );
  });

  it("a concurrent second run fails with the pending error instead of measuring the same run number", async () => {
    await initSession({ measure: "sleep 0.3; cat metric.txt; echo x >> measure-runs.txt" });
    await writeFile(join(cwd, "code.txt"), "parallel experiment edit\n");
    // The second run queues on the run lock and then hits the first run's
    // claim, so only one measurement reaches the shared run number.
    const settled = await Promise.allSettled([
      executeTool({ action: "run", description: "parallel A" }),
      executeTool({ action: "run", description: "parallel B" }),
    ]);

    const winner = settled.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<
      Awaited<ReturnType<typeof executeTool>>
    >;
    const loser = settled.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(loser.reason).toBeInstanceOf(Error);
    expect(loser.reason.message).toBe(
      "A run is already pending. Log it (action=log) before running again.",
    );

    // The loser failed before its measure command could run: exactly one
    // run measurement happened for the shared run number, plus init's
    // own baseline measurement of the same command.
    const measureRuns = (await readFile(join(cwd, "measure-runs.txt"), "utf8"))
      .split("\n")
      .filter(Boolean);
    expect(measureRuns).toHaveLength(2);

    // The surviving claim is the winner's, for the next run number.
    const pending = JSON.parse(
      await readFile(join(cwd, CONFIG_DIR_NAME, "autoresearch", "pending.json"), "utf8"),
    ) as { run: number; description: string; changes?: { tracked: string[] } };
    expect(pending.run).toBe(2);
    expect(pending.description).toBe(winner.value.details.pending.description);
    expect(contentText(winner.value)).toContain("Run 2: time=100");
    // The claim carries a revert scope, and it grows with the measurement:
    // the experiment edit the winner measured is in it.
    expect(pending.changes?.tracked).toContain("code.txt");
    // The loser's failed claim attempt leaves no staging file behind.
    const stateFiles = await readdir(join(cwd, CONFIG_DIR_NAME, "autoresearch"));
    expect(stateFiles.filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("run claims the pending slot before the measure command starts", async () => {
    const pendingRel = `${CONFIG_DIR_NAME}/autoresearch/pending.json`;
    await initSession({ measure: `test -f ${pendingRel} && cat metric.txt` });
    await writeFile(join(cwd, "code.txt"), "experiment edit\n");
    const run = await executeTool({ action: "run", description: "claim first" });
    // The measure command only finds the metric when the claim already
    // exists, so a parsed metric proves the claim precedes the measurement.
    expect(run.details.pending.metric).toBe(100);
  });

  it("log refuses an in-flight claim whose measurement has not finished", async () => {
    await initSession();
    await writeFile(join(cwd, "code.txt"), "measurement in flight\n");
    const pendingPath = join(cwd, CONFIG_DIR_NAME, "autoresearch", "pending.json");
    await writeFile(pendingPath, JSON.stringify({ run: 2, description: "in flight" }));
    await expect(executeTool({ action: "log", status: "discard" })).rejects.toThrow(
      /measurement has not finished/,
    );
    // The claim is untouched so its owning run call can still finish.
    expect(JSON.parse(await readFile(pendingPath, "utf8"))).toEqual({
      run: 2,
      description: "in flight",
    });
  });

  it("stop reverts an interrupted claim's recorded changes and clears it so re-init can start over", async () => {
    await initSession();
    await writeFile(join(cwd, "code.txt"), "interrupted experiment\n");
    const pendingPath = join(cwd, CONFIG_DIR_NAME, "autoresearch", "pending.json");
    await writeFile(
      pendingPath,
      JSON.stringify({
        run: 2,
        description: "interrupted",
        changes: { tracked: ["code.txt"], untracked: [] },
      }),
    );
    // Work created after the run was interrupted is not the experiment's;
    // the claim's scope must leave it alone.
    await writeFile(join(cwd, "notes.txt"), "user work after the crash\n");

    await executeTool({ action: "stop" });
    expect(existsSync(pendingPath)).toBe(false);
    expect(await readFile(join(cwd, "code.txt"), "utf8")).toBe("v1\n");
    expect(await readFile(join(cwd, "notes.txt"), "utf8")).toBe("user work after the crash\n");
    // The surviving user file is pre-existing untracked work now; remove it
    // so the fresh campaign's clean-tree check passes.
    await rm(join(cwd, "notes.txt"));
    await expect(initSession()).resolves.toBeDefined();
  });

  it("a stop that lands mid-measure waits for the run instead of reverting its work", async () => {
    await initSession({ measure: "sleep 0.8; cat metric.txt" });
    await writeFile(join(cwd, "code.txt"), "mid-measure edit\n");
    // The metric the measure command reports is the edited one: a revert
    // that slipped in during the measurement would restore metric.txt
    // before it is read, and the run would report 100 instead of 250.
    await writeFile(join(cwd, "metric.txt"), "250\n");
    const pendingPath = join(cwd, CONFIG_DIR_NAME, "autoresearch", "pending.json");
    const runPromise = executeTool({ action: "run", description: "racing stop" });
    // Land the stop while the measure command is still running.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const stopPromise = executeTool({ action: "stop" });

    // The run holds the run lock across its whole measurement, so the stop
    // waits instead of reverting the tree the measure command is reading.
    expect(await settledWithin(stopPromise, 100)).toBe(false);
    expect(await readFile(join(cwd, "code.txt"), "utf8")).toBe("mid-measure edit\n");

    const run = await runPromise;
    expect(contentText(run)).toContain("Run 2: time=250");
    // The stop then runs after the measurement and reverts the run's own
    // changes, so nothing is stranded for a stopped campaign.
    const stopped = await stopPromise;
    expect(stopped.details.active).toBe(false);
    expect(await readFile(join(cwd, "code.txt"), "utf8")).toBe("v1\n");
    expect(await readFile(join(cwd, "metric.txt"), "utf8")).toBe("100\n");
    expect(existsSync(pendingPath)).toBe(false);
    expect((await loadConfig(cwd))?.stopped).toBe(true);
  });

  it("a foreign stop waits for the owner's keep instead of reverting the commit's work", async () => {
    // Hold the keep inside its critical section, before the commit runs, so
    // the stop lands exactly where it used to revert the tree under it.
    const measure = await import("../../extensions/autoresearch/src/measure.ts");
    const realCommit = measure.commitExperiment;
    let releaseCommit!: () => void;
    const commitGate = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    let reachedCommit!: () => void;
    const commitReached = new Promise<void>((resolve) => {
      reachedCommit = resolve;
    });
    const commitSpy = vi.spyOn(measure, "commitExperiment").mockImplementation(async (...args) => {
      reachedCommit();
      await commitGate;
      return realCommit(...args);
    });
    try {
      mockCtx.sessionManager.getSessionId = vi.fn(() => "session-A");
      await initSession();
      await writeFile(join(cwd, "code.txt"), "kept experiment\n");
      await executeTool({ action: "run", description: "kept run" });

      const keepPromise = executeTool({ action: "log", status: "keep", description: "kept run" });
      await commitReached;

      const foreignCtx = createMockContext();
      (foreignCtx as { cwd: string }).cwd = cwd;
      foreignCtx.sessionManager.getSessionId = vi.fn(() => "session-B");
      const tool = mockPi.registerTool.mock.calls[0][0];
      const stopPromise = tool.execute(
        "foreign-stop",
        { action: "stop" } as never,
        undefined,
        undefined,
        foreignCtx,
      );

      // The keep holds the run lock, so the stop waits and the experiment
      // stays in the worktree for the commit that is about to run.
      expect(await settledWithin(stopPromise, 100)).toBe(false);
      expect(await readFile(join(cwd, "code.txt"), "utf8")).toBe("kept experiment\n");

      releaseCommit();
      const kept = await keepPromise;
      const stopped = await stopPromise;

      // The keep finished first: its commit holds the experiment, the log
      // records it, and the stop that followed found nothing pending to revert.
      expect(contentText(kept)).toMatch(/^Kept \(commit [0-9a-f]+\)/);
      const shown = await execFileAsync(
        "git",
        ["show", "--name-only", "--pretty=format:", "HEAD"],
        gitOpts(cwd),
      );
      expect(shown.stdout.split("\n").filter(Boolean)).toEqual(["code.txt"]);
      expect(await readFile(join(cwd, "code.txt"), "utf8")).toBe("kept experiment\n");
      expect((await readLog(cwd)).map((entry) => entry.status)).toEqual(["baseline", "keep"]);
      expect(existsSync(join(cwd, CONFIG_DIR_NAME, "autoresearch", "pending.json"))).toBe(false);
      expect(stopped.details.active).toBe(false);
      expect((await loadConfig(cwd))?.stopped).toBe(true);
    } finally {
      commitSpy.mockRestore();
    }
  });

  it("a keep queued behind a foreign stop re-reads the config and refuses instead of committing", async () => {
    const measure = await import("../../extensions/autoresearch/src/measure.ts");
    const realDiscard = measure.discardExperiment;
    let releaseDiscard!: () => void;
    const discardGate = new Promise<void>((resolve) => {
      releaseDiscard = resolve;
    });
    let reachedDiscard!: () => void;
    const discardReached = new Promise<void>((resolve) => {
      reachedDiscard = resolve;
    });
    const discardSpy = vi
      .spyOn(measure, "discardExperiment")
      .mockImplementation(async (...args) => {
        reachedDiscard();
        await discardGate;
        return realDiscard(...args);
      });
    try {
      mockCtx.sessionManager.getSessionId = vi.fn(() => "session-A");
      await initSession();
      await writeFile(join(cwd, "code.txt"), "kept experiment\n");
      await executeTool({ action: "run", description: "kept run" });

      const foreignCtx = createMockContext();
      (foreignCtx as { cwd: string }).cwd = cwd;
      foreignCtx.sessionManager.getSessionId = vi.fn(() => "session-B");
      const tool = mockPi.registerTool.mock.calls[0][0];
      const stopPromise = tool.execute(
        "foreign-stop",
        { action: "stop" } as never,
        undefined,
        undefined,
        foreignCtx,
      );
      await discardReached;

      // The keep queues on the run lock; it must read the stopped config
      // again once it gets in, instead of committing work the stop reverted.
      const keepPromise = executeTool({ action: "log", status: "keep", description: "kept run" });
      releaseDiscard();
      await stopPromise;
      await expect(keepPromise).rejects.toThrow(/is stopped/i);

      expect(await readFile(join(cwd, "code.txt"), "utf8")).toBe("v1\n");
      // No commit was created behind the stop's back: the campaign's only
      // commit is still the repository's initial one.
      const count = await execFileAsync("git", ["rev-list", "--count", "HEAD"], gitOpts(cwd));
      expect(count.stdout.trim()).toBe("1");
      expect((await readLog(cwd)).map((entry) => entry.status)).toEqual(["baseline"]);
    } finally {
      discardSpy.mockRestore();
    }
  });

  it("a stop that runs out of its wait for the run lock leaves the pending run untouched", async () => {
    mockCtx.sessionManager.getSessionId = vi.fn(() => "session-A");
    await initSession();
    await writeFile(join(cwd, "code.txt"), "experiment edit\n");
    await executeTool({ action: "run", description: "held run" });
    const pendingPath = join(cwd, CONFIG_DIR_NAME, "autoresearch", "pending.json");
    const pendingBefore = await readFile(pendingPath, "utf8");

    const lock = await busyRunLock(cwd, 50);
    try {
      await expect(executeTool({ action: "stop" })).rejects.toThrow(
        /Timed out waiting for another autoresearch action[\s\S]*Retry when it returns/,
      );

      // The refused stop took no lock and changed nothing: the claim, the
      // experiment's worktree changes, and the active config all survive.
      expect(await readFile(pendingPath, "utf8")).toBe(pendingBefore);
      expect(await readFile(join(cwd, "code.txt"), "utf8")).toBe("experiment edit\n");
      expect((await loadConfig(cwd))?.stopped).toBeUndefined();
    } finally {
      await lock.restore();
    }

    // Once the lock is free the claim is still loggable.
    const logged = await executeTool({ action: "log", status: "discard" });
    expect(contentText(logged)).toContain("Discarded (reverted)");
  });

  it("a run reports the pending error at once instead of queueing behind the run lock", async () => {
    mockCtx.sessionManager.getSessionId = vi.fn(() => "session-A");
    await initSession();
    await executeTool({ action: "run", description: "held run" });

    const lock = await busyRunLock(cwd, 50);
    try {
      // A queued run would report the waiter timeout. The claim check runs
      // before the lock, so the second run reports the pending error instead
      // of waiting for the run that holds the claim.
      await expect(executeTool({ action: "run", description: "second run" })).rejects.toThrow(
        "A run is already pending. Log it (action=log) before running again.",
      );
    } finally {
      await lock.restore();
    }
  });

  it("stop and log wait out a whole run while run keeps the short wait", async () => {
    const store = await import("../../extensions/autoresearch/src/store.ts");
    const withRunLockSpy = vi.spyOn(store, "withRunLock");
    try {
      mockCtx.sessionManager.getSessionId = vi.fn(() => "session-A");
      await initSession();
      await writeFile(join(cwd, "code.txt"), "kept experiment\n");
      await executeTool({ action: "run", description: "kept run" });
      await executeTool({ action: "log", status: "keep", description: "kept run" });
      await executeTool({ action: "stop" });

      // The claim check already refused a queued run, so run needs no long
      // wait; a stop or log can queue behind a whole run and must outlast it.
      expect(withRunLockSpy).toHaveBeenNthCalledWith(1, cwd, expect.any(Function), {});
      expect(withRunLockSpy).toHaveBeenNthCalledWith(2, cwd, expect.any(Function), {
        timeoutMs: store.RUN_LOCK_WAIT_MS,
      });
      expect(withRunLockSpy).toHaveBeenNthCalledWith(3, cwd, expect.any(Function), {
        timeoutMs: store.RUN_LOCK_WAIT_MS,
      });
    } finally {
      withRunLockSpy.mockRestore();
    }
  });

  it("a foreign writer that stops the campaign mid-measure leaves the edits for the user to revert", async () => {
    await initSession({ measure: "sleep 0.3; cat metric.txt" });
    await writeFile(join(cwd, "code.txt"), "mid-measure foreign stop\n");
    const pendingPath = join(cwd, CONFIG_DIR_NAME, "autoresearch", "pending.json");
    const runPromise = executeTool({ action: "run", description: "racing writer" });
    // A writer that does not hold the run lock — a hand edit of config.json,
    // or an instance from before the lock existed — can still stop the
    // campaign mid-measure. The run must not resurrect pending.json behind it.
    // It clears the claim without a revert, so the experiment's edits stay in
    // the worktree: a later stop refuses a stopped campaign, and re-init
    // refuses a dirty tree, so the user reverts the edits by hand before
    // re-initializing. Reverting on this error path would risk unrelated work.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const config = await loadConfig(cwd);
    await writeFile(
      join(cwd, CONFIG_DIR_NAME, "autoresearch", "config.json"),
      JSON.stringify({ ...config, stopped: true }, null, 2),
    );

    await expect(runPromise).rejects.toThrow(/stopped/);
    expect(existsSync(pendingPath)).toBe(false);
  });

  it("an unexpected error after the claim releases the pending slot", async () => {
    await initSession();
    await writeFile(join(cwd, "code.txt"), "experiment edit\n");
    // Without a repository, the changedFiles call after the measurement
    // throws; the run fails but must not strand its claim.
    await rm(join(cwd, ".git"), { recursive: true, force: true });
    const pendingPath = join(cwd, CONFIG_DIR_NAME, "autoresearch", "pending.json");
    await expect(executeTool({ action: "run", description: "doomed run" })).rejects.toThrow();
    expect(existsSync(pendingPath)).toBe(false);
  });

  it("keep with a corrupt untracked snapshot fails loudly and does not commit", async () => {
    await initSession();
    await writeFile(
      join(cwd, CONFIG_DIR_NAME, "autoresearch", "untracked-snapshot.json"),
      "{ corrupt",
    );
    await writeFile(join(cwd, "code.txt"), "experiment edit\n");
    await executeTool({ action: "run", description: "corrupt snapshot" });

    await expect(
      executeTool({ action: "log", status: "keep", description: "corrupt snapshot" }),
    ).rejects.toThrow(/untracked-snapshot\.json/);

    // No commit was created.
    const gitLog = await execFileAsync("git", ["log", "--oneline"], gitOpts(cwd));
    expect(gitLog.stdout).not.toContain("autoresearch");
  });

  it("keep with a missing untracked snapshot keeps legacy behavior", async () => {
    await initSession();
    await rm(join(cwd, CONFIG_DIR_NAME, "autoresearch", "untracked-snapshot.json"));
    await writeFile(join(cwd, "code.txt"), "legacy edit\n");
    await writeFile(join(cwd, "legacy-new.txt"), "created during experiment\n");
    await executeTool({ action: "run", description: "legacy keep" });

    const log = await executeTool({ action: "log", status: "keep", description: "legacy keep" });
    expect(contentText(log)).toContain("Kept (commit");

    // Legacy: with no snapshot, every untracked file is fair game for a keep.
    const shown = await execFileAsync(
      "git",
      ["show", "--pretty=", "--name-only", "HEAD"],
      gitOpts(cwd),
    );
    const committed = shown.stdout.split("\n").filter(Boolean);
    expect(committed).toContain("code.txt");
    expect(committed).toContain("legacy-new.txt");
  });

  it("log with no pending run throws", async () => {
    await initSession();
    await expect(executeTool({ action: "log", status: "keep" })).rejects.toThrow(/Nothing to log/);
  });

  it("log with an invalid status throws", async () => {
    await initSession();
    await writeFile(join(cwd, "code.txt"), "changed\n");
    await executeTool({ action: "run", description: "valid run" });
    await expect(executeTool({ action: "log", status: "bogus" })).rejects.toThrow(
      /log requires status/,
    );
  });

  it("stop without a campaign reports the no-session error", async () => {
    await expect(executeTool({ action: "stop" })).rejects.toThrow(/No autoresearch session/);
  });

  it("keep with no experiment changes throws", async () => {
    await initSession();
    await executeTool({ action: "run", description: "no edits" });
    await expect(
      executeTool({ action: "log", status: "keep", description: "no edits" }),
    ).rejects.toThrow("No experiment changes to commit.");
  });

  it("git commit runs with a timeout so a hanging hook cannot block the tool", async () => {
    await initSession();
    await runAndLog("90", "keep", "timed commit");

    const commitCall = vi
      .mocked(exec)
      .mock.calls.find((call) => String(call[0]).includes("git commit"));
    expect(commitCall).toBeDefined();
    const options = commitCall?.[1] as unknown as { timeout?: number; maxBuffer?: number };
    expect(options.timeout).toBe(CHECKS_TIMEOUT_MS);
    expect(options.maxBuffer).toBe(16 * 1024 * 1024);
  });

  it("interactive input does not reset the continuation guard", async () => {
    await initSession();
    const agentEnd = getEventHandler("agent_end");
    const input = getEventHandler("input");

    await agentEnd({ type: "agent_end", messages: [] }, mockCtx);
    expect(mockPi.sendUserMessage).toHaveBeenCalledTimes(1);

    // Interactive input is the user typing, not our follow-up arriving; the
    // queued continuation must stay queued.
    await input({ type: "input", text: "", source: "interactive" }, mockCtx);
    await agentEnd({ type: "agent_end", messages: [] }, mockCtx);
    expect(mockPi.sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it("git operations are immune to inherited GIT_INDEX_FILE (lint-staged)", async () => {
    await initSession();
    // Simulate lint-staged's environment: its temp index belongs to the outer
    // repo and must never leak into the campaign repo's commits.
    vi.stubEnv("GIT_INDEX_FILE", "/tmp/definitely-not-a-real-index");
    const log = await runAndLog("90", "keep", "env-poison keep");
    expect(contentText(log)).toContain("Kept (commit");
  });

  it("reports a descriptive spread score once enough kept runs exist", async () => {
    await initSession();
    await runAndLog("99.0", "keep", "big improvement");
    await runAndLog("101.0", "discard", "noisy regression");
    const log = await runAndLog("99.96", "keep", "tiny change");
    // Spread is descriptive (|best - baseline| relative to run-to-run
    // variation); it must not claim whether the result is real or noise.
    expect(contentText(log)).toMatch(/Spread: [0-9.]+x MAD/);
    expect(contentText(log)).not.toMatch(/[Cc]onfidence|likely real|within noise|marginal/);
  });

  it.each([
    { content: "{ invalid\n", line: 2 },
    { content: '{"run":"bad","status":"keep","description":"foreign","at":1}\n', line: 2 },
  ])(
    "rejects damaged log entries with a line number without appending",
    async ({ content, line }) => {
      await initSession();
      const path = join(cwd, CONFIG_DIR_NAME, "autoresearch", "log.jsonl");
      const original = await readFile(path, "utf8");
      await writeFile(path, original + content);
      await expect(executeTool({ action: "status" })).rejects.toThrow(
        new RegExp(`log\\.jsonl.*line ${line}.*corrupt`, "i"),
      );
      await expect(executeTool({ action: "run", description: "next" })).rejects.toThrow(
        /log\.jsonl/,
      );
      expect(await readFile(path, "utf8")).toBe(original + content);
    },
  );

  it("a damaged log blocks keep, discard, stop, and failing checks before any mutation", async () => {
    await initSession({ checks: "! grep -q BROKEN code.txt" });
    await writeFile(join(cwd, "code.txt"), "pending edit\n");
    await executeTool({ action: "run", description: "pending" });
    const path = join(cwd, CONFIG_DIR_NAME, "autoresearch", "log.jsonl");
    await writeFile(path, `${await readFile(path, "utf8")}{ invalid\n`);
    for (const status of ["keep", "discard"] as const) {
      await expect(executeTool({ action: "log", status })).rejects.toThrow(/log\.jsonl/);
      expect(await readFile(join(cwd, "code.txt"), "utf8")).toBe("pending edit\n");
    }
    await expect(executeTool({ action: "stop" })).rejects.toThrow(/log\.jsonl/);
    expect((await loadConfig(cwd))?.stopped).toBeUndefined();
    // Clear the cached pending slot; a damaged log must also block a
    // checks-failed run before it reverts the working tree.
    await getEventHandler("session_shutdown")(
      { type: "session_shutdown", reason: "reload" },
      mockCtx,
    );
    await rm(join(cwd, CONFIG_DIR_NAME, "autoresearch", "pending.json"));
    await writeFile(join(cwd, "code.txt"), "BROKEN\n");
    await expect(executeTool({ action: "run", description: "bad checks" })).rejects.toThrow(
      /log\.jsonl/,
    );
    expect(await readFile(join(cwd, "code.txt"), "utf8")).toBe("BROKEN\n");
  });

  it("the headline best never comes from a discarded run", async () => {
    await initSession();
    await runAndLog("99.0", "keep", "kept improvement");
    // A discarded run measured "better" but its changes were reverted: the
    // working tree does not contain that result.
    await runAndLog("50.0", "discard", "too good, reverted");
    const log = await runAndLog("99.9", "discard", "tiny change");
    expect(contentText(log)).toContain("Best: 99");
    expect(contentText(log)).not.toContain("Best: 50");
  });

  it("a kept regression cannot displace the baseline as the headline best", async () => {
    await initSession();
    await runAndLog("120", "keep", "kept regression");
    const log = await runAndLog("119", "keep", "another kept regression");
    expect(contentText(log)).toContain("Best: 100 (run 1)");
    expect(contentText(log)).not.toContain("Best: 120");
  });

  it("iteration cap stops the loop", async () => {
    await initSession({ maxIterations: 1 });
    const log = await runAndLog("90", "keep", "one change");
    expect(log.details.stopped).toBe(true);
    expect((await loadConfig(cwd))?.stopped).toBe(true);

    const agentEnd = getEventHandler("agent_end");
    mockPi.sendUserMessage.mockClear();
    await agentEnd({ type: "agent_end", messages: [] }, mockCtx);
    expect(mockPi.sendUserMessage).not.toHaveBeenCalled();
  });

  it("checks_failed runs count toward the iteration cap", async () => {
    // Every attempt fails the correctness gate, so nothing is ever kept or
    // discarded: the cap must still trip on the logged checks_failed entries.
    await initSession({ maxIterations: 2, checks: "! grep -q BROKEN code.txt" });
    const agentEnd = getEventHandler("agent_end");
    const input = getEventHandler("input");

    // First failing attempt: one logged experiment, the loop stays active.
    await writeFile(join(cwd, "code.txt"), "BROKEN\n");
    const first = await executeTool({ action: "run", description: "cheat one" });
    expect(contentText(first)).toContain("CHECKS FAILED");
    expect(first.details.stopped).toBe(false);
    expect((await loadConfig(cwd))?.stopped).toBeUndefined();
    mockPi.sendUserMessage.mockClear();
    await agentEnd({ type: "agent_end", messages: [] }, mockCtx);
    expect(mockPi.sendUserMessage).toHaveBeenCalledTimes(1);
    await input({ type: "input", text: "", source: "extension" }, mockCtx);

    // Second failing attempt: two logged experiments, cap trips. The run
    // stops the loop itself, and agent_end must not re-prompt.
    await writeFile(join(cwd, "code.txt"), "BROKEN\n");
    const second = await executeTool({ action: "run", description: "cheat two" });
    expect(contentText(second)).toContain("Iteration cap (2) reached");
    expect(second.details.stopped).toBe(true);
    expect((await loadConfig(cwd))?.stopped).toBe(true);
    mockPi.sendUserMessage.mockClear();
    await agentEnd({ type: "agent_end", messages: [] }, mockCtx);
    expect(mockPi.sendUserMessage).not.toHaveBeenCalled();
  });

  it("agent_end stops on cap-reaching checks_failed entries already in the log", async () => {
    // The log can hold cap-reaching checks_failed entries while the config is
    // still active: a crash between log append and the in-run cap stop, or a
    // legacy log from a build without the in-run stop. The continuation
    // handler must stop the loop on the count alone.
    await initSession({ maxIterations: 2, checks: "! grep -q BROKEN code.txt" });
    const logPath = join(cwd, CONFIG_DIR_NAME, "autoresearch", "log.jsonl");
    const failed = (run: number): RunEntry => ({
      run,
      at: Date.now(),
      status: "checks_failed",
      description: `hand-written attempt ${run}`,
      checksFailed: true,
    });
    await appendFile(logPath, `${JSON.stringify(failed(2))}\n`);
    await appendFile(logPath, `${JSON.stringify(failed(3))}\n`);

    const agentEnd = getEventHandler("agent_end");
    await agentEnd({ type: "agent_end", messages: [] }, mockCtx);
    expect(mockPi.sendUserMessage).not.toHaveBeenCalled();
    expect(mockCtx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("iteration cap (2) reached"),
      "info",
    );
    expect((await loadConfig(cwd))?.stopped).toBe(true);
  });

  it("agent_end continues the loop while active", async () => {
    await initSession();
    const agentEnd = getEventHandler("agent_end");
    await agentEnd({ type: "agent_end", messages: [] }, mockCtx);
    expect(mockPi.sendUserMessage).toHaveBeenCalledWith(
      expect.stringContaining(`Re-read ${projectStateRelative("autoresearch")}/prompt.md`),
      { deliverAs: "followUp" },
    );
    expect(mockPi.sendUserMessage.mock.calls[0][0]).toContain(
      `${projectStateRelative("autoresearch")}/log.jsonl`,
    );
    expect(mockPi.sendUserMessage.mock.calls[0][0]).not.toContain(".auto/");
  });

  it("init stamps the owning session id in the config", async () => {
    mockCtx.sessionManager.getSessionId = vi.fn(() => "session-A");
    await initSession();
    expect((await loadConfig(cwd))?.ownerSessionId).toBe("session-A");
  });

  it("a session that does not own the campaign stays silent on agent_end", async () => {
    mockCtx.sessionManager.getSessionId = vi.fn(() => "session-A");
    await initSession();

    // A second session over the same project state: fresh instance, fresh id.
    const mockPi2 = createMockPi() as MockPi;
    const mockCtx2 = createMockContext();
    (mockCtx2 as { cwd: string }).cwd = cwd;
    mockCtx2.sessionManager.getSessionId = vi.fn(() => "session-B");
    await autoresearchExtension(mockPi2);
    await getEventHandler("session_start", mockPi2)(
      { type: "session_start", reason: "startup" },
      mockCtx2,
    );

    // Single-session UI: the non-owner publishes CLEARED state (no widget, no
    // footer status) — campaign state is visible only to the owning session.
    expect(mockCtx2.ui.setStatus).toHaveBeenCalledWith("autoresearch", undefined);
    expect(mockCtx2.ui.setWidget).toHaveBeenCalledWith(STRIP_KEY_ABOVE, undefined);
    expect(mockPi2.events.emit).toHaveBeenCalledWith(
      "autoresearch:state",
      expect.objectContaining({ active: false }),
    );

    // But the continuation loop must never drive this session.
    await getEventHandler("agent_end", mockPi2)({ type: "agent_end", messages: [] }, mockCtx2);
    expect(mockPi2.sendUserMessage).not.toHaveBeenCalled();
  });

  it("a non-owner cannot run or log an owned campaign, but can stop it", async () => {
    mockCtx.sessionManager.getSessionId = vi.fn(() => "session-A");
    await initSession();
    await writeFile(join(cwd, "code.txt"), "owner experiment\n");
    await executeTool({ action: "run", description: "owner run" });

    const foreignCtx = createMockContext();
    (foreignCtx as { cwd: string }).cwd = cwd;
    foreignCtx.sessionManager.getSessionId = vi.fn(() => "session-B");
    const tool = mockPi.registerTool.mock.calls[0][0];
    const foreignCall = (params: Record<string, unknown>) =>
      tool.execute("foreign-call", params as never, undefined, undefined, foreignCtx);

    // The ownership error must name the exit: stop is how an abandoned
    // campaign is released.
    for (const action of ["run", "log"] as const) {
      await expect(
        foreignCall({ action, description: "foreign run", status: "discard" }),
      ).rejects.toThrow(/owned by another session[\s\S]*action=stop/);
    }
    expect(await readFile(join(cwd, "code.txt"), "utf8")).toBe("owner experiment\n");
    expect((await loadConfig(cwd))?.stopped).toBeUndefined();
    expect(await readLog(cwd)).toHaveLength(1);

    // stop stays reachable from every session: it is the release exit for a
    // campaign whose owner session ended.
    const stopped = await foreignCall({ action: "stop" });
    expect(contentText(stopped)).toContain(`kept in ${projectStateRelative("autoresearch")}/`);
    expect(stopped.details.active).toBe(false);
    // The pending run left by the dead owner is reverted, not stranded.
    expect(await readFile(join(cwd, "code.txt"), "utf8")).toBe("v1\n");
    expect(existsSync(join(cwd, CONFIG_DIR_NAME, "autoresearch", "pending.json"))).toBe(false);
    expect((await loadConfig(cwd))?.stopped).toBe(true);

    // A second stop reports the campaign state instead of an ownership error.
    await expect(foreignCall({ action: "stop" })).rejects.toThrow(/is stopped/i);
  });

  it("a fresh session takes ownership by stopping the abandoned campaign and re-initializing", async () => {
    mockCtx.sessionManager.getSessionId = vi.fn(() => "session-A");
    await initSession();
    await writeFile(join(cwd, "code.txt"), "owner experiment\n");
    await executeTool({ action: "run", description: "owner run" });
    // The owner session ends; nothing releases the campaign on disk.
    await getEventHandler("session_shutdown")(
      { type: "session_shutdown", reason: "quit" },
      mockCtx,
    );

    const mockPi2 = createMockPi() as MockPi;
    const mockCtx2 = createMockContext();
    (mockCtx2 as { cwd: string }).cwd = cwd;
    mockCtx2.sessionManager.getSessionId = vi.fn(() => "session-B");
    await autoresearchExtension(mockPi2);
    await getEventHandler("session_start", mockPi2)(
      { type: "session_start", reason: "startup" },
      mockCtx2,
    );
    const tool = mockPi2.registerTool.mock.calls[0][0];
    const call = (params: Record<string, unknown>) =>
      tool.execute("call", params as never, undefined, undefined, mockCtx2);

    // Before the fix both calls threw and the project state stayed stuck.
    await call({ action: "stop" });
    const init = await call({
      action: "init",
      objective: "Take over the campaign",
      metric: "time",
      direction: "lower",
      measure: "cat metric.txt",
    });
    expect(init.details.config.ownerSessionId).toBe("session-B");
    expect((await loadConfig(cwd))?.objective).toBe("Take over the campaign");

    // The new owner drives the loop from here on.
    await getEventHandler("agent_end", mockPi2)({ type: "agent_end", messages: [] }, mockCtx2);
    expect(mockPi2.sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it("stop from another session reverts only the abandoned run's own paths", async () => {
    mockCtx.sessionManager.getSessionId = vi.fn(() => "session-A");
    await initSession();
    await writeFile(join(cwd, "code.txt"), "owner experiment\n");
    await executeTool({ action: "run", description: "owner run" });
    const pending = JSON.parse(
      await readFile(join(cwd, CONFIG_DIR_NAME, "autoresearch", "pending.json"), "utf8"),
    );
    expect(pending.changes).toEqual({ tracked: ["code.txt"], untracked: [] });

    // The new session does other work before it stops the abandoned campaign.
    await writeFile(join(cwd, "metric.txt"), "999\n");
    await writeFile(join(cwd, "notes.txt"), "notes from the new session\n");

    const foreignCtx = createMockContext();
    (foreignCtx as { cwd: string }).cwd = cwd;
    foreignCtx.sessionManager.getSessionId = vi.fn(() => "session-B");
    const tool = mockPi.registerTool.mock.calls[0][0];
    await tool.execute(
      "foreign-stop",
      { action: "stop" } as never,
      undefined,
      undefined,
      foreignCtx,
    );

    // The experiment's own change is reverted; the new session's work stays.
    expect(await readFile(join(cwd, "code.txt"), "utf8")).toBe("v1\n");
    expect(await readFile(join(cwd, "metric.txt"), "utf8")).toBe("999\n");
    expect(await readFile(join(cwd, "notes.txt"), "utf8")).toBe("notes from the new session\n");
  });

  it("a scoped stop keeps project state recorded by the pending run", async () => {
    const emptyXdgConfig = await stubIsolatedGitEnv();
    try {
      mockCtx.sessionManager.getSessionId = vi.fn(() => "session-A");
      await initSession();
      // Created before the run so the pending path set records it.
      await mkdir(join(cwd, CONFIG_DIR_NAME, "missions"), { recursive: true });
      await writeFile(join(cwd, CONFIG_DIR_NAME, "missions", "m1.json"), "{}");

      await writeFile(join(cwd, "code.txt"), "owner experiment\n");
      await executeTool({ action: "run", description: "owner run" });
      const pending = JSON.parse(
        await readFile(join(cwd, CONFIG_DIR_NAME, "autoresearch", "pending.json"), "utf8"),
      );
      expect(pending.changes).toEqual({
        tracked: ["code.txt"],
        untracked: [projectStateRelative("missions/m1.json")],
      });

      const foreignCtx = createMockContext();
      (foreignCtx as { cwd: string }).cwd = cwd;
      foreignCtx.sessionManager.getSessionId = vi.fn(() => "session-B");
      const tool = mockPi.registerTool.mock.calls[0][0];
      await tool.execute(
        "foreign-stop",
        { action: "stop" } as never,
        undefined,
        undefined,
        foreignCtx,
      );

      expect(existsSync(join(cwd, CONFIG_DIR_NAME, "missions", "m1.json"))).toBe(true);
      expect(await readFile(join(cwd, "code.txt"), "utf8")).toBe("v1\n");
    } finally {
      await rm(emptyXdgConfig, { recursive: true, force: true });
    }
  });

  it("a foreign stop of a legacy pending run falls back to the unscoped revert", async () => {
    mockCtx.sessionManager.getSessionId = vi.fn(() => "session-A");
    await initSession();
    await writeFile(join(cwd, "code.txt"), "owner experiment\n");
    await writeFile(join(cwd, "extra.txt"), "experiment file\n");
    await executeTool({ action: "run", description: "owner run" });

    // A pending recorded before `changes` existed carries no path set; the
    // stop must still revert the experiment instead of leaving it stranded.
    const path = join(cwd, CONFIG_DIR_NAME, "autoresearch", "pending.json");
    const pending = JSON.parse(await readFile(path, "utf8"));
    delete pending.changes;
    await writeFile(path, JSON.stringify(pending));

    const foreignCtx = createMockContext();
    (foreignCtx as { cwd: string }).cwd = cwd;
    foreignCtx.sessionManager.getSessionId = vi.fn(() => "session-B");
    const tool = mockPi.registerTool.mock.calls[0][0];
    const stopped = await tool.execute(
      "foreign-stop",
      { action: "stop" } as never,
      undefined,
      undefined,
      foreignCtx,
    );

    expect(stopped.details.active).toBe(false);
    expect(await readFile(join(cwd, "code.txt"), "utf8")).toBe("v1\n");
    expect(existsSync(join(cwd, "extra.txt"))).toBe(false);
    expect(existsSync(path)).toBe(false);
    expect((await loadConfig(cwd))?.stopped).toBe(true);
  });

  it("a foreign stop halts a live owner's loop on its next turn", async () => {
    mockCtx.sessionManager.getSessionId = vi.fn(() => "session-A");
    await initSession();
    await writeFile(join(cwd, "code.txt"), "owner experiment\n");
    await executeTool({ action: "run", description: "owner run" });

    // The owner session is still alive; another session stops the campaign.
    const foreignCtx = createMockContext();
    (foreignCtx as { cwd: string }).cwd = cwd;
    foreignCtx.sessionManager.getSessionId = vi.fn(() => "session-B");
    const tool = mockPi.registerTool.mock.calls[0][0];
    await tool.execute(
      "foreign-stop",
      { action: "stop" } as never,
      undefined,
      undefined,
      foreignCtx,
    );

    // The owner's next turn does not continue the loop, and its run and log
    // report the stopped campaign instead of acting on the stale pending run.
    mockPi.sendUserMessage.mockClear();
    await getEventHandler("agent_end")({ type: "agent_end", messages: [] }, mockCtx);
    expect(mockPi.sendUserMessage).not.toHaveBeenCalled();
    await expect(executeTool({ action: "run", description: "after stop" })).rejects.toThrow(
      /is stopped/i,
    );
    await expect(executeTool({ action: "log", status: "discard" })).rejects.toThrow(/is stopped/i);
  });

  it("status from another session names the owner and how to take over", async () => {
    mockCtx.sessionManager.getSessionId = vi.fn(() => "session-A");
    await initSession();

    const foreignCtx = createMockContext();
    (foreignCtx as { cwd: string }).cwd = cwd;
    foreignCtx.sessionManager.getSessionId = vi.fn(() => "session-B");
    const tool = mockPi.registerTool.mock.calls[0][0];
    const status = await tool.execute(
      "foreign-status",
      { action: "status" } as never,
      undefined,
      undefined,
      foreignCtx,
    );

    const text = contentText(status);
    expect(text).toContain("ACTIVE");
    expect(text).toContain("Owned by session session-A");
    expect(text).toContain("action=stop");
    // The single-session UI stays cleared in a session that does not drive
    // the loop, so the panel never advertises work this session is not doing.
    expect(foreignCtx.ui.setWidget).toHaveBeenLastCalledWith(STRIP_KEY_ABOVE, undefined);
    expect(foreignCtx.ui.setStatus).toHaveBeenLastCalledWith("autoresearch", undefined);
  });

  it("the owning session keeps driving the continuation loop", async () => {
    mockCtx.sessionManager.getSessionId = vi.fn(() => "session-A");
    await initSession();
    await getEventHandler("agent_end")({ type: "agent_end", messages: [] }, mockCtx);
    expect(mockPi.sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it("a legacy config without an owner keeps the any-session behavior", async () => {
    // Pre-ownership campaigns on disk have no ownerSessionId field; any
    // session may continue driving them until they are re-initialized.
    await mkdir(join(cwd, CONFIG_DIR_NAME, "autoresearch"), { recursive: true });
    await writeFile(
      join(cwd, CONFIG_DIR_NAME, "autoresearch", "config.json"),
      JSON.stringify({
        objective: "legacy campaign",
        metric: "m",
        direction: "lower",
        measure: "echo 'METRIC m=1'",
        createdAt: Date.now(),
      }),
    );
    const agentEnd = getEventHandler("agent_end");
    await agentEnd({ type: "agent_end", messages: [] }, mockCtx);
    expect(mockPi.sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it("legacy campaigns without an owner allow tool actions from any session", async () => {
    await initSession();
    const path = join(cwd, CONFIG_DIR_NAME, "autoresearch", "config.json");
    const config = JSON.parse(await readFile(path, "utf8"));
    config.ownerSessionId = undefined;
    await writeFile(path, JSON.stringify(config));
    mockCtx.sessionManager.getSessionId = vi.fn(() => "unrelated-session");
    await writeFile(join(cwd, "code.txt"), "legacy edit\n");
    await executeTool({ action: "run", description: "legacy run" });
    await executeTool({ action: "log", status: "discard" });
    await executeTool({ action: "stop" });
    expect((await loadConfig(cwd))?.stopped).toBe(true);
  });

  it("stops after repeated stalls with no new experiments", async () => {
    await initSession();
    const agentEnd = getEventHandler("agent_end");
    const input = getEventHandler("input");

    // Two consecutive continuations with zero tool activity → stop.
    await agentEnd({ type: "agent_end", messages: [] }, mockCtx);
    await input({ type: "input", text: "", source: "extension" }, mockCtx);
    await agentEnd({ type: "agent_end", messages: [] }, mockCtx);
    await input({ type: "input", text: "", source: "extension" }, mockCtx);
    await agentEnd({ type: "agent_end", messages: [] }, mockCtx);
    expect((await loadConfig(cwd))?.stopped).toBe(true);
    expect(mockPi.sendUserMessage).toHaveBeenCalledTimes(2);
  });

  it("tool activity between continuations prevents a stall stop", async () => {
    // The agent may legitimately interleave other work (mission tasks, user
    // questions) between experiments; only two consecutive continuations
    // with zero autoresearch tool activity should stop the loop.
    await initSession();
    const agentEnd = getEventHandler("agent_end");
    const input = getEventHandler("input");

    await agentEnd({ type: "agent_end", messages: [] }, mockCtx);
    await input({ type: "input", text: "", source: "extension" }, mockCtx);
    await executeTool({ action: "status" });
    await agentEnd({ type: "agent_end", messages: [] }, mockCtx);
    expect((await loadConfig(cwd))?.stopped).toBeUndefined();
    await input({ type: "input", text: "", source: "extension" }, mockCtx);
    await agentEnd({ type: "agent_end", messages: [] }, mockCtx);
    expect((await loadConfig(cwd))?.stopped).toBeUndefined();
  });

  it("status and stop act on the stored config", async () => {
    await initSession();
    const status = await executeTool({ action: "status" });
    expect(contentText(status)).toContain("ACTIVE");

    // Restore a pending measurement across sessions via pending.json.
    await writeFile(join(cwd, "code.txt"), "uncommitted experiment\n");
    await executeTool({ action: "run", description: "pending experiment" });
    const pendingPath = join(cwd, CONFIG_DIR_NAME, "autoresearch", "pending.json");
    expect(existsSync(pendingPath)).toBe(true);
    await getEventHandler("session_start")({ type: "session_start", reason: "startup" }, mockCtx);
    const statusWithPending = await executeTool({ action: "status" });
    expect(contentText(statusWithPending)).toContain("pending experiment");

    const stop = await executeTool({ action: "stop" });
    expect(contentText(stop)).toContain(`kept in ${projectStateRelative("autoresearch")}/`);
    expect(stop.details.active).toBe(false);
    expect((await loadConfig(cwd))?.stopped).toBe(true);
    expect(existsSync(pendingPath)).toBe(false);
    // Pending changes were reverted on stop.
    expect(await readFile(join(cwd, "code.txt"), "utf8")).toBe("v1\n");
  });

  it("status reports a pending run as pending without counting it as an iteration", async () => {
    await initSession({ maxIterations: 3 });
    await writeFile(join(cwd, "code.txt"), "uncommitted experiment\n");
    await executeTool({ action: "run", description: "pending experiment" });

    const status = await executeTool({ action: "status" });
    const text = contentText(status);
    // The log holds the baseline only: one in-flight run is not a logged attempt.
    expect(status.details.summary.iterations).toBe(0);
    expect(status.details.summary.lastStatus).toBe("baseline");
    expect(text).toContain("Iterations: 0/3");
    expect(text).toContain("#2 pending metric=100: [pending] pending experiment");
    expect(text).not.toContain("#2 discard");
    // The in-flight run must not displace the baseline as the best known state.
    expect(status.details.summary.best).toBe(100);
    expect(status.details.summary.bestRun).toBe(1);
  });

  it("a pending run does not reach the iteration cap display", async () => {
    await initSession({ maxIterations: 1 });
    await writeFile(join(cwd, "code.txt"), "uncommitted experiment\n");
    await executeTool({ action: "run", description: "pending experiment" });

    const status = await executeTool({ action: "status" });
    expect(contentText(status)).toContain("Iterations: 0/1");
    expect(mockCtx.ui.setStatus).toHaveBeenLastCalledWith(
      "autoresearch",
      expect.stringContaining("it 0/1"),
    );
  });

  describe("widget", () => {
    function renderLastWidget(width = 160): string[] {
      const lastCall = mockCtx.ui.setWidget.mock.calls.at(-1) as unknown[];
      const factory = lastCall[1] as
        | ((tui: unknown, theme: unknown) => { render(w: number): string[] })
        | undefined;
      if (typeof factory !== "function") {
        throw new Error(`expected a widget factory, got ${String(factory)}`);
      }
      return factory(undefined, mockCtx.ui.theme).render(width);
    }

    it("shows the campaign widget from init with the baseline state", async () => {
      await initSession();

      const lastCall = mockCtx.ui.setWidget.mock.calls.at(-1) as unknown[];
      expect(lastCall[0]).toBe(STRIP_KEY_ABOVE);
      expect(typeof lastCall[1]).toBe("function");
      const text = renderLastWidget().join("\n");
      expect(text).toContain("Autoresearch");
      expect(text).toContain("it 0");
      // Best starts at the baseline; confidence needs more runs.
      expect(text).toContain("best 100");
      expect(text).not.toContain("conf ");
      expect(text).toContain("run 1 baseline");
    });

    it("updates the widget as runs are logged", async () => {
      await initSession();
      await runAndLog("90", "keep", "faster algorithm");

      const text = renderLastWidget().join("\n");
      expect(text).toContain("it 1");
      expect(text).toContain("best 90");
      expect(text).toContain("run 2 keep: faster algorithm");
    });

    it("shows an in-flight run as pending under the logged iteration count", async () => {
      await initSession({ maxIterations: 2 });
      await writeFile(join(cwd, "code.txt"), "uncommitted experiment\n");
      await executeTool({ action: "run", description: "pending experiment" });
      await executeTool({ action: "status" });

      const text = renderLastWidget().join("\n");
      expect(text).toContain("it 0/2");
      expect(text).toContain("best 100");
      expect(text).toContain("run 2 pending: [pending] pending experiment");
      expect(text).not.toContain("run 2 discard");
    });

    it("clears the widget when the campaign stops but keeps the footer fallback", async () => {
      await initSession();
      await executeTool({ action: "stop" });

      expect(mockCtx.ui.setWidget).toHaveBeenLastCalledWith(STRIP_KEY_ABOVE, undefined);
      expect(mockCtx.ui.setStatus).toHaveBeenLastCalledWith("autoresearch", undefined);
    });

    it("clears the widget on session shutdown", async () => {
      await initSession();
      const shutdown = getEventHandler("session_shutdown");
      await shutdown({ type: "session_shutdown", reason: "reload" }, mockCtx);
      expect(mockCtx.ui.setWidget).toHaveBeenLastCalledWith(STRIP_KEY_ABOVE, undefined);
    });
  });
  it("clearPending surfaces a pending file it cannot delete", async () => {
    // A directory where pending.json belongs: unlink fails with EISDIR, not
    // ENOENT. Only a missing file may be ignored.
    const path = join(autoDir(cwd), "pending.json");
    await mkdir(path, { recursive: true });

    await expect(
      clearPending(
        { toolActivity: 0, lastSeenActivity: 0, continuationQueued: false, idleWakes: 0 },
        cwd,
      ),
    ).rejects.toThrow(/could not be cleared/);
  });
});

describe("autoresearch-units", () => {
  it("schema points notes to the project state directory", () => {
    expect(AUTORESEARCH_PARAMETERS.properties.notes.description).toContain(
      `${projectStateRelative("autoresearch")}/prompt.md`,
    );
  });

  it("parseMetric handles METRIC lines, name=value, and last-number fallback", () => {
    expect(parseMetric("METRIC time=42.5\ndone", "time")).toBe(42.5);
    expect(parseMetric("time=17", "time")).toBe(17);
    expect(parseMetric("build ok in 3 rounds, 125ms total", "time")).toBe(125);
    expect(parseMetric("nothing here", "time")).toBeUndefined();
  });

  it("parseMetric reads the value after the first equals sign, including trailing units", () => {
    expect(parseMetric("METRIC time=42 ms", "time")).toBe(42);
    expect(parseMetric("METRIC size=1.5KB", "size")).toBe(1.5);
    expect(parseMetric("METRIC temp=-4 C", "temp")).toBe(-4);
  });

  it("parseMetric matches the tagged line for the configured metric only", () => {
    expect(parseMetric("METRIC latency=10\nMETRIC memory=500", "memory")).toBe(500);
    expect(parseMetric("METRIC memory=500\nMETRIC latency=10", "latency")).toBe(10);
  });

  it("parseMetric skips tagged lines that merely contain or extend the metric name", () => {
    expect(parseMetric("METRIC latencyness=99\nMETRIC latency=20", "latency")).toBe(20);
    expect(parseMetric("METRIC LATENCY=10\nMETRIC latency=20", "latency")).toBe(20);
  });

  it("parseMetric still reads the plain name=value form and the no-tag fallback", () => {
    expect(parseMetric("latency=10", "latency")).toBe(10);
    // Only unrelated tagged lines: no guess is made, the run stays unmeasured.
    expect(parseMetric("METRIC memory=500\nMETRIC other=7", "latency")).toBeUndefined();
  });

  it("parseMetric falls back to a bare number only when no METRIC lines exist", () => {
    expect(parseMetric("METRIC memory=500\nMETRIC other=1", "latency")).toBeUndefined();
    expect(parseMetric("12.5", "latency")).toBe(12.5);
  });

  it("runCommand returns trimmed combined output as both output and metric output", async () => {
    const out = await runCommand("printf 'METRIC m=1'; printf 'warn' >&2", process.cwd(), 10_000);

    expect(out.ok).toBe(true);
    expect(out.metricOutput).toBe("METRIC m=1\nwarn");
    expect(out.output).toBe(out.metricOutput);
    expect(out.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("runCommand keeps the process error out of metricOutput and appends it to output", async () => {
    const out = await runCommand(
      "printf 'METRIC m=2'; printf 'boom' >&2; exit 3",
      process.cwd(),
      10_000,
    );

    expect(out.ok).toBe(false);
    expect(out.metricOutput).toBe("METRIC m=2\nboom");
    expect(out.output).toContain("METRIC m=2\nboom");
    expect(out.output).toContain("Command failed");
  });

  it("runCommand appends the macOS shell hint to failed output on darwin, never to metricOutput", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
    try {
      Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
      const out = await runCommand("printf 'METRIC m=3'; exit 3", process.cwd(), 10_000);

      expect(out.ok).toBe(false);
      expect(out.output).toContain("Platform: darwin");
      expect(out.metricOutput).not.toContain("Platform:");
    } finally {
      if (descriptor) Object.defineProperty(process, "platform", descriptor);
    }
  });

  it("runCommand keeps output hint-free on linux", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
    try {
      Object.defineProperty(process, "platform", { value: "linux", configurable: true });
      const out = await runCommand("printf 'METRIC m=4'; exit 3", process.cwd(), 10_000);

      expect(out.ok).toBe(false);
      expect(out.output).not.toContain("Platform:");
    } finally {
      if (descriptor) Object.defineProperty(process, "platform", descriptor);
    }
  });

  it("bestEntry respects direction", () => {
    const entries: RunEntry[] = [
      { run: 1, at: 1, status: "baseline", description: "b", metric: 10 },
      { run: 2, at: 2, status: "keep", description: "a", metric: 80 },
      { run: 3, at: 3, status: "discard", description: "c", metric: 90 },
    ];
    expect(bestEntry(entries, "lower")?.run).toBe(1);
    expect(bestEntry(entries, "higher")?.run).toBe(3);
  });

  it("spread score is undefined under 3 measured runs", () => {
    const few: RunEntry[] = [
      { run: 1, at: 1, status: "baseline", description: "b", metric: 100 },
      { run: 2, at: 2, status: "keep", description: "a", metric: 50 },
    ];
    expect(spreadScore(few, "lower")).toBeUndefined();

    const noisy: RunEntry[] = [
      { run: 1, at: 1, status: "baseline", description: "b", metric: 100 },
      { run: 2, at: 2, status: "keep", description: "a", metric: 99.9 },
      { run: 3, at: 3, status: "keep", description: "d", metric: 100.1 },
    ];
    const spread = spreadScore(noisy, "lower");
    expect(spread).toBeDefined();
    expect(spread ?? 0).toBeGreaterThan(0);
  });

  it("buildSummary keeps a pending run out of iterations, best, spread, and lastStatus", () => {
    const config = {
      objective: "Make the code faster",
      metric: "time",
      direction: "lower" as const,
      measure: "cat metric.txt",
      createdAt: 1,
    };
    const logged: RunEntry[] = [
      { run: 1, at: 1, status: "baseline", description: "b", metric: 100 },
      { run: 2, at: 2, status: "keep", description: "k", metric: 90 },
      { run: 3, at: 3, status: "keep", description: "k2", metric: 95 },
    ];
    const pending: RunEntry = {
      run: 4,
      at: 4,
      status: "pending",
      description: "[pending] pending experiment",
      metric: 10,
    };

    const summary = buildSummary(config, [...logged, pending]);

    expect(summary.iterations).toBe(2);
    expect(summary.best).toBe(90);
    expect(summary.bestRun).toBe(2);
    expect(summary.lastStatus).toBe("keep");
    expect(summary.spread).toBe(spreadScore(logged, "lower"));
  });

  it("iterationCount counts attempts: keep, discard, checks_failed", () => {
    const entries: RunEntry[] = [
      { run: 1, at: 1, status: "baseline", description: "b" },
      { run: 2, at: 2, status: "checks_failed", description: "c" },
      { run: 3, at: 3, status: "keep", description: "k" },
      { run: 4, at: 4, status: "discard", description: "d" },
      { run: 5, at: 5, status: "invalid", description: "i" },
    ];
    expect(iterationCount(entries)).toBe(3);
  });

  it("iterationCount is zero before the first attempt", () => {
    expect(iterationCount([])).toBe(0);
    expect(iterationCount([{ run: 1, at: 1, status: "baseline", description: "b" }])).toBe(0);
  });

  it("iterationCount does not count an in-flight run", () => {
    expect(
      iterationCount([
        { run: 1, at: 1, status: "baseline", description: "b", metric: 100 },
        { run: 2, at: 2, status: "pending", description: "[pending] p", metric: 90 },
      ]),
    ).toBe(0);
  });

  it("spread score uses baseline plus kept runs only", () => {
    const baselineAndKept: RunEntry[] = [
      { run: 1, at: 1, status: "baseline", description: "b", metric: 100 },
      { run: 2, at: 2, status: "keep", description: "a", metric: 98 },
      { run: 3, at: 3, status: "keep", description: "d", metric: 99 },
    ];
    // A discarded outlier must not inflate the observed variation: the score
    // with it present equals the score of the kept set alone.
    const withDiscardedOutlier: RunEntry[] = [
      ...baselineAndKept,
      { run: 4, at: 4, status: "discard", description: "c", metric: 10 },
    ];
    expect(spreadScore(withDiscardedOutlier, "lower")).toBe(spreadScore(baselineAndKept, "lower"));
  });
});

/** Rewrite the campaign config to record tracked files that were already
 * dirty when the campaign started. A normal init refuses to start on dirty
 * tracked files, so tests seed the defensive record directly. */
async function seedDirtyAtInit(dir: string, paths: string[]): Promise<void> {
  const path = join(dir, CONFIG_DIR_NAME, "autoresearch", "config.json");
  const config = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  config.dirtyAtInit = paths;
  await writeFile(path, JSON.stringify(config));
}
