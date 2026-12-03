# Fallback configuration and observability (v0.3.1–v0.3.5)

This document records what the v0.3.1 additions actually deliver, what live
rc.51 testing found they could not deliver, and the v0.3.2 / v0.3.5 corrections.
Read it before treating any of them as a production guarantee.

## What was missing in v0.3.0

1. Retryable statuses were the hard-coded constant `FALLBACK_STATUSES = [429, 502, 503, 504]` (`plugin.js`), with no `channelConfig` field, so the settings form could not change them.
2. A target that failed was excluded only within the current request (`state.attempted`). The next request re-selected it with unchanged weight — no cooldown.
3. The plugin had no logging API and successful failovers use `nativeResponse: true`, so no explicit fallback record existed. Only `response_model.returned_model` and upstream-side logs gave indirect clues.

## What v0.3.1 adds

| Option | Type | Default | Behaviour |
| --- | --- | --- | --- |
| `fallbackStatuses` | integer array (400–599, unique) | `[429, 502, 503, 504]` | Pre-output upstream statuses that trigger fallback. Invalid, empty or non-array values fall back to the defaults, so a bad config can never silently disable fallback. |
| `cooldownSeconds` | integer 0–600 | `0` (off) | Best-effort, in-process pause before reusing a target that returned a retryable status. |
| `fallbackTraceEnabled` | boolean | `false` | When a fallback chain **ultimately fails**, append `vmr_fallback` to the error message. |
| `fallbackWebhookUrl` | absolute http(s) string | `""` (off) | Best-effort **GET** notification (query parameters) of each fallback event through the host `utils.fetch`. |

All four are opt-in. With no new config, `convertRequest` / `convertResponse`
behave exactly as in v0.3.0 (22 pre-existing unit tests pass unchanged).

### 1. Configurable statuses — complete

`normalizeFallbackStatuses()` filters non-integers, out-of-range values and
duplicates; the validated list is stored in per-request `state` and read by
`convertResponse`. Config lives in `meta.channelConfig`, so New API renders it
in the channel settings form automatically. Status `400`/`401` remain
non-retryable unless explicitly listed.

### 2. Cooldown — best-effort only

The official Plugin API v1 contract states that plugin runtimes are pooled
across requests and that module variables must not retain arguments or nested
values after a hook returns. There is no key-value or persistent storage
exposed to relay hooks. Therefore a **reliable, shared cooldown is impossible
inside this plugin**.

The implementation is deliberately narrow:

- A module-level `Map` holds only plain scalars: `alias\u0000target -> clock value`. No request body, `ctx`, host object or nested value is retained.
- The clock uses host `utils.unixNow()` when available, else `Date.now()/1000`, else `0` (feature degrades to off). Only the **difference** between two readings is compared, so seconds vs milliseconds on the host does not matter.
- The table is bounded (256 entries) and self-prunes.
- If every candidate is cooling, the router falls back to its original choice, so cooldown can **never make an alias unavailable**.
- An entry is marked when `convertResponse` decides to fail over, i.e. on a retryable pre-output status.

Consequences, all intentional: not shared across instances or restarts; not
consistent under a pooled runtime that reuses different module instances; no
distributed coordination; not a circuit breaker. New API's channel-level
`auto_ban` remains the only gateway health mechanism. A real cooldown would
require host-side support (persistent plugin state), which is outside this
repository.

### 3. Fallback trace and events — corrected in v0.3.2 and v0.3.5

**What live rc.51 testing actually showed (three iterations).**

- v0.3.1 attached `vmr_fallback` as a sibling JSON field (`body.vmr_fallback`); the client never saw it.
- v0.3.2 appended it to `error.message` **inside the returned `{body}`**; the client still never saw it.
- A diagnostic build proved why: with `nativeResponse`, the host **ignores a `{body}` returned for a non-2xx reply** and honours only `{error}`/`{next}`. It also proved `ctx.state` and `ctx.config` were intact (`traceLen:1`, `traceEnabled:true`, `attempted:[vmr-fail,vmr-ok]`), so the state was never the problem.
- v0.3.5 therefore returns a `ConvertError` (`{error:{status,message,type?,code?}}`) and appends the trace to its message. Verified live on Chat, Anthropic Messages and Responses.

**Webhook root cause (also measured).** The host answers the call with
`utils.fetch is not available in convertResponse` — provider hooks have no
fetch at all, not merely no POST. The option is kept for hosts that expose it;
on rc.51 it is a no-op, and the failure is recorded on the trace as
`{ok:false,error}`.

Two channels are available:

- **Per-request trace in `state.fallbackTrace`**: one entry per hop with `alias`, `from`, `status`, `to`, `webhook` (the outcome of the notification attempt, when configured) and (when a clock exists) `at`. Bounded to 8 entries.
- **Terminal failure**: when `fallbackTraceEnabled` is true and the chain does not recover, the hook returns a `ConvertError` whose **message** ends with ` | vmr_fallback={alias,attempted,events}` (bounded to 4000 characters). The host reproduces that message for the client; a modified `{body}` would be discarded. Successful replies are **never** modified.
- **Optional webhook**: with `fallbackWebhookUrl` set, each fallback event is attempted as `GET {url}?plugin=virtual-model-router&event=fallback&alias=…&from=…&status=…&to=…&at=…` when the host exposes `utils.fetch` to provider hooks. **On rc.51 it does not** ("utils.fetch is not available in convertResponse"), so this is a no-op there; the attempt and its error are recorded on the trace.

> **Webhook latency caveat**: `utils.fetch` is synchronous. A slow or unreachable endpoint can add up to the host's per-call timeout to *every* failover hop. Keep it off unless the endpoint is fast and trusted; a failure is recorded on the trace but the added latency is not removed.

**Remaining hard limit**: a successful failover returns a 2xx upstream response
through `nativeResponse: true`; `convertResponse` is not called again, so the
plugin cannot decorate that response and cannot record the success in New API's
own consume logs. Gateway logs still show `attempt=1 / success` and
`returned_model` = the second target. To observe successful failovers, use the
optional webhook or upstream-side request logs. A truly first-class audit
record needs host support (a plugin log API or a metadata field the gateway
persists).

## Verification status

- `npm test`: 36/36 pass. `npm run check` passes.
- Unit tests cover custom statuses, invalid-config degradation, cooldown hit and expiry, "all cooling" safety, trace on JSON and non-JSON terminal failures, successful-response immutability, webhook GET emission/degradation, and direct-passthrough isolation.
- **Live rc.51, v0.3.1**: `fallbackStatuses` and `cooldownSeconds` passed end to end — a custom `[418]` triggered three-protocol fallback (including streaming), `429` stopped triggering once overridden, and 4/4 post-failure requests skipped the cooled target. The channel form rendered all four fields correctly. Trace and webhook failed.
- **Live rc.51, v0.3.5**: `fallbackTraceEnabled` now works — Chat, Anthropic Messages and Responses all returned a 503 whose message ended with the full `vmr_fallback` payload. The webhook was confirmed impossible on this host; its failure appears on the trace as `{ok:false,error:"utils.fetch is not available in convertResponse"}`.
- **Not verified**: the webhook against a host that does expose `fetch` to provider hooks, and any pricing/billing behaviour of the new options.

## Configuration example

```json
{
  "groups": { "auto-code": { "models": [ { "name": "model-a", "priority": 10, "weight": 70 }, { "name": "model-b", "priority": 10, "weight": 30 } ] } },
  "maxRetries": 1,
  "maxReplayBytes": 1048576,
  "fallbackStatuses": [429, 502, 503, 504, 529],
  "cooldownSeconds": 30,
  "fallbackTraceEnabled": true,
  "fallbackWebhookUrl": ""
}
```

`fallbackStatuses` and `cooldownSeconds` are independent: a status outside the
list never marks a cooldown; a status inside the list marks one only when
`cooldownSeconds > 0`.


## v0.4.3: long-context replay and terminal reasons

- Default replay limit is 1 MiB (1048576 bytes), configurable up to 4 MiB (4194304 bytes). It is measured after protocol conversion and image policy in UTF-8 bytes. Explicit legacy caps remain honored; increase them if needed. Host state and request size limits still apply.
- Every eligible failure marks the target cooling before checking replay availability or retry budget. The expiration uses the larger of the configured duration and a valid Retry-After header (seconds or HTTP date), bounded to 600 seconds. A configured zero still disables cooldown. The host pools runtimes, so this remains best-effort, not shared circuit-breaker state. The provider hook API has no persistent KV store.
- With tracing enabled, retryable terminal failures include `terminalReason`: `retries_disabled`, `replay_disabled`, `replay_body_too_large`, `retry_budget_exhausted` or `no_eligible_candidate`. Successful responses remain native. A trace includes only bounded upstream rate-limit metadata, not raw error bodies or headers.
- Cooldown never blocks every eligible candidate; when all are cooling the router still chooses the highest-priority eligible model. Priority -1 is a separate hard disable.
