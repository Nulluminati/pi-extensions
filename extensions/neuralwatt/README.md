# Neuralwatt Provider Extension

Registers [Neuralwatt](https://neuralwatt.com) as a Pi model provider using their OpenAI-compatible API. Ships a static model catalog, a startup staleness check against the public `/v1/models` list, and commands for listing models and checking quota (including energy usage).

## What It Does

Registers the `neuralwatt` provider so you can use Neuralwatt's hosted open-source models (DeepSeek V4.1 Flash, DeepSeek V4.1 Flash (Speed), Gemma 4, GLM-5.3, Kimi K3.1 Pro, MiMo-V2.6-Pro, Qwen3.8/4, and the nw-large/nw-flash/nw-small tracking aliases) in Pi. It also registers Neuralwatt's decision models (bison-1 and the nw-decision alias) as Pi classifier models. It:

1. Registers the provider at load time with a hardcoded catalog of public models, so Pi starts even when the API is unreachable or no key is configured.
2. On `session_start`, fetches the public `/v1/models` view and warns when Neuralwatt publishes models the static list lacks.
3. `/neuralwatt:models` lists every model with capabilities and pricing.
4. `/neuralwatt:quota` shows credit balance, monthly usage (cost, requests, tokens, energy in kWh), and subscription or key-allowance details.

## Usage

Select a model:

```
/model neuralwatt/kimi-k3.1-pro
```

List models:

```
/neuralwatt:models
```

Check quota:

```
/neuralwatt:quota
```

## How It Works

### Provider registration

`pi.registerProvider("neuralwatt", config)` runs at load time. The config sets:

- `baseUrl`: `https://api.neuralwatt.com/v1`, the OpenAI-compatible endpoint
- `apiKey`: `$NEURALWATT_API_KEY`, which Pi resolves from auth.json, the environment, or CLI flags
- `api`: `openai-completions`
- `authHeader: true`, so Pi sends `Authorization: Bearer <key>`
- `headers`: `Referer` and `X-Title`, which Neuralwatt's gateway uses for client attribution (same convention as OpenRouter)
- `models`: the static catalog

Model requests use the platform `fetch`, which ignores `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`. Proxied environments (common on managed corporate machines) are unsupported; use a transparent proxy or a VPN.

### Static catalog

The catalog comes from Neuralwatt's `/v1/models` metadata. Pricing is per million tokens.

| Model | Context | Reasoning | Vision | In / Out (per 1M) |
|-------|---------|-----------|--------|--------------------|
| deepseek-v4.1-flash | 1M | yes | yes | $0.15 / $0.60 |
| deepseek-v4.1-flash-speed | 1M | yes | yes | $0.15 / $0.60 |
| gemma-4-31b | 256K | yes | yes | $0.144 / $0.42 |
| glm-5.3 | 1M | yes | — | $1.45 / $4.50 |
| glm-5.3-flash | 1M | yes | yes | $0.15 / $0.50 |
| kimi-k3.1-pro | 1M | yes | yes | $2.00 / $10.00 |
| mimo-v2.6-pro | 1M | yes | yes | $0.435 / $0.87 |
| nw-large | 1M | yes | yes | $2.00 / $10.00 |
| nw-flash | 1M | yes | yes | $0.15 / $0.60 |
| nw-small | 1M | yes | yes | $0.06 / $0.36 |
| qwen4-35b | 1M | yes | yes | $0.06 / $0.36 |
| qwen4-35b-fast | 1M | no | yes | $0.06 / $0.36 |
| qwen-3.8-27b | 256K | yes | yes | $0.45 / $3.20 |

`qwen4-35b` pairs with a `-fast` variant that shares its checkpoint and pricing. The gateway keeps thinking off on `qwen4-35b-fast` unless a request sends an effort, so the entry is non-reasoning and pi sends none; select `qwen4-35b` for thinking. The nw-* ids are Neuralwatt's tracking aliases: first-class selectable ids that follow the catalog's current model per size tier (nw-large currently tracks Kimi K3.1 Pro, nw-flash DeepSeek V4.1 Flash, nw-small Qwen4 35B) with notice before each move, and they match the tracked model's pricing, limits, and reasoning behavior. `/model` labels each alias `tracks <model>`, so a search for the tracked model also finds the alias. The aliases have rank 1, so a fuzzy `--model` pattern or a near-equal search match picks the concrete model first. An exact alias id still selects the alias. `glm-5.3-flash` is the exception: a reasoning fast variant (exited preview 2026-09-11) with native vision at its own pricing. `glm-5.3` remains a gated preview with no fast variant, `kimi-k3.1-pro` is a multimodal reasoning model with no fast variant, and `qwen-3.8-27b` is a dense VL model with no fast variant. DeepSeek V4.1 Flash has vision, and `deepseek-v4.1-flash-speed` serves that checkpoint on a private-preview dedicated lane (few sessions at the engine's solo decode rate) with the same pricing. Gemma has no listed fast variant; its catalog metadata lists reasoning support and direct probes confirm levels through `xhigh` are accepted and `none` disables it. Flex siblings are not separate entries because `/neuralwatt:flex` selects that service tier without changing the model id. The K2.5 and K2.6 families were removed from `/v1/models` (K2.5 ids now return HTTP 410 "has been deprecated"), and Qwen3.5, Qwen3.6, GLM-5.2, DeepSeek V4 Flash, Kimi K2.7, and Kimi K3 dropped from the catalog, so their entries were removed to mirror the live list.

### Static decision catalog

The catalog also publishes decision models. They do not chat: `/v1/chat/completions` rejects them with HTTP 400 and points at `POST /v1/systemone`. The extension registers them as Pi classifier models on the `typesafe-system-one` api, so they never appear in `/model`. Reach them from a `codemode` script with `models.getModelOfType("classifier", "neuralwatt", "bison-1")` and run them with `models.classify()`.

Pi resolves `@earendil-works/pi-ai` imports in an extension to a fixed set of virtual modules that excludes api implementations, so a provider that is not built into Pi must supply its own `classify`. `src/systemone.ts` is that implementation: it posts `{model, state, questions}` to `/v1/systemone`, rewrites public `bool` questions to the gateway's wire-level `noul` type, reads `answer.noul` back as a probability, and prices the reported `{input_tokens, output_tokens}` usage from the model's catalog entry.

| Model | Context | Reasoning | Vision | In / Out (per 1M) |
|-------|---------|-----------|--------|--------------------|
| nw-decision | 64K | no | — | $0.18 / $0.00 |
| bison-1 | 64K | no | — | $0.18 / $0.00 |

No decision entry bills output tokens, because the models emit no generated tokens; cached input costs $0.018 per million. The registered context window is the catalog's per-question limit: bison-1 (Base Labs' 31B model) and nw-decision allow 64K tokens per question and 128K per request. The catalog advertises image input for bison-1, but the System One path here sends text state only, so the entry lists text input. `nw-decision` is a tracking alias for the decision tier: the catalog reports the same huggingface id (`baselabs/bison-1`), capabilities, limits, and price. Its previous target, mammoth-1, dropped from the catalog, so that entry was removed.

### Startup staleness check

On `session_start`, if a Neuralwatt key is configured, the extension fetches the unauthenticated `/v1/models` view. When the live catalog contains selectable models the static lists lack, Pi shows a warning once per session. Both the chat list and the decision list count as known. `-flex` siblings are ignored because the flex toggle already represents them. A network error or non-OK response skips the warning and logs one `console.debug` diagnostic containing the provider and the error or HTTP status; no UI warning is shown for a failed check, and flex-capable discovery still runs. Both requests run in the background and in parallel, so they do not delay startup; the warning and the flex state arrive when the requests settle.

### Auth resolution

The key is resolved in this order:

1. `ctx.modelRegistry.getApiKeyForProvider("neuralwatt")` (Pi's auth.json and registered providers)
2. `process.env.NEURALWATT_API_KEY`

## Thinking levels

Reasoning models carry per-model `thinkingLevelMap` values verified by probing the gateway (see `.pi/skills/probe-model`). Two findings drive the maps as of the 2026-10 probe:

- Neuralwatt's gateway accepts `max` for the GLM and Kimi families, and it produces deeper reasoning than `xhigh` there. Where accepted, `xhigh` maps to `max` so pi's deepest tier engages the deepest thinking.
- Every reasoning model is disableable except the glm-5.3 family: `none` turns thinking off (verified 2026-09 for qwen-3.8-27b and 2026-12 for qwen4-35b). glm-5.3's catalog entry marks reasoning mandatory and the probe shows thinking output even at `none`, so its `off` level is hidden; glm-5.3-flash behaves the same (probed 2026-09).

| Model | off | minimal | low | medium | high | xhigh |
|-------|-----|---------|-----|--------|------|-------|
| deepseek-v4.1-flash | none | minimal | low | medium | high | xhigh |
| deepseek-v4.1-flash-speed | none | minimal | low | medium | high | xhigh |
| gemma-4-31b | none | minimal | low | medium | high | xhigh |
| glm-5.3 | — | minimal | low | medium | high | max |
| glm-5.3-flash | — | minimal | low | medium | high | max |
| kimi-k3.1-pro | none | minimal | low | medium | high | max |
| mimo-v2.6-pro | none | none | high | high | high | high |
| nw-large | none | minimal | low | medium | high | max |
| nw-flash | none | minimal | low | medium | high | xhigh |
| nw-small | none | minimal | low | medium | high | xhigh |
| qwen4-35b | none | minimal | low | medium | high | xhigh |
| qwen-3.8-27b | none | minimal | low | medium | high | xhigh |

The catalog aliases `max -> xhigh` for qwen-3.8-27b and qwen4-35b, so `xhigh` is their real deepest level; glm-5.3 and glm-5.3-flash alias `xhigh -> max`. The nw-* aliases carry the map of the model they currently track: nw-large aliases `xhigh -> max` like kimi-k3.1-pro, while nw-flash keeps `xhigh` and `max` distinct and nw-small aliases `max -> xhigh` like qwen4-35b. mimo-v2.6-pro supports only two real modes: its catalog `supported_efforts` are `none` and `high`, and its aliases collapse every other level (`minimal -> none`, `low`/`medium`/`xhigh`/`max -> high`), so pi's levels route onto those two modes and `minimal` behaves like `off`.

Neuralwatt returns thinking under a top-level `reasoning` field, not `reasoning_content`. Pi's openai-completions provider reads reasoning from any of `reasoning_content`, `reasoning`, or `reasoning_text`, so thinking parses and replays correctly with no special compat flag. `compat.supportsReasoningEffort` is `true` on every reasoning model so pi sends `reasoning_effort` on the wire.

The published pi-neuralwatt extension exposes only `medium` for Kimi/Qwen, but that restriction came from probing with the wrong key (`reasoning_content` instead of `reasoning`). Direct probes show the other listed levels are accepted and engage thinking. To re-verify a model after API changes:

```bash
.pi/skills/probe-model/scripts/probe_model.py kimi-k3.1-pro \
  --base-url https://api.neuralwatt.com/v1 -k $NEURALWATT_API_KEY
```

The probe checks `reasoning_content`, `reasoning`, and `reasoning_text`. Neuralwatt currently returns thinking through `reasoning`.

## Pi APIs Used

| API | Purpose |
|-----|---------|
| `pi.registerProvider("neuralwatt")` | Registers the provider, its chat models, its decision (classifier) models, and the System One classifier implementation |
| `pi.registerCommand("neuralwatt:flex")` | Toggles the flex pricing tier for the current model only; each model keeps its own setting for the Pi session |
| `pi.registerCommand("neuralwatt:models")` | Lists models with capabilities and pricing |
| `pi.registerCommand("neuralwatt:quota")` | Displays quota and energy usage |
| `pi.on("session_start")` | Public-catalog staleness check and flex-capable model discovery |
| `pi.on("before_provider_request")` | Adds `service_tier: "flex"` to requests when flex is enabled for the model |
| `pi.on("model_select")` | Notifies when a Neuralwatt model is selected and updates the flex badge |
| `pi.events.emit(FLEX_EVENT)` | Publishes flex state to the status bar |
| `ctx.modelRegistry.getApiKeyForProvider()` | Auth resolution from Pi's credential store |
| `ctx.ui.notify()` | Model list and quota display |

## Configuration

Configure your Neuralwatt API key with one of:

1. Environment variable: `export NEURALWATT_API_KEY=...`
2. Auth file: add to `$PI_CODING_AGENT_DIR/auth.json` (default `~/.pi/agent/auth.json`):
   ```json
   { "neuralwatt": { "type": "api_key", "key": "..." } }
   ```
3. CLI flag: `pi --model neuralwatt/kimi-k3.1-pro --api-key ...`
