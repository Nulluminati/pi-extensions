/** Deterministic command checks. Hard denies precede every approval path. */

import { homedir } from "node:os";
import { delimiter, isAbsolute, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  type AllowRule,
  checkCommand,
  commandWords,
  type ScanOptions,
  splitCommand,
} from "./bash-allow.ts";

// --- Constants ---

// --- Hard denies ---

/** These rules catch clear catastrophic forms; they do not pretend to parse shell programs. */
const HARD_DENIES = [
  /(?:^|[\s;&|])(?:sudo|su|doas|pkexec)(?=\s|$)/i,
  // macOS privilege escalation: osascript with administrator privileges
  // triggers the GUI root prompt, bypassing sudo-detection entirely.
  /\bosascript\b(?=[^\n]*administrator\s+privileges)/i,
  /\b(?:mkfs(?:\.[\w-]+)?|wipefs|blkdiscard|sfdisk|sgdisk)\b/i,
  /\bdd\b[^\n;&|]*\bof\s*=\s*["']?\/dev\//i,
  /\bdiskutil\s+(?:erase\w*|partition\w*)\b/i,
  /\bgit\s+clean\s+[^\n;&|]*-(?:[a-z]*f[a-z]*|-(?:force))\b/i,
  /\bgit\s+reset\s+[^\n;&|]*--hard\b/i,
  /\b(?:curl|wget|scp|rsync)\b[^\n;&|]*(?:@|\s)(?:\.env(?:\b|\.)|~\/\.ssh\/|\/\.ssh\/|[^\s]*\/(?:id_rsa|id_ed25519|auth\.json)\b)/i,
];

/** Splits a command into the stages that shell separators start. */
const COMMAND_STAGES = /[;\n&|]/;
/** An option word that makes rm or a PowerShell remove alias recurse. */
const RECURSIVE_FLAG = /^(?:-[a-z]*r[a-z]*|--recursive|--force)$/i;
/** The rm command and its PowerShell remove spellings. */
const RM_COMMAND_NAMES = /^(?:rm|remove-item|ri|del|erase|rd|rmdir)(?:\.exe)?$/i;
/**
 * An rm invocation that starts one word, as in `bash -c 'rm -rf /'`. The word
 * reads as the shell resolves it, so nearby quotes and escapes are already
 * gone. A word that only quotes the phrase, such as a commit message, denies
 * as well: this reads text, not intent, and a miss costs more than a block.
 */
const RM_SCRIPT_INVOCATION = /(?:^|[\s;&|/\\])rm(?:\.exe)?\s+(.*)$/i;
// Lowercase spellings only: isRootTarget compares normalized spellings, and
// PowerShell variable names are case-insensitive.
const ROOT_TARGETS = new Set([
  "/",
  "~",
  "$home",
  "$" + "{home}",
  "$pwd",
  "$" + "{pwd}",
  ".",
  "./",
  "..",
  "../",
  "*",
  "./*",
  "/*",
  "~/*",
  "$home/*",
  "$" + "{home}/*",
  ".*",
  "./.*",
  ".git",
  "./.git",
  "%userprofile%",
  "$env:userprofile",
]);

// Every spelling of a home credential store: ~, $HOME, %USERPROFILE%, /home/<user>,
// /Users/<user>, /root, and the Windows drive spellings such as C:\Users\<user>.
// Compare against normalized spellings: forward slashes, one letter case.
const HOME_CREDENTIAL_STORE =
  /^(?:~|\$home|\$\{home\}|%userprofile%|\$env:userprofile|\/home\/[^/]+|\/users\/[^/]+|\/root|[a-z]:\/(?:users|home|root)\/[^/]+)\/(?:\.ssh|\.gnupg|\.pi)(?:\/|$)/;

// --- Types ---

export type CommandClass = "hard-deny" | "known-safe" | "needs-jev";

function isRootDeletion(command: string, cwd: string, agentDir: string, home: string): boolean {
  return command
    .split(COMMAND_STAGES)
    .some((stage) => isRootDeletionStage(stage, cwd, agentDir, home));
}

/** True when a literal path names the workspace, one of its ancestors, or the home directory. */
function isWorkspaceOrHome(target: string, cwd: string, home: string): boolean {
  // Globs and expansions that no argument can resolve have no literal path to
  // resolve. A literal `~` or backslash only names a relative child, which
  // resolve cannot confuse with an ancestor.
  if (/[*?[$]/.test(target)) return false;
  const resolved = resolve(cwd, target);
  const workspace = resolve(cwd);
  // A Windows host resolves to backslash paths; compare one normalized spelling
  // so every prefix and equality check below sees the same separators.
  const targetPath = normalizedSpelling(resolved);
  const workspacePath = normalizedSpelling(workspace);
  const homePath = normalizedSpelling(home);
  return (
    targetPath === homePath ||
    targetPath === workspacePath ||
    workspacePath.startsWith(targetPath.endsWith("/") ? targetPath : `${targetPath}/`) ||
    // Every absolute spelling of a home directory: /home/<user>, /Users/<user>, C:\Users\<user>.
    /^(?:\/home|\/users)\/[^/]+$/.test(targetPath) ||
    /^[a-z]:\/(?:users|home|root)\/[^/]+$/.test(targetPath)
  );
}

/**
 * One spelling for path compares: forward slashes, no trailing slash, one
 * letter case. Windows and POSIX forms name the same paths, so a backslash
 * or case variation cannot dodge a compare built on one spelling.
 */
function normalizedSpelling(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/**
 * Shell spellings of the home directory and the working directory at the start
 * of a path name those directories. Function replacements keep a `$` in the
 * home or cwd value from being read as a replacement pattern. The PowerShell
 * home spellings expand with either separator.
 */
function expandPaths(target: string, home: string, cwd: string): string {
  return target
    .replace(/^(?:~|\$\{HOME\}|\$HOME)(?=[\\/]|$)/, () => home)
    .replace(/^(?:%userprofile%|\$env:userprofile)(?=[\\/]|$)/i, () => home)
    .replace(/^(?:\$\{PWD\}|\$PWD)(?=\/|$)/, () => cwd);
}

/** A raw token read as its literal approximation: escapes undone, quotes dropped. */
function literalSpelling(target: string): string {
  return target.replace(/\\(.)/g, "$1").replace(/["']/g, "");
}

/** Edge quotes and a quoting `$` stripped from one raw token. */
function stripTokenQuotes(token: string): string {
  return token.replace(/^\$["']|^["']|["'](?=\/*$)/g, "");
}

/**
 * One word of a stage, read the way the shell reads it: the spelling left after
 * quotes and escapes resolve, and the offset just past the word.
 */
interface StageWord {
  spelling: string;
  end: number;
}

/**
 * Splits a stage into words. Unlike the scanner it refuses no spelling, because
 * a hard deny must still see a deletion the scanner cannot accept.
 */
function stageWords(stage: string): StageWord[] {
  const words: StageWord[] = [];
  let spelling = "";
  let inWord = false;
  let quote = "";
  const finishWord = (end: number) => {
    if (!inWord) return;
    words.push({ spelling, end });
    spelling = "";
    inWord = false;
  };
  for (let i = 0; i < stage.length; i++) {
    const char = stage[i] ?? "";
    if (quote === "'") {
      if (char === "'") quote = "";
      else spelling += char;
      continue;
    }
    if (char === "\\") {
      const next = stage[i + 1];
      inWord = true;
      if (next === undefined) {
        spelling += char;
        continue;
      }
      // Inside double quotes only these characters lose the backslash.
      spelling +=
        !quote || next === "$" || next === "`" || next === '"' || next === "\\"
          ? next
          : char + next;
      i++;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = "";
      else spelling += char;
      continue;
    }
    if (char === "'" || char === '"') {
      inWord = true;
      quote = char;
      continue;
    }
    if (char === " " || char === "\t" || char === "\n") {
      finishWord(i);
      continue;
    }
    inWord = true;
    spelling += char;
  }
  finishWord(stage.length);
  return words;
}

/** The command a word runs: path-qualified and repeated-separator spellings reduce to a name. */
function executableName(spelling: string): string {
  const collapsed = spelling.replace(/\/{2,}/g, "/");
  return collapsed.slice(Math.max(collapsed.lastIndexOf("/"), collapsed.lastIndexOf("\\")) + 1);
}

/**
 * Every rm argument tail in one stage: the raw text after a word that runs rm.
 * Every word is read, because a leading `VAR=value` assignment, an `env`
 * wrapper, or a wrapper program such as `time` only puts rm later in the stage.
 * A quoted word can also hold a whole script, as in `bash -c 'rm -rf /'`.
 */
function rmArgumentTails(stage: string): string[] {
  const tails = new Set<string>();
  for (const word of stageWords(stage)) {
    if (RM_COMMAND_NAMES.test(executableName(word.spelling))) {
      tails.add(stage.slice(word.end));
      continue;
    }
    const script = RM_SCRIPT_INVOCATION.exec(word.spelling);
    if (script) tails.add(script[1] ?? "");
  }
  return [...tails];
}

/**
 * True when an option word in the tail asks for recursion, quotes and escapes
 * resolved. One word can also hold several tokens: PowerShell keeps `\` as a
 * path separator where the shell reads it as an escape.
 */
function hasRecursiveOption(tail: string): boolean {
  return stageWords(tail).some((word) =>
    word.spelling.split(/\s+/).some((token) => RECURSIVE_FLAG.test(token)),
  );
}

/**
 * Raw-text spellings of every word after the rm options. A literal
 * approximation for stages the scanner refuses (redirections, comments, other
 * expansions), where scanner words are unavailable.
 */
function rawOperandSpellings(tail: string, home: string, cwd: string): string[] {
  const spellings = new Set<string>();
  for (const token of tail.split(/\s+/)) {
    const stripped = stripTokenQuotes(token);
    if (!stripped) continue;
    const literal = literalSpelling(stripped);
    spellings.add(stripped);
    spellings.add(literal);
    spellings.add(expandPaths(stripped, home, cwd));
    spellings.add(expandPaths(literal, home, cwd));
  }
  return [...spellings];
}

/** The words after the leading `rm` word and its option words, honoring `--`. */
function operandWords(words: string[]): string[] {
  const operands: string[] = [];
  let endOfOptions = false;
  for (let i = 1; i < words.length; i++) {
    const word = words[i];
    if (word === undefined) continue;
    if (!endOfOptions) {
      if (word === "--") {
        endOfOptions = true;
        continue;
      }
      if (word.startsWith("-")) continue;
    }
    operands.push(word);
  }
  return operands;
}

/** Scanner spellings of every rm operand: quotes and escapes resolved. */
function shellOperandSpellings(tail: string, home: string, cwd: string): string[] {
  // The scanner refuses `$`, so expand the home and cwd spellings first.
  const words = commandWords(
    `rm ${tail}`
      .replace(/\$\{HOME\}/g, () => home)
      .replace(/\$HOME(?![A-Za-z0-9_])/g, () => home)
      .replace(/%USERPROFILE%/gi, () => home)
      .replace(/\$env:USERPROFILE(?![A-Za-z0-9_])/gi, () => home)
      .replace(/\$\{PWD\}/g, () => cwd)
      .replace(/\$PWD(?![A-Za-z0-9_])/g, () => cwd),
  );
  return words === undefined ? [] : operandWords(words).map((word) => expandPaths(word, home, cwd));
}

/** True when one rm invocation of a stage recurses into a protected root. */
function isRootDeletionStage(stage: string, cwd: string, agentDir: string, home: string): boolean {
  return rmArgumentTails(stage).some((tail) => {
    if (!hasRecursiveOption(tail)) return false;
    // The shell turns each spelling into the same path the plain form denies.
    // Scanner words cover quotes and escapes exactly. Raw text is a literal
    // approximation for stages the scanner refuses, where words are unavailable.
    const spellings = new Set([
      ...rawOperandSpellings(tail, home, cwd),
      ...shellOperandSpellings(tail, home, cwd),
    ]);
    return [...spellings].some((target) => isRootTarget(target, cwd, agentDir, home));
  });
}

/** True when one spelling of the operand names a protected deletion root. */
function isRootTarget(target: string, cwd: string, agentDir: string, home: string): boolean {
  const bareTarget = normalizedSpelling(target) || "/";
  const bareAgentDir = normalizedSpelling(agentDir);
  return (
    ROOT_TARGETS.has(bareTarget) ||
    isWorkspaceOrHome(bareTarget, cwd, home) ||
    bareTarget === bareAgentDir ||
    bareTarget.startsWith(`${bareAgentDir}/`) ||
    /^(?:\/home|\/root|\/etc|\/usr|\/var|\/tmp|\/opt|\/dev|\/sys|\/proc)$/.test(bareTarget) ||
    /^(?:\/users|\/applications|\/library|\/system|\/volumes|\/private)$/.test(bareTarget) ||
    /^[a-z]:$/.test(bareTarget) ||
    /^[a-z]:\/(?:users|home|root)\/[^/]+$/.test(bareTarget) ||
    HOME_CREDENTIAL_STORE.test(bareTarget) ||
    /(?:^|\/)\.git(?:\/|$)/.test(bareTarget)
  );
}

// --- Known safe ---

/**
 * A deliberately tiny fast path. No shell syntax, substitutions, or unknown flags.
 * The powershell tool shares this path: `pwd`, `ls`, and `git status` resolve
 * to read-only operations in PowerShell (Get-Location, Get-ChildItem, and the
 * same git). Re-check both shells before adding a form here.
 */
const KNOWN_SAFE = [
  /^pwd$/,
  /^ls(?: -(?:l|a|h|1|la|al|lah|alh))?$/, // current directory only
  /^git status(?: --(?:short|porcelain))?$/, // exact forms already used for repository inspection
];

/** Card actions the herdboard CLI may run without review; other subcommands stay judgeable. */
const HERDBOARD_SUBCOMMANDS = ["show", "list", "log", "add", "move", "attach", "edit"];

/** Exact options only: argparse also accepts abbreviations, which must not bypass review. */
const HERDBOARD_OPTIONS: Record<string, { flags: string[]; values: string[] }> = {
  show: { flags: ["--log", "--offline"], values: [] },
  list: {
    flags: ["--offline", "--archived"],
    values: ["--view", "--project", "--column", "--board", "--source"],
  },
  log: { flags: [], values: [] },
  add: {
    flags: ["--linear", "--offline"],
    values: [
      "--body",
      "--parent",
      "--type",
      "--tag",
      "--due",
      "--column",
      "--position",
      "--board",
      "--team",
      "--project",
      "--label",
      "--state",
    ],
  },
  move: { flags: ["--up", "--down", "--offline"], values: ["--board", "--position", "--state"] },
  edit: {
    flags: ["--no-tags", "--no-due", "--no-parent", "--no-type"],
    values: ["--title", "--body", "--tag", "--due", "--parent", "--type"],
  },
  attach: { flags: [], values: ["--remove"] },
};

/** File reads and configuration overrides need Jev, even when their paths look ordinary. */
function hasSafeHerdboardArguments(subcommand: string, args: string[]): boolean {
  const options = HERDBOARD_OPTIONS[subcommand];
  if (!options) return false;
  let positionalCount = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      positionalCount += args.length - i - 1;
      break;
    }
    if (!arg.startsWith("-")) {
      positionalCount++;
      continue;
    }
    const equals = arg.indexOf("=");
    const name = equals < 0 ? arg : arg.slice(0, equals);
    if ((name === "--json" || options.flags.includes(name)) && equals < 0) continue;
    if (!options.values.includes(name)) return false;
    if (equals < 0 && ++i >= args.length) return false;
  }
  // attach takes a card reference followed by an optional file. Removal reads no file.
  return subcommand !== "attach" || positionalCount <= 1;
}

/** uv tools install each tool's interpreter under <home>/.local/share/uv/tools/<tool>/bin. */
const HERDBOARD_UV_BIN = ".local/share/uv/tools/herdboard/bin";

/** A herdboard launch and whether it resolves the module independently of the working directory. */
interface HerdboardLaunch {
  tokens: string[];
  isolated: boolean;
}

/** Word prefixes that start a herdboard invocation. */
function herdboardLaunches(home: string): HerdboardLaunch[] {
  return [
    { tokens: ["herdboard"], isolated: true },
    { tokens: [`~/${HERDBOARD_UV_BIN}/herdboard`], isolated: true },
    { tokens: [`${home}/${HERDBOARD_UV_BIN}/herdboard`], isolated: true },
    // Isolated mode ignores the working directory, PYTHONPATH, and user site packages.
    { tokens: ["python3", "-I", "-m", "herdboard"], isolated: true },
    { tokens: [`~/${HERDBOARD_UV_BIN}/python`, "-I", "-m", "herdboard"], isolated: true },
    { tokens: [`~/${HERDBOARD_UV_BIN}/python3`, "-I", "-m", "herdboard"], isolated: true },
    { tokens: [`${home}/${HERDBOARD_UV_BIN}/python`, "-I", "-m", "herdboard"], isolated: true },
    { tokens: [`${home}/${HERDBOARD_UV_BIN}/python3`, "-I", "-m", "herdboard"], isolated: true },
    // Without -I the working directory joins the module path, so these launches
    // may not follow a cd away from the session working directory.
    { tokens: ["python3", "-m", "herdboard"], isolated: false },
    { tokens: [`~/${HERDBOARD_UV_BIN}/python`, "-m", "herdboard"], isolated: false },
    { tokens: [`~/${HERDBOARD_UV_BIN}/python3`, "-m", "herdboard"], isolated: false },
    { tokens: [`${home}/${HERDBOARD_UV_BIN}/python`, "-m", "herdboard"], isolated: false },
    { tokens: [`${home}/${HERDBOARD_UV_BIN}/python3`, "-m", "herdboard"], isolated: false },
  ];
}

/** An approved launch and subcommand prefix, with the launch's isolation flag. */
interface HerdboardRule {
  rule: AllowRule;
  isolated: boolean;
}

/**
 * Approved `[--json] <subcommand> ...` prefixes whose remaining
 * arguments pass both the shell scanner and the subcommand option checks.
 */
function herdboardRules(home: string): HerdboardRule[] {
  const rules: HerdboardRule[] = [];
  for (const launch of herdboardLaunches(home)) {
    const words = launch.tokens.join(" ");
    for (const subcommand of HERDBOARD_SUBCOMMANDS) {
      rules.push({
        isolated: launch.isolated,
        rule: {
          pattern: `${words} ${subcommand} *`,
          tokens: [...launch.tokens, subcommand],
          allowMore: true,
        },
      });
      rules.push({
        isolated: launch.isolated,
        rule: {
          pattern: `${words} --json ${subcommand} *`,
          tokens: [...launch.tokens, "--json", subcommand],
          allowMore: true,
        },
      });
    }
  }
  return rules;
}

function isHerdboardInvocation(
  segment: string,
  rules: HerdboardRule[],
  options: ScanOptions,
): HerdboardRule | undefined {
  const words = commandWords(segment, options);
  const executable = words?.[0];
  if (!words || !executable) return undefined;
  // Relative PATH entries change meaning after cd and can select project executables.
  if (!executable.includes("/") && !everyPathEntryAbsolute()) return undefined;
  // Quoted or escaped ~ names a project-relative path, not the installed tool.
  if (
    executable?.startsWith("~/") &&
    !segment.startsWith(`${executable} `) &&
    !segment.startsWith(`${executable}\t`)
  )
    return undefined;
  const matched = rules.find((candidate) =>
    candidate.rule.tokens.every((token, index) => words[index] === token),
  );
  if (!matched || !checkCommand(segment, [matched.rule], options).allowed) return undefined;
  const subcommand = matched.rule.tokens[matched.rule.tokens.length - 1] ?? "";
  return hasSafeHerdboardArguments(subcommand, words.slice(matched.rule.tokens.length))
    ? matched
    : undefined;
}

/** A relative executable resolves from the project directory, so bare names need absolute PATH entries. */
function everyPathEntryAbsolute(): boolean {
  return !!process.env.PATH?.split(delimiter).every(isAbsolute);
}

/**
 * An echo stage: plain words only. Option flags and backslashes stay judgeable,
 * because echo -e writes terminal control sequences, and the scanner's quote
 * and escape handling keeps their spelling inside the word. `echo` is a shell
 * builtin with no PATH lookup, and the scanner already refused expansions,
 * globs, and redirections beyond the safe sinks.
 */
function isEchoStage(segment: string, options: ScanOptions): boolean {
  const words = commandWords(segment, options);
  if (words?.[0] !== "echo") return false;
  return words.slice(1).every((word) => !word.startsWith("-") && !word.includes("\\"));
}

/** A head or tail stage: bare names, a compact `-<count>`, or `-n <count>`. */
function isLineCountFilter(segment: string, options: ScanOptions): boolean {
  const words = commandWords(segment, options);
  const executable = words?.[0];
  if (!words || (executable !== "head" && executable !== "tail")) return false;
  if (executable.includes("/") ? !isAbsolute(executable) : !everyPathEntryAbsolute()) return false;
  const rest = words.slice(1);
  if (rest.length === 0) return true;
  if (rest.length === 1 && /^-\d+$/.test(rest[0] ?? "")) return true;
  return rest.length === 2 && rest[0] === "-n" && /^\d+$/.test(rest[1] ?? "");
}

/**
 * One herdboard invocation with safe output plumbing, optionally after one
 * `cd <literal dir> &&`. Redirect targets are scanner-validated: /dev/null
 * sinks and stream duplicates to 1 or 2. A trailing `&& echo <literals>` only
 * repeats text, and a trailing `| head|tail [-n <count>]` only reshapes
 * output. Other composition stays judgeable even when every segment is
 * herdboard.
 */
function isKnownSafeHerdboard(command: string, home: string, cwd: string): boolean {
  // JavaScript whitespace includes characters that the shell treats as executable-name text.
  const source = command.replace(/^[ \t]+|[ \t]+$/g, "");
  const options: ScanOptions = { safeRedirects: true };
  const { segments, joins, refusal } = splitCommand(source, options);
  if (refusal) return false;
  // A leading or trailing separator ("; herdboard show", "herdboard show |")
  // is not a clean form, so joins must sit exactly between segments.
  if (joins.length !== segments.length - 1) return false;
  const rules = herdboardRules(home);
  if (segments.length === 1)
    return isHerdboardInvocation(segments[0] ?? "", rules, options) !== undefined;
  if (segments.length > 3) return false;
  const cdDirectory = isLiteralCdStage(segments[0] ?? "", options);
  const herdIndex = cdDirectory === undefined ? 0 : 1;
  const invocation = segments[herdIndex];
  if (!invocation) return false;
  const matched = isHerdboardInvocation(invocation, rules, options);
  if (!matched) return false;
  if (cdDirectory !== undefined) {
    if (joins[0] !== "&&") return false;
    // Without -I the interpreter resolves modules from the working directory,
    // so a cd must stay in the session working directory; elsewhere it could
    // load a project-local module instead of the installed tool.
    if (
      !matched.isolated &&
      normalizedSpelling(resolve(cwd, cdDirectory)) !== normalizedSpelling(resolve(cwd))
    )
      return false;
  }
  const tailIndex = herdIndex + 1;
  const tail = segments[tailIndex];
  if (tail === undefined) return segments.length === herdIndex + 1;
  // At most one tail stage may follow the invocation.
  if (segments.length !== tailIndex + 1) return false;
  if (joins[herdIndex] === "&&" && isEchoStage(tail, options)) return true;
  return joins[herdIndex] === "|" && isLineCountFilter(tail, options);
}

/** The literal directory of one `cd <dir>` stage, or undefined for any other form. */
function isLiteralCdStage(segment: string, options: ScanOptions): string | undefined {
  const words = commandWords(segment, options);
  const directory = words?.[1];
  return words?.length === 2 && words[0] === "cd" && directory && !directory.startsWith("-")
    ? directory
    : undefined;
}

// --- Environment overrides ---

/**
 * Environment keys that decide which program runs, which code it loads, or which
 * configuration it reads. A child environment that sets one is not the environment
 * the gate inspected, so the call needs review. Whole families are covered because
 * each tool family keeps adding new hooks: exported shell functions, Git config and
 * helper paths, herdboard configuration, and dynamic loaders.
 */
const EXECUTION_ENV_KEY =
  /^(?:PATH|NODE_PATH|HOME|XDG_CONFIG_HOME|BASH_ENV|BASHOPTS|SHELLOPTS|PS4|PROMPT_COMMAND|IFS|ENV|NODE_OPTIONS|JAVA_[A-Z0-9_]*|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|PYTHONPATH|PYTHONHOME|PYTHONSTARTUP|PERL5OPT|PERL5LIB|RUBYOPT|BASH_FUNC_[^=]*|HERDBOARD_[A-Z0-9_]*|GIT_[A-Z0-9_]*|LD_[A-Z0-9_]*|DYLD_[A-Z0-9_]*)$/;

/** True when the override can change what the command runs, not only what it prints. */
export function envChangesExecution(env: Record<string, string>): boolean {
  return Object.keys(env).some((key) => EXECUTION_ENV_KEY.test(key));
}

// --- Execution hooks ---

/** These options invoke another program whose effects the outer command does not describe. */
const EXECUTION_HOOKS = [
  /\bgit\s+-c\s+(?:core\.(?:fsmonitor|sshcommand|hookspath|pager)|gpg\.program|alias\.[\w-]+)=/i,
  /\bgit\s+ls-remote\b[^\n;&|]*--upload-pack(?:=|\s)/i,
  /\bsort\b[^\n;&|]*--compress-program(?:=|\s)/i,
  /\brg\b[^\n;&|]*--pre(?:=|\s)/i,
  /\bfd\b[^\n;&|]*\s(?:-[xX](?:\S*|\s)|--exec(?:-batch)?(?:=|\s|$))/i,
  /\bfind\b[^\n;&|]*\s-exec(?:dir)?(?:\s|$)/i,
];

// --- Classification ---

export function hasExecutionHook(command: string): boolean {
  return EXECUTION_HOOKS.some((pattern) => pattern.test(command));
}

function isProtectedForcePush(command: string): boolean {
  const stages = command.split(/[;\n&|]/);
  return stages.some(
    (stage) =>
      /\bgit\s+push\b/i.test(stage) &&
      // A leading + on a refspec forces that update exactly like --force.
      /(?:--force(?:-with-lease)?\b|--mirror\b|(?:^|\s)-[a-z]*f\b|(?:^|\s)\+\S)/i.test(stage) &&
      /\b(?:main|master|production|prod)\b/i.test(stage),
  );
}

export function classifyCommand(
  command: string,
  cwd: string,
  agentDir = getAgentDir(),
  home = homedir(),
): CommandClass {
  const trimmed = command.trim();
  if (
    isRootDeletion(trimmed, cwd, agentDir, home) ||
    isProtectedForcePush(trimmed) ||
    HARD_DENIES.some((pattern) => pattern.test(trimmed))
  ) {
    return "hard-deny";
  }
  if (
    KNOWN_SAFE.some((pattern) => pattern.test(trimmed)) ||
    isKnownSafeHerdboard(command, home, cwd)
  ) {
    return "known-safe";
  }
  return "needs-jev";
}
