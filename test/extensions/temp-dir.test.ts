import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import tempDirExtension from "../../extensions/temp-dir/temp-dir.ts";
import { createMockContext } from "../mocks/context-mocks.ts";
import { createMockPi } from "../mocks/pi-mocks.ts";
import { getEventHandler } from "../mocks/test-helpers.ts";

const OLD_TMPDIR = "/old/tmp";

describe("temp-dir", () => {
  let root: string;

  beforeEach(() => {
    vi.resetAllMocks();
    // Resolve the root first: on macOS the temp folder is behind a symlink.
    root = realpathSync(mkdtempSync(join(tmpdir(), "pi-temp-dir-")));
    mkdirSync(join(root, "agent"));
    vi.mocked(getAgentDir).mockReturnValue(join(root, "agent"));
    vi.stubEnv("TMPDIR", OLD_TMPDIR);
    vi.stubEnv("HOME", join(root, "home"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  function writeConfig(text: string): void {
    writeFileSync(join(root, "agent", "temp-dir.json"), text);
  }

  async function load() {
    const pi = createMockPi();
    const ctx = createMockContext();
    await tempDirExtension(pi);
    const start = () =>
      getEventHandler(pi, "session_start")({ type: "session_start", reason: "startup" }, ctx);
    return { pi, ctx, start };
  }

  async function expectRefused(reason: string): Promise<void> {
    const { ctx, start } = await load();
    expect(process.env.TMPDIR).toBe(OLD_TMPDIR);
    expect(ctx.ui.notify).not.toHaveBeenCalled();
    await start();
    await start();
    expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining(reason), "error");
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("TMPDIR is unchanged"),
      "error",
    );
  }

  describe("without a config file", () => {
    it("changes nothing and registers no handler", async () => {
      const { pi } = await load();
      expect(process.env.TMPDIR).toBe(OLD_TMPDIR);
      expect(pi.on).not.toHaveBeenCalled();
      expect(readdirSync(root)).toEqual(["agent"]);
    });
  });

  describe("with a usable folder", () => {
    it("creates a missing folder with mode 0700 and sets TMPDIR during load", async () => {
      const folder = join(root, "cache", "agent-tmp");
      writeConfig(JSON.stringify({ path: folder }));
      const { pi } = await load();
      expect(process.env.TMPDIR).toBe(folder);
      expect(statSync(folder).mode & 0o777).toBe(0o700);
      expect(pi.on).not.toHaveBeenCalled();
    });

    it("expands a leading ~ to the home directory", async () => {
      writeConfig('{ "path": "~/.cache/agent-tmp" }');
      await load();
      const folder = join(root, "home", ".cache", "agent-tmp");
      expect(process.env.TMPDIR).toBe(folder);
      expect(existsSync(folder)).toBe(true);
    });

    it("keeps the mode and the files of an existing folder", async () => {
      const folder = join(root, "existing");
      mkdirSync(folder);
      chmodSync(folder, 0o750);
      writeFileSync(join(folder, "old.log"), "keep");
      writeConfig(JSON.stringify({ path: folder }));
      await load();
      expect(process.env.TMPDIR).toBe(folder);
      expect(statSync(folder).mode & 0o777).toBe(0o750);
      expect(readdirSync(folder)).toEqual(["old.log"]);
    });

    it("passes the folder to os.tmpdir() and to child processes", async () => {
      const folder = join(root, "shared");
      writeConfig(JSON.stringify({ path: folder }));
      await load();
      expect(tmpdir()).toBe(folder);
      const child = execFileSync(process.execPath, ["-p", "require('node:os').tmpdir()"], {
        encoding: "utf8",
      });
      expect(child.trim()).toBe(folder);
    });
  });

  describe("with a bad config", () => {
    it.each([
      ["malformed JSON", "{ path:", "temp-dir.json"],
      ["a JSON value that is not an object", "null", '"path" must be a string'],
      ["a missing path", "{}", '"path" must be a string'],
      ["a path that is not a string", '{ "path": 7 }', '"path" must be a string'],
      ["an empty path", '{ "path": "" }', "must be absolute"],
      ["a relative path", '{ "path": "agent-tmp" }', "must be absolute"],
      ["the home directory of another user", '{ "path": "~other/tmp" }', "must be absolute"],
    ])("keeps TMPDIR and reports %s once", async (_name, config, reason) => {
      writeConfig(config);
      await expectRefused(reason);
    });

    it("reports a config file that it cannot read", async () => {
      mkdirSync(join(root, "agent", "temp-dir.json"));
      await expectRefused("EISDIR");
    });

    it("reports a config symlink that points to nothing", async () => {
      symlinkSync(join(root, "missing.json"), join(root, "agent", "temp-dir.json"));
      await expectRefused("symlink to a missing file");
    });

    it("does not notify when the session has no UI", async () => {
      writeConfig("{}");
      const { ctx, start } = await load();
      ctx.hasUI = false;
      await start();
      expect(ctx.ui.notify).not.toHaveBeenCalled();
      expect(process.env.TMPDIR).toBe(OLD_TMPDIR);
    });
  });

  describe("with an unusable folder", () => {
    it("refuses a file", async () => {
      const file = join(root, "file");
      writeFileSync(file, "");
      writeConfig(JSON.stringify({ path: file }));
      await expectRefused("is not a real directory");
    });

    it.each(["", "/"])("refuses a symlink to a directory with suffix '%s'", async (suffix) => {
      const link = join(root, "link");
      mkdirSync(join(root, "target"));
      symlinkSync(join(root, "target"), link);
      writeConfig(JSON.stringify({ path: `${link}${suffix}` }));
      await expectRefused("is not a real directory");
    });

    it("refuses a symlink that points to nothing", async () => {
      const link = join(root, "link");
      symlinkSync(join(root, "missing"), link);
      writeConfig(JSON.stringify({ path: link }));
      await expectRefused(link);
      expect(existsSync(join(root, "missing"))).toBe(false);
    });

    it("refuses a folder that another user owns", async () => {
      const folder = join(root, "foreign");
      mkdirSync(folder);
      writeConfig(JSON.stringify({ path: folder }));
      vi.spyOn(process, "getuid").mockReturnValue(statSync(folder).uid + 1);
      await expectRefused("belongs to another user");
    });

    it.each(["0777", "1777", "0770", "0702"])(
      "refuses a folder that other users can write to, mode %s",
      async (octal) => {
        const mode = Number.parseInt(octal, 8);
        const folder = join(root, "shared");
        mkdirSync(folder);
        chmodSync(folder, mode);
        writeConfig(JSON.stringify({ path: folder }));
        await expectRefused(`chmod go-w "${folder}"`);
        expect(statSync(folder).mode & 0o7777).toBe(mode);
      },
    );

    it("reports a folder that it cannot create", async () => {
      writeFileSync(join(root, "file"), "");
      writeConfig(JSON.stringify({ path: join(root, "file", "child") }));
      await expectRefused("ENOTDIR");
    });

    // Root can write to every folder, so the mode does not stop it.
    it.skipIf(process.getuid?.() === 0)("refuses a folder that it cannot write to", async () => {
      const folder = join(root, "read-only");
      mkdirSync(folder, { mode: 0o500 });
      writeConfig(JSON.stringify({ path: folder }));
      await expectRefused("EACCES");
    });
  });
});
