// --- Charset detection ---

import { isHtmlContentType } from "./html.ts";

const DEFAULT_CHARSET = "utf-8";

// Browsers prescan only the first 1024 bytes for a <meta charset>, so a
// declaration further down the page does not apply here either.
const META_PRESCAN_BYTES = 1024;

// A header carries parameters after the media type, so `charset` needs a `;`.
// The `g` flag lets one pass read every parameter: MIME parsing keeps the last.
const HEADER_CHARSET_REGEX = /;\s*charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^;\s]*))/gi;

// A meta content attribute may name the charset with or without a media type,
// so `charset=` alone is enough.
const CONTENT_CHARSET_REGEX = /charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"';]+))/i;

// One comment, one raw-text element, or one <meta> tag. Matching all three in a
// single pass consumes a comment or a script whole, so a <meta> written inside
// one is never a match. Without its closer, either runs to the end of the
// prescan. The lookahead keeps the dashes of "<!--" available to the closer,
// because "<!-->" is a complete comment.
const PRESCAN_TOKEN_REGEX =
  /<!(?=--)[\s\S]*?(?:-->|$)|<(script|style|title)(?=[\s/>])[\s\S]*?(?:<\/\1(?=[\s/>])|$)|(<meta\b[^>]*>)/gi;

// One attribute of a meta tag, with an optional value in any of the three
// quoting forms. The name cannot contain a quote, `=`, `<`, or `>`, so a value
// such as `content="0; url=/next?charset=utf-8"` is one match, not a charset.
const META_ATTRIBUTE_REGEX = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>`]+)))?/g;

// The alternation order is double-quoted, single-quoted, bare.
function matchLabel(match: RegExpExecArray | null): string | undefined {
  if (match === null) return undefined;
  return labelFrom(match[1] ?? match[2] ?? match[3]);
}

function labelFrom(value: string | undefined): string | undefined {
  const label = value?.trim() ?? "";
  return label === "" ? undefined : label;
}

// WHATWG MIME parsing keeps the last charset parameter, so one pass over every
// parameter replaces an earlier label with a later one.
export function charsetFromContentType(contentType: string): string | undefined {
  let label: string | undefined;
  for (const match of contentType.matchAll(HEADER_CHARSET_REGEX)) {
    const candidate = matchLabel(match);
    if (candidate !== undefined) label = candidate;
  }
  return label;
}

// The declaration inside one <meta> tag. WHATWG reads the value of a `charset`
// attribute, or else the `content` attribute of an `http-equiv=content-type`
// meta. A `charset=` that only appears inside another attribute value, such as
// a refresh URL, declares nothing.
function metaTagCharset(tag: string): string | undefined {
  let charsetAttribute: string | undefined;
  let httpEquiv: string | undefined;
  let content: string | undefined;
  for (const match of tag.matchAll(META_ATTRIBUTE_REGEX)) {
    const name = (match[1] ?? "").toLowerCase();
    const value = match[2] ?? match[3] ?? match[4];
    if (value === undefined) continue;
    if (name === "charset") charsetAttribute ??= value;
    else if (name === "http-equiv") httpEquiv ??= value;
    else if (name === "content") content ??= value;
  }
  if (charsetAttribute !== undefined) return labelFrom(charsetAttribute);
  if (httpEquiv?.trim().toLowerCase() !== "content-type" || content === undefined) return undefined;
  return matchLabel(CONTENT_CHARSET_REGEX.exec(content));
}

export function charsetFromMeta(bytes: Uint8Array, contentType: string): string | undefined {
  // A <meta> declaration is meaningful in HTML only. A plain-text body that
  // happens to contain the tag stays on the default charset.
  if (contentType !== "" && !isHtmlContentType(contentType)) return undefined;
  // The prescan reads as single-byte so every label candidate stays ASCII.
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, META_PRESCAN_BYTES));
  for (const match of head.matchAll(PRESCAN_TOKEN_REGEX)) {
    const tag = match[2];
    if (tag === undefined) continue;
    const label = metaTagCharset(tag);
    if (label !== undefined) return label;
  }
  return undefined;
}

// A byte-order mark names the encoding itself and wins over every declaration,
// as it does in a browser.
function bomCharset(bytes: Uint8Array): string | undefined {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf-8";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  return undefined;
}

// The Content-Type charset wins over the page's own declaration, as it does in
// a browser. A label TextDecoder rejects falls through to the next source, and
// UTF-8 ends the chain: an unknown charset must not fail the fetch.
function decoderFor(label: string | undefined): TextDecoder | undefined {
  if (label === undefined) return undefined;
  try {
    return new TextDecoder(label);
  } catch {
    return undefined;
  }
}

export function decodeBody(bytes: Uint8Array, contentType: string): string {
  const decoder =
    decoderFor(bomCharset(bytes)) ??
    decoderFor(charsetFromContentType(contentType)) ??
    decoderFor(charsetFromMeta(bytes, contentType)) ??
    new TextDecoder(DEFAULT_CHARSET);
  return decoder.decode(bytes);
}
