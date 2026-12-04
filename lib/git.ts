/** Shared git helpers: child-process environment hygiene, exec, and local
 * exclude management. Tools that spawn child git processes must strip
 * inherited index/worktree variables — under lint-staged-style hooks,
 * GIT_INDEX_FILE points at a temporary index in the host repo and silently
 * corrupts git calls made from tests and tools. */

import { execFile } from "node:child_process";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { promisify } from "node:util";

// --- Constants ---

const INHERITED_GIT_KEYS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
];

// --- Environment ---

export function cleanGitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...env };
  for (const key of INHERITED_GIT_KEYS) delete copy[key];
  return copy;
}

// --- Exec ---

export const gitExecFile = promisify(execFile);

/** A missing git binary (ENOENT — e.g. a GUI-launched process whose PATH lacks
 *  Homebrew's prefix) becomes GIT_BINARY_MISSING so callers can report "git not
 *  found" instead of misreading it as repo absence. Every other failure
 *  rethrows unchanged. */
function tagMissingGit(error: unknown): unknown {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") {
    const missing: NodeJS.ErrnoException = new Error("git not found on PATH");
    missing.code = "GIT_BINARY_MISSING";
    return missing;
  }
  return error;
}

/** Options shared by both stdout reads: clean git environment and a bounded
 *  buffer. */
function gitExecOptions(cwd: string, timeoutMs: number) {
  return { cwd, env: cleanGitEnv(), maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs };
}

/** Run a git command with a clean git environment and a bounded buffer. */
export async function runGit(cwd: string, args: string[], timeoutMs = 60_000): Promise<string> {
  try {
    const { stdout } = await gitExecFile("git", args, gitExecOptions(cwd, timeoutMs));
    return stdout;
  } catch (error) {
    throw tagMissingGit(error);
  }
}

/** Run a git command and return stdout as raw bytes. A diff carries file content
 *  in each file's own encoding, so decoding it as UTF-8 replaces every invalid
 *  byte with U+FFFD and a stored patch no longer matches the tree it came from.
 *  Callers that persist or replay diff output must use this read. */
export async function runGitBytes(
  cwd: string,
  args: string[],
  timeoutMs = 60_000,
): Promise<Buffer> {
  try {
    const { stdout } = await gitExecFile("git", args, {
      ...gitExecOptions(cwd, timeoutMs),
      encoding: "buffer",
    });
    return stdout;
  } catch (error) {
    throw tagMissingGit(error);
  }
}

/** Run a git command with raw bytes on stdin and return stdout as raw bytes.
 *  Some inputs cannot travel through argv: Node passes arguments as strings,
 *  so a path name that is not valid UTF-8 has no string form. Commands such as
 *  `git add --pathspec-from-file=-` take that list as bytes on stdin instead. */
export async function runGitInput(
  cwd: string,
  args: string[],
  input: Buffer,
  timeoutMs = 60_000,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      args,
      { ...gitExecOptions(cwd, timeoutMs), encoding: "buffer" },
      (error, stdout) => {
        if (error) reject(tagMissingGit(error));
        else resolve(stdout);
      },
    );
    // Git can exit before it reads stdin (an unsupported option, a missing
    // repository). The callback reports that same failure; the broken pipe is
    // only its second signal, not news.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

/** Split NUL-delimited git path output into raw byte paths. The bytes stay in a
 *  Buffer for the same reason a diff does: a name that is not valid UTF-8 has
 *  no string form, and a decode would replace its bytes with U+FFFD. */
export function splitNulPaths(output: Buffer): Buffer[] {
  // Latin-1 maps one byte to one character, so the split is byte-exact and the
  // map back to a Buffer restores the original bytes.
  return output
    .toString("latin1")
    .split("\0")
    .filter((path) => path !== "")
    .map((path) => Buffer.from(path, "latin1"));
}

// --- Path display ---

/**
 * The same path as display text: the bytes behind its latin-1 form, read as
 * UTF-8. A name git reported as raw bytes travels as a latin-1 string; a
 * valid UTF-8 name decodes back exactly, and an invalid byte shows as
 * U+FFFD. Use only where a name is shown to a user — never compare or
 * replay a display form.
 */
export function displayPath(path: string): string {
  return Buffer.from(path, "latin1").toString("utf8");
}

// --- Local excludes ---

/**
 * Append `pattern` to the repository's local exclude file (`.git/info/exclude`)
 * so project-local state never dirties `git status`, without touching the
 * tracked `.gitignore`. Idempotent, and a no-op outside a repository. The
 * exclude path is resolved through git so linked worktrees — where `.git` is a
 * file, not a directory — work correctly. Returns true when it appended.
 */
export async function excludeFromGit(cwd: string, pattern: string): Promise<boolean> {
  let reported: string;
  try {
    reported = (await runGit(cwd, ["rev-parse", "--git-path", "info/exclude"])).trim();
  } catch {
    // Not a repository (or git is unavailable): there is nothing to exclude
    // from, and callers treat this as best-effort hygiene.
    return false;
  }
  const exclude = isAbsolute(reported) ? reported : resolve(cwd, reported);

  let current = "";
  try {
    current = await readFile(exclude, "utf8");
  } catch (error) {
    // The file may not exist yet; appendFile creates it. Its parent may be
    // missing too: a template-less git (Alpine guests) creates no .git/info
    // on init, so create the directory rather than assuming it.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (current.split("\n").includes(pattern)) return false;

  await mkdir(dirname(exclude), { recursive: true });
  await appendFile(exclude, `${pattern}\n`, "utf8");
  return true;
}
