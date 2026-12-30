// Tests for the deeprelay provider plugin. Every request the plugin would
// make is answered by a mock fetch here; nothing reaches the network.
import { test, expect, beforeEach, afterEach } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DeeprelayPlugin, _internal } from "./index.mjs";
import entry from "./index.mjs";

const {
  PROVIDER,
  API,
  KEYS_URL,
  parseKey,
  windowsOf,
  balanceWindow,
  tokenWindow,
  modelKey,
  tagOf,
  runtimeModel,
} = _internal;

// ---- a fetch that answers from a script -----------------------------------------

let calls = [];
let routes = [];
const realFetch = globalThis.fetch;

function serve(routesIn) {
  routes = [...routesIn];
  calls = [];
}
const mockFetch = async (input, init = {}) => {
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  calls.push({
    url,
    method: init.method ?? "GET",
    headers: new Headers(init.headers ?? {}),
  });
  const idx = routes.findIndex(([part]) => url.includes(part));
  if (idx < 0) throw new Error(`unmatched fetch: ${url}`);
  const [part, responder] = routes[idx];
  if (typeof responder === "function") return responder(init);
  return Response.json(responder.body ?? {}, {
    status: responder.status ?? 200,
  });
};
afterEach(() => {
  globalThis.fetch = realFetch;
});
beforeEach(() => {
  serve([]);
  globalThis.fetch = mockFetch;
});

const hooksOf = async () => DeeprelayPlugin({ client: {} });
const authOf = (key) => async () => ({ type: "api", key });

// ---- fixtures -------------------------------------------------------------------

// The shape GET /v1/billing/subscription answers for an entitled account
// (trimmed from a real Plus reading).
const subscription = {
  subscribed: true,
  status: "active",
  cancel_at_period_end: false,
  current_period_start: "2026-12-24T14:38:55Z",
  current_period_end: "2027-01-24T14:38:55Z",
  plan: {
    key: "plus",
    name: "Plus",
    price: {
      amount_cents: 499,
      currency: "usd",
      interval: "month",
      interval_count: 1,
    },
  },
  quota: {
    input_tokens_monthly: 2500000000,
    output_tokens_monthly: 250000000,
    weekly_input_tokens: 625000000,
    weekly_output_tokens: 62500000,
    max_usage_micro_cents: 50000000000,
    payg_discount_bp: 0,
    searches_monthly: 500,
  },
  usage: {
    period_start: "2026-12-24T14:38:55Z",
    period_end: "2027-01-24T14:38:55Z",
    weighted_input_tokens: 334119327,
    weighted_output_tokens: 3197353,
    weekly_weighted_input_tokens: 334119327,
    weekly_weighted_output_tokens: 3197353,
    week_start: "2026-12-24T14:39:21Z",
    week_resets_at: "2026-12-31T14:39:21Z",
    cost_micro_cents: 234065871,
    recent_payg_calls_24h: 0,
    searches: 0,
  },
  plans: [],
  renew_from_balance: false,
};

const modelsList = {
  object: "list",
  data: [
    {
      id: "deeprelay/deepseek-v4.1-flash",
      object: "model",
      name: "DeepSeek V4.1 Flash",
      status: "active",
      plan_covered: true,
      context_length: 1048576,
      max_completion_tokens: 393216,
      reasoning_efforts: ["none", "low", "high", "xhigh", "max"],
      supported_parameters: [
        "model",
        "messages",
        "temperature",
        "tools",
        "vision",
      ],
    },
    {
      id: "deeprelay/glm-5.4",
      name: "GLM 5.4",
      status: "active",
      plan_covered: true,
      usage_factor_milli: 12000,
      context_length: 1048576,
      max_completion_tokens: 131072,
      reasoning_efforts: ["minimal", "low", "high", "max"],
      supported_parameters: ["model", "messages", "temperature", "tools"],
    },
    {
      id: "deeprelay/muse-glimmer-30b",
      name: "Muse Glimmer 30B",
      status: "active",
      context_length: 131072,
      reasoning_efforts: ["low", "high"],
      supported_parameters: ["model", "messages", "tools"],
    },
    {
      id: "deeprelay/old-model",
      name: "Old",
      status: "deprecated",
      context_length: 1000,
      supported_parameters: [],
    },
    {
      id: "deeprelay/kimi-k3.1-pro",
      name: "Kimi K3.1 Pro",
      status: "active",
      plan_covered: true,
      usage_factor_milli: 30000,
      context_length: 1048576,
      max_completion_tokens: 131072,
      reasoning_efforts: [],
      supported_parameters: ["model", "messages", "tools", "vision"],
    },
  ],
};

// ---- hook shapes ----------------------------------------------------------------

test("the plugin exports the auth/config/provider hooks", async () => {
  const hooks = await hooksOf();
  expect(hooks.auth.provider).toBe("deeprelay");
  expect(typeof hooks.auth.loader).toBe("function");
  expect(typeof hooks.auth.usage).toBe("function");
  expect(typeof hooks.provider.models).toBe("function");
  expect(hooks.provider.id).toBe("deeprelay");
  expect(hooks.auth.methods.length).toBe(1);
  expect(hooks.auth.methods[0].type).toBe("api");
  expect(hooks.auth.keysUrl).toBe(KEYS_URL);
});

test("config declares the provider without a built-in model list", async () => {
  const hooks = await hooksOf();
  const cfg = { provider: {} };
  await hooks.config(cfg);
  const p = cfg.provider.deeprelay;
  expect(p.name).toBe("deeprelay");
  expect(p.npm).toBe("@ai-sdk/openai-compatible");
  expect(p.api).toBe(API);
  expect(Object.keys(p.models)).toEqual([]);

  // a provider the user configured already keeps its models
  const cfg2 = {
    provider: { deeprelay: { models: { "my-model": { name: "Mine" } } } },
  };
  await hooks.config(cfg2);
  expect(cfg2.provider.deeprelay.models).toEqual({
    "my-model": { name: "Mine" },
  });
});

test("loader hands out the base URL, the account's key and the retrying fetch", async () => {
  const hooks = await hooksOf();
  const o = await hooks.auth.loader(authOf("deeprelay_live_abc"));
  expect(o.baseURL).toBe(API);
  expect(o.apiKey).toBe("deeprelay_live_abc");
  expect(typeof o.fetch).toBe("function");
  expect(await hooks.auth.loader(async () => undefined)).toEqual({});
  expect(
    await hooks.auth.loader(async () => ({ type: "oauth", access: "x" })),
  ).toEqual({});
});

test("fetchRetry: a 400 is retried twice, then the last answer stands", async () => {
  let n = 0;
  serve([
    [
      "/chat",
      () => {
        n++;
        return Response.json(
          n <= 2
            ? { error: { type: "invalid_request_error", code: "upstream_rejected_request", message: "x" } }
            : { ok: true },
          { status: n <= 2 ? 400 : 200 },
        );
      },
    ],
  ]);
  const res = await _internal.fetchRetry(`${API}/chat`, {
    method: "POST",
    body: "{}",
  });
  expect(res.status).toBe(200);
  expect(n).toBe(3);

  // a 400 that never clears comes back after the two retries
  serve([
    [
      "/chat",
      { status: 400, body: { error: { type: "invalid_request_error", code: "bad" } } },
    ],
  ]);
  const bad = await _internal.fetchRetry(`${API}/chat`, {
    method: "POST",
    body: "{}",
  });
  expect(bad.status).toBe(400);
  expect(calls.length).toBe(3);
});

test("fetchRetry: other statuses, other 400 types and a stream body pass straight through", async () => {
  serve([["/chat", { status: 500, body: {} }]]);
  expect((await _internal.fetchRetry(`${API}/chat`)).status).toBe(500);
  expect(calls.length).toBe(1);

  serve([["/chat", { status: 400, body: { error: { type: "other_error" } } }]]);
  expect((await _internal.fetchRetry(`${API}/chat`, { method: "POST", body: "{}" })).status).toBe(400);
  expect(calls.length).toBe(1);

  serve([["/chat", { status: 400, body: { error: { type: "invalid_request_error" } } }]]);
  const body = new ReadableStream();
  expect((await _internal.fetchRetry(`${API}/chat`, { method: "POST", body })).status).toBe(400);
  expect(calls.length).toBe(1);
});

test("parseKey only takes a non-empty API key", () => {
  expect(parseKey({ type: "api", key: "  k  " })).toBe("k");
  expect(parseKey({ type: "api", key: "" })).toBe("");
  expect(parseKey({ type: "oauth", access: "a" })).toBe("");
  expect(parseKey(null)).toBe("");
});

// ---- model mapping ----------------------------------------------------------------

test("runtimeModel maps prefix, limits, variants, vision and tools", () => {
  const m = runtimeModel(modelsList.data[0]);
  expect(m.id).toBe("deepseek-v4.1-flash");
  expect(m.providerID).toBe("deeprelay");
  expect(m.api).toEqual({
    id: "deeprelay/deepseek-v4.1-flash",
    url: API,
    npm: "@ai-sdk/openai-compatible",
  });
  expect(m.limit).toEqual({ context: 1048576, output: 393216 });
  expect(m.variants).toEqual({
    none: { reasoningEffort: "none" },
    low: { reasoningEffort: "low" },
    high: { reasoningEffort: "high" },
    xhigh: { reasoningEffort: "xhigh" },
    max: { reasoningEffort: "max" },
  });
  expect(m.capabilities.reasoning).toBe(true);
  expect(m.capabilities.attachment).toBe(true);
  expect(m.capabilities.input).toEqual({ text: true, image: true });
  expect(m.capabilities.toolcall).toBe(true);
  expect(m.capabilities.temperature).toBe(true);
  expect(m.temperature).toBe(true);
  expect(m.tag).toBe("PLAN");
});

test("runtimeModel: missing output limit is 0 and no efforts is no reasoning", () => {
  const glm = runtimeModel(modelsList.data[1]);
  expect(glm.limit).toEqual({ context: 1048576, output: 131072 });
  expect(glm.capabilities.attachment).toBe(false);
  expect(glm.capabilities.input).toEqual({ text: true, image: false });
  expect(glm.tag).toBe("PLAN ×12");

  const kimi = runtimeModel(modelsList.data[4]);
  expect(kimi.variants).toEqual({});
  expect(kimi.capabilities.reasoning).toBe(false);
  expect(kimi.tag).toBe("PLAN ×30");
});

test("tagOf marks PLAN/PAYG and usage factors", () => {
  expect(tagOf({ plan_covered: true })).toBe("PLAN");
  expect(tagOf({})).toBe("PAYG");
  expect(tagOf({ plan_covered: true, usage_factor_milli: 1000 })).toBe("PLAN");
  expect(tagOf({ usage_factor_milli: 1750 })).toBe("PAYG ×1.75");
  expect(tagOf({ plan_covered: true, usage_factor_milli: 12000 })).toBe(
    "PLAN ×12",
  );
});

test("modelKey strips only the deeprelay/ prefix", () => {
  expect(modelKey("deeprelay/glm-5.3")).toBe("glm-5.3");
  expect(modelKey("glm-5.3")).toBe("glm-5.3");
});

// ---- package entry points ---------------------------------------------------------

test("index.mjs default is the {id, server} shape magpie's host reads", () => {
  expect(entry.id).toBe("deeprelay");
  expect(entry.server).toBe(DeeprelayPlugin);
});

test("opencode.mjs exports the 1.x plugin function and nothing else", async () => {
  const mod = await import("./opencode.mjs");
  expect(Object.keys(mod)).toEqual(["DeeprelayPlugin"]);
  expect(mod.DeeprelayPlugin).toBe(DeeprelayPlugin);
});

test("opencode2.mjs is the community bridge, byte for byte", () => {
  const buf = readFileSync(new URL("./opencode2.mjs", import.meta.url));
  expect(createHash("sha256").update(buf).digest("hex").toUpperCase()).toBe(
    "47B1C0FE1C82DE9846795C94F25BAE320634592ED6ED62C3F7BF7EA7DEF5F41A",
  );
});

// ---- usage mapping ----------------------------------------------------------------

test("windowsOf maps the subscription to the four meters and the plan", () => {
  const out = windowsOf(subscription);
  expect(out.plan).toBe("Plus");
  expect(out.until).toBe("2027-01-24T14:38:55Z");
  expect(out.renew).toBe("auto");
  expect(out.windows.map((w) => w.name)).toEqual([
    "月输入",
    "月输出",
    "周输入",
    "周输出",
  ]);

  const [mi, mo, wi, wo] = out.windows;
  expect(mi.used).toBeCloseTo((334119327 / 2500000000) * 100, 6);
  expect(mi.amount).toBe(334.119327);
  expect(mi.limit).toBe(2500);
  expect(mi.unit).toBe("M");
  expect(mi.startsAt).toBe("2026-12-24T14:38:55Z");
  expect(mi.resetsAt).toBe("2027-01-24T14:38:55Z");
  expect(mi.span).toBe(31 * 24 * 3600);

  expect(mo.amount).toBe(3.197353);
  expect(mo.limit).toBe(250);
  expect(wi.amount).toBe(334.119327);
  expect(wi.limit).toBe(625);
  expect(wi.startsAt).toBe("2026-12-24T14:39:21Z");
  expect(wi.resetsAt).toBe("2026-12-31T14:39:21Z");
  expect(wi.span).toBe(7 * 24 * 3600);
  expect(wo.limit).toBe(62.5);
});

test("windowsOf: no weekly cap skips that meter; overuse stays above 100", () => {
  const sub = JSON.parse(JSON.stringify(subscription));
  sub.quota.weekly_input_tokens = 0;
  sub.quota.weekly_output_tokens = 0;
  sub.usage.weighted_output_tokens = 300000000;
  const out = windowsOf(sub);
  expect(out.windows.map((w) => w.name)).toEqual(["月输入", "月输出"]);
  expect(out.windows[1].used).toBeGreaterThan(100);
  expect(out.windows[1].amount).toBe(300);
  expect(out.windows[1].limit).toBe(250);
});

test("windowsOf: not subscribed or no usage invents no meters", () => {
  const unsub = {
    ...subscription,
    subscribed: false,
    usage: undefined,
    current_period_end: undefined,
    current_period_start: undefined,
  };
  const a = windowsOf(unsub);
  expect(a.windows).toEqual([]);
  expect(a.plan).toBe("Plus");
  expect(a.until).toBeUndefined();
  expect(a.error).toBeUndefined();

  const noUsage = { ...subscription, usage: undefined };
  expect(windowsOf(noUsage).windows).toEqual([]);

  expect(windowsOf({ cancel_at_period_end: true }).renew).toBe("off");
});

test("tokenWindow skips a non-positive limit or missing count", () => {
  expect(tokenWindow("x", 5, 0)).toBeNull();
  expect(tokenWindow("x", 5, -1)).toBeNull();
  expect(tokenWindow("x", undefined, 100)).toBeNull();
});

test("balanceWindow shows the wallet, 0 included, as display only", () => {
  expect(balanceWindow({ balance_cents: 0 })).toEqual({
    name: "余额",
    balance: 0,
    unit: "USD",
    balanceText: "$0.00",
    aside: true,
  });
  expect(balanceWindow({ balance_cents: -50 })).toBeNull();
  expect(balanceWindow({ balance_cents: 1240 })).toEqual({
    name: "余额",
    balance: 12.4,
    unit: "USD",
    balanceText: "$12.40",
    aside: true,
  });
  expect(balanceWindow({ balance_cents: 123456 }).balanceText).toBe(
    "$1,234.56",
  );
});

// ---- usage hook -------------------------------------------------------------------

test("usage reads subscription and balance with the account's key", async () => {
  serve([
    ["/billing/subscription", { body: subscription }],
    [
      "/billing/balance",
      { body: { balance_cents: 1240, balance_dollars: 12.4 } },
    ],
  ]);
  const hooks = await hooksOf();
  const u = await hooks.auth.usage(authOf("deeprelay_live_abc"));
  expect(u.plan).toBe("Plus");
  expect(u.renew).toBe("auto");
  expect(u.signIn).toBeUndefined();
  expect(u.error ?? "").toBe("");
  expect(u.windows.map((w) => w.name)).toEqual([
    "月输入",
    "月输出",
    "周输入",
    "周输出",
    "余额",
  ]);
  expect(u.windows[4]).toEqual({
    name: "余额",
    balance: 12.4,
    unit: "USD",
    balanceText: "$12.40",
    aside: true,
  });
  expect(calls.map((c) => c.url)).toEqual([
    `${API}/billing/subscription`,
    `${API}/billing/balance`,
  ]);
  for (const c of calls)
    expect(c.headers.get("authorization")).toBe("Bearer deeprelay_live_abc");
});

test("usage: a zero wallet shows 0, display only", async () => {
  serve([
    ["/billing/subscription", { body: subscription }],
    ["/billing/balance", { body: { balance_cents: 0 } }],
  ]);
  const hooks = await hooksOf();
  const u = await hooks.auth.usage(authOf("deeprelay_live_abc"));
  expect(u.windows.map((w) => w.name)).toEqual([
    "月输入",
    "月输出",
    "周输入",
    "周输出",
    "余额",
  ]);
  expect(u.windows[4]).toEqual({
    name: "余额",
    balance: 0,
    unit: "USD",
    balanceText: "$0.00",
    aside: true,
  });
});

test("usage: a failed balance read is left off silently", async () => {
  serve([
    ["/billing/subscription", { body: subscription }],
    [
      "/billing/balance",
      { status: 500, body: { title: "boom", detail: "oops" } },
    ],
  ]);
  const hooks = await hooksOf();
  const u = await hooks.auth.usage(authOf("deeprelay_live_abc"));
  expect(u.windows.length).toBe(4);
  expect(u.error ?? "").toBe("");
  expect(u.signIn).toBeUndefined();
});

test("usage: 401 marks the sign-in expired", async () => {
  serve([
    [
      "/billing/subscription",
      {
        status: 401,
        body: {
          title: "Unauthorized",
          detail: "invalid key",
          code: "invalid_api_key",
        },
      },
    ],
  ]);
  const hooks = await hooksOf();
  const u = await hooks.auth.usage(authOf("deeprelay_live_bad"));
  expect(u.signIn).toBe("expired");
  expect(u.windows).toEqual([]);
  expect(u.error).toContain("401");
  expect(u.error).toContain("invalid key");
});

test("usage: a key without billing:read says so in magpie's words", async () => {
  serve([
    [
      "/billing/subscription",
      {
        status: 403,
        body: {
          title: "Forbidden",
          detail: "missing scope",
          code: "insufficient_scope",
        },
      },
    ],
  ]);
  const hooks = await hooksOf();
  const u = await hooks.auth.usage(authOf("deeprelay_live_abc"));
  expect(u.error).toBe("deeprelay API key lacks the billing:read scope");
  expect(u.signIn).toBeUndefined();
  expect(u.windows).toEqual([]);
});

test("usage: an unreachable API is an error, not an expired sign-in", async () => {
  const hooks = await hooksOf();
  // no routes: the mock fetch throws before any answer
  serve([
    [
      "/billing/subscription",
      () => Promise.reject(new Error("connect ECONNREFUSED")),
    ],
  ]);
  const u = await hooks.auth.usage(authOf("deeprelay_live_abc"));
  expect(u.error).toContain("connect ECONNREFUSED");
  expect(u.signIn).toBeUndefined();
});

test("usage: no key reads nothing", async () => {
  const hooks = await hooksOf();
  const u = await hooks.auth.usage(async () => undefined);
  expect(u.windows).toEqual([]);
  expect(u.signIn).toBeUndefined();
  expect(calls.length).toBe(0);
});

// ---- models hook ------------------------------------------------------------------

test("models lists the account's chat models without the prefix", async () => {
  serve([["/v1/models?modality=chat", { body: modelsList }]]);
  const hooks = await hooksOf();
  const out = await hooks.provider.models(
    { models: {} },
    { auth: { type: "api", key: "deeprelay_live_abc" } },
  );
  expect(Object.keys(out)).toEqual([
    "deepseek-v4.1-flash",
    "glm-5.4",
    "muse-glimmer-30b",
    "kimi-k3.1-pro",
  ]);
  expect(out["deepseek-v4.1-flash"].api.id).toBe(
    "deeprelay/deepseek-v4.1-flash",
  );
  expect(out["glm-5.4"].tag).toBe("PLAN ×12");
  expect(out["muse-glimmer-30b"].tag).toBe("PAYG");
  expect(calls[0].url).toBe(`${API}/models?modality=chat`);
  expect(calls[0].headers.get("authorization")).toBe(
    "Bearer deeprelay_live_abc",
  );
});

test("models: a failure hands back the list it was given", async () => {
  serve([["/models", { status: 500, body: { detail: "down" } }]]);
  const hooks = await hooksOf();
  const have = { kept: { id: "kept", name: "Kept" } };
  const out = await hooks.provider.models(
    { models: have },
    { auth: { type: "api", key: "deeprelay_live_abc" } },
  );
  expect(out).toBe(have);
});

test("models: 401 throws an expired sign-in", async () => {
  serve([
    [
      "/models",
      {
        status: 401,
        body: {
          error: {
            message: "API key is invalid",
            type: "authentication_error",
            code: "unauthorized",
          },
        },
      },
    ],
  ]);
  const hooks = await hooksOf();
  await expect(
    hooks.provider.models(
      { models: {} },
      { auth: { type: "api", key: "deeprelay_live_bad" } },
    ),
  ).rejects.toMatchObject({
    signIn: "expired",
    message: "deeprelay refused the API key (HTTP 401: API key is invalid)",
  });
});

test("models: an empty or signed-out read gives the list back", async () => {
  serve([["/models", { object: "list", data: [] }]]);
  const hooks = await hooksOf();
  const have = { kept: { id: "kept" } };
  expect(
    await hooks.provider.models(
      { models: have },
      { auth: { type: "api", key: "deeprelay_live_abc" } },
    ),
  ).toBe(have);
  serve([]);
  expect(
    await hooks.provider.models({ models: have }, { auth: undefined }),
  ).toBe(have);
});
