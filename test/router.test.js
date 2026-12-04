import test from "node:test";
import assert from "node:assert/strict";
import { meta, normalizeGroup, chooseModel, convertRequest, convertResponse, resolveModelGroups, normalizeFallbackStatuses, normalizeImagePolicy, normalizeImageDetection, isImageUnsupportedError } from "../plugin.js";

const groups = {
  "auto-code": {
    models: [
      { name: "model-a", priority: 10, weight: 70 },
      { name: "model-b", priority: 10, weight: 30 },
      { name: "model-c", priority: 5, weight: 100 }
    ]
  }
};
const ctx = (config = {}) => ({
  config: { groups, maxRetries: 1, maxReplayBytes: 32768, ...config }
});
const req = (stream = false) => ({
  model: "auto-code",
  stream,
  body: {
    model: "auto-code", stream,
    messages: [{ role: "user", content: "hello" }],
    tools: [{
      type: "function",
      function: { name: "ping", parameters: { type: "object", properties: {} } }
    }]
  }
});

test("manifest exposes Chat, Playground, Anthropic Messages and Responses routes through Chat", () => {
  assert.equal(meta.apiVersion, 1);
  assert.equal(meta.version, "0.4.4");
  assert.deepEqual(meta.models, ["auto-code"]); // rc.51 channel picker expects a non-empty models array
  assert.deepEqual(meta.relay, [
    {
      incoming_path: "/v1/chat/completions",
      upstream_path: "/v1/chat/completions",
      converter: "plugin"
    },
    {
      incoming_path: "/pg/chat/completions",
      upstream_path: "/v1/chat/completions",
      converter: "plugin"
    },
    {
      incoming_path: "/v1/messages",
      upstream_path: "/v1/chat/completions",
      converter: "anthropic_messages_to_openai_chat_completions+plugin"
    },
    {
      incoming_path: "/v1/responses",
      upstream_path: "/v1/chat/completions",
      converter: "openai_responses_to_openai_chat_completions+plugin"
    }
  ]);
  assert.equal(meta.channelConfig.properties.editorMode.default, "json");
  const rows = meta.channelConfig.properties.routes;
  assert.equal(rows.type, "array");
  assert.deepEqual(Object.keys(rows.items.properties), ["alias", "name", "priority", "weight", "vision"]);
  assert.equal(rows.items.properties.vision.default, false);
  assert.deepEqual(meta.channelConfig.properties.imagePolicy.enum, ["error", "strip"]);
  assert.equal(meta.channelConfig.properties.imagePolicy.default, "error");
  assert.deepEqual(meta.channelConfig.properties.imageDetection.enum, ["all", "latest"]);
  assert.equal(meta.channelConfig.properties.imageDetection.default, "all");
  assert.deepEqual(rows.visibleWhen.editorMode, ["table"]);
  assert.deepEqual(meta.channelConfig.properties.groups.visibleWhen.editorMode, ["json"]);
  const cfg = meta.channelConfig.properties;
  assert.deepEqual(cfg.fallbackStatuses.default, [429, 502, 503, 504]);
  assert.equal(cfg.fallbackStatuses.items.type, "integer");
  assert.equal(cfg.fallbackStatuses.items.minimum, 400);
  assert.equal(cfg.fallbackStatuses.items.maximum, 599);
  assert.ok(cfg.fallbackStatuses.items.title, "ConfigField.items requires a title");
  assert.equal(cfg.fallbackStatuses.uniqueItems, true);
  assert.equal(cfg.cooldownSeconds.default, 0);
  assert.equal(cfg.fallbackTraceEnabled.default, false);
  assert.equal(cfg.fallbackWebhookUrl.default, "");
});
test("all client protocols share the same canonical Chat routing core", () => {
  const singleTarget = { "auto-code": { models: [{ name: "model-only" }] } };
  for (const path of ["/v1/chat/completions", "/pg/chat/completions", "/v1/messages", "/v1/responses"]) {
    const request = req(true);
    const result = convertRequest({ ...ctx({ groups: singleTarget }), path }, request);
    assert.equal(result.path, "/v1/chat/completions", path);
    assert.equal(result.body.model, "model-only", path);
    assert.equal(result.body.messages[0].content, "hello", path);
    assert.equal(result.stream, true, path);
    assert.equal(result.nativeResponse, true, path);
    assert.equal(result.state.alias, "auto-code", path);
  }
});

test("direct real-model passthrough is shared across all client routes", () => {
  for (const path of ["/v1/chat/completions", "/pg/chat/completions", "/v1/messages", "/v1/responses"]) {
    const request = req(false);
    request.model = "openrouter/free";
    request.body.model = "openrouter/free";
    const result = convertRequest({ ...ctx(), path }, request);
    assert.equal(result.path, "/v1/chat/completions", path);
    assert.equal(result.body.model, "openrouter/free", path);
    assert.equal(result.state.direct, true, path);
    assert.equal(result.state.maxRetries, 0, path);
  }
});

test("validates alias, duplicates, cycles and positive traffic", () => {
  assert.equal(normalizeGroup(groups, "auto-code").length, 3);
  assert.throws(() => normalizeGroup(groups, "missing"), /not configured/);
  assert.throws(() => normalizeGroup({ x: { models: [{ name: "a" }, { name: "a" }] } }, "x"), /duplicate/);
  assert.throws(() => normalizeGroup({ x: { models: [{ name: "x" }] } }, "x"), /must differ/);
  assert.throws(() => normalizeGroup({ x: { models: [{ name: "a", weight: 0 }] } }, "x"), /positive weight/);
});
test("priority dominates weight, then weighted 70:30 sampling", () => {
  const m = normalizeGroup(groups, "auto-code");
  assert.equal(chooseModel(m, [], 0.1).name, "model-a");
  assert.equal(chooseModel(m, [], 0.699).name, "model-a");
  assert.equal(chooseModel(m, [], 0.7).name, "model-b");
  assert.equal(chooseModel(m, [], 0.99).name, "model-b");
  assert.equal(chooseModel(m, ["model-a", "model-b"]).name, "model-c");
  assert.equal(chooseModel(m, ["model-a", "model-b", "model-c"]), null);
});
test("disabled and zero-weight candidates are excluded", () => {
  const m = normalizeGroup({ x: { models: [
    { name: "a", priority: 100, weight: 0 },
    { name: "b", priority: 50, enabled: false },
    { name: "c", priority: 1, weight: 1 }
  ] } }, "x");
  assert.equal(chooseModel(m).name, "c");
});
test("rewrites only the upstream model and preserves tools", () => {
  const request = req(true);
  const result = convertRequest(ctx({ maxRetries: 0 }), request);
  assert.ok(["model-a", "model-b"].includes(result.body.model));
  assert.equal(result.body.tools[0].function.name, "ping");
  assert.equal(result.stream, true);
  assert.equal(result.nativeResponse, true);
  assert.equal(request.body.model, "auto-code");
  assert.equal(result.state.replayBody, null);
});
test("pre-output HTTP 429 falls back once, but not twice", () => {
  const first = convertRequest(ctx(), req(true));
  const second = convertResponse({ state: first.state }, {
    status: 429, body: '{"error":{"message":"limited"}}'
  });
  assert.ok(second.next);
  assert.notEqual(second.next.body.model, first.body.model);
  assert.equal(second.next.nativeResponse, true);
  const last = convertResponse({ state: second.state }, {
    status: 503, body: '{"error":{"message":"down"}}'
  });
  assert.equal(last.next, undefined);
  assert.equal(last.body.error.message, "down");
});
test("does not switch on HTTP 400 or 401", () => {
  const first = convertRequest(ctx(), req());
  for (const status of [400, 401]) {
    const out = convertResponse({ state: first.state }, {
      status, body: '{"error":{"message":"invalid"}}'
    });
    assert.equal(out.next, undefined);
    assert.equal(out.body.error.message, "invalid");
  }
});
test("large requests are never replayed", () => {
  const request = req();
  request.body.messages[0].content = "x".repeat(50000);
  const first = convertRequest(ctx(), request);
  assert.equal(first.state.replayBody, null);
  const out = convertResponse({ state: first.state }, {
    status: 503, body: '{"error":{"message":"failed"}}'
  });
  assert.equal(out.next, undefined);
});
test("rejects model_mapping hiding the alias", () => {
  const request = req();
  request.model = "mapped-upstream";
  assert.throws(() => convertRequest(ctx(), request), /model_mapping/);
});

const tableRows = [
  { alias: "auto-code", name: "model-a", priority: 10, weight: 70 },
  { alias: "auto-code", name: "model-b", priority: 10, weight: 30 },
  { alias: "auto-code", name: "model-c", priority: 5, weight: 100 },
  { alias: "auto-chat", name: "model-d", priority: 1, weight: 1 }
];

test("visual table builds multiple groups without changing routing semantics", () => {
  const config = { editorMode: "table", routes: tableRows };
  const parsed = resolveModelGroups(config);
  assert.deepEqual(normalizeGroup(parsed, "auto-code"), normalizeGroup(groups, "auto-code"));
  assert.equal(normalizeGroup(parsed, "auto-chat")[0].name, "model-d");
  const request = convertRequest(ctx(config), req());
  assert.ok(["model-a", "model-b"].includes(request.body.model));
  assert.equal(request.state.models.length, 3);
});

test("existing groups JSON remains compatible when mode is omitted", () => {
  assert.equal(resolveModelGroups({ groups }), groups);
  assert.equal(resolveModelGroups({ editorMode: "json", groups, routes: tableRows }), groups);
});

test("switching to table mode uses only table rows, not stale JSON", () => {
  const result = convertRequest(ctx({
    editorMode: "table",
    routes: [{ alias: "auto-code", name: "table-only", priority: 1, weight: 1 }],
    groups
  }), req());
  assert.equal(result.body.model, "table-only");
});

test("table mode rejects missing or malformed routing data", () => {
  assert.deepEqual(Object.keys(resolveModelGroups({ editorMode: "table" })), []);
  assert.throws(() => resolveModelGroups({ editorMode: "table", routes: [{ name: "bad" }] }), /alias must be non-empty/);
  assert.throws(() => resolveModelGroups({ editorMode: "table", routes: {} }), /must be an array/);
  assert.throws(() => resolveModelGroups({ editorMode: "nope", groups }), /unknown virtual model editor mode/);
  const duplicate = { editorMode: "table", routes: [
    { alias: "auto-code", name: "a" }, { alias: "auto-code", name: "a" }
  ] };
  assert.throws(() => normalizeGroup(resolveModelGroups(duplicate), "auto-code"), /duplicate candidate/);
});

test("table disabled target has zero weight and fallback keeps priority order", () => {
  const selected = normalizeGroup(resolveModelGroups({
    editorMode: "table",
    routes: [
      { alias: "auto-code", name: "disabled", priority: 20, weight: 0 },
      { alias: "auto-code", name: "primary", priority: 10, weight: 1 },
      { alias: "auto-code", name: "fallback", priority: 5, weight: 1 }
    ]
  }), "auto-code");
  assert.equal(chooseModel(selected).name, "primary");
  assert.equal(chooseModel(selected, ["primary"]).name, "fallback");
});

test("unmapped real model bypasses virtual selection and retains request fields", () => {
  const request = req(false);
  request.model = "openrouter/free";
  request.body.model = "openrouter/free";
  const out = convertRequest(ctx({ editorMode: "table", routes: tableRows }), request);
  assert.equal(out.body.model, "openrouter/free");
  assert.deepEqual(out.body.messages, request.body.messages);
  assert.deepEqual(out.body.tools, request.body.tools);
  assert.equal(out.nativeResponse, true);
  assert.equal(out.state.direct, true);
  assert.equal(out.state.maxRetries, 0);
  assert.equal(request.body.model, "openrouter/free");
});

test("direct passthrough also works with JSON, empty table and no groups", () => {
  const request = req(true);
  request.model = "nvidia/nemotron-3.5-super-vl:free";
  request.body.model = request.model;
  for (const config of [
    { groups },
    { editorMode: "table", routes: [] },
    { editorMode: "table" },
    {}
  ]) {
    const result = convertRequest(ctx(config), request);
    assert.equal(result.body.model, request.model);
    assert.equal(result.stream, true);
    assert.equal(result.state.direct, true);
  }
});

test("virtual group takes precedence over direct passthrough", () => {
  const result = convertRequest(ctx({ editorMode: "table", routes: tableRows }), req());
  assert.ok(["model-a", "model-b"].includes(result.body.model));
  assert.equal(result.state.direct, undefined);
});

test("malformed configured virtual group fails closed, not direct", () => {
  assert.throws(
    () => convertRequest(ctx({
      editorMode: "table",
      routes: [{ alias: "auto-code", name: "broken", weight: 0 }]
    }), req()),
    /positive weight/
  );
});

test("direct upstream errors do not switch into virtual fallback targets", () => {
  const request = req(false);
  request.model = "openrouter/free";
  request.body.model = request.model;
  const first = convertRequest(ctx(), request);
  const result = convertResponse({ state: first.state }, {
    status: 429,
    body: '{"error":{"message":"no quota"}}'
  });
  assert.equal(result.next, undefined);
  assert.equal(result.body.error.message, "no quota");
});

test("request-model mismatch remains denied for direct calls", () => {
  const request = req();
  request.model = "openrouter/free";
  request.body.model = "nvidia/nemotron-3.5-super-vl:free";
  assert.throws(() => convertRequest(ctx(), request), /model_mapping/);
});

// ---- 0.3.1: configurable statuses, best-effort cooldown, fallback trace ----

// Distinct priorities make target selection deterministic regardless of Math.random.
const prioGroups = (alias) => ({ [alias]: { models: [
  { name: "prio-high", priority: 10, weight: 1 },
  { name: "prio-low", priority: 5, weight: 1 }
] } });
const prioReq = (alias) => ({
  model: alias, stream: false,
  body: { model: alias, stream: false, messages: [{ role: "user", content: "hi" }] }
});
const prioCtx = (alias, config = {}) => ({ config: { groups: prioGroups(alias), maxRetries: 1, maxReplayBytes: 32768, ...config } });

// Inject a controllable host clock; clean up so it never leaks between tests.
function withClock(t, fn) {
  const saved = globalThis.utils;
  globalThis.utils = { unixNow: () => t };
  try { return fn(); } finally {
    if (saved === undefined) delete globalThis.utils; else globalThis.utils = saved;
  }
}

test("normalizeFallbackStatuses validates and defaults", () => {
  assert.deepEqual(normalizeFallbackStatuses(undefined), [429, 502, 503, 504]);
  assert.deepEqual(normalizeFallbackStatuses([]), [429, 502, 503, 504]);
  assert.deepEqual(normalizeFallbackStatuses("bad"), [429, 502, 503, 504]);
  assert.deepEqual(normalizeFallbackStatuses([399, 600, "429", null]), [429, 502, 503, 504]);
  assert.deepEqual(normalizeFallbackStatuses([418, 429, 418, 503]), [418, 429, 503]);
  assert.deepEqual(normalizeFallbackStatuses([500]), [500]);
});

test("configurable retryable statuses are honoured; defaults change accordingly", () => {
  const a = "cfg-status-custom";
  const first = convertRequest(prioCtx(a, { fallbackStatuses: [418] }), prioReq(a));
  assert.equal(first.body.model, "prio-high");
  const hit = convertResponse({ state: first.state }, { status: 418, body: '{"error":{"message":"teapot"}}' });
  assert.ok(hit.next, "418 must trigger fallback when configured");
  assert.equal(hit.next.body.model, "prio-low");
  const miss = convertResponse({ state: first.state }, { status: 429, body: '{"error":{"message":"limited"}}' });
  assert.equal(miss.next, undefined, "429 must NOT trigger fallback once overridden");
  assert.equal(miss.body.error.message, "limited");
});

test("default behaviour is unchanged when new options are absent", () => {
  const a = "cfg-status-default";
  const first = convertRequest(prioCtx(a), prioReq(a));
  assert.deepEqual(first.state.fallbackStatuses, [429, 502, 503, 504]);
  assert.equal(first.state.cooldownSeconds, 0);
  assert.equal(first.state.fallbackTraceEnabled, false);
  assert.equal(first.state.fallbackWebhookUrl, "");
  assert.deepEqual(first.state.fallbackTrace, []);
  for (const s of [429, 502, 503, 504]) {
    assert.ok(convertResponse({ state: first.state }, { status: s, body: '{"error":{"message":"x"}}' }).next);
  }
  for (const s of [400, 401, 404, 500]) {
    assert.equal(convertResponse({ state: first.state }, { status: s, body: '{"error":{"message":"x"}}' }).next, undefined);
  }
});

test("invalid cooldownSeconds / status config degrades safely", () => {
  const a = "cfg-invalid";
  const first = convertRequest(prioCtx(a, { cooldownSeconds: 9999, fallbackStatuses: [1, 2, 3] }), prioReq(a));
  assert.equal(first.state.cooldownSeconds, 0);
  assert.deepEqual(first.state.fallbackStatuses, [429, 502, 503, 504]);
  assert.equal(first.body.model, "prio-high");
});

test("best-effort cooldown skips a recently failed target, then recovers", () => {
  const a = "cfg-cooldown-recover";
  const config = { cooldownSeconds: 30 };
  // T=1000: first request picks prio-high; a 429 marks it cooling and falls back.
  const first = withClock(1000, () => convertRequest(prioCtx(a, config), prioReq(a)));
  assert.equal(first.body.model, "prio-high");
  const fall = withClock(1000, () => convertResponse({ state: first.state }, {
    status: 429, body: '{"error":{"message":"limited"}}'
  }));
  assert.equal(fall.next.body.model, "prio-low");
  // T=1005: a NEW request must avoid prio-high while cooling.
  const second = withClock(1005, () => convertRequest(prioCtx(a, config), prioReq(a)));
  assert.equal(second.body.model, "prio-low");
  // T=1040: cooldown expired, prio-high is eligible again.
  const third = withClock(1040, () => convertRequest(prioCtx(a, config), prioReq(a)));
  assert.equal(third.body.model, "prio-high");
});

test("cooldown is disabled by default and cannot make an alias unavailable", () => {
  const a = "cfg-cooldown-all";
  const config = { cooldownSeconds: 60 };
  // Mark both targets cooling via two chains, then ensure a request still resolves.
  withClock(2000, () => {
    const f1 = convertRequest(prioCtx(a, config), prioReq(a));
    const r1 = convertResponse({ state: f1.state }, { status: 503, body: '{"error":{"message":"down"}}' });
    const r2 = convertResponse({ state: r1.state }, { status: 503, body: '{"error":{"message":"down"}}' });
    assert.equal(r2.next, undefined, "maxRetries caps the chain");
  });
  const next = withClock(2001, () => convertRequest(prioCtx(a, config), prioReq(a)));
  assert.ok(next.body.model === "prio-high" || next.body.model === "prio-low",
    "with all targets cooling, the router still returns a candidate");
  // Without cooldown configured, no clock is consulted at all.
  const plain = convertRequest(prioCtx("cfg-cooldown-off"), prioReq("cfg-cooldown-off"));
  assert.equal(plain.state.cooldownSeconds, 0);
});

test("fallback trace accumulates in state and is exposed on terminal failure", () => {
  const a = "cfg-trace";
  const config = { fallbackTraceEnabled: true };
  const first = convertRequest(prioCtx(a, config), prioReq(a));
  const second = convertResponse({ state: first.state }, { status: 429, body: '{"error":{"message":"limited"}}' });
  assert.equal(second.state.fallbackTrace.length, 1);
  assert.equal(second.state.fallbackTrace[0].from, "prio-high");
  assert.equal(second.state.fallbackTrace[0].to, "prio-low");
  assert.equal(second.state.fallbackTrace[0].status, 429);
  const last = convertResponse({ state: second.state }, { status: 503, body: '{"error":{"message":"down"}}' });
  assert.equal(last.next, undefined);
  // With nativeResponse the host ignores a non-2xx {body}; only {error} is used,
  // so the trace rides at the end of the ConvertError message.
  assert.equal(last.body, undefined);
  assert.equal(last.error.status, 503);
  assert.ok(last.error.message.startsWith("down | vmr_fallback="));
  const payload = JSON.parse(last.error.message.slice(last.error.message.indexOf("vmr_fallback=") + "vmr_fallback=".length));
  assert.equal(payload.alias, a);
  assert.deepEqual(payload.attempted, ["prio-high", "prio-low"]);
  assert.equal(payload.events.length, 1);
});

test("trace also attaches when the upstream reply is non-JSON", () => {
  const a = "cfg-trace-nonjson";
  const first = convertRequest(prioCtx(a, { fallbackTraceEnabled: true }), prioReq(a));
  const fall = convertResponse({ state: first.state }, { status: 429, body: "rate limited" });
  assert.ok(fall.next);
  const last = convertResponse({ state: fall.state }, { status: 503, body: "<html>down</html>" });
  assert.equal(last.next, undefined);
  assert.equal(last.error.status, 503);
  const payload = JSON.parse(last.error.message.slice(last.error.message.indexOf("vmr_fallback=") + "vmr_fallback=".length));
  assert.deepEqual(payload.attempted, ["prio-high", "prio-low"]);
  assert.equal(payload.events.length, 1);
});

test("successful fallback keeps the native upstream body unmodified", () => {
  const a = "cfg-trace-success";
  const first = convertRequest(prioCtx(a, { fallbackTraceEnabled: true }), prioReq(a));
  const fall = convertResponse({ state: first.state }, { status: 429, body: '{"error":{"message":"limited"}}' });
  assert.ok(fall.next);
  // A successful upstream reply after failover is handed back verbatim.
  const ok = convertResponse({ state: fall.state }, { status: 200, body: '{"choices":[{"message":{"content":"ok"}}]}' });
  assert.deepEqual(ok.body, { choices: [{ message: { content: "ok" } }] });
  assert.equal(ok.body.vmr_fallback, undefined);
});

test("trace is off by default, so error responses are byte-compatible", () => {
  const a = "cfg-trace-default";
  const first = convertRequest(prioCtx(a), prioReq(a));
  const last = convertResponse({ state: first.state }, { status: 500, body: '{"error":{"message":"boom"}}' });
  assert.equal(last.body.error.vmr_fallback, undefined);
  assert.deepEqual(last.body.error, { message: "boom" });
});

test("optional webhook emits a best-effort event and never throws", () => {
  const a = "cfg-webhook";
  const calls = [];
  const saved = globalThis.utils;
  globalThis.utils = {
    unixNow: () => 3000,
    fetch: (r) => { calls.push(r); return { status: 200, headers: {}, body: {} }; }
  };
  try {
    const first = convertRequest(prioCtx(a, { fallbackWebhookUrl: "https://example.com/hook" }), prioReq(a));
    const fall = convertResponse({ state: first.state }, { status: 429, body: '{"error":{"message":"limited"}}' });
    assert.ok(fall.next);
    assert.equal(calls.length, 1);
    // Provider hooks cannot POST; the event must be a GET with query params.
    assert.equal(calls[0].method, "GET");
    assert.equal(calls[0].body, undefined);
    const u = new URL(calls[0].url);
    assert.equal(u.origin + u.pathname, "https://example.com/hook");
    assert.equal(u.searchParams.get("plugin"), "virtual-model-router");
    assert.equal(u.searchParams.get("event"), "fallback");
    assert.equal(u.searchParams.get("status"), "429");
    assert.equal(u.searchParams.get("alias"), a);
    // The hook outcome is observable on the accumulated trace.
    assert.equal(fall.state.fallbackTrace[0].webhook.ok, true);
    assert.equal(fall.state.fallbackTrace[0].webhook.status, 200);
  } finally {
    if (saved === undefined) delete globalThis.utils; else globalThis.utils = saved;
  }
});

test("webhook without a host fetch capability degrades silently", () => {
  const a = "cfg-webhook-no-fetch";
  const saved = globalThis.utils;
  delete globalThis.utils;
  try {
    const first = convertRequest(prioCtx(a, { fallbackWebhookUrl: "https://example.com/hook" }), prioReq(a));
    const fall = convertResponse({ state: first.state }, { status: 429, body: '{"error":{"message":"limited"}}' });
    assert.ok(fall.next, "fallback still works without webhook support");
  } finally {
    if (saved === undefined) delete globalThis.utils; else globalThis.utils = saved;
  }
});

test("invalid webhook URL is ignored", () => {
  const a = "cfg-webhook-badurl";
  const calls = [];
  const saved = globalThis.utils;
  globalThis.utils = { unixNow: () => 4000, fetch: (r) => { calls.push(r); return { status: 200, headers: {}, body: {} }; } };
  try {
    const first = convertRequest(prioCtx(a, { fallbackWebhookUrl: "file:///etc/passwd" }), prioReq(a));
    convertResponse({ state: first.state }, { status: 429, body: '{"error":{"message":"limited"}}' });
    assert.equal(calls.length, 0);
  } finally {
    if (saved === undefined) delete globalThis.utils; else globalThis.utils = saved;
  }
});

test("direct passthrough is unaffected by the new fallback options", () => {
  const a = "cfg-direct";
  const request = prioReq("real/model");
  request.model = "real/model";
  const first = convertRequest(prioCtx(a, { fallbackTraceEnabled: true, cooldownSeconds: 30 }), request);
  assert.equal(first.state.direct, true);
  assert.equal(first.state.maxRetries, 0);
  const out = convertResponse({ state: first.state }, { status: 429, body: '{"error":{"message":"no quota"}}' });
  assert.equal(out.next, undefined);
  assert.equal(out.body.error.message, "no quota");
  assert.equal(out.body.error.vmr_fallback, undefined);
});

test("table mode falls back to JSON groups when the table is empty", () => {
  const groups = resolveModelGroups({
    editorMode: "table", routes: [],
    groups: { "fb-alias": { models: [{ name: "m-json", priority: 3, weight: 5 }] } }
  });
  assert.deepEqual(Object.keys(groups), ["fb-alias"]);
  assert.equal(groups["fb-alias"].models[0].name, "m-json");
});

test("json mode falls back to table routes when groups is empty", () => {
  const groups = resolveModelGroups({
    editorMode: "json", groups: {},
    routes: [{ alias: "fb-alias", name: "m-table", priority: 10, weight: 1 }]
  });
  assert.deepEqual(Object.keys(groups), ["fb-alias"]);
  assert.equal(groups["fb-alias"].models[0].name, "m-table");
});

test("the active mode's own field wins when both are populated", () => {
  const routes = [{ alias: "a", name: "m-table", priority: 10, weight: 1 }];
  const both = { a: { models: [{ name: "m-json", priority: 10, weight: 1 }] } };
  assert.equal(resolveModelGroups({ editorMode: "table", routes, groups: both }).a.models[0].name, "m-table");
  assert.equal(resolveModelGroups({ editorMode: "json", routes, groups: both }).a.models[0].name, "m-json");
});

test("a non-array routes value still fails loudly in table mode", () => {
  assert.throws(() => resolveModelGroups({ editorMode: "table", routes: "nope" }), /must be an array/);
});

// ---- 0.4.0: vision capability routing and image policy ----

const imageReq = (alias) => ({
  model: alias, stream: false,
  body: {
    model: alias, stream: false,
    messages: [{
      role: "user",
      content: [
        { type: "text", text: "what is in this picture?" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }
      ]
    }]
  }
});

const onlyText = (alias) => ({ [alias]: { models: [{ name: "text-model", priority: 10, weight: 1 }] } });
const textAndVision = (alias) => ({ [alias]: { models: [
  { name: "text-model", priority: 10, weight: 100 },
  { name: "vision-model", priority: 1, weight: 1, vision: true }
] } });

test("image requests are routed only to vision-capable candidates", () => {
  const a = "img-vision";
  const out = convertRequest({ config: { groups: textAndVision(a) } }, imageReq(a));
  assert.equal(out.body.model, "vision-model");
  assert.deepEqual(out.state.attempted, ["vision-model"]);
  assert.equal(out.state.hasImage, true);
  assert.equal(out.state.imageStripped, false);
  // The full model list is retained so later fallback can still reason about it.
  assert.equal(out.state.models.length, 2);
});

test("image request fails by default when no candidate is vision-capable", () => {
  const a = "img-no-vision";
  assert.throws(() => convertRequest({ config: { groups: onlyText(a) } }, imageReq(a)),
    /no candidate is marked vision: true/);
});

test("imagePolicy strip removes images, adds a placeholder and keeps routing", () => {
  const a = "img-strip";
  const request = imageReq(a);
  const out = convertRequest({ config: { groups: onlyText(a), imagePolicy: "strip" } }, request);
  assert.equal(out.body.model, "text-model");
  const parts = out.body.messages[0].content;
  assert.equal(parts.some(p => p.type === "image_url"), false);
  assert.ok(parts.some(p => p.type === "text" && /image omitted/.test(p.text)));
  assert.equal(out.state.hasImage, true);
  assert.equal(out.state.imageStripped, true);
  // The caller's original request is never mutated.
  assert.equal(request.body.messages[0].content[1].type, "image_url");
});

test("group-level imagePolicy overrides the channel-level default", () => {
  const a = "img-group-policy";
  const groups = { [a]: { ...onlyText(a)[a], imagePolicy: "strip" } };
  const out = convertRequest({ config: { groups, imagePolicy: "error" } }, imageReq(a));
  assert.equal(out.state.imagePolicy, "strip");
  assert.equal(out.state.imageStripped, true);
});

test("an image-unsupported 400 retries inside the vision pool only", () => {
  const a = "img-retry";
  const groups = { [a]: { models: [
    { name: "vision-a", priority: 10, weight: 1, vision: true },
    { name: "vision-b", priority: 5, weight: 1, vision: true }
  ] } };
  const first = convertRequest({ config: { groups } }, imageReq(a));
  assert.equal(first.body.model, "vision-a");
  const out = convertResponse({ state: first.state }, {
    status: 400,
    body: '{"error":{"message":"Invalid content type. image_url is only supported by certain models."}}'
  });
  assert.ok(out.next);
  assert.equal(out.next.body.model, "vision-b");
  assert.equal(out.state.fallbackTrace[0].reason, "image_unsupported");
});

test("a generic 400 stays terminal even for image requests", () => {
  const a = "img-generic-400";
  const first = convertRequest({ config: { groups: textAndVision(a) } }, imageReq(a));
  const out = convertResponse({ state: first.state }, {
    status: 400, body: '{"error":{"message":"context length exceeded"}}'
  });
  assert.equal(out.next, undefined);
  assert.equal(out.body.error.message, "context length exceeded");
});

test("isImageUnsupportedError matches only capability-shaped 400/422 replies", () => {
  assert.equal(isImageUnsupportedError(400, '{"error":{"message":"Invalid content type. image_url is only supported by certain models."}}'), true);
  assert.equal(isImageUnsupportedError(422, '{"error":{"message":"model does not support vision input"}}'), true);
  assert.equal(isImageUnsupportedError(400, '{"error":{"message":"不支持图片输入"}}'), true);
  assert.equal(isImageUnsupportedError(400, '{"error":{"message":"context length exceeded"}}'), false);
  assert.equal(isImageUnsupportedError(429, '{"error":{"message":"image not supported"}}'), false);
  assert.equal(isImageUnsupportedError(400, "not json image"), false);
});

test("strip makes an oversized image request replayable", () => {
  const a = "img-strip-replay";
  const request = imageReq(a);
  request.body.messages[0].content[1].image_url.url = "data:image/png;base64," + "A".repeat(60000);
  const first = convertRequest({ config: {
    groups: { [a]: { models: [
      { name: "t1", priority: 10, weight: 1 },
      { name: "t2", priority: 5, weight: 1 }
    ] } },
    imagePolicy: "strip", maxReplayBytes: 32768
  } }, request);
  assert.ok(first.state.replayBody, "the stripped body must fit maxReplayBytes");
  const out = convertResponse({ state: first.state }, { status: 429, body: '{"error":{"message":"limited"}}' });
  assert.ok(out.next);
  assert.equal(out.next.body.model, "t2");
});

test("table routes carry the vision flag into routing", () => {
  const routes = [
    { alias: "t", name: "text-only", priority: 10, weight: 1 },
    { alias: "t", name: "vis-model", priority: 1, weight: 1, vision: true }
  ];
  assert.equal(normalizeGroup(resolveModelGroups({ editorMode: "table", routes }), "t")[1].vision, true);
  const out = convertRequest({ config: { editorMode: "table", routes } }, imageReq("t"));
  assert.equal(out.body.model, "vis-model");
});

test("normalizeImagePolicy defaults unknown values to error", () => {
  assert.equal(normalizeImagePolicy("strip"), "strip");
  assert.equal(normalizeImagePolicy("error"), "error");
  assert.equal(normalizeImagePolicy(undefined), "error");
  assert.equal(normalizeImagePolicy("allow"), "error");
});

// ---- 0.4.1: imageDetection scope ----

const historyImageReq = (alias) => ({
  model: alias, stream: false,
  body: {
    model: alias, stream: false,
    messages: [
      { role: "user", content: [
        { type: "text", text: "look at this" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }
      ]},
      { role: "assistant", content: "it is a red square" },
      { role: "user", content: "translate that to Chinese" }
    ]
  }
});

const latestImageReq = (alias) => ({
  model: alias, stream: false,
  body: {
    model: alias, stream: false,
    messages: [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
      { role: "user", content: [
        { type: "text", text: "and this?" },
        { type: "image_url", image_url: { url: "data:image/png;base64,BBBB" } }
      ]}
    ]
  }
});

test("default imageDetection=all keeps a historical image on vision targets", () => {
  const a = "det-all";
  const out = convertRequest({ config: { groups: textAndVision(a) } }, historyImageReq(a));
  assert.equal(out.body.model, "vision-model");
  assert.equal(out.state.imageDetection, "all");
  assert.equal(out.state.strippedHistory, 0);
});

test("imageDetection=latest returns a text-only follow-up to text targets", () => {
  const a = "det-latest-text";
  const out = convertRequest(
    { config: { groups: textAndVision(a), imageDetection: "latest" } },
    historyImageReq(a)
  );
  assert.equal(out.body.model, "text-model");
  assert.equal(out.state.hasImage, false);
  assert.equal(out.state.strippedHistory, 1);
  const first = out.body.messages[0].content;
  assert.equal(first.some(p => p.type === "image_url"), false);
  assert.ok(first.some(p => p.type === "text" && /image omitted/.test(p.text)));
});

test("imageDetection=latest still routes a current image to vision targets", () => {
  const a = "det-latest-image";
  const out = convertRequest(
    { config: { groups: textAndVision(a), imageDetection: "latest" } },
    latestImageReq(a)
  );
  assert.equal(out.body.model, "vision-model");
  assert.equal(out.state.hasImage, true);
  assert.equal(out.state.strippedHistory, 0);
});

test("imageDetection=latest does not fail a text-only follow-up under error policy", () => {
  const a = "det-latest-no-vision";
  const out = convertRequest(
    { config: { groups: onlyText(a), imageDetection: "latest" } },
    historyImageReq(a)
  );
  assert.equal(out.body.model, "text-model");
  assert.equal(out.state.hasImage, false);
  assert.equal(out.state.strippedHistory, 1);
});

test("imageDetection=latest still fails a current image under error policy", () => {
  const a = "det-latest-current-fail";
  assert.throws(() => convertRequest(
    { config: { groups: onlyText(a), imageDetection: "latest" } }, latestImageReq(a)),
    /no candidate is marked vision: true/);
});

test("group-level imageDetection overrides the channel default", () => {
  const a = "det-group";
  const groups = { [a]: { ...textAndVision(a)[a], imageDetection: "latest" } };
  const out = convertRequest({ config: { groups, imageDetection: "all" } }, historyImageReq(a));
  assert.equal(out.state.imageDetection, "latest");
  assert.equal(out.body.model, "text-model");
});

test("normalizeImageDetection defaults unknown values to all", () => {
  assert.equal(normalizeImageDetection("latest"), "latest");
  assert.equal(normalizeImageDetection("all"), "all");
  assert.equal(normalizeImageDetection(undefined), "all");
  assert.equal(normalizeImageDetection("last"), "all");
});

function tracePayload(result) {
  assert.ok(result.error?.message.includes(" | vmr_fallback="));
  return JSON.parse(result.error.message.split(" | vmr_fallback=")[1]);
}

test("v0.4.3 defaults replay to 1 MiB and preserves a long agent request across two retries", () => {
  assert.equal(meta.channelConfig.properties.maxReplayBytes.default, 1048576);
  assert.equal(meta.channelConfig.properties.maxReplayBytes.maximum, 4194304);
  const request = req(true);
  request.body.messages[0].content = "中🙂x".repeat(40000);
  const first = convertRequest({config:{groups,maxRetries:2}}, request);
  assert.ok(first.state.replayBody);
  assert.ok(Buffer.byteLength(JSON.stringify(first.body)) > 65536);
  const second = convertResponse({state:first.state}, {status:429,body:'{"error":{"message":"limited"}}'});
  const third = convertResponse({state:second.state}, {status:429,body:'{"error":{"message":"limited"}}'});
  assert.equal(new Set([first.body.model,second.next.body.model,third.next.body.model]).size,3);
  for (const step of [second,third]) {
    assert.deepEqual(step.next.body.messages,request.body.messages);
    assert.deepEqual(step.next.body.tools,request.body.tools);
    assert.equal(step.next.stream,true);
  }
});

test("replay caps use UTF-8 bytes, respect explicit settings and trace terminal reasons", () => {
  const a = "replay-cap";
  const request = prioReq(a);
  request.body.messages[0].content = "中".repeat(200000);
  const config = {groups:prioGroups(a),maxRetries:2,fallbackTraceEnabled:true};
  for (const [cap,expected] of [[65536,false],[1048576,true],[4194304,true],[0,false]]) {
    const first=convertRequest({config:{...config,maxReplayBytes:cap}},request);
    assert.equal(Boolean(first.state.replayBody),expected);
    const out=convertResponse({state:first.state},{status:429,body:'{"error":{"message":"limited"}}'});
    assert.equal(Boolean(out.next),expected);
    if (!expected) assert.equal(tracePayload(out).terminalReason,cap===0?"replay_disabled":"replay_body_too_large");
  }
  request.body.messages[0].content="x".repeat(4194304);
  const first=convertRequest({config:{...config,maxReplayBytes:4194304}},request);
  assert.equal(first.state.replayBody,null);
  assert.equal(tracePayload(convertResponse({state:first.state},{status:429,body:'{"error":{"message":"limited"}}'})).terminalReason,"replay_body_too_large");
});

test("oversized requests still cool the failed model, even without fallback", () => {
  const a="oversize-health", config={cooldownSeconds:30,maxReplayBytes:100,fallbackTraceEnabled:true};
  const request=prioReq(a);
  request.body.messages[0].content="x".repeat(500);
  const first=withClock(1000,()=>convertRequest(prioCtx(a,config),request));
  const out=withClock(1000,()=>convertResponse({state:first.state},{status:429,body:'{"error":{"message":"limited"}}'}));
  assert.equal(out.next,undefined);
  assert.equal(tracePayload(out).terminalReason,"replay_body_too_large");
  assert.equal(withClock(1001,()=>convertRequest(prioCtx(a,config),prioReq(a))).body.model,"prio-low");
});

test("retry exhaustion still cools the last failed model and preserves previous trace", () => {
  const a="terminal-health";
  const models=[{name:"first",priority:30},{name:"second",priority:20},{name:"third",priority:10}];
  const config={groups:{[a]:{models}},maxRetries:1,cooldownSeconds:30,fallbackTraceEnabled:true};
  const err={status:429,body:'{"error":{"message":"limited"}}'};
  const first=withClock(2000,()=>convertRequest({config},prioReq(a)));
  const second=withClock(2000,()=>convertResponse({state:first.state},err));
  const last=withClock(2001,()=>convertResponse({state:second.state},err));
  assert.equal(tracePayload(last).terminalReason,"retry_budget_exhausted");
  assert.deepEqual(tracePayload(last).attempted,["first","second"]);
  assert.equal(withClock(2002,()=>convertRequest({config},prioReq(a))).body.model,"third");
});

test("Retry-After seconds and HTTP date extend the configured cooldown, bounded at 600", () => {
  for (const [i,header,expected] of [[0,"90",90],[1,new Date(1090*1000).toUTCString(),90],[2,"99999",600],[3,"invalid",30],[4,"1",30]]) {
    const a="retry-after-"+i, config={cooldownSeconds:30,maxRetries:0,fallbackTraceEnabled:true};
    const first=withClock(1000,()=>convertRequest(prioCtx(a,config),prioReq(a)));
    const out=withClock(1000,()=>convertResponse({state:first.state},{status:429,headers:{"rEtRy-AfTeR":header},body:'{"error":{"message":"limited"}}'}));
    assert.equal(tracePayload(out).terminalReason,"retries_disabled");
    assert.equal(withClock(1000+expected-1,()=>convertRequest(prioCtx(a,config),prioReq(a))).body.model,"prio-low");
    assert.equal(withClock(1000+expected,()=>convertRequest(prioCtx(a,config),prioReq(a))).body.model,"prio-high");
  }
});

test("cooldown zero remains disabled even with Retry-After", () => {
  const a="retry-after-off", config={cooldownSeconds:0,maxRetries:0};
  const first=withClock(1000,()=>convertRequest(prioCtx(a,config),prioReq(a)));
  withClock(1000,()=>convertResponse({state:first.state},{status:429,headers:{"Retry-After":"90"},body:"limited"}));
  assert.equal(withClock(1001,()=>convertRequest(prioCtx(a,config),prioReq(a))).body.model,"prio-high");
});

test("priority -1 is disabled in table and JSON, while zero and other legacy negatives remain eligible", () => {
  const a="priority-disabled";
  const models=[{name:"disabled",priority:-1,weight:100,vision:true},{name:"zero",priority:0},{name:"negative",priority:-2}];
  for (const config of [{groups:{[a]:{models}}},{editorMode:"table",routes:models.map(m=>({...m,alias:a}))}]) {
    const c={...config,maxRetries:2,fallbackTraceEnabled:true};
    const first=convertRequest({config:c},prioReq(a));
    assert.equal(first.body.model,"zero");
    const e={status:429,body:'{"error":{"message":"limited"}}'};
    const second=convertResponse({state:first.state},e);
    assert.equal(second.next.body.model,"negative");
    const last=convertResponse({state:second.state},e);
    assert.equal(last.next,undefined);
    assert.equal(tracePayload(last).terminalReason,"no_eligible_candidate");
    assert.deepEqual(tracePayload(last).attempted,["zero","negative"]);
  }
  assert.throws(()=>normalizeGroup({[a]:{models:[models[0]]}},a),/positive weight/);
});

test("disabled vision candidates cannot prevent strip or become a fallback target", () => {
  const a="disabled-vision";
  const models=[{name:"text",priority:10},{name:"disabled-priority",priority:-1,vision:true},{name:"disabled-weight",weight:0,vision:true},{name:"disabled-enabled",enabled:false,vision:true}];
  const config={groups:{[a]:{models}}};
  assert.throws(()=>convertRequest({config},imageReq(a)),/no candidate is marked vision: true/);
  const strip=convertRequest({config:{...config,imagePolicy:"strip"}},imageReq(a));
  assert.equal(strip.body.model,"text");
  assert.equal(strip.state.imageStripped,true);
  const e={status:429,body:'{"error":{"message":"limited"}}'};
  assert.equal(convertResponse({state:strip.state},e).next,undefined);
  const withVision={...config,groups:{[a]:{models:[...models,{name:"active-vision",vision:true}]}}};
  const first=convertRequest({config:withVision},imageReq(a));
  assert.equal(first.body.model,"active-vision");
  assert.equal(convertResponse({state:first.state},e).next,undefined);
});

test("terminal trace preserves bounded upstream limit metadata and stays parseable", () => {
  const a = "long-error-trace";
  const first = convertRequest(prioCtx(a,{maxRetries:0,fallbackTraceEnabled:true}),prioReq(a));
  const result = convertResponse({state:first.state},{status:429,body:JSON.stringify({error:{message:"x".repeat(10000),metadata:{provider_name:"Particle",provider_error_code:"admission_queue_timeout",limit_source:"upstream_provider_shared_pool",retry_after_seconds:1,raw:"private"}}})});
  assert.ok(result.error.message.length <= 4000);
  const trace=tracePayload(result);
  assert.equal(trace.terminalReason,"retries_disabled");
  assert.equal(trace.upstream.provider_error_code,"admission_queue_timeout");
  assert.equal(trace.upstream.limit_source,"upstream_provider_shared_pool");
  assert.equal(trace.upstream.retry_after_seconds,1);
  assert.equal(trace.upstream.raw,undefined);
});
