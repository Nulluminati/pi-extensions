import { decodeBody } from "./charset.ts";
import { FETCH_ACCEPT_HEADER, USER_AGENT } from "./constants.ts";
import { extractTitle, htmlToText, isHtmlContentType } from "./html.ts";
import { formatBytes } from "./rendering.ts";
import { stripControlCharacters } from "./sanitize.ts";

// --- HTTP fetch helpers ---

// Thrown when a body passes the Content-Length pre-check but the read itself
// passes maxBytes: chunked responses carry no header, and a header can lie.
// contentLength is the byte count read before the abort, not a header value.
export class BodyTooLargeError extends Error {
  constructor(
    readonly contentLength: number,
    maxBytes: number,
  ) {
    super(
      `Response body too large (${formatBytes(contentLength)}). Maximum is ${formatBytes(maxBytes)}.`,
    );
    this.name = "BodyTooLargeError";
  }
}

// Read the body through the stream reader and abort once the accumulated
// bytes pass maxBytes, so a response with no Content-Length (chunked transfer
// encoding) cannot pull unbounded data into memory. Responses without a body
// stream fall back to arrayBuffer, which cannot exceed the cap.
async function readBodyBytes(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.byteLength;
      if (received > maxBytes) {
        // Release the connection; the rest of the body is never read.
        await reader.cancel();
        throw new BodyTooLargeError(received, maxBytes);
      }
    }
  } catch (error: unknown) {
    if (!(error instanceof BodyTooLargeError)) {
      // The read failed mid-body; release whatever remains of the stream.
      await reader.cancel().catch(() => {});
    }
    throw error;
  }
  const body = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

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
  maxBytes: number,
): Promise<{ text: string; title?: string }> {
  // Response.text() always decodes as UTF-8, which turns every non-ASCII byte
  // of a latin-1, windows-1252, or shift_jis page into U+FFFD. Read the bytes
  // and decode them with the charset the server or the page declares. The
  // read is capped at maxBytes regardless of what the headers declare.
  const body = decodeBody(await readBodyBytes(res, maxBytes), contentType);
  if (!raw && isHtmlContentType(contentType)) {
    const title = extractTitle(body);
    return title !== undefined ? { text: htmlToText(body), title } : { text: htmlToText(body) };
  }
  // Raw HTML and plain text skip the HTML pipeline, so drop the control
  // characters here; a text/plain page can carry them as-is.
  return { text: stripControlCharacters(body) };
}
