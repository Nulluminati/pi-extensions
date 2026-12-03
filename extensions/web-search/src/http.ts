import { decodeBody } from "./charset.ts";
import { FETCH_ACCEPT_HEADER, USER_AGENT } from "./constants.ts";
import { extractTitle, htmlToText, isHtmlContentType } from "./html.ts";
import { stripControlCharacters } from "./sanitize.ts";

// --- HTTP fetch helpers ---

export async function fetchUrlOrThrow(
  url: string,
  signal: AbortSignal | undefined,
): Promise<Response> {
  const init: RequestInit = {
    redirect: "follow",
    headers: { "User-Agent": USER_AGENT, Accept: FETCH_ACCEPT_HEADER },
    signal: signal ?? null,
  };
  const res = await fetch(url, init);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText} for ${url}`);
  }
  return res;
}

export async function extractBodyAsText(
  res: Response,
  contentType: string,
  raw: boolean,
): Promise<{ text: string; title?: string }> {
  // Response.text() always decodes as UTF-8, which turns every non-ASCII byte
  // of a latin-1, windows-1252, or shift_jis page into U+FFFD. Read the bytes
  // and decode them with the charset the server or the page declares.
  const body = decodeBody(new Uint8Array(await res.arrayBuffer()), contentType);
  if (!raw && isHtmlContentType(contentType)) {
    const title = extractTitle(body);
    return title !== undefined ? { text: htmlToText(body), title } : { text: htmlToText(body) };
  }
  // Raw HTML and plain text skip the HTML pipeline, so drop the control
  // characters here; a text/plain page can carry them as-is.
  return { text: stripControlCharacters(body) };
}
