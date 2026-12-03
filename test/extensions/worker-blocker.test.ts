import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import workerBlockerExtension from "../../extensions/worker-blocker/worker-blocker.ts";
import {
  BLOCKER_MARKER_TYPE,
  BLOCKER_REASON_MAX_CHARS,
  parseBlockerMarker,
  sanitizeBlockerReason,
  WORKER_STREAM_ENV_VAR,
} from "../../lib/worker-blocker.ts";
import { createMockContext, type MockContext } from "../mocks/context-mocks.ts";
import { createMockPi, type MockPi } from "../mocks/pi-mocks.ts";
import { contentText } from "../mocks/test-helpers.ts";

// --- Suite ---

/** An unpaired high or low surrogate: half of a code point, invalid UTF-16. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe("worker-blocker-extension", () => {
  let root: string;
  let spoolPath: string;
  let mockPi: MockPi;
  let mockCtx: MockContext;
  const oldEnv: Record<string, string | undefined> = {};

  const setEnv = (key: string, value: string | undefined) => {
    if (!(key in oldEnv)) oldEnv[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };

  const getTool = () => {
    const call = mockPi.registerTool.mock.calls.find((c) => c[0].name === "report_blocker");
    if (!call) throw new Error("report_blocker not registered");
    return call[0];
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "worker-blocker-"));
    spoolPath = join(root, "streams", "w-1.jsonl");
    mockPi = createMockPi() as MockPi;
    mockCtx = createMockContext();
    setEnv("PI_WORKER", "1");
    setEnv(WORKER_STREAM_ENV_VAR, spoolPath);
  });

  afterEach(async () => {
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });

  it("registers report_blocker in a worker session with the spool env", async () => {
    await workerBlockerExtension(mockPi);

    const tool = getTool();
    expect(tool.parameters.required).toEqual(["reason"]);
  });

  it("registers nothing outside a worker session", async () => {
    setEnv("PI_WORKER", undefined);

    await workerBlockerExtension(mockPi);

    expect(mockPi.registerTool).not.toHaveBeenCalled();
  });

  it("registers nothing when the spool path env is missing", async () => {
    setEnv(WORKER_STREAM_ENV_VAR, undefined);

    await workerBlockerExtension(mockPi);

    expect(mockPi.registerTool).not.toHaveBeenCalled();
  });

  it("appends a sanitized single-line workers_blocker marker to the spool", async () => {
    await workerBlockerExtension(mockPi);

    const result = await getTool().execute(
      "call-1",
      { reason: "no node_modules\nand no parent checkout\tin this VM\u0007" },
      undefined,
      undefined,
      mockCtx,
    );

    const lines = (await readFile(spoolPath, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(1);
    const marker = JSON.parse(lines[0]) as { type: string; at: number; reason: string };
    expect(marker.type).toBe(BLOCKER_MARKER_TYPE);
    expect(typeof marker.at).toBe("number");
    expect(marker.reason).toBe("no node_modules and no parent checkout in this VM");
    expect(result.details).toMatchObject({ reported: true, truncated: false });
    // The reason stays out of the tool result: the parent pulls it.
    expect(contentText(result)).not.toContain("node_modules");
  });

  it("truncates oversized reasons to the cap and says so", async () => {
    await workerBlockerExtension(mockPi);

    const result = await getTool().execute(
      "call-1",
      { reason: "x".repeat(BLOCKER_REASON_MAX_CHARS + 50) },
      undefined,
      undefined,
      mockCtx,
    );

    const marker = JSON.parse((await readFile(spoolPath, "utf8")).trim()) as { reason: string };
    expect(marker.reason).toHaveLength(BLOCKER_REASON_MAX_CHARS);
    expect(result.details).toMatchObject({ reported: true, truncated: true });
  });

  it("refuses to report an empty reason and writes no marker", async () => {
    await workerBlockerExtension(mockPi);

    const result = await getTool().execute(
      "call-1",
      { reason: "  \n\t " },
      undefined,
      undefined,
      mockCtx,
    );

    expect(contentText(result)).toMatch(/no blocker reported/i);
    await expect(readFile(spoolPath, "utf8")).rejects.toThrow();
  });

  it("throws a descriptive error when the spool is unwritable", async () => {
    // A directory at the spool path: mkdir succeeds, appendFile fails (EISDIR).
    const blockedPath = join(root, "blocked.jsonl");
    await mkdir(blockedPath, { recursive: true });
    setEnv(WORKER_STREAM_ENV_VAR, blockedPath);
    await workerBlockerExtension(mockPi);

    await expect(
      getTool().execute("call-1", { reason: "stuck" }, undefined, undefined, mockCtx),
    ).rejects.toThrow(/report_blocker could not reach the parent channel/);
  });
  it("surfaces a spool directory it cannot create instead of swallowing the mkdir error", async () => {
    // The streams directory is missing under a read-only parent: mkdir fails
    // with EACCES while appendFile would fail with ENOENT. Only ENOENT may be
    // ignored, so the reported code must be EACCES.
    const parent = join(root, "readonly");
    await mkdir(parent, { recursive: true });
    await chmod(parent, 0o555);
    setEnv(WORKER_STREAM_ENV_VAR, join(parent, "streams", "w-1.jsonl"));
    await workerBlockerExtension(mockPi);
    try {
      await expect(
        getTool().execute("call-1", { reason: "stuck" }, undefined, undefined, mockCtx),
      ).rejects.toThrow(/EACCES/);
    } finally {
      await chmod(parent, 0o755);
    }
  });
});

describe("parseBlockerMarker", () => {
  it("parses a valid marker with its reason and timestamp", () => {
    expect(parseBlockerMarker('{"type":"workers_blocker","at":5,"reason":"blocked"}')).toEqual({
      reason: "blocked",
      at: 5,
    });
  });

  it("returns undefined for a JSON null line instead of throwing", () => {
    // A spool carries whatever any process wrote; a line of JSON null parses
    // "successfully" but has no fields, and the parser promises undefined
    // for anything that is not a marker.
    expect(parseBlockerMarker("null")).toBeUndefined();
  });

  it("returns undefined for non-object JSON lines", () => {
    for (const line of ['"a string"', "42", "true", "[]"]) {
      expect(parseBlockerMarker(line)).toBeUndefined();
    }
  });

  it("returns undefined for non-marker objects and reasons that sanitize to empty", () => {
    expect(parseBlockerMarker('{"type":"message_end"}')).toBeUndefined();
    expect(parseBlockerMarker('{"type":"workers_blocker","reason":"   "}')).toBeUndefined();
  });
});

describe("sanitizeBlockerReason", () => {
  it("strips control characters and collapses whitespace to one line", () => {
    const { reason } = sanitizeBlockerReason("  a\r\nb\u0000c\u001fd\u007fe\u009f f\u2028g\t h ");

    expect(reason).toBe("a b c d e f g h");
  });

  it("caps the reason at the maximum length and flags truncation", () => {
    const ok = sanitizeBlockerReason("x".repeat(BLOCKER_REASON_MAX_CHARS));
    expect(ok).toEqual({ reason: "x".repeat(BLOCKER_REASON_MAX_CHARS), truncated: false });

    const long = sanitizeBlockerReason("x".repeat(BLOCKER_REASON_MAX_CHARS + 1));
    expect(long.reason).toHaveLength(BLOCKER_REASON_MAX_CHARS);
    expect(long.truncated).toBe(true);
  });

  it("caps on a whole character instead of half a surrogate pair", () => {
    // The cap lands between the two code units of the emoji, which would
    // store and render an unpaired surrogate.
    const { reason, truncated } = sanitizeBlockerReason(`${"a".repeat(499)}😀${"b".repeat(10)}`);

    expect(truncated).toBe(true);
    expect(reason).not.toMatch(LONE_SURROGATE);
    expect(reason).toBe(`${"a".repeat(499)}😀`);
  });

  it("keeps a joined emoji sequence whole at the cap", () => {
    const family = "👨‍👩‍👧‍👦";

    const { reason } = sanitizeBlockerReason(`${"a".repeat(499)}${family}${"b".repeat(10)}`);

    expect(reason).toBe(`${"a".repeat(499)}${family}`);
  });

  it("does not keep the space its cap lands on", () => {
    const { reason, truncated } = sanitizeBlockerReason(`${"b".repeat(499)} ${"c".repeat(10)}`);

    expect(truncated).toBe(true);
    expect(reason).toBe("b".repeat(499));
    expect(reason.endsWith(" ")).toBe(false);
  });

  it("does not report truncation when every character fits the cap", () => {
    // 500 emoji are 1000 code units but exactly 500 characters: nothing is
    // cut, so the caller must not tell the worker its reason was shortened.
    const emoji = "😀".repeat(BLOCKER_REASON_MAX_CHARS);

    expect(sanitizeBlockerReason(emoji)).toEqual({ reason: emoji, truncated: false });
  });

  it("caps a reason far longer than the cap", () => {
    const huge = "😀".repeat(20_000);

    const { reason, truncated } = sanitizeBlockerReason(huge);

    expect(truncated).toBe(true);
    expect(reason).toBe("😀".repeat(BLOCKER_REASON_MAX_CHARS));
  });

  it("returns an empty reason for non-string input", () => {
    expect(sanitizeBlockerReason(undefined)).toEqual({ reason: "", truncated: false });
    expect(sanitizeBlockerReason(42)).toEqual({ reason: "", truncated: false });
  });
});
