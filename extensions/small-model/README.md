# Small Model Extension

Sets one global model for lightweight background tasks. Handoff summaries, BTW side turns and summaries, session names, session recaps, and Approval Mode second opinions all use this model instead of the active chat model.

## Usage

Run `/smallmodel` to choose from the authenticated text models registered with Pi. Each row shows the model name, context window, output limit, image support, and reasoning support. Type in the search bar to filter by provider, model ID, or model name:

```text
/smallmodel
```

Set one directly, with an optional thinking level, or change only the level:

```text
/smallmodel synthetic/syn:small:text minimal
/smallmodel thinking high
```

Show the current setting:

```text
/smallmodel status
```

The bundled status bar shows the selection in the input bar next to the main model. Its custom footer suppresses the extension's fallback `ctx.ui.setStatus()` entry, so the model is not shown twice.

## Configuration

The command writes:

```text
~/.pi/agent/small-model.json
```

The path resolves through Pi's agent directory (`agentConfigPath`), so it follows `PI_CODING_AGENT_DIR`; `~/.pi/agent` is only the default.

Example:

```json
{
  "provider": "synthetic",
  "model": "syn:small:text",
  "thinkingLevel": "minimal"
}
```

Supported thinking levels are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`. Models that do not support reasoning ignore this field.

Set `PI_SMALL_MODEL` for a process-level override:

```bash
PI_SMALL_MODEL=synthetic/syn:small:text \
PI_SMALL_MODEL_THINKING=minimal \
pi
```

`PI_SMALL_MODEL` replaces only the provider and model. The saved `thinkingLevel` stays in force. `PI_SMALL_MODEL_THINKING` sets the thinking level on its own, with or without `PI_SMALL_MODEL`. When both variables are set, the config file is not read.

When `PI_SMALL_MODEL` is set, `/smallmodel` cannot replace it. Unset the variable first. `/smallmodel status` still works: it shows the model, its source, and the error when the model does not resolve.

When `PI_SMALL_MODEL_THINKING` is non-empty, `/smallmodel thinking <level>` refuses the change without writing the config. Unset the variable first. Model selection and `/smallmodel status` remain available when only this variable is set. Empty or whitespace-only values count as unset.

`PI_SMALL_MODEL_CONFIG` can point at a different config file.

The extension watches the config directory. Changes made by another Pi process or a text editor update the status in running sessions.

## Failure behavior

Consumers do not fall back to the active chat model. A missing model or credential stops the background task and reports the configuration error. This prevents an expensive main model from being used silently.

## Virtual models

The small model can be a virtual model, such as `virtual-models/glm-flash-fallback`. A virtual model has no API key of its own. Consumers send each request through `ctx.modelRegistry.streamSimple()`, and Pi asks the router for a physical model with credentials. The request then uses that model's credentials. The `virtual-models` extension must be loaded, because it registers these models and their routers.

`virtual-models/worker-auto-v1` routes only in worker sessions, so the small-model slot rejects it.

A virtual small model also carries the session ID. Pi uses it to add the OpenCode session header when the router picks an OpenCode model.

Pi routes these requests with the reason `direct`. Pi does not retry a failed direct request, so a provider failure stops that one background task. The next request routes again. The router knows only the failures recorded in the session messages, not the failures of earlier small-model requests.

## Pi APIs used

| API | Purpose |
|-----|---------|
| `pi.registerCommand("smallmodel")` | Global model picker and direct configuration |
| `pi.on("session_start")` | Publishes status and starts the config watcher |
| `pi.on("session_shutdown")` | Stops the watcher and clears status |
| `ctx.modelRegistry.getAvailable()` | Lists authenticated text models |
| `ctx.modelRegistry.find()` | Resolves the configured provider and model ID |
| `ctx.modelRegistry.getApiKeyAndHeaders()` | Validates credentials for consumers |
| `ctx.modelRegistry.streamSimple()` | Sends consumer requests and routes a virtual small model |
| `ctx.ui.setStatus()` | Publishes the fallback status used when the bundled status bar is disabled |
