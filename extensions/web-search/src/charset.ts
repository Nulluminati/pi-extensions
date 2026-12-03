// --- Charset detection ---

import { isHtmlContentType } from "./html.ts";

const DEFAULT_CHARSET = "utf-8";

// Browsers prescan only the first 1024 bytes for a <meta charset>, so a
// declaration further down the page does not apply here either.
const META_PRESCAN_BYTES = 1024;

const CHARSET_PARAMETER_REGEX = /;\s*charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^;\s]*))/i;

const META_TAG_REGEX = /<meta\b[^>]*>/gi;

// `<meta charset="x">` and
// `<meta http-equiv="content-type" content="text/html; charset=x">` both carry
// the label after `charset=`, so one pattern reads either form.
const META_CHARSET_REGEX = /charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>;]+))/i;

// The alternation order is double-quoted, single-quoted, bare.
function matchLabel(match: RegExpExecArray | null): string | undefined {
  if (match === null) return undefined;
  const label = (match[1] ?? match[2] ?? match[3] ?? "").trim();
  return label === "" ? undefined : label;
}

export function charsetFromContentType(contentType: string): string | undefined {
  return matchLabel(CHARSET_PARAMETER_REGEX.exec(contentType));
}

export function charsetFromMeta(bytes: Uint8Array, contentType: string): string | undefined {
  // A <meta> declaration is meaningful in HTML only. A plain-text body that
  // happens to contain the tag stays on the default charset.
  if (contentType !== "" && !isHtmlContentType(contentType)) return undefined;
  // The prescan reads as single-byte so every label candidate stays ASCII.
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, META_PRESCAN_BYTES));
  for (const [tag] of head.matchAll(META_TAG_REGEX)) {
    const label = matchLabel(META_CHARSET_REGEX.exec(tag));
    if (label !== undefined) return label;
  }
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
    decoderFor(charsetFromContentType(contentType)) ??
    decoderFor(charsetFromMeta(bytes, contentType)) ??
    new TextDecoder(DEFAULT_CHARSET);
  return decoder.decode(bytes);
}
