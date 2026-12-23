// --- HTML-to-text extraction ---

import {
  TEXT_CONTENT_TYPE_PREFIX,
  TEXT_CONTENT_TYPE_SUFFIXES,
  TEXT_CONTENT_TYPES,
} from "./constants.ts";
import { stripControlCharacters } from "./sanitize.ts";

export const BLOCK_CLOSER_REGEX =
  /<\/(p|div|h[1-6]|li|tr|br|blockquote|pre|section|article|header|footer|nav|details|summary)>/gi;

export const SELF_CLOSING_BR_REGEX = /<br\s*\/?>/gi;

// The extraction passes walk the body with indexOf instead of lazy regexes.
// A pattern such as /<script[\s\S]*?<\/script>/ rescans to the end of the
// body from every opening tag, so a page full of unclosed tags costs O(n²) and
// blocks the event loop. Each pass below is linear, and it remembers a closer
// it failed to find: every later search only moves forward, so one miss means
// no later opening tag can match either.
const NON_CONTENT_TAGS = [
  { opener: "<script", closer: "</script>" },
  { opener: "<style", closer: "</style>" },
  { opener: "<noscript", closer: "</noscript>" },
] as const;

const LESS_THAN = "<".charCodeAt(0);
const GREATER_THAN = ">".charCodeAt(0);
const EXCLAMATION = "!".charCodeAt(0);
const QUESTION = "?".charCodeAt(0);
const SLASH = "/".charCodeAt(0);
const EQUALS = "=".charCodeAt(0);
const DOUBLE_QUOTE = '"'.charCodeAt(0);
const SINGLE_QUOTE = "'".charCodeAt(0);

function foldAscii(code: number): number {
  return code >= 0x41 && code <= 0x5a ? code + 0x20 : code;
}

function isAsciiLetter(code: number): boolean {
  const folded = foldAscii(code);
  return folded >= 0x61 && folded <= 0x7a;
}

function isHtmlWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d;
}

// Case-insensitive match for ASCII tag names, without a lowercased copy of the
// body: toLowerCase can change the length of some characters, which would
// shift every index after it.
function matchesTagAt(text: string, at: number, pattern: string): boolean {
  if (at + pattern.length > text.length) return false;
  for (let offset = 0; offset < pattern.length; offset++) {
    if (foldAscii(text.charCodeAt(at + offset)) !== pattern.charCodeAt(offset)) return false;
  }
  return true;
}

function indexOfTag(text: string, pattern: string, from: number): number {
  const last = text.length - pattern.length;
  for (let at = Math.max(from, 0); at <= last; at++) {
    if (matchesTagAt(text, at, pattern)) return at;
  }
  return -1;
}

// A tag name ends at whitespace, "/", or ">", so "<title" does not match the
// start of "<titlebar>".
function matchesTagNameAt(text: string, at: number, pattern: string): boolean {
  return matchesTagAt(text, at, pattern) && /[\s/>]/.test(text.charAt(at + pattern.length));
}

function indexOfTagName(text: string, pattern: string, from: number): number {
  let at = indexOfTag(text, pattern, from);
  while (at !== -1 && !matchesTagNameAt(text, at, pattern)) {
    at = indexOfTag(text, pattern, at + 1);
  }
  return at;
}

interface TagScan {
  closed: boolean;
  // Just past the closing ">" of a closed tag. Otherwise the index where the
  // scan stopped: everything from the "<" up to it is text.
  end: number;
}

// Scans the tag that the "<" at `open` may start. A "<" starts a tag only when
// a letter, "/" plus a letter, "!" (comment or doctype), or "?" follows it, as
// in the HTML tokenizer. Any other "<" (a comparison such as "a < b", "<=",
// "<3") stays as text. An unquoted "<" also ends the scan, so an unclosed tag
// is text.
//
// A quote opens an attribute value only directly after "=", so an apostrophe in
// prose does not swallow the text after it. Inside the value, "<" and ">" belong
// to the tag. A quote with no closer is an ordinary character. That miss costs
// one search per quote type, because no later quote of that type exists.
// Comments, doctypes, and "<?" have no attributes, so quotes mean nothing there.
//
// A caller that resumes at `end` reads each character once. Resuming inside a
// quoted value of an unclosed tag instead costs O(n²).
function scanTag(text: string, open: number): TagScan {
  let cursor = open + 1;
  const first = text.charCodeAt(cursor);
  const hasAttributes = first !== EXCLAMATION && first !== QUESTION;
  if (hasAttributes) {
    if (first === SLASH) cursor += 1;
    if (!isAsciiLetter(text.charCodeAt(cursor))) return { closed: false, end: open + 1 };
    cursor += 1;
  }
  let expectsValue = false;
  while (cursor < text.length) {
    const code = text.charCodeAt(cursor);
    if (code === GREATER_THAN) return { closed: true, end: cursor + 1 };
    if (code === LESS_THAN) return { closed: false, end: cursor };
    if (expectsValue && (code === DOUBLE_QUOTE || code === SINGLE_QUOTE)) {
      const closer = text.indexOf(code === DOUBLE_QUOTE ? '"' : "'", cursor + 1);
      if (closer !== -1) cursor = closer;
    }
    if (!isHtmlWhitespace(code)) expectsValue = hasAttributes && code === EQUALS;
    cursor += 1;
  }
  return { closed: false, end: text.length };
}

// Named, decimal, and hex character references, e.g. &#x27; (apostrophe). Brave
// payloads use hex alongside the decimal form, so both must be handled. One
// combined pass decodes each reference exactly once, so double-encoded input
// such as "&amp;lt;" becomes "&lt;", never "<". Named references outside
// NAMED_HTML_ENTITIES stay as literal text.
export const HTML_ENTITY_REGEX = /&(?:[a-zA-Z][a-zA-Z0-9]*|#[0-9]+|#[xX][0-9a-fA-F]+);/g;

// The named references that pages and search snippets commonly use. This is not
// the full HTML5 table.
export const NAMED_HTML_ENTITIES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
    lsquo: "\u2018",
    rsquo: "\u2019",
    ldquo: "\u201C",
    rdquo: "\u201D",
    ndash: "\u2013",
    mdash: "\u2014",
    hellip: "\u2026",
    copy: "\u00A9",
    reg: "\u00AE",
    trade: "\u2122",
    laquo: "\u00AB",
    raquo: "\u00BB",
    times: "\u00D7",
    middot: "\u00B7",
    deg: "\u00B0",
    euro: "\u20AC",
  }),
);

const REPLACEMENT_CHARACTER = "\uFFFD";

// Follows the HTML parser: NUL, surrogates, and values above U+10FFFF become
// U+FFFD instead of a broken or truncated character.
function decodeCodePoint(codePoint: number): string {
  const isInvalid =
    codePoint === 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff);
  return isInvalid ? REPLACEMENT_CHARACTER : String.fromCodePoint(codePoint);
}

export const HORIZONTAL_WHITESPACE_RUN = /[ \t]+/g;

export const BLANK_LINE_RUN = /\n{3,}/g;

export const WHITESPACE_RUN = /\s+/g;

export function stripNonContentBlocks(html: string): string {
  const missingCloser = new Set<string>();
  let kept = "";
  let copiedTo = 0;
  let searchFrom = 0;
  while (searchFrom < html.length) {
    const open = html.indexOf("<", searchFrom);
    if (open === -1) break;
    const tag = NON_CONTENT_TAGS.find(({ opener }) => matchesTagAt(html, open, opener));
    if (tag === undefined || missingCloser.has(tag.opener)) {
      searchFrom = open + 1;
      continue;
    }
    const close = indexOfTag(html, tag.closer, open + tag.opener.length);
    if (close === -1) {
      missingCloser.add(tag.opener);
      searchFrom = open + 1;
      continue;
    }
    kept += html.slice(copiedTo, open);
    copiedTo = close + tag.closer.length;
    searchFrom = copiedTo;
  }
  return copiedTo === 0 ? html : kept + html.slice(copiedTo);
}

export function convertBlockTagsToNewlines(text: string): string {
  return text.replace(BLOCK_CLOSER_REGEX, "\n").replace(SELF_CLOSING_BR_REGEX, "\n");
}

// Drops every tag and replaces it with `replacement`. A comment runs to the
// first "-->"; with no closer it degrades to the same scan as a doctype, as
// the regex alternation did before. An unclosed comment closer is remembered
// so a body of "<!--" repeats does not rescan to the end for each one.
function replaceTags(text: string, replacement: string): string {
  let commentCloserMissing = false;
  let kept = "";
  let copiedTo = 0;
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const open = text.indexOf("<", searchFrom);
    if (open === -1) break;
    let end = -1;
    if (!commentCloserMissing && text.startsWith("<!--", open)) {
      const close = text.indexOf("-->", open + 4);
      if (close === -1) commentCloserMissing = true;
      else end = close + 3;
    }
    if (end === -1) {
      const tag = scanTag(text, open);
      if (!tag.closed) {
        searchFrom = tag.end;
        continue;
      }
      end = tag.end;
    }
    kept += text.slice(copiedTo, open) + replacement;
    copiedTo = end;
    searchFrom = end;
  }
  return copiedTo === 0 ? text : kept + text.slice(copiedTo);
}

export function stripRemainingTags(text: string): string {
  return replaceTags(text, " ");
}

export function decodeHtmlEntities(text: string): string {
  return text.replace(HTML_ENTITY_REGEX, (entity: string) => {
    if (entity[1] !== "#") {
      return NAMED_HTML_ENTITIES.get(entity.slice(1, -1)) ?? entity;
    }
    // Numeric reference: decimal (&#39;) or hex (&#x27;).
    const isHex = entity[2]?.toLowerCase() === "x";
    const digits = isHex ? entity.slice(3, -1) : entity.slice(2, -1);
    return decodeCodePoint(parseInt(digits, isHex ? 16 : 10));
  });
}

export function collapseWhitespace(text: string): string {
  return text.replace(HORIZONTAL_WHITESPACE_RUN, " ").replace(BLANK_LINE_RUN, "\n\n");
}

export function htmlToText(html: string): string {
  let text = stripNonContentBlocks(html);
  text = convertBlockTagsToNewlines(text);
  text = stripRemainingTags(text);
  text = decodeHtmlEntities(text);
  text = collapseWhitespace(text);
  return stripControlCharacters(text).trim();
}

// Returns the index of the first real <title> tag, or -1. Comments and
// non-content blocks are skipped whole, so a "<title>" written inside one is
// never a match. Without its closer, either runs to the end of the body, as in
// the HTML parser, so no title can follow it.
function indexOfTitleTag(html: string): number {
  let open = html.indexOf("<");
  while (open !== -1) {
    let searchFrom = open + 1;
    if (matchesTagNameAt(html, open, "<title")) return open;
    if (html.startsWith("<!--", open)) {
      // The search starts at the dashes of "<!--", because "<!-->" is a
      // complete comment.
      searchFrom = html.indexOf("-->", open + 2);
    } else {
      const tag = NON_CONTENT_TAGS.find(({ opener }) => matchesTagNameAt(html, open, opener));
      if (tag !== undefined) {
        // The closer is matched without its ">", because "</script >" is valid.
        searchFrom = indexOfTagName(html, tag.closer.slice(0, -1), open + tag.opener.length);
      }
    }
    if (searchFrom === -1) return -1;
    open = html.indexOf("<", searchFrom);
  }
  return -1;
}

export function extractTitle(html: string): string | undefined {
  const open = indexOfTitleTag(html);
  if (open === -1) return undefined;
  const openingTag = scanTag(html, open);
  if (!openingTag.closed) return undefined;
  const contentStart = openingTag.end;
  const contentEnd = indexOfTagName(html, "</title", contentStart);
  if (contentEnd === -1) return undefined;
  // The title is shown on one line in the collapsed status line, so control
  // characters and whitespace runs collapse to a single space, as HTML does.
  const decoded = decodeHtmlEntities(replaceTags(html.slice(contentStart, contentEnd), ""));
  const title = stripControlCharacters(decoded).replace(WHITESPACE_RUN, " ").trim();
  return title || undefined;
}

// --- Content-type helpers ---

export function isHtmlContentType(contentType: string): boolean {
  // Media types are case-insensitive, so "TEXT/HTML" is HTML too.
  return contentType.toLowerCase().includes("text/html");
}

// Content-type parameters (charset and so on) do not change the media type. A
// missing Content-Type header stays allowed: nothing declares the body binary,
// and the charset helpers already treat "" as text.
export function isTextContentType(contentType: string): boolean {
  const mediaType = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  if (mediaType === "") return true;
  return (
    mediaType.startsWith(TEXT_CONTENT_TYPE_PREFIX) ||
    TEXT_CONTENT_TYPES.includes(mediaType) ||
    TEXT_CONTENT_TYPE_SUFFIXES.some((suffix) => mediaType.endsWith(suffix))
  );
}

export function assertTextContentType(contentType: string): void {
  if (!isTextContentType(contentType)) {
    throw new Error(
      `Unsupported content type: ${contentType}. web_fetch supports text pages only.`,
    );
  }
}
