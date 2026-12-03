// --- Remote text safety ---

// Remote text reaches two sinks: the model context and the TUI renderer. Pi
// writes render lines to the terminal without a control-character pass, so a
// fetched page or a search payload can clear the screen, rewrite the terminal
// title, set SGR attributes, or write the clipboard through OSC 52. A page
// title alone is enough, because the collapsed status line shows it. Newline
// and tab stay: they carry the page layout and the renderer splits lines on
// them anyway.

// Unicode category Cc holds the C0 controls, DEL, and the C1 block (which
// includes the single-byte CSI). A property escape keeps the literal control
// bytes out of this source file.
const CONTROL_CHARACTER_RUN = /\p{Cc}/gu;

// CRLF and a lone CR both become LF, so a page with any line-ending style
// keeps its line breaks.
const CR_RUN = /\r\n?/g;

function keepLayoutControlCharacter(char: string): string {
  return char === "\t" || char === "\n" ? char : "";
}

/**
 * Drop every control character a remote page or search payload can carry,
 * except tab and newline. CRLF and lone CR become LF first, so a CRLF page
 * keeps its line breaks. Use this before remote text goes into the model
 * context, a tool result, or a render line.
 */
export function stripControlCharacters(text: string): string {
  return text.replace(CR_RUN, "\n").replace(CONTROL_CHARACTER_RUN, keepLayoutControlCharacter);
}
