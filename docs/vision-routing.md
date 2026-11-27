# Vision-aware routing (v0.4.0)

This document explains why image requests used to fail without a fallback and
what v0.4.0 changes. Read it before relying on image routing in production.

## Why a text-only target used to fail the request outright

Three separate limits combined:

1. **Fallback was status-driven only.** `convertResponse` failed over on
   `fallbackStatuses`, default `[429, 502, 503, 504]`. A model that cannot read
   images normally answers **400** (`Invalid content type. image_url is only
   supported by certain models.`), which was terminal by design.
2. **Replay was size-capped.** `replayBody` was only kept when the whole request
   stayed under `maxReplayBytes` (32KB default). A base64 image is usually far
   larger, so even a status that *was* retryable could not be replayed.
3. **Selection had no capability model.** `name/priority/weight` was all the
   plugin knew, so weighted sampling could send an image to a text-only target
   on any request.

Adding `400` to `fallbackStatuses` would not have fixed it: the next hop was
another blind weighted pick, and every unrelated 400 (bad parameters, context
length, moderation) would have been retried and possibly double-billed.

## What v0.4.0 does

### 1. Declare capability

```json
{ "name": "gpt-4o", "priority": 10, "weight": 30, "vision": true }
```

`vision` defaults to `false`. In the table editor it is a column.

### 2. Detect images before routing

`convertRequest` counts `image_url`, `input_image` and `image` parts across all
Chat messages. RelayKit normalises Anthropic Messages and Responses payloads to
Chat before the plugin runs, so one detection covers all three client routes.

### 3. Route inside the vision pool

If the request has images and at least one candidate has `vision: true`, the
candidate pool for that request is reduced to vision candidates. Weighted
sampling and cooldown apply within that pool only.

### 4. Apply the policy when there is no vision candidate

`imagePolicy` is channel-level and can be overridden per group:

| Value | Behaviour |
| --- | --- |
| `error` (default) | Fail the request with an explicit message naming the alias and image count. Nothing is silently dropped. |
| `strip` | Replace every image part with one text placeholder per message (`[image omitted: the routed model does not support image input]`), then route the text-only body normally. |

`strip` is lossy by definition: the upstream model never sees the image. Prefer
`error` when a dropped attachment would produce a misleading answer.

### 5. Choose the detection scope (v0.4.1)

`imageDetection` decides which messages count as image-bearing:

| Value | Behaviour |
| --- | --- |
| `all` (default) | Scan every message. A conversation that once carried an image keeps using vision targets, so follow-up questions still see the picture. |
| `latest` | Count only the last user message. Images in earlier turns are replaced by the placeholder **before** routing, so a text-only follow-up returns to text targets without sending an image part to a text-only upstream. |

`latest` is the right choice when images are one-shot attachments and the
conversation is long; `all` is the right choice when the user will keep asking
about the image. The trade-off is unavoidable: a text-only model cannot answer
questions about an image it never received.

### 6. Retry only capability-shaped failures

A `400`/`422` whose body explicitly mentions image/vision capability (for
example `image_url is only supported`, `does not support vision`,
`不支持图片输入`) triggers one fallback **inside the vision pool**. The trace
event carries `reason: "image_unsupported"`.

Generic `400`/`422` replies remain terminal. This is deliberate: retrying them
would mask real client errors and may bill a second upstream call.

## Limits

- **Vision-to-vision retry still replays the original body.** A base64 image
  above `maxReplayBytes` cannot be retried. `strip` is immune because the
  stripped body is small.
- **No image-to-text conversion.** Provider hooks have no `utils.fetch` on
  rc.51 (`utils.fetch is not available in convertResponse`), so the plugin
  cannot call a vision model to describe the image. The only in-plugin options
  are routing to a vision target or stripping.
- **No per-target capability probing.** `vision` is declared, not discovered.
  A wrong flag surfaces as a capability-shaped 400, which now retries once
  inside the pool and otherwise returns the upstream error.
- **`imageDetection: "latest"` breaks image follow-ups.** Once an earlier
  turn's image is replaced by the placeholder, no candidate can answer
  questions about it. Choose `all` when the conversation will reference the
  image again.

## Diagnosing

Enable `fallbackTraceEnabled` and read the terminal error suffix:

```
... | vmr_fallback={"alias":"auto-code","attempted":["vision-a","vision-b"],"events":[{"alias":"auto-code","from":"vision-a","status":400,"to":"vision-b","reason":"image_unsupported"}]}
```

- `reason` absent: ordinary status fallback.
- `reason: "image_unsupported"`: capability-shaped 400/422 inside the vision pool.
- No trace but an immediate 400: the request never reached a retryable state —
  check `vision` flags and `imagePolicy`, and confirm the request body really
  contains image parts after RelayKit conversion.
