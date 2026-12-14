# Handoff Extension

Summarize the current session into a compact continuation prompt, then open a new Pi session with that prompt pre-filled in the editor.

## What It Does

Long sessions run out of context. Handoff reads the current branch, asks the global small model to condense it into a continuation prompt, lets you edit the result, and starts a new session with that prompt in the editor. The new session is parented to the old one.

## Usage

### Hand off to a new session

```
/handoff finish the auth refactor and add tests
```

The model is asked to produce a continuation prompt. A framed modal with a spinner shows "Generating summary…" while it works, then the editor opens with the result for review. Press Enter to send, or edit first.

### No goal yet

```
/handoff
```

With no goal, the command drafts a general continuation summary immediately — the model infers the focus from the conversation. The new session is named "Handoff session".

A goal is optional but useful: it tells the model what the next session should pick up and names the new session after it.

## How It Works

### Summary generation

1. **Transcript build** — Walks backward through the current branch and extracts the most recent user text, assistant text, and tool results until the transcript reaches its size limit. Each segment is bounded (a couple thousand characters for messages, a few hundred for tool results) so the input stays in a predictable size range.
2. **Goal and transcript sent to the model** — When a goal is given, it opens the prompt; without one the goal line is omitted and the summary is steered by the transcript alone. `ctx.modelRegistry.streamSimple()` sends it with a system prompt that asks for a concise continuation prompt: original request, what's done, key decisions, files touched, what remains, concrete next steps. No greetings, no code fences, no meta-commentary.
3. **Output validation** — Empty or unparseable responses surface as a notification; the handoff is cancelled. A provider error or an aborted request also cancels the handoff, and the notification gives the provider's error message. The request carries a 60-second timeout and its own abort signal, so a stalled provider closes the modal with an error instead of hanging the session.

The summary request runs in the old session. Handoff records its usage there as a session usage entry before it replaces the session. Pi counts the entry in the footer cost, the session stats, and `/session`.

### Review and edit

The summary is shown in `ctx.ui.editor("Review handoff prompt", summary)`. The user can rewrite, trim, or cancel. Cancellation surfaces a notification and the original session is untouched.

### New session

`ctx.newSession()` opens a fresh session with the edited summary pre-filled in its editor. Its `setup` callback names the session before the switch, and its `withSession` callback displays the "Handoff ready" notification through the replacement context. The current session's file path is passed as `parentSession` so the lineage is recorded.

The new session name comes from the goal, capitalized and truncated for display; without a goal it falls back to "Handoff session".

### Loading modal

While the summary is generating, a framed modal (`ctx.ui.custom`, the same `renderModalFrame` chrome as the input modals) shows a braille spinner with "Generating summary…". Escape cancels the handoff and aborts the request; other keys are swallowed. The modal also closes itself when generation finishes or fails (a stalled provider gives up after 60 seconds), then the review editor opens (or an error notification is shown).

The modal is TUI-only. `ctx.hasUI` is also true in RPC mode, but RPC mode resolves `ctx.ui.custom()` to `undefined`, so the gate is `ctx.mode === "tui"`. RPC mode generates the summary without a modal and still opens the review editor. Print and JSON modes (`ctx.hasUI` false) stop at once with "handoff needs an interactive session" on stderr: they have no review editor or new session, and Pi forwards `process.stdout` to stderr in those modes, so the summary cannot reach stdout. A custom result that is not a summary result counts as a cancellation.

### Session replacement

A session switch while the handoff is running (`/new`, a host-driven switch, a fork, or `/reload`) cancels the handoff. For the lifetime of the command, `pi.on("session_before_switch")` and `pi.on("session_shutdown")` abort the summary request, settle the loading modal, and show "Handoff cancelled." while the old context is still valid; the handler then returns before the review editor. The modal also settles when Pi disposes it during teardown without calling `done()`. As a backstop, the session id captured at command start is re-checked after each dialog: a changed id or a stale context stops the run before it touches the old context again. The watchers are removed before the handoff's own `newSession` call so the deliberate replacement cannot cancel itself.

## Key Design Decisions

- **Goal-guided summary** — A goal is part of the LLM prompt when given, not just metadata; without one the model infers the focus from the transcript. A good summary needs to know what it's summarizing *toward*.
- **Editable output, not auto-sent** — The user reviews the summary before the new session opens. Auto-sending would lose the chance to correct a confused model.
- **Registry `streamSimple`, read with `.result()`** — The summary doesn't need streaming, tool calls, or provider-specific options. The registry call also routes a virtual small model, which the `@earendil-works/pi-ai` stream functions reject.
- **Bounded request** — The summary call always carries an abort signal (its own, chained from the modal's cancel path) and a 60-second timeout, because a slash command runs while the agent is idle and not every provider adapter sets a default request timeout. A stalled provider surfaces as a normal error notification.
- **Bounded transcript** — The source branch is summarized, not copied. Without bounds, a long session would blow the model's input window and produce a worse summary.
- **Parent session recorded** — Linking the new session back to the old one keeps the conversation graph intact for later inspection.
- **No new state, no persistence** — Handoff is a single command. There's nothing to reconstruct on reload, so it stays stateless.
- **Goal length guard** — A goal beyond a few thousand characters is rejected with a notification. Beyond that, the LLM is the wrong tool — point to a file instead.

## Pi APIs Used

| API | Purpose |
|-----|---------|
| `pi.registerCommand("handoff")` | The `/handoff` slash command |
| `pi.on("session_before_switch")` / `pi.on("session_shutdown")` | Cancels the handoff when the session is replaced mid-run |
| `ctx.newSession({ parentSession, setup, withSession })` | Opens and names a parented session, then pre-fills its editor through the replacement context |
| `ctx.ui.custom(factory)` | The framed loading modal shown while the summary generates (TUI mode only) |
| `ctx.ui.editor(title, text)` | The review/edit step for the generated summary |
| `ctx.ui.notify(message, severity)` | Errors, cancellation, and the replacement-session ready notification |
| `ctx.ui.theme.fg(color, text)` | Colors the spinner and label |
| `ctx.modelRegistry.find()` / `getApiKeyAndHeaders()` | Resolves the global small model and its credentials |
| `ctx.sessionManager.getBranch()` / `getSessionFile()` | Reads the transcript and parents the new session |
| `ctx.modelRegistry.streamSimple()` | The LLM call that produces the summary; routes a virtual small model |

## Configuration

Set the shared model with `/smallmodel`. Handoff stops with an error if that model is missing or unauthenticated; it does not fall back to the active chat model.

Two environment variables also apply when handoff resolves the small model: `PI_SMALL_MODEL` overrides the model as `provider/model-id`, and `PI_SMALL_MODEL_THINKING` overrides its reasoning level. Both are overrides on top of the saved config: `PI_SMALL_MODEL` keeps the saved level, and `PI_SMALL_MODEL_THINKING` works on its own.
