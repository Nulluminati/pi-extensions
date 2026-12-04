// --- Constants ---

export const BASH_ALLOW_REQUEST_EVENT = "bash-allow:request";

// --- Types ---

/** Synchronous snapshot request shared by the parent gate and worker launcher. */
export interface BashAllowRequest {
  reply(value: string | undefined): void;
}

export interface AllowRule {
  pattern: string;
  tokens: string[];
  allowMore: boolean;
}

/** Operators the scanner recognizes between segments. */
export type SegmentOperator = "&&" | "||" | "|" | ";" | "\n";

interface ScannedCommand {
  segments: string[];
  words: string[][];
  joins: SegmentOperator[];
  refusal?: string;
}

/** Optional scanner behavior. Safe redirections only qualify /dev/null sinks and stream duplicates. */
export interface ScanOptions {
  readonly safeRedirects?: boolean;
}

// --- Helpers ---

// Shell blanks are not JavaScript whitespace: a non-breaking space or carriage
// return can be part of an executable name, and must not become a token boundary.
function trimShellBlanks(value: string): string {
  return value.replace(/^[ \t\n]+|[ \t\n]+$/g, "");
}

function scanCommand(command: string, options: ScanOptions = {}): ScannedCommand {
  const segments: string[] = [];
  const words: string[][] = [];
  const joins: SegmentOperator[] = [];
  let quote = "";
  let start = 0;
  let token = "";
  let inToken = false;
  // True while the word in progress holds no quoted or escaped characters, so
  // it can be read as an fd number by a following redirection.
  let tokenPlain = true;
  let tokens: string[] = [];
  const refuse = (refusal: string): ScannedCommand => ({
    segments: [],
    words: [],
    joins: [],
    refusal,
  });
  const finishToken = () => {
    if (inToken) tokens.push(token);
    token = "";
    inToken = false;
    tokenPlain = true;
  };
  const finishSegment = (end: number) => {
    finishToken();
    if (tokens.length > 0) {
      segments.push(trimShellBlanks(command.slice(start, end)));
      words.push(tokens);
    }
    tokens = [];
  };

  if (command.includes("\0")) return refuse("This command uses a NUL character.");
  for (let i = 0; i < command.length; i++) {
    const char = command[i] ?? "";
    const next = command[i + 1];
    if (quote === "'") {
      if (char === "'") quote = "";
      else {
        token += char;
        tokenPlain = false;
      }
      continue;
    }
    if (char === "\\") {
      if (next === undefined) return refuse("This command ends with an incomplete escape (\\).");
      // Inside double quotes, backslash only escapes these shell characters.
      if (
        !quote ||
        next === "$" ||
        next === "`" ||
        next === '"' ||
        next === "\\" ||
        next === "\n"
      ) {
        if (next !== "\n") {
          token += next;
          inToken = true;
          tokenPlain = false;
        }
        i++;
      } else {
        token += char;
        tokenPlain = false;
      }
      continue;
    }
    if (char === "$" || char === "`") {
      return refuse(
        `This command uses shell expansion or command substitution (${char}). Use literal arguments.`,
      );
    }
    if (quote === '"') {
      if (char === '"') quote = "";
      else {
        token += char;
        tokenPlain = false;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      inToken = true;
      tokenPlain = false;
      continue;
    }
    // Comments can hide quotes from the shell but not from this scanner.
    // Refuse them instead of letting the two parsers disagree about a newline.
    if (char === "#" && !inToken) {
      return refuse("This command uses a shell comment (#). Run commands without comments.");
    }
    if (char === "*" || char === "?" || char === "[") {
      return refuse(
        `This command uses an unquoted glob (${char}). Quote or escape literal arguments.`,
      );
    }
    if (char === "(" || char === ")" || char === "{" || char === "}") {
      return refuse(`This command uses a shell group (${char}). Run one command per call.`);
    }
    if (char === "<" || char === ">" || (char === "&" && next === ">")) {
      if (!options.safeRedirects) {
        return refuse(
          `This command uses shell redirection (${char === "&" ? "&>" : char}). Use a command without redirection.`,
        );
      }
      const clause = parseSafeRedirectClause(command, i, token, tokenPlain);
      if (!clause) {
        return refuse(
          "This command uses shell redirection (>) to a file or another stream. Only /dev/null targets and stream duplicates to 1 or 2 qualify.",
        );
      }
      token = clause.token;
      inToken = token.length > 0;
      i = clause.nextIndex - 1;
      continue;
    }
    if (char === "&" && next !== "&") {
      return refuse("This command uses background execution (&). Run one command per call.");
    }
    if (char === ";" || char === "\n" || char === "&" || char === "|") {
      finishSegment(i);
      const doubled = (char === "&" || char === "|") && next === char;
      let op: SegmentOperator;
      if (char === ";") op = ";";
      else if (char === "\n") op = "\n";
      else if (doubled) op = char === "&" ? "&&" : "||";
      else op = "|";
      joins.push(op);
      if (doubled) i++;
      start = i + 1;
      continue;
    }
    if (char === " " || char === "\t") finishToken();
    else {
      token += char;
      inToken = true;
    }
  }
  if (quote) return refuse(`This command has an unclosed quote (${quote}).`);
  finishSegment(command.length);
  return { segments, words, joins };
}

// --- Safe redirection clauses ---

/**
 * Parses one redirection clause whose sink is /dev/null or an output-stream
 * duplicate, at scanner position `start` with `token` as the word in progress.
 * The shell attaches an output fd number only when the whole word is unquoted
 * and unescaped digits, so `2>/dev/null` drops the digit, while `a2>/dev/null`,
 * `'2'>/dev/null`, and `\2>/dev/null` keep the word `2`. The clause contributes
 * no word. Input redirections, heredocs, and every other target return
 * undefined and leave the refusal to the caller.
 */
function parseSafeRedirectClause(
  source: string,
  start: number,
  token: string,
  tokenPlain: boolean,
): { token: string; nextIndex: number } | undefined {
  let i = start;
  const base = tokenPlain && /^\d+$/.test(token) ? "" : token;
  let duplicates = false;
  if (source[i] === "&" && source[i + 1] === ">") {
    i += 2;
    if (source[i] === ">") i++;
  } else if (source[i] === ">") {
    i++;
    if (source[i] === ">") i++;
    if (source[i] === "&") {
      duplicates = true;
      i++;
    }
  } else return undefined;
  while (source[i] === " " || source[i] === "\t") i++;
  let target = "";
  // Operator, blank, and expansion characters end the target; the scanner's
  // main loop then applies their own rule to the next character.
  while (i < source.length && !/[\s;&|<>"'`$\\*?[{(]/.test(source[i] ?? "")) {
    target += source[i];
    i++;
  }
  if (duplicates ? target !== "1" && target !== "2" : target !== "/dev/null") return undefined;
  return { token: base, nextIndex: i };
}

// --- Public helpers ---

export function parseAllowList(value: string): { rules: AllowRule[]; error?: string } {
  const entries: string[] = [];
  let quote = "";
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === "\\" && quote !== "'") {
      i++;
      continue;
    }
    if (quote) {
      if (char === quote) quote = "";
    } else if (char === "'" || char === '"') quote = char;
    else if (char === ",") {
      entries.push(value.slice(start, i));
      start = i + 1;
    }
  }
  entries.push(value.slice(start));
  const rules: AllowRule[] = [];
  const fail = (error: string) => ({ rules: [], error });
  if (quote) return fail("The allow list has an unclosed quote.");
  for (const entry of entries) {
    let pattern = trimShellBlanks(entry);
    if (pattern.startsWith("Bash(")) {
      if (!pattern.endsWith(")")) return fail(`Invalid Bash(...) wrapper: ${pattern}`);
      pattern = trimShellBlanks(pattern.slice(5, -1));
    }
    if (!pattern) return fail("The allow list contains an empty rule.");
    const star = pattern.indexOf("*");
    if (star >= 0 && star !== pattern.length - 1) {
      return fail(`Only a trailing * is supported: ${pattern}`);
    }
    const allowMore = star >= 0;
    const prefix = allowMore ? pattern.slice(0, -1).replace(/:$/, "") : pattern;
    const scanned = scanCommand(prefix);
    const tokens = scanned.words[0];
    if (scanned.refusal || scanned.segments.length !== 1 || !tokens?.length || !tokens[0]) {
      return fail(
        `Invalid allow rule ${pattern}: ${scanned.refusal ?? "expected one nonempty command prefix"}`,
      );
    }
    rules.push({ pattern, tokens, allowMore });
  }
  return { rules };
}

/** Literal words from one scanner-clean command, without shell separators. */
export function commandWords(command: string, options: ScanOptions = {}): string[] | undefined {
  const scanned = scanCommand(command, options);
  if (
    scanned.refusal ||
    scanned.segments.length !== 1 ||
    scanned.segments[0] !== trimShellBlanks(command)
  )
    return undefined;
  return scanned.words[0];
}

export function splitCommand(
  command: string,
  options: ScanOptions = {},
): { segments: string[]; joins: SegmentOperator[]; refusal?: string } {
  const { segments, joins, refusal } = scanCommand(command, options);
  return refusal ? { segments, joins, refusal } : { segments, joins };
}

export function checkCommand(
  command: string,
  rules: AllowRule[],
  options: ScanOptions = {},
): { allowed: true } | { allowed: false; reason: string } {
  const scanned = scanCommand(command, options);
  if (scanned.refusal) return { allowed: false, reason: scanned.refusal };
  if (scanned.segments.length === 0) return { allowed: false, reason: "Command is empty." };
  for (let i = 0; i < scanned.segments.length; i++) {
    const tokens = scanned.words[i] ?? [];
    const matches = rules.some(
      (rule) =>
        (rule.allowMore
          ? tokens.length >= rule.tokens.length
          : tokens.length === rule.tokens.length) &&
        rule.tokens.every((token, index) => token === tokens[index]),
    );
    if (!matches)
      return {
        allowed: false,
        reason: `bash-allow blocks this command: ${scanned.segments[i]}. Allowed: ${rules.map((rule) => rule.pattern).join(", ")}.`,
      };
  }
  return { allowed: true };
}
