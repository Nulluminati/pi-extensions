import { EventEmitter } from "node:events";
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Check } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import backgroundJobsExtension from "../../extensions/background-jobs/background-jobs.ts";
import { MAX_MONITOR_TIMEOUT_S } from "../../extensions/background-jobs/src/monitor.ts";
import {
  pruneSpoolDir,
  SPOOL_MAX_AGE_MS,
  SPOOL_MAX_FILES,
} from "../../extensions/background-jobs/src/runner.ts";
import type { Job } from "../../extensions/background-jobs/src/types.ts";
import type { ExecOptions, ExecOutcome } from "../../lib/exec.ts";
import { __resetWidgetStrip, STRIP_KEY_ABOVE } from "../../lib/widget-strip.ts";
import { createMockCommandContext, type MockCommandContext } from "../mocks/context-mocks.ts";
import { createMockPi, type MockPi } from "../mocks/pi-mocks.ts";
import { contentText, fakeTui } from "../mocks/test-helpers.ts";

// --- Shared mocks -----------------------------------------------------------

const spawnMock = vi.hoisted(() => vi.fn());
// Only spawn is faked; the rest of child_process (execFile for the process
// identity helpers) stays real.
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: spawnMock,
}));

// The monitor poll seam. Monitor tests assert the call shape and feed canned
// outcomes; the real-shell scheduling test installs its own minimal runner.
const runExecMock = vi.hoisted(() =>
  vi.fn<(command: string, options: ExecOptions) => Promise<ExecOutcome>>(),
);
vi.mock("../../lib/exec.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/exec.ts")>()),
  runExec: runExecMock,
}));

const agentDirRef = vi.hoisted(() => ({ dir: "/tmp/background-jobs-unset" }));
vi.mock("@earendil-works/pi-coding-agent", () => ({
  getAgentDir: () => agentDirRef.dir,
  CONFIG_DIR_NAME: ".pi",
}));

let spoolRoot = "/tmp/background-jobs-unset";

beforeEach(async () => {
  vi.resetAllMocks();
  spoolRoot = await mkdtemp(join(tmpdir(), "background-jobs-spool-"));
  agentDirRef.dir = spoolRoot;
});

// --- Helpers ----------------------------------------------------------------

function makeFakeChild(pid = 4242) {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    pid: number;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = pid;
  child.kill = vi.fn(() => true);
  return child;
}

function getTool(mockPi: MockPi, name: string) {
  for (const call of mockPi.registerTool.mock.calls) {
    if (call[0].name === name) return call[0];
  }
  throw new Error(`Tool ${name} not registered`);
}

function getEventHandler(mockPi: MockPi, eventType: string) {
  for (const call of mockPi.on.mock.calls) {
    if (call[0] === eventType) return call[1];
  }
  throw new Error(`Event handler for ${eventType} not found`);
}

function wakeTexts(mockPi: MockPi): string[] {
  return mockPi.sendMessage.mock.calls.map((call) => (call[0].content[0] as { text: string }).text);
}

async function startBackgroundJob(
  mockPi: MockPi,
  mockCtx: MockCommandContext,
  params: Record<string, unknown>,
) {
  const tool = getTool(mockPi, "background");
  const child = makeFakeChild();
  spawnMock.mockImplementation(() => child);
  const result = await tool.execute("call-1", params, undefined, undefined, mockCtx);
  return { child, result };
}

// --- Tests ------------------------------------------------------------------

describe("background-jobs-extension", () => {
  describe("file structure", () => {
    it("keeps one discoverable entrypoint and implementation modules under src", async () => {
      const extensionDir = resolve(import.meta.dirname, "../../extensions/background-jobs");
      const rootEntries = await readdir(extensionDir, { withFileTypes: true });
      const rootTypeScriptFiles = rootEntries
        .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
        .map((entry) => entry.name);
      expect(rootTypeScriptFiles).toEqual(["background-jobs.ts"]);

      const sourceFiles = await readdir(join(extensionDir, "src"));
      expect(sourceFiles.filter((file) => file.endsWith(".ts")).sort()).toEqual([
        "format.ts",
        "jobs.ts",
        "monitor.ts",
        "registry.ts",
        "runner.ts",
        "schemas.ts",
        "types.ts",
        "widget.ts",
      ]);
    });
  });

  describe("registration", () => {
    it("registers the three tools with metadata", async () => {
      const mockPi = createMockPi();
      await backgroundJobsExtension(mockPi);

      expect(mockPi.registerTool).toHaveBeenCalledTimes(3);
      for (const name of ["background", "monitor", "jobs"]) {
        expect(getTool(mockPi, name)).toEqual(
          expect.objectContaining({
            name,
            description: expect.any(String),
            parameters: expect.any(Object),
          }),
        );
      }
      expect(getTool(mockPi, "background").promptGuidelines).toEqual(
        expect.arrayContaining([expect.stringContaining("background")]),
      );
    });

    it("registers lifecycle handlers", async () => {
      const mockPi = createMockPi();
      await backgroundJobsExtension(mockPi);
      expect(mockPi.on).toHaveBeenCalledWith("session_start", expect.any(Function));
      expect(mockPi.on).toHaveBeenCalledWith("session_shutdown", expect.any(Function));
    });
  });

  describe("background tool", () => {
    it("errors when command is missing", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const tool = getTool(mockPi, "background");

      const result = await tool.execute("call-1", {}, undefined, undefined, mockCtx);
      expect(result.isError).toBe(true);
      expect(result.terminate).toBeUndefined();
      expect(contentText(result)).toContain("command is required");
    });

    it("errors on an invalid wake_on_pattern regexp", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const tool = getTool(mockPi, "background");

      const result = await tool.execute(
        "call-1",
        { command: "npm test", wake_on_pattern: "([bad" },
        undefined,
        undefined,
        mockCtx,
      );
      expect(result.isError).toBe(true);
      expect(result.terminate).toBeUndefined();
      expect(contentText(result)).toContain("Invalid wake_on_pattern");
    });

    it("returns a spool_unavailable error and publishes no job when the spool path is a file", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const publishedWidgets = () =>
        mockCtx.ui.setWidget.mock.calls.filter(
          (call) => call[0] === STRIP_KEY_ABOVE && typeof call[1] === "function",
        ).length;
      // Baseline: a started job publishes its widget. Without it the
      // no-publish assertion below would pass trivially.
      await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });
      const published = publishedWidgets();
      expect(published).toBeGreaterThan(0);

      // A regular file where the spool directory belongs makes mkdir throw,
      // as a read-only agent dir or a full disk does.
      await rm(join(spoolRoot, "background-jobs"), { recursive: true, force: true });
      await writeFile(join(spoolRoot, "background-jobs"), "not a directory");
      const tool = getTool(mockPi, "background");

      const result = await tool.execute(
        "call-1",
        { command: "sleep 5", label: "probe" },
        undefined,
        undefined,
        mockCtx,
      );

      expect(result.isError).toBe(true);
      expect(result.terminate).toBeUndefined();
      expect(result.details).toEqual({ error: "spool_unavailable" });
      expect(contentText(result)).toContain("spool directory");
      expect(spawnMock).toHaveBeenCalledTimes(1); // the baseline job only
      expect(publishedWidgets()).toBe(published);

      const list = await getTool(mockPi, "jobs").execute(
        "call-2",
        { action: "list" },
        undefined,
        undefined,
        mockCtx,
      );
      expect(contentText(list)).toContain("#1");
      expect(contentText(list)).not.toContain("#2");
    });

    it("records the job as failed when spawn throws instead of leaving it running", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      spawnMock.mockImplementation(() => {
        throw new Error("spawn EINVAL");
      });
      const tool = getTool(mockPi, "background");

      const result = await tool.execute(
        "call-1",
        { command: "npm test", label: "tests" },
        undefined,
        undefined,
        mockCtx,
      );

      expect(result.isError).toBe(true);
      expect(result.terminate).toBeUndefined();
      expect(result.details).toEqual({ error: "spawn_failed" });
      expect(contentText(result)).toContain("spawn EINVAL");

      const list = await getTool(mockPi, "jobs").execute(
        "call-2",
        { action: "list" },
        undefined,
        undefined,
        mockCtx,
      );
      expect(contentText(list)).toContain("[failed]");
      expect(contentText(list)).not.toContain("[running]");

      const snapshotCalls = mockPi.appendEntry.mock.calls.filter(
        (call) => call[0] === "background-jobs",
      );
      const snapshot = snapshotCalls.at(-1)?.[1] as { jobs: Array<Record<string, unknown>> };
      expect(snapshot.jobs[0]).toMatchObject({ status: "failed" });
      // No spool file exists for a job that never started.
      expect(snapshot.jobs[0]).not.toHaveProperty("spoolPath");
    });

    it("spawns detached under /bin/sh and returns a job id", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child, result } = await startBackgroundJob(mockPi, mockCtx, {
        command: "npm test",
      });

      expect(result.isError).toBeUndefined();
      expect(contentText(result)).toContain("Started background job #1");
      expect(contentText(result)).toContain("jobs");
      expect(result.details).toMatchObject({ jobId: 1, status: "running", pid: child.pid });

      expect(spawnMock).toHaveBeenCalledTimes(1);
      const spawnArgs = spawnMock.mock.calls[0];
      expect(spawnArgs[0]).toBe("npm test");
      expect(spawnArgs[1]).toMatchObject({ shell: "/bin/sh", detached: true });
    });

    it("shows the running job in a todos-style framed widget", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });

      const call = mockCtx.ui.setWidget.mock.calls.find((c) => c[0] === STRIP_KEY_ABOVE);
      expect(call).toBeDefined();
      expect(typeof call?.[1]).toBe("function");

      const factory = call?.[1] as (
        tui: unknown,
        theme: unknown,
      ) => { render: (width: number) => readonly string[] };
      const theme = { fg: (_color: string, text: string) => text };
      const component = factory(fakeTui(), theme);
      const text = component.render(80).join("\n");

      expect(text).toContain("Jobs");
      expect(text).toContain("#1");
      // The default label is the slugified command ("npm test" → "npm").
      expect(text).toContain("npm");
    });

    it("shows at most three jobs in the widget with a more indicator", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      for (const label of ["one", "two", "three", "four"]) {
        await startBackgroundJob(mockPi, mockCtx, { command: `cmd ${label}`, label });
      }

      const calls = mockCtx.ui.setWidget.mock.calls.filter(
        (call: unknown[]) => call[0] === STRIP_KEY_ABOVE,
      );
      const call = calls[calls.length - 1];
      const factory = call?.[1] as (
        tui: unknown,
        theme: unknown,
      ) => { render: (width: number) => readonly string[] };
      const theme = { fg: (_color: string, text: string) => text };
      const component = factory(fakeTui(), theme);
      const text = component.render(80).join("\n");

      expect(text).toContain("one");
      expect(text).toContain("three");
      expect(text).not.toContain("four");
      expect(text).toContain("↓ 1 more");
      expect(text).toContain("4 running");
    });

    it("captures output, wakes the agent on exit without leaking output, and clears the status", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });

      child.stdout.emit("data", Buffer.from("BUILD OUTPUT LINE\n"));
      child.emit("exit", 0);

      const wakes = wakeTexts(mockPi);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain("#1");
      expect(wakes[0]).toContain("exit 0");
      expect(wakes[0]).not.toContain("BUILD OUTPUT LINE");
      expect(mockPi.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ customType: "background-jobs:wake" }),
        { triggerTurn: true, deliverAs: "steer" },
      );
      expect(mockCtx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("exit 0"), "info");
      expect(mockCtx.ui.setWidget).toHaveBeenLastCalledWith(STRIP_KEY_ABOVE, undefined);
    });

    it("reports failure on non-zero exit", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });

      child.emit("exit", 1);

      expect(wakeTexts(mockPi)[0]).toContain("exit 1");
      expect(mockCtx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("exit 1"), "error");
    });

    it("reports spawn errors", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });

      child.emit("error", new Error("ENOENT"));

      expect(wakeTexts(mockPi)[0]).toContain("failed to spawn");
      expect(mockCtx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("ENOENT"), "error");
    });

    it("wakes once on the first wake_on_pattern match and does not repeat", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, {
        command: "vite dev",
        wake_on_pattern: "ready in",
      });

      child.stdout.emit("data", Buffer.from("ready in 300ms\n"));
      child.stdout.emit("data", Buffer.from("ready in 400ms\n"));

      const wakes = wakeTexts(mockPi);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain("matched its wake_on_pattern");
      expect(wakes[0]).toContain("still running");
    });

    it("anchors wake_on_pattern ^ at a line start inside a larger chunk", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, {
        command: "npm test",
        wake_on_pattern: "^FAIL",
      });

      child.stdout.emit("data", Buffer.from("ok\nFAIL\n"));

      const wakes = wakeTexts(mockPi);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain("matched its wake_on_pattern");
    });

    it("anchors wake_on_pattern $ at a line end before later output", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, {
        command: "npm test",
        wake_on_pattern: "FAIL$",
      });

      child.stdout.emit("data", Buffer.from("FAIL\nok\n"));

      const wakes = wakeTexts(mockPi);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain("matched its wake_on_pattern");
    });

    it("wakes when a wake_on_pattern match is split across two writes", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, {
        command: "printf 'BUILD'; printf '_DONE\\n'",
        wake_on_pattern: "BUILD_DONE",
      });

      child.stdout.emit("data", Buffer.from("BUILD"));
      child.stdout.emit("data", Buffer.from("_DONE\n"));

      const wakes = wakeTexts(mockPi);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain("matched its wake_on_pattern");
    });

    it("wakes when a stderr chunk completes the match", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, {
        command: "npm test",
        wake_on_pattern: "BUILD_DONE",
      });

      child.stdout.emit("data", Buffer.from("BUILD"));
      child.stderr.emit("data", Buffer.from("_DONE\n"));

      const wakes = wakeTexts(mockPi);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain("matched its wake_on_pattern");
    });

    it("does not wake when no line satisfies an anchored pattern", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, {
        command: "npm test",
        wake_on_pattern: "^FAIL$",
      });

      child.stdout.emit("data", Buffer.from("xFAIL\n"));
      child.stdout.emit("data", Buffer.from("FAILED\n"));

      expect(wakeTexts(mockPi)).toHaveLength(0);
    });

    it("does not wake on a pattern match after the job has exited", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, {
        command: "npm test",
        wake_on_pattern: "BUILD_DONE",
      });

      // Node keeps the stdio streams open past exit, so a late chunk can
      // complete a match after the job is terminal. The pattern wake must
      // not fire: the exit wake already went out and says the job ended.
      child.stdout.emit("data", Buffer.from("BUILD"));
      child.emit("exit", 0);
      child.stdout.emit("data", Buffer.from("_DONE\n"));

      const wakes = wakeTexts(mockPi);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).not.toContain("matched its wake_on_pattern");
    });

    it("spools output to disk and records the path in the session snapshot", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });

      child.stdout.emit("data", Buffer.from("spooled line\n"));
      child.emit("exit", 0);

      await vi.waitFor(async () => {
        const files = await readdir(join(spoolRoot, "background-jobs"));
        expect(files).toContain(`job-1-p${process.pid}-npm.log`);
        const text = await readFile(
          join(spoolRoot, "background-jobs", `job-1-p${process.pid}-npm.log`),
          "utf8",
        );
        expect(text).toContain("spooled line");
      });

      const snapshotCalls = mockPi.appendEntry.mock.calls.filter(
        (call) => call[0] === "background-jobs",
      );
      expect(snapshotCalls.length).toBeGreaterThanOrEqual(2);
      const lastSnapshot = snapshotCalls[snapshotCalls.length - 1][1] as {
        jobs: unknown[];
      };
      expect(lastSnapshot.jobs[0]).toMatchObject({
        id: 1,
        kind: "background",
        status: "completed",
        spoolPath: expect.stringContaining(`job-1-p${process.pid}-npm.log`),
      });
    });

    it("spools a label with path separators to a file in the spool directory", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, {
        command: "npm test",
        label: "test src/foo and test/bar",
      });

      child.stdout.emit("data", Buffer.from("spooled line\n"));
      child.emit("exit", 0);

      const fileName = `job-1-p${process.pid}-test src-foo and test-bar.log`;
      await vi.waitFor(async () => {
        const text = await readFile(join(spoolRoot, "background-jobs", fileName), "utf8");
        expect(text).toContain("spooled line");
      });
      expect(errorSpy).not.toHaveBeenCalled();
      errorSpy.mockRestore();
    });

    it("tolerates a stale pi handle when persisting after session end", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      mockPi.appendEntry.mockImplementation(() => {
        throw new Error("This extension ctx is stale after session replacement or reload.");
      });
      const { child } = await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });

      expect(() => child.emit("exit", 0)).not.toThrow();
      expect(wakeTexts(mockPi)[0]).toContain("exit 0");
    });

    it("increments job ids across jobs", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const first = await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });
      const second = await startBackgroundJob(mockPi, mockCtx, { command: "vite build" });

      expect(first.result.details.jobId).toBe(1);
      expect(second.result.details.jobId).toBe(2);
    });
  });

  describe("monitor tool", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    function startMonitor(
      mockPi: MockPi,
      mockCtx: MockCommandContext,
      params: Record<string, unknown>,
    ) {
      const tool = getTool(mockPi, "monitor");
      return tool.execute("call-1", params, undefined, undefined, mockCtx);
    }

    beforeEach(() => {
      vi.useFakeTimers();
    });

    it("errors when command is missing", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);

      const result = await startMonitor(mockPi, mockCtx, { satisfy_on: "exit_zero" });
      expect(result.isError).toBe(true);
      expect(result.terminate).toBeUndefined();
      expect(contentText(result)).toContain("command is required");
    });

    it("errors when stdout_matches has no pattern", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);

      const result = await startMonitor(mockPi, mockCtx, {
        command: "git status",
        satisfy_on: "stdout_matches",
      });
      expect(result.isError).toBe(true);
      expect(result.terminate).toBeUndefined();
      expect(contentText(result)).toContain("pattern");
    });

    it("errors on an invalid pattern regexp", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);

      const result = await startMonitor(mockPi, mockCtx, {
        command: "git status",
        satisfy_on: "stdout_matches",
        pattern: "([bad",
      });
      expect(result.isError).toBe(true);
      expect(result.terminate).toBeUndefined();
      expect(contentText(result)).toContain("Invalid pattern");
    });

    it("polls through the exec seam and wakes when satisfied", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      runExecMock.mockResolvedValue({
        ok: true,
        stdout: "",
        stderr: "",
        code: 0,
        durationMs: 0,
      });

      const result = await startMonitor(mockPi, mockCtx, {
        command: "git merge --no-edit",
        satisfy_on: "exit_zero",
        interval_seconds: 2,
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(contentText(result)).toContain("Started monitor #1");
      expect(runExecMock).toHaveBeenCalledWith(
        // The raw command: the seam shells it itself.
        "git merge --no-edit",
        expect.objectContaining({
          // max(5, interval_seconds) seconds.
          timeoutMs: 5_000,
          cwd: mockCtx.cwd,
          signal: expect.any(AbortSignal),
        }),
      );

      const wakes = wakeTexts(mockPi);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain("#1");
      expect(wakes[0]).toContain("satisfied");
      expect(mockCtx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("satisfied"), "info");
      // Terminal monitors leave no timers behind.
      expect(vi.getTimerCount()).toBe(0);
    });

    it("keeps polling until stdout_matches the pattern", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      runExecMock
        .mockResolvedValueOnce({
          ok: false,
          stdout: "pending\n",
          stderr: "",
          code: 1,
          durationMs: 0,
        })
        .mockResolvedValueOnce({
          ok: true,
          stdout: "DONE\n",
          stderr: "",
          code: 0,
          durationMs: 0,
        });

      await startMonitor(mockPi, mockCtx, {
        command: "check",
        satisfy_on: "stdout_matches",
        pattern: "DONE",
        interval_seconds: 10,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(mockPi.sendMessage).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(10_000);
      const wakes = wakeTexts(mockPi);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain("satisfied");
      expect(runExecMock).toHaveBeenCalledTimes(2);
    });

    it("wakes with a timeout when the deadline passes unsatisfied", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      runExecMock.mockResolvedValue({
        ok: false,
        stdout: "pending",
        stderr: "",
        code: 1,
        durationMs: 0,
      });

      await startMonitor(mockPi, mockCtx, {
        command: "check",
        satisfy_on: "exit_zero",
        interval_seconds: 10,
        timeout_seconds: 25,
      });
      await vi.advanceTimersByTimeAsync(30_000);

      const wakes = wakeTexts(mockPi);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain("timed out");
      expect(mockCtx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("timed out"),
        "warning",
      );
    });

    it("aborts early after consecutive broken polls", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      runExecMock.mockResolvedValue({
        ok: false,
        stdout: "",
        stderr: "check: command not found",
        code: 127,
        durationMs: 0,
      });

      await startMonitor(mockPi, mockCtx, {
        command: "check",
        satisfy_on: "exit_zero",
        interval_seconds: 1,
        timeout_seconds: 600,
      });
      await vi.advanceTimersByTimeAsync(5_000);

      const wakes = wakeTexts(mockPi);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain("aborted");
      expect(wakes[0]).toContain("not-found marker");
    });

    it("keeps polling while the polled file does not exist yet", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const pendingPoll = {
        ok: false,
        stdout: "",
        stderr: "grep: /tmp/work/build.log: No such file or directory",
        // bash exits 127 for a missing script path too; the stderr marker is,
        // what keeps this a pending poll instead of a broken one.,
        code: 127,
        durationMs: 0,
      };
      runExecMock
        .mockResolvedValueOnce(pendingPoll)
        .mockResolvedValueOnce(pendingPoll)
        .mockResolvedValueOnce(pendingPoll)
        .mockResolvedValue({
          ok: true,
          stdout: "DONE\n",
          stderr: "",
          code: 0,
          durationMs: 0,
        });

      await startMonitor(mockPi, mockCtx, {
        command: "grep -q DONE /tmp/work/build.log",
        satisfy_on: "exit_zero",
        interval_seconds: 1,
        timeout_seconds: 600,
      });
      await vi.advanceTimersByTimeAsync(5_000);

      const wakes = wakeTexts(mockPi);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain("satisfied");
      expect(runExecMock).toHaveBeenCalledTimes(4);
    });

    it("times out instead of aborting when every poll fails on a missing path", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      runExecMock.mockResolvedValue({
        ok: false,
        stdout: "",
        stderr: "grep: /tmp/work/build.log: No such file or directory",
        code: 127,
        durationMs: 0,
      });

      await startMonitor(mockPi, mockCtx, {
        command: "grep -q DONE /tmp/work/build.log",
        satisfy_on: "exit_zero",
        interval_seconds: 1,
        timeout_seconds: 5,
      });
      await vi.advanceTimersByTimeAsync(10_000);

      const wakes = wakeTexts(mockPi);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain("timed out");
      expect(wakes[0]).not.toContain("aborted");
    });

    it("aborts on exit 127 polls that report a not-found marker", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      runExecMock.mockResolvedValue({
        ok: false,
        stdout: "",
        stderr: "sh: line 1: check: command not found",
        code: 127,
        durationMs: 0,
      });

      await startMonitor(mockPi, mockCtx, {
        command: "check",
        satisfy_on: "exit_zero",
        interval_seconds: 1,
        timeout_seconds: 600,
      });
      await vi.advanceTimersByTimeAsync(5_000);

      const wakes = wakeTexts(mockPi);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain("aborted");
      expect(wakes[0]).toContain("exited 127");
      expect(mockCtx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("exited 127"),
        "error",
      );
      // The abort path also leaves no timers behind.
      expect(vi.getTimerCount()).toBe(0);
    });

    it("keeps polling when stderr reports a not-found marker with a non-127 exit", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      runExecMock.mockResolvedValue({
        ok: false,
        stdout: "",
        stderr: "sh: build: command not found",
        code: 2,
        durationMs: 0,
      });

      await startMonitor(mockPi, mockCtx, {
        command: "make all",
        satisfy_on: "exit_zero",
        interval_seconds: 1,
        timeout_seconds: 5,
      });
      await vi.advanceTimersByTimeAsync(10_000);

      const wakes = wakeTexts(mockPi);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain("timed out");
      expect(wakes[0]).not.toContain("aborted");
    });

    it("resets the broken-poll counter after a pending poll", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const brokenPoll = {
        ok: false,
        stdout: "",
        stderr: "sh: line 1: check: command not found",
        code: 127,
        durationMs: 0,
      };
      const pendingPoll = {
        ok: false,
        stdout: "",
        stderr: "grep: /tmp/work/build.log: No such file or directory",
        code: 127,
        durationMs: 0,
      };
      runExecMock
        .mockResolvedValueOnce(brokenPoll)
        .mockResolvedValueOnce(brokenPoll)
        .mockResolvedValueOnce(pendingPoll)
        .mockResolvedValueOnce(brokenPoll)
        .mockResolvedValueOnce(brokenPoll)
        .mockResolvedValue(brokenPoll);

      await startMonitor(mockPi, mockCtx, {
        command: "check",
        satisfy_on: "exit_zero",
        interval_seconds: 1,
        timeout_seconds: 4,
      });
      await vi.advanceTimersByTimeAsync(5_000);

      const wakes = wakeTexts(mockPi);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain("timed out");
      expect(wakes[0]).not.toContain("aborted");
      // 5 polls fit inside the 4s deadline (t=0, 1, 2, 3, and 3.999s — each
      // next poll lands 1ms inside the remaining time). The 6th would tie
      // the deadline timer's expiry, and the deadline timer wins that race.
      // The counter reset still shows here: polls 4 and 5 never reach the
      // abort threshold, so the wake is a timeout, not an abort.
      expect(runExecMock).toHaveBeenCalledTimes(5);
    });

    it("wakes at the deadline instead of one interval late", async () => {
      // Card repro: timeout 1s with interval 4s used to wake at ~4s because
      // the deadline was checked only after the next full-interval poll.
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      runExecMock.mockResolvedValue({
        ok: true,
        stdout: "",
        stderr: "",
        code: 0,
        durationMs: 0,
      });

      await startMonitor(mockPi, mockCtx, {
        command: "true",
        satisfy_on: "stdout_matches",
        pattern: "never",
        interval_seconds: 4,
        timeout_seconds: 1,
      });
      await vi.advanceTimersByTimeAsync(0); // first poll completes

      await vi.advanceTimersByTimeAsync(1_000);

      const wakes = wakeTexts(mockPi);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain("timed out after 1s");
      // Poll 2 runs 1ms inside the deadline; no poll may run at or past it.
      expect(runExecMock).toHaveBeenCalledTimes(2);
      // The last completed poll's exit code survives onto the job.
      const jobsTool = getTool(mockPi, "jobs");
      const status = await jobsTool.execute(
        "status-1",
        { action: "status", jobId: 1 },
        undefined,
        undefined,
        mockCtx,
      );
      expect(status.structuredContent).toMatchObject({ jobs: [{ exitCode: 0 }] });
    });

    it("times out on the deadline while a poll is still in flight", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      let releasePoll: (result: ExecOutcome) => void = () => {};
      runExecMock.mockImplementation(
        () =>
          new Promise<ExecOutcome>((resolve) => {
            releasePoll = resolve;
          }),
      );

      await startMonitor(mockPi, mockCtx, {
        command: "slow-check",
        satisfy_on: "exit_zero",
        interval_seconds: 10,
        timeout_seconds: 1,
      });

      // The poll carries an abort signal wired to the job.
      const execOpts = runExecMock.mock.calls[0]?.[1];
      expect(execOpts?.signal).toBeInstanceOf(AbortSignal);

      // The first poll never resolved before the deadline passed.
      await vi.advanceTimersByTimeAsync(1_000);
      const wakes = wakeTexts(mockPi);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain("timed out after 1s");
      // The wake must not claim the condition failed: the poll was dropped,
      // not evaluated.
      expect(wakes[0]).toContain("a poll was still running at the deadline");
      // Going terminal aborts the in-flight poll.
      expect(execOpts?.signal?.aborted).toBe(true);

      // The late poll result must not produce a second wake, and its output
      // is kept in the job buffer.
      releasePoll({ ok: true, stdout: "DONE", stderr: "", code: 0, durationMs: 0 });
      await vi.advanceTimersByTimeAsync(0);
      expect(wakeTexts(mockPi)).toHaveLength(1);
      const jobsTool = getTool(mockPi, "jobs");
      const tail = await jobsTool.execute(
        "tail-1",
        { action: "tail", jobId: 1 },
        undefined,
        undefined,
        mockCtx,
      );
      expect(contentText(tail)).toContain("DONE");
    });

    it("clears the deadline timer when a monitor is cancelled", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      runExecMock.mockResolvedValue({
        ok: false,
        stdout: "",
        stderr: "",
        code: 1,
        durationMs: 0,
      });

      await startMonitor(mockPi, mockCtx, {
        command: "check",
        satisfy_on: "exit_zero",
        interval_seconds: 10,
        timeout_seconds: 600,
      });
      await vi.advanceTimersByTimeAsync(0);

      const jobsTool = getTool(mockPi, "jobs");
      await jobsTool.execute(
        "cancel-1",
        { action: "cancel", jobId: 1 },
        undefined,
        undefined,
        mockCtx,
      );

      // Cancel aborts the poll signal even when no poll is in flight.
      const execOpts = runExecMock.mock.calls[0]?.[1];
      expect(execOpts?.signal?.aborted).toBe(true);
      // The deadline timer must be gone before it would fire.
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(wakeTexts(mockPi)).toHaveLength(0);
    });

    it("clears monitor timers on session_start", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      runExecMock.mockResolvedValue({
        ok: false,
        stdout: "",
        stderr: "",
        code: 1,
        durationMs: 0,
      });

      await startMonitor(mockPi, mockCtx, {
        command: "check",
        satisfy_on: "exit_zero",
        interval_seconds: 10,
        timeout_seconds: 600,
      });
      await vi.advanceTimersByTimeAsync(0);

      const sessionStart = getEventHandler(mockPi, "session_start");
      await sessionStart({ type: "session_start", reason: "new" }, mockCtx);

      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(wakeTexts(mockPi)).toHaveLength(0);
    });

    it("errors when timeout_seconds exceeds the Node timer ceiling", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);

      // Node clamps setTimeout delays above 2147483647 ms to 1ms; a larger
      // timeout would fire immediately while claiming a huge timeout.
      const result = await startMonitor(mockPi, mockCtx, {
        command: "check",
        satisfy_on: "exit_zero",
        timeout_seconds: MAX_MONITOR_TIMEOUT_S + 1,
      });
      expect(result.isError).toBe(true);
      expect(result.terminate).toBeUndefined();
      expect(contentText(result)).toContain("timeout_seconds");
    });

    it("clears monitor timers on session_shutdown", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      runExecMock.mockResolvedValue({
        ok: false,
        stdout: "",
        stderr: "",
        code: 1,
        durationMs: 0,
      });

      await startMonitor(mockPi, mockCtx, {
        command: "check",
        satisfy_on: "exit_zero",
        interval_seconds: 10,
        timeout_seconds: 600,
      });
      await vi.advanceTimersByTimeAsync(0);

      const shutdown = getEventHandler(mockPi, "session_shutdown");
      await shutdown({ type: "session_shutdown", reason: "quit" }, mockCtx);
      await vi.advanceTimersByTimeAsync(0); // cancelJob runs voided

      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(wakeTexts(mockPi)).toHaveLength(0);
    });

    it("keeps polling a real /bin/sh while the polled file does not exist yet", async () => {
      // Real timers: the polls run a real /bin/sh, so the scheduling must be
      // real too and the test waits for the wake instead of counting ticks.
      vi.useRealTimers();
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const root = await mkdtemp(join(tmpdir(), "background-jobs-real-sh-"));
      const file = join(root, "build.log");
      // The real runner needs an existing working directory; the mock default
      // (/home/test) makes every poll fail with spawn ENOENT.
      mockCtx.cwd = root;
      const { spawn } =
        await vi.importActual<typeof import("node:child_process")>("node:child_process");
      // A minimal real runner behind the seam: this test is about real shell
      // scheduling, and node:child_process is faked for the job tests.
      runExecMock.mockImplementation(
        (command, options) =>
          new Promise<ExecOutcome>((resolve) => {
            const child = spawn(command, {
              cwd: options.cwd,
              shell: true,
              stdio: ["ignore", "pipe", "pipe"],
            });
            let stdout = "";
            let stderr = "";
            child.stdout?.on("data", (chunk) => (stdout += chunk.toString()));
            child.stderr?.on("data", (chunk) => (stderr += chunk.toString()));
            child.on("close", (code, signal) =>
              resolve({
                ok: code === 0,
                stdout,
                stderr,
                durationMs: 0,
                ...(code == null ? { error: `killed by ${signal}` } : { code }),
              }),
            );
          }),
      );

      try {
        await startMonitor(mockPi, mockCtx, {
          command: `grep -q DONE ${file}`,
          satisfy_on: "exit_zero",
          interval_seconds: 1,
          timeout_seconds: 600,
        });
        // The polled file appears after a few polls on a missing path.
        setTimeout(() => void writeFile(file, "step1 ok\nstep2 DONE\n"), 2_500);
        await vi.waitUntil(() => wakeTexts(mockPi).length === 1, { timeout: 15_000 });
      } finally {
        await rm(root, { recursive: true, force: true });
      }

      const wakes = wakeTexts(mockPi);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain("satisfied");
    });
  });

  describe("jobs tool", () => {
    it.each(["list", "status", "tail", "cancel", "invalid"])(
      "returns structured data for %s",
      async (action) => {
        const mockPi = createMockPi();
        const ctx = createMockCommandContext();
        await backgroundJobsExtension(mockPi);
        const tool = getTool(mockPi, "jobs");
        const result = await tool.execute("data", { action, jobId: 99 }, undefined, undefined, ctx);
        if (!tool.outputSchema) throw new Error("jobs tool has no outputSchema");
        expect(Check(tool.outputSchema, result.structuredContent)).toBe(true);
        const error =
          action === "list" ? undefined : action === "invalid" ? "unknown_action" : "unknown_job";
        expect(result.structuredContent).toEqual({ jobs: [], ...(error ? { error } : {}) });
        expect(result.isError).toBe(error ? true : undefined);
        expect(result.terminate).toBeUndefined();
        expect(result.content).toEqual([
          {
            type: "text",
            text:
              action === "list"
                ? "No background jobs or monitors registered."
                : action === "invalid"
                  ? 'Unknown action "invalid". Use list, status, tail, or cancel.'
                  : "No job #99.",
          },
        ]);
      },
    );

    it.each(["list", "status", "tail", "cancel"])(
      "returns safe job metadata for %s",
      async (action) => {
        const mockPi = createMockPi();
        const ctx = createMockCommandContext();
        await backgroundJobsExtension(mockPi);
        const { child } = await startBackgroundJob(mockPi, ctx, {
          command: "npm test",
          label: "tests",
        });
        child.stdout.emit("data", Buffer.from("line one\nline two\n"));
        child.emit("exit", 0);
        const tool = getTool(mockPi, "jobs");
        const result = await tool.execute("data", { action, jobId: 1 }, undefined, undefined, ctx);
        if (!tool.outputSchema) throw new Error("jobs tool has no outputSchema");
        expect(Check(tool.outputSchema, result.structuredContent)).toBe(true);
        expect(result.structuredContent).toMatchObject({
          jobs: [
            {
              id: 1,
              kind: "background",
              label: "tests",
              command: "npm test",
              status: "completed",
              exitCode: 0,
            },
          ],
        });
        const data = result.structuredContent as {
          jobs: Array<Record<string, unknown>>;
          output?: string;
        };
        expect(data.jobs[0]).not.toHaveProperty("child");
        expect(data.jobs[0]).not.toHaveProperty("timer");
        expect(data.output).toBe(action === "tail" ? contentText(result) : undefined);
        expect(result.isError).toBeUndefined();
        expect(result.terminate).toBeUndefined();
      },
    );

    it("lists an empty registry", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const tool = getTool(mockPi, "jobs");

      const result = await tool.execute(
        "call-1",
        { action: "list" },
        undefined,
        undefined,
        mockCtx,
      );
      expect(contentText(result)).toContain("No background jobs");
    });

    it("errors on an unknown action", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const tool = getTool(mockPi, "jobs");

      const result = await tool.execute(
        "call-1",
        { action: "nope" },
        undefined,
        undefined,
        mockCtx,
      );
      expect(result.isError).toBe(true);
      expect(result.terminate).toBeUndefined();
      expect(contentText(result)).toContain("Unknown action");
    });

    it("lists jobs with status markers", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });
      child.emit("exit", 0);

      const tool = getTool(mockPi, "jobs");
      const result = await tool.execute(
        "call-1",
        { action: "list" },
        undefined,
        undefined,
        mockCtx,
      );
      expect(contentText(result)).toContain("#1");
      expect(contentText(result)).toContain("completed");
    });

    it("errors on status for an unknown job id", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const tool = getTool(mockPi, "jobs");

      const result = await tool.execute(
        "call-1",
        { action: "status", jobId: 99 },
        undefined,
        undefined,
        mockCtx,
      );
      expect(result.isError).toBe(true);
      expect(result.terminate).toBeUndefined();
      expect(contentText(result)).toContain("No job #99");
    });

    it("tails captured output for a job", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });
      child.stdout.emit("data", Buffer.from("line one\nline two\n"));
      child.emit("exit", 0);

      const tool = getTool(mockPi, "jobs");
      const result = await tool.execute(
        "call-1",
        { action: "tail", jobId: 1 },
        undefined,
        undefined,
        mockCtx,
      );
      expect(contentText(result)).toContain("line one");
      expect(contentText(result)).toContain("line two");
    });

    it("says no output was captured when the buffer is empty", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      await startBackgroundJob(mockPi, mockCtx, { command: "sleep 60" });

      const tool = getTool(mockPi, "jobs");
      const result = await tool.execute(
        "call-1",
        { action: "tail", jobId: 1 },
        undefined,
        undefined,
        mockCtx,
      );
      expect(result.isError).toBeUndefined();
      expect(contentText(result)).toContain("No output captured");
    });

    it("caps tail output at a hard character limit", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });
      child.stdout.emit("data", Buffer.from(`${"x".repeat(8_000)}TAILMARKER\n`));
      child.emit("exit", 0);

      const tool = getTool(mockPi, "jobs");
      const result = await tool.execute(
        "call-1",
        { action: "tail", jobId: 1 },
        undefined,
        undefined,
        mockCtx,
      );
      expect(contentText(result).length).toBeLessThan(7_000);
      expect(contentText(result)).toContain("TAILMARKER");
    });

    it("reports cancelling a terminal job as a no-op message", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });
      child.emit("exit", 0);

      const tool = getTool(mockPi, "jobs");
      const result = await tool.execute(
        "call-1",
        { action: "cancel", jobId: 1 },
        undefined,
        undefined,
        mockCtx,
      );
      expect(result.isError).toBeUndefined();
      expect(contentText(result)).toContain("already completed");
    });

    it("does not offer a view action — the panel is user-only", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const tool = getTool(mockPi, "jobs");

      const result = await tool.execute(
        "call-1",
        { action: "view" },
        undefined,
        undefined,
        mockCtx,
      );
      expect(result.isError).toBe(true);
      expect(result.terminate).toBeUndefined();
      expect(contentText(result)).toContain("Unknown action");
      expect(mockCtx.ui.custom).not.toHaveBeenCalled();
    });
  });

  describe("/jobs command", () => {
    async function openPanel(mockPi: MockPi, mockCtx: MockCommandContext) {
      const call = mockPi.registerCommand.mock.calls.find((c) => c[0] === "jobs");
      const handler = call?.[1].handler as (args: string, ctx: unknown) => Promise<void>;
      await handler("", mockCtx);
      expect(mockCtx.ui.custom).toHaveBeenCalledTimes(1);
      return mockCtx.ui.custom.mock.calls[0][0] as unknown as (
        tui: unknown,
        theme: unknown,
        keybindings: unknown,
        done: (result?: unknown) => void,
      ) => { render(width: number): string[]; handleInput(data: string): void; focused: boolean };
    }

    it("registers /jobs with a description", async () => {
      const mockPi = createMockPi();
      await backgroundJobsExtension(mockPi);
      expect(mockPi.registerCommand).toHaveBeenCalledWith(
        "jobs",
        expect.objectContaining({
          description: expect.stringContaining("panel"),
          handler: expect.any(Function),
        }),
      );
    });

    it("does nothing without UI", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      mockCtx.hasUI = false;
      await backgroundJobsExtension(mockPi);
      const call = mockPi.registerCommand.mock.calls.find((c) => c[0] === "jobs");
      await call?.[1].handler("", mockCtx);
      expect(mockCtx.ui.custom).not.toHaveBeenCalled();
    });

    it("opens a panel listing jobs that closes on q", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });
      child.emit("exit", 0);

      const factory = await openPanel(mockPi, mockCtx);
      const done = vi.fn();
      const component = factory(null, mockCtx.ui.theme, null, done);
      const lines = component.render(80);
      expect(lines.join("\n")).toContain("#1");
      expect(lines.join("\n")).toContain("completed");
      component.handleInput("q");
      expect(done).toHaveBeenCalled();
    });

    it("shows a key-hints bar like other modals", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });

      const factory = await openPanel(mockPi, mockCtx);
      const component = factory(null, mockCtx.ui.theme, null, vi.fn());
      const text = component.render(100).join("\n");
      expect(text).toContain("navigate");
      expect(text).toContain("page");
      expect(text).toContain("close");
    });

    it("closes the panel on protocol-encoded escape via the keybinding manager", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });
      child.emit("exit", 0);

      const factory = await openPanel(mockPi, mockCtx);
      const done = vi.fn();
      // Mimic pi's KeybindingsManager as a real class-method object: `matches`
      // reads internal state through `this`, so an unbound extraction throws
      // (as does the real manager — reading its keysById map). Esc resolves in
      // every byte variant, including kitty-protocol CSI sequences.
      const keybindings = {
        bindings: {
          "\u001b": ["tui.select.cancel"],
          "\u001b[27u": ["tui.select.cancel"],
        } as Record<string, string[]>,
        matches(data: string, keybinding: string) {
          return (this.bindings[data] ?? []).includes(keybinding);
        },
      };
      const component = factory(null, mockCtx.ui.theme, keybindings, done);

      component.handleInput("\u001b[27u");

      expect(done).toHaveBeenCalled();
    });

    it("limits the paged output body to the overlay height budget on short terminals", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });
      child.stdout.emit(
        "data",
        Buffer.from(Array.from({ length: 100 }, (_, i) => `line ${i}\n`).join("")),
      );
      child.emit("exit", 0);

      const factory = await openPanel(mockPi, mockCtx);
      // 20-row terminal -> overlay maxHeight is 80% -> 16 rows total, so the
      // frame body budget is 12 (after top/bottom border and padding rows).
      const component = factory(
        fakeTui({ terminal: { rows: 20 } }),
        mockCtx.ui.theme,
        null,
        vi.fn(),
      );
      component.handleInput("\r"); // page into the output view

      const lines = component.render(80);
      expect(lines.length).toBeLessThanOrEqual(16);
      expect(lines[0]).toContain("\u256d"); // top border
      expect(lines[lines.length - 1]).toContain("\u2570"); // bottom border never clipped
      const text = lines.join("\n");
      // Only the tail of the 100-line buffer is shown; the rest collapses to
      // an indicator ("↑ N more lines") above it. tailLines caps the buffer at
      // 60 lines (61 elements with its prefix and the trailing newline), the
      // window renders tail[1..7], and the indicator displaces tail[0], so 54
      // elements stay hidden.
      expect(text).toContain("line 99");
      expect(text).toContain("↑ 54 more lines");
      // The body must fit the budget exactly, so the frame keeps the key hints
      // row and does not append its own "↓ N more lines" below the tail (the
      // view already shows the tail — nothing more below).
      expect(text).toContain("esc: back · q: close");
      expect(text).not.toContain("↓");
    });

    it("keeps the key hints visible when paged output is one row past the exact-fit threshold", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });
      // 8 emitted lines split into 9 elements (the trailing newline adds one)
      // on a 20-row terminal (body budget 12). The exact-fit threshold is
      // output + 4 fixed rows, so 9 + 4 > 12 must route to the paging window.
      // The old threshold (9 + 3 = 12) took this input into the exact-fit
      // branch, built a 13-row body, and the frame trimmed the hints and
      // appended a misleading "↓ 2 more lines".
      child.stdout.emit(
        "data",
        Buffer.from(Array.from({ length: 8 }, (_, i) => `line ${i}\n`).join("")),
      );
      child.emit("exit", 0);

      const factory = await openPanel(mockPi, mockCtx);
      const component = factory(
        fakeTui({ terminal: { rows: 20 } }),
        mockCtx.ui.theme,
        null,
        vi.fn(),
      );
      component.handleInput("\r"); // page into the output view

      const lines = component.render(80);
      const text = lines.join("\n");
      expect(lines.length).toBeLessThanOrEqual(16);
      expect(text).toContain("esc: back · q: close");
      expect(text).toContain("line 7"); // tail end is visible
      // The indicator replaces the first window line, hiding one more element
      // than the window length alone suggests ("line 0" and the trailing
      // newline element are both off-screen).
      expect(text).toContain("↑ 2 more lines");
      expect(text).not.toContain("↓");
    });

    it("degrades the paged body on terminals with 11 rows or fewer so the hints stay visible", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });
      child.stdout.emit(
        "data",
        Buffer.from(Array.from({ length: 100 }, (_, i) => `line ${i}\n`).join("")),
      );
      child.emit("exit", 0);

      const factory = await openPanel(mockPi, mockCtx);
      // 10-row terminal: the body budget is 4 (max(5, floor(8)) minus the 4
      // frame rows) — smaller than the paged body's fixed rows. The body must
      // drop rows from the top instead of letting the frame trim the hints.
      const component = factory(
        fakeTui({ terminal: { rows: 10 } }),
        mockCtx.ui.theme,
        null,
        vi.fn(),
      );
      component.handleInput("\r"); // page into the output view

      const lines = component.render(80);
      expect(lines.length).toBeLessThanOrEqual(8); // 4 body rows + 4 frame rows
      const text = lines.join("\n");
      expect(text).toContain("esc: back · q: close");
      expect(text).toContain("more line"); // the indicator survives degradation
      expect(text).not.toContain("#1"); // header dropped first
      expect(text).not.toContain("line 99"); // output rows go before the hints
      expect(text).not.toContain("↓");
    });

    it("fits paged output without truncation when the terminal is tall enough", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });
      child.stdout.emit("data", Buffer.from("only one line of output\n"));
      child.emit("exit", 0);

      const factory = await openPanel(mockPi, mockCtx);
      const component = factory(
        fakeTui({ terminal: { rows: 60 } }),
        mockCtx.ui.theme,
        null,
        vi.fn(),
      );
      component.handleInput("\r");

      const text = component.render(80).join("\n");
      expect(text).toContain("only one line of output");
      expect(text).not.toContain("more line");
    });

    it("truncates the job list to the height budget on very short terminals", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      for (let i = 0; i < 20; i++) {
        await startBackgroundJob(mockPi, mockCtx, { command: `job-${i}` });
      }

      const factory = await openPanel(mockPi, mockCtx);
      const component = factory(
        fakeTui({ terminal: { rows: 10 } }),
        mockCtx.ui.theme,
        null,
        vi.fn(),
      );

      // Initially the window shows the head of the list.
      let text = component.render(80).join("\n");
      expect(text).toContain("#1");
      expect(text).not.toContain("#20");

      // Navigate all the way down; the window must scroll so #20 is visible.
      for (let i = 0; i < 25; i++) component.handleInput("j");
      text = component.render(80).join("\n");
      expect(text).toContain("#20");
      expect(text).not.toContain('"job-0"'); // #1 scrolled off the top
    });

    it("exposes a focusable contract and requests re-render after input", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });
      child.emit("exit", 0);

      const factory = await openPanel(mockPi, mockCtx);
      const done = vi.fn();
      const requestRender = vi.fn();
      const tui = { requestRender };
      const component = factory(tui, mockCtx.ui.theme, null, done);

      expect("focused" in component).toBe(true);

      component.focused = true;
      component.handleInput("j");

      expect(requestRender).toHaveBeenCalled();
    });

    it("escape exits the paging view first, then closes from the list; q always closes", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });
      child.emit("exit", 0);

      const factory = await openPanel(mockPi, mockCtx);
      const done = vi.fn();
      const requestRender = vi.fn();
      const component = factory({ requestRender }, mockCtx.ui.theme, null, done);

      // Enter pages into the output view.
      component.handleInput("\r");
      expect(requestRender).toHaveBeenCalled();

      // Esc from the paging view returns to the list, not out of the panel.
      done.mockClear();
      component.handleInput("\u001b");
      expect(done).not.toHaveBeenCalled();

      // Esc from the list closes the panel.
      component.handleInput("\u001b");
      expect(done).toHaveBeenCalled();

      // q closes even from the paging view.
      done.mockClear();
      component.handleInput("\r");
      component.handleInput("q");
      expect(done).toHaveBeenCalled();
    });
  });

  describe("cancellation", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("marks a job cancelled when SIGTERM reaps the child", async () => {
      const killSpy = vi.spyOn(process, "kill").mockReturnValue(true);
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });

      const tool = getTool(mockPi, "jobs");
      const pending = tool.execute(
        "call-1",
        { action: "cancel", jobId: 1 },
        undefined,
        undefined,
        mockCtx,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(killSpy).toHaveBeenCalledWith(-4242, "SIGTERM");

      child.emit("exit", null, "SIGTERM");
      await vi.advanceTimersByTimeAsync(100);
      const result = await pending;

      expect(contentText(result)).toContain("cancelled");
      expect(result.details).toMatchObject({ jobId: 1, status: "cancelled" });
    });

    it("escalates to SIGKILL when SIGTERM is ignored", async () => {
      const killSpy = vi.spyOn(process, "kill").mockReturnValue(true);
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });

      const tool = getTool(mockPi, "jobs");
      const pending = tool.execute(
        "call-1",
        { action: "cancel", jobId: 1 },
        undefined,
        undefined,
        mockCtx,
      );
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(killSpy).toHaveBeenCalledWith(-4242, "SIGKILL");

      child.emit("exit", null, "SIGKILL");
      await vi.advanceTimersByTimeAsync(100);
      const result = await pending;
      expect(contentText(result)).toContain("cancelled");
    });

    it("records kill_failed when the group survives SIGKILL", async () => {
      vi.spyOn(process, "kill").mockReturnValue(true);
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });

      const tool = getTool(mockPi, "jobs");
      const pending = tool.execute(
        "call-1",
        { action: "cancel", jobId: 1 },
        undefined,
        undefined,
        mockCtx,
      );
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(8_000);

      const result = await pending;
      expect(contentText(result)).toContain("kill_failed");
      expect(result.details).toMatchObject({ status: "kill_failed" });
    });

    it("cancels a monitor immediately when it has no child", async () => {
      vi.useFakeTimers();
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      runExecMock.mockResolvedValue({
        ok: false,
        stdout: "pending",
        stderr: "",
        code: 1,
        durationMs: 0,
      });
      const monitorTool = getTool(mockPi, "monitor");
      await monitorTool.execute(
        "call-1",
        { command: "check", satisfy_on: "exit_zero", interval_seconds: 10 },
        undefined,
        undefined,
        mockCtx,
      );
      await vi.advanceTimersByTimeAsync(0);

      const jobsTool = getTool(mockPi, "jobs");
      const result = await jobsTool.execute(
        "call-2",
        { action: "cancel", jobId: 1 },
        undefined,
        undefined,
        mockCtx,
      );
      expect(contentText(result)).toContain("cancelled");
    });
  });

  describe("lifecycle", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("cancels running jobs and suppresses wakes after session_shutdown", async () => {
      const killSpy = vi.spyOn(process, "kill").mockReturnValue(true);
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });

      const shutdown = getEventHandler(mockPi, "session_shutdown");
      await shutdown({ type: "session_shutdown" }, mockCtx);
      await vi.advanceTimersByTimeAsync(0);

      expect(killSpy).toHaveBeenCalledWith(-4242, "SIGTERM");
      child.emit("exit", null, "SIGTERM");
      await vi.advanceTimersByTimeAsync(100);

      expect(mockPi.sendMessage).not.toHaveBeenCalled();
    });

    it("resets the registry on session_start", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });
      child.emit("exit", 0);

      const sessionStart = getEventHandler(mockPi, "session_start");
      await sessionStart({ type: "session_start", reason: "new" }, mockCtx);

      const tool = getTool(mockPi, "jobs");
      const result = await tool.execute(
        "call-1",
        { action: "list" },
        undefined,
        undefined,
        mockCtx,
      );
      expect(contentText(result)).toContain("No background jobs");
    });
  });

  describe("single-turn modes", () => {
    it.each(["print", "json"] as const)(
      "deactivates background and monitor on session_start in %s mode",
      async (mode) => {
        const mockPi = createMockPi();
        mockPi.getActiveTools = vi.fn(() => ["bash", "background", "monitor", "jobs"]);
        const mockCtx = createMockCommandContext();
        mockCtx.mode = mode;
        mockCtx.hasUI = false;
        await backgroundJobsExtension(mockPi);

        const sessionStart = getEventHandler(mockPi, "session_start");
        await sessionStart({ type: "session_start", reason: "new" }, mockCtx);

        expect(mockPi.setActiveTools).toHaveBeenCalledWith(["bash", "jobs"]);
      },
    );

    it.each(["tui", "rpc"] as const)("keeps the tools active in %s mode", async (mode) => {
      const mockPi = createMockPi();
      mockPi.getActiveTools = vi.fn(() => ["bash", "background", "monitor", "jobs"]);
      const mockCtx = createMockCommandContext();
      mockCtx.mode = mode;
      await backgroundJobsExtension(mockPi);

      const sessionStart = getEventHandler(mockPi, "session_start");
      await sessionStart({ type: "session_start", reason: "new" }, mockCtx);

      expect(mockPi.setActiveTools).not.toHaveBeenCalled();
    });

    it.each([
      ["background", { command: "cargo build" }],
      ["monitor", { command: "true", satisfy_on: "exit_zero" }],
    ] as const)("refuses to start %s in print mode", async (name, params) => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      mockCtx.mode = "print";
      mockCtx.hasUI = false;
      await backgroundJobsExtension(mockPi);

      const tool = getTool(mockPi, name);
      const result = await tool.execute("call-1", params, undefined, undefined, mockCtx);

      expect(result.details).toEqual({ error: "single_turn_mode" });
      expect(result.isError).toBe(true);
      expect(result.terminate).toBeUndefined();
      expect(contentText(result)).toContain("bash");
      expect(spawnMock).not.toHaveBeenCalled();
      expect(runExecMock).not.toHaveBeenCalled();
    });
  });

  describe("status-line fallback", () => {
    it("publishes the status fallback while jobs are active", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });

      expect(mockCtx.ui.setStatus).toHaveBeenCalledWith(
        "background-jobs",
        expect.stringContaining("Jobs: 1 job: #1 npm"),
      );
    });

    it("clears the status fallback when the last active job exits", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      const { child } = await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });
      mockCtx.ui.setStatus.mockClear();

      child.emit("exit", 0);

      expect(mockCtx.ui.setStatus).toHaveBeenLastCalledWith("background-jobs", undefined);
    });

    it("clears the status fallback on session_start", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      await backgroundJobsExtension(mockPi);
      await startBackgroundJob(mockPi, mockCtx, { command: "npm test" });
      mockCtx.ui.setStatus.mockClear();

      const sessionStart = getEventHandler(mockPi, "session_start");
      await sessionStart({ type: "session_start", reason: "new" }, mockCtx);

      expect(mockCtx.ui.setStatus).toHaveBeenLastCalledWith("background-jobs", undefined);
    });

    it("does not publish the status fallback without UI", async () => {
      const mockPi = createMockPi();
      const mockCtx = createMockCommandContext();
      mockCtx.hasUI = false;
      await backgroundJobsExtension(mockPi);

      const sessionStart = getEventHandler(mockPi, "session_start");
      await sessionStart({ type: "session_start", reason: "new" }, mockCtx);

      expect(mockCtx.ui.setStatus).not.toHaveBeenCalled();
    });
  });
});

// --- Spool retention --------------------------------------------------------

describe("spool retention", () => {
  let dir: string;

  beforeEach(async () => {
    __resetWidgetStrip();
    dir = await mkdtemp(join(tmpdir(), "background-jobs-prune-"));
  });

  async function writeSpool(name: string, content: string, ageMs = 0): Promise<string> {
    const path = join(dir, name);
    await writeFile(path, content, "utf8");
    if (ageMs > 0) {
      const when = new Date(Date.now() - ageMs);
      await utimes(path, when, when);
    }
    return path;
  }

  it("deletes logs past the age limit and keeps fresh ones", async () => {
    const old = await writeSpool("job-1-old.log", "old", SPOOL_MAX_AGE_MS + 60_000);
    const fresh = await writeSpool("job-2-fresh.log", "fresh");

    expect(await pruneSpoolDir(dir)).toBe(1);
    await expect(readFile(old, "utf8")).rejects.toThrow();
    expect(await readFile(fresh, "utf8")).toBe("fresh");
  });

  it("never deletes a live job's log", async () => {
    const live = await writeSpool("job-1-live.log", "live", SPOOL_MAX_AGE_MS + 60_000);

    expect(await pruneSpoolDir(dir, { keep: new Set([live]) })).toBe(0);
    expect(await readFile(live, "utf8")).toBe("live");
  });

  it("never deletes a pid-stamped log whose owning process is alive", async () => {
    // Another session's active job: its registry is invisible here, but the
    // pid stamp in the name proves the owner is live.
    const other = await writeSpool(
      `job-7-p${process.pid}-silent.log`,
      "other session",
      SPOOL_MAX_AGE_MS + 60_000,
    );

    expect(await pruneSpoolDir(dir)).toBe(0);
    expect(await readFile(other, "utf8")).toBe("other session");
  });

  it("deletes a pid-stamped log whose owning process is dead", async () => {
    const dead = await writeSpool("job-8-p999999999-dead.log", "dead", SPOOL_MAX_AGE_MS + 60_000);

    expect(await pruneSpoolDir(dir)).toBe(1);
    await expect(readFile(dead, "utf8")).rejects.toThrow();
  });

  it("caps the directory at maxFiles, dropping the oldest first", async () => {
    const base = Date.now() - 60_000;
    for (let i = 1; i <= 5; i += 1) {
      const path = join(dir, `job-${i}-task.log`);
      await writeFile(path, String(i), "utf8");
      const when = new Date(base + i * 1_000);
      await utimes(path, when, when);
    }

    expect(await pruneSpoolDir(dir, { maxFiles: 2 })).toBe(3);

    const remaining = (await readdir(dir)).sort();
    expect(remaining).toEqual(["job-4-task.log", "job-5-task.log"]);
  });

  it("leaves files that are not job logs alone", async () => {
    await writeSpool("notes.txt", "keep me", SPOOL_MAX_AGE_MS + 60_000);
    await writeSpool("job-1-old.log", "delete me", SPOOL_MAX_AGE_MS + 60_000);

    expect(await pruneSpoolDir(dir)).toBe(1);
    expect(await readdir(dir)).toEqual(["notes.txt"]);
  });

  it("returns zero when the spool directory does not exist yet", async () => {
    expect(await pruneSpoolDir(join(dir, "missing"))).toBe(0);
  });

  it("applies the default file cap", async () => {
    await Promise.all(
      Array.from({ length: SPOOL_MAX_FILES + 1 }, (_, i) =>
        writeFile(join(dir, `job-${i + 1}-task.log`), String(i), "utf8"),
      ),
    );

    expect(await pruneSpoolDir(dir)).toBe(1);
    expect((await readdir(dir)).length).toBe(SPOOL_MAX_FILES);
  });
});

describe("slugify", () => {
  it("lowercases the label so case variants cannot collide on folding volumes", async () => {
    const { slugify } = await import("../../extensions/background-jobs/src/format.ts");
    expect(slugify("BUILD app")).toBe("build");
    expect(slugify("Npm test")).toBe("npm");
    expect(slugify("./Tools/x")).toBe(".toolsx");
  });
});

describe("appendBuffer", () => {
  it("trims the head back to the first newline so the buffer starts at a line boundary", async () => {
    const { appendBuffer, MAX_BUFFER_CHARS } = await import(
      "../../extensions/background-jobs/src/format.ts"
    );
    const job = {
      id: 1,
      kind: "background",
      label: "test",
      command: "test",
      status: "running",
      startedAt: Date.now(),
      buffer: "",
    } as Job;

    // The cap cut lands inside this line; the first newline after the cut
    // starts a real line.
    appendBuffer(job, "unterminated-head");
    appendBuffer(job, "x".repeat(MAX_BUFFER_CHARS) + "\nNEWLINE-MARK\n");

    expect(job.buffer.length).toBeLessThanOrEqual(MAX_BUFFER_CHARS);
    expect(job.buffer.startsWith("NEWLINE-MARK")).toBe(true);
  });
});
