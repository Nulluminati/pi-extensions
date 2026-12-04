import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { runGitBytes, splitNulPaths } from "../../../../lib/git.ts";

const INCLUDE_FILE = ".worktreeinclude";
const SECRET_NAMES = [
  /^\.env(?:[.\w-]*)?$/, // .env, .env.local, .envrc, .envrc.local
  /\.pem$/,
  /\.key$/,
  /^id_rsa(?:\..*)?$/,
  /^id_ed25519(?:\..*)?$/,
  /credentials/i,
  /^\.ssh$/,
];

export interface CarryResult {
  carried: string[];
  skipped: Array<{ path: string; reason: string }>;
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Git prints path names as raw bytes. A name that is not valid UTF-8 (latin-1,
 * cp1252, shift-jis) cannot survive a text decode, so names travel through this
 * module as latin-1 strings: one character per byte. Every `fs` call gets a
 * Buffer, which passes the bytes through unchanged, and UTF-8 decoding happens
 * only where a name is shown to the user. Keep path math (`resolve`, `relative`,
 * `join`) on the latin-1 form so it stays byte-exact too.
 */
function bytePath(path: string): Buffer {
  return Buffer.from(path, "latin1");
}

/** The same path as text for results and messages, its bytes read as UTF-8. */
function displayPath(path: string): string {
  return bytePath(path).toString("utf8");
}

function isValidRelativePath(path: string): boolean {
  const name = path.replace(/^\//, "");
  return (
    name !== "" &&
    !isAbsolute(name) &&
    !name.includes("\0") &&
    !name.split(/[\\/]/).some((segment) => segment === ".." || segment === ".")
  );
}

/** Validate the include file; Git owns pattern matching and negation semantics. */
export async function readIncludePatterns(sourceRoot: string): Promise<string[]> {
  let text: string;
  try {
    text = await readFile(join(sourceRoot, INCLUDE_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const patterns = text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line !== "" && !line.startsWith("#"));
  for (const pattern of patterns) {
    const path = pattern.startsWith("!") ? pattern.slice(1) : pattern;
    if (!isValidRelativePath(path)) {
      throw new Error(`invalid include path in ${INCLUDE_FILE}: ${pattern}`);
    }
  }
  return patterns;
}

function isSecretPath(path: string): boolean {
  return path
    .split(/[\\/]/)
    .some((component) => SECRET_NAMES.some((pattern) => pattern.test(component)));
}

/** Check each existing destination component before writing into a fresh worktree. */
async function ensureDestination(root: string, relativePath: string): Promise<string> {
  const destination = resolve(root, relativePath);
  if (!isInside(root, destination))
    throw new Error(`destination escapes worktree: ${displayPath(relativePath)}`);
  const components = relative(root, destination).split(sep);
  let current = root;
  for (const component of components.slice(0, -1)) {
    current = join(current, component);
    const entry = await lstat(bytePath(current)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (entry && (!entry.isDirectory() || entry.isSymbolicLink())) {
      throw new Error(`destination escapes worktree: ${displayPath(relativePath)}`);
    }
    if (!entry) await mkdir(bytePath(current));
    const real = (await realpath(bytePath(current), "buffer")).toString("latin1");
    if (!isInside(root, real)) {
      throw new Error(`destination escapes worktree: ${displayPath(relativePath)}`);
    }
  }
  return destination;
}

/** Carry only paths matched by Git's ignore syntax, never hardlinking parent files. */
export async function carryIncludedPaths(
  sourceRoot: string,
  worktree: string,
): Promise<CarryResult> {
  const patterns = await readIncludePatterns(sourceRoot);
  const carried: string[] = [];
  const skipped: CarryResult["skipped"] = [];
  if (patterns.length === 0) return { carried, skipped };

  const root = (await realpath(Buffer.from(sourceRoot), "buffer")).toString("latin1");
  const target = (await realpath(Buffer.from(worktree), "buffer")).toString("latin1");
  // The path list is read as bytes: a name that is not valid UTF-8 has no
  // string form, and a decoded list would lose it as U+FFFD.
  const output = await runGitBytes(sourceRoot, [
    "ls-files",
    "--others",
    "--ignored",
    `--exclude-from=${join(sourceRoot, INCLUDE_FILE)}`,
    "-z",
  ]);
  const names = splitNulPaths(output)
    .map((path) => path.toString("latin1"))
    .sort();
  for (const name of names) {
    if (!isValidRelativePath(name) || !isInside(root, resolve(root, name))) {
      throw new Error(`invalid include path in ${INCLUDE_FILE}: ${displayPath(name)}`);
    }
    if (isSecretPath(name)) {
      skipped.push({ path: displayPath(name), reason: "secret-shaped" });
      continue;
    }
    const source = resolve(root, name);
    let realSource: string;
    try {
      realSource = (await realpath(bytePath(source), "buffer")).toString("latin1");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      skipped.push({ path: displayPath(name), reason: "not found" });
      continue;
    }
    if (!isInside(root, realSource)) {
      skipped.push({ path: displayPath(name), reason: "symlink escapes project root" });
      continue;
    }
    const sourceStat = await lstat(bytePath(realSource));
    if (!sourceStat.isFile()) {
      skipped.push({ path: displayPath(name), reason: "not a file" });
      continue;
    }
    const destination = await ensureDestination(target, name);
    // COPYFILE_EXCL also refuses a tracked file or symlink already present
    // in the new worktree. The parent and worker never share an inode.
    await copyFile(bytePath(realSource), bytePath(destination), constants.COPYFILE_EXCL);
    carried.push(displayPath(name));
  }
  return { carried, skipped };
}
