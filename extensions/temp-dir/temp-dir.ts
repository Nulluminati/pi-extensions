/**
 * Temp Dir Extension
 *
 * Points TMPDIR at the folder in `<agentDir>/temp-dir.json`, so that Pi, the
 * other extensions, and every child process put their temporary files there.
 * Without a config file, the extension does nothing.
 *
 * The extension never deletes files. Clean-up belongs to the system.
 */

// --- Imports ---

import { constants } from "node:fs";
import { access, lstat, mkdir, readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isNodeError } from "../../lib/errors.ts";
import { agentConfigPath, expandHome } from "../../lib/paths.ts";

// --- Helpers ---

/** Read the configured folder. Returns undefined when there is no config file. */
async function readConfiguredPath(configPath: string): Promise<string | undefined> {
  let text: string;
  try {
    text = await readFile(configPath, "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
  const config: unknown = JSON.parse(text);
  const path = config && typeof config === "object" && "path" in config ? config.path : undefined;
  if (typeof path !== "string") throw new Error('"path" must be a string');
  const expanded = expandHome(path);
  if (!isAbsolute(expanded)) throw new Error(`"path" must be absolute or start with ~/: "${path}"`);
  // resolve() also removes a trailing slash, which would make lstat() follow a symlink.
  return resolve(expanded);
}

/** Create the folder when it is missing. Throws when it is not safe to use. */
async function prepareFolder(path: string): Promise<void> {
  try {
    await mkdir(path, { recursive: true, mode: 0o700 });
  } catch (error) {
    // The checks below give a clearer reason for a path that already exists.
    if (!isNodeError(error) || error.code !== "EEXIST") throw error;
  }
  const stats = await lstat(path);
  if (!stats.isDirectory()) throw new Error(`${path} is not a real directory`);
  // Windows has no user IDs.
  const uid = process.getuid?.();
  if (uid !== undefined && stats.uid !== uid) throw new Error(`${path} belongs to another user`);
  await access(path, constants.W_OK | constants.X_OK);
}

// --- Extension ---

export default async function tempDirExtension(pi: ExtensionAPI): Promise<void> {
  const configPath = agentConfigPath("temp-dir");
  let failure: string | undefined;
  try {
    const path = await readConfiguredPath(configPath);
    if (path === undefined) return;
    await prepareFolder(path);
    // Set this during load, not in session_start, so that it applies before
    // the session and its tools start.
    process.env.TMPDIR = path;
    return;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    failure = `temp-dir: TMPDIR is unchanged. Cannot use ${configPath}: ${reason}`;
  }

  // The UI does not exist during load, so the error waits for the session.
  pi.on("session_start", (_event, ctx) => {
    if (!failure || !ctx.hasUI) return;
    ctx.ui.notify(failure, "error");
    failure = undefined;
  });
}
