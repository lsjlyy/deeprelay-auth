// deeprelay (deeprelay.ai) as a magpie / OpenCode provider plugin.
//
// deeprelay serves OpenAI Chat Completions at https://api.deeprelay.ai/v1,
// authenticated with a deeprelay_live_… API key. The model list comes from
// GET /v1/models?modality=chat; the subscription's allowance (monthly and
// weekly weighted tokens, the plan, its period) from GET /billing/subscription
// and the wallet balance from GET /billing/balance, both under billing:read.

const PROVIDER = "deeprelay";
const API = "https://api.deeprelay.ai/v1";
const KEYS_URL = "https://deeprelay.ai/cloud/api-keys";

// ---- helpers -----------------------------------------------------------------

// parseKey is the API key of a saved sign-in: only the API-key method exists.
function parseKey(a) {
  if (a?.type !== "api" || typeof a.key !== "string") return "";
  return a.key.trim();
}

// api reads one deeprelay JSON endpoint with the account's key. A refusal
// the key is to blame for (401) is marked expired, as magpie's sign-in marks.
async function api(path, key, signal) {
  let res;
  try {
    res = await fetch(API + path, {
      headers: { Accept: "application/json", Authorization: `Bearer ${key}` },
      signal: signal ?? AbortSignal.timeout(15_000),
    });
  } catch (e) {
    throw new Error(`deeprelay: ${e?.message ?? e}`);
  }
  const text = (await res.text().catch(() => "")).trim();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {}
  // the billing endpoints answer RFC 7807 (detail), the OpenAI-compatible
  // ones an OpenAI envelope (error.message)
  const detail =
    typeof body?.detail === "string"
      ? body.detail
      : typeof body?.error?.message === "string"
        ? body.error.message
        : "";
  if (!res.ok) {
    const reason =
      detail ||
      (typeof body?.title === "string" ? body.title : text.slice(0, 200));
    const message =
      res.status === 401
        ? `deeprelay refused the API key (HTTP 401${reason ? `: ${reason}` : ""})`
        : `deeprelay request failed (HTTP ${res.status}${reason ? `: ${reason}` : ""})`;
    throw Object.assign(new Error(message), {
      status: res.status,
      code:
        typeof body?.code === "string"
          ? body.code
          : typeof body?.error?.code === "string"
            ? body.error.code
            : "",
    });
  }
  if (body === null) throw new Error("deeprelay answered with no JSON");
  return body;
}

function authError(e) {
  return e?.status === 401;
}

// deeprelay occasionally answers 400 invalid_request_error and then 200
// for the same request. Retry such a 400 twice; a stream body can't be
// replayed, and other statuses or 400 types are the host's to handle.
// The host swaps globalThis.fetch per request (magpie's proxy), so call
// the global at send time rather than a captured reference.
const RETRY_DELAYS = [200, 400];

async function isInvalidRequest(res) {
  try {
    const body = await res.clone().json();
    return (body?.error?.type ?? body?.type) === "invalid_request_error";
  } catch {
    return false;
  }
}

async function fetchRetry(input, init = {}) {
  const body = init.body;
  const replayable = body == null || typeof body === "string" || body instanceof Uint8Array;
  for (let attempt = 0; ; attempt++) {
    const res = await globalThis.fetch(input, init);
    if (
      res.status !== 400 ||
      !replayable ||
      attempt >= RETRY_DELAYS.length ||
      !(await isInvalidRequest(res))
    )
      return res;
    res.body?.cancel().catch(() => {});
    await new Promise((r) => setTimeout(r, RETRY_DELAYS[attempt]));
  }
}

// usageError says why a usage read failed in the words magpie's card knows.
function usageError(e) {
  if (e?.status === 403 && e?.code === "insufficient_scope")
    return "deeprelay API key lacks the billing:read scope";
  return e?.message ?? String(e);
}

// ---- usage (magpie's auth.usage hook) ------------------------------------------

function secondsBetween(from, to) {
  const a = Date.parse(from ?? "");
  const b = Date.parse(to ?? "");
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return 0;
  return Math.round((b - a) / 1000);
}

// tokenWindow is one metered allowance: amount of limit used, in millions.
function tokenWindow(name, used, limit, { startsAt, resetsAt } = {}) {
  if (typeof limit !== "number" || !(limit > 0)) return null;
  if (typeof used !== "number" || !Number.isFinite(used) || used < 0)
    return null;
  const amount = used / 1e6;
  const cap = limit / 1e6;
  const w = {
    name,
    used: (used / limit) * 100,
    amount,
    limit: cap,
    unit: "M",
  };
  if (startsAt) w.startsAt = startsAt;
  if (resetsAt) w.resetsAt = resetsAt;
  const span = secondsBetween(startsAt, resetsAt);
  if (span > 0) w.span = span;
  return w;
}

// balanceWindow is the prepaid wallet, 0 included.
function balanceWindow(bal) {
  const cents = bal?.balance_cents;
  if (typeof cents !== "number" || !Number.isFinite(cents) || cents < 0)
    return null;
  const usd = cents / 100;
  return {
    name: "余额",
    balance: usd,
    unit: "USD",
    balanceText: `$${usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
    // magpie benches an account whose wallet is 0; the plan's token
    // meters route it, so the wallet is display only
    aside: true,
  };
}

// windowsOf reads GET /billing/subscription into a usage reading: the plan,
// its period, and the four weighted token meters; nothing is invented when
// the subscription isn't entitled or its usage is absent.
function windowsOf(sub) {
  const out = { windows: [] };
  if (typeof sub?.plan?.name === "string" && sub.plan.name)
    out.plan = sub.plan.name;
  if (typeof sub?.current_period_end === "string" && sub.current_period_end)
    out.until = sub.current_period_end;
  if (typeof sub?.cancel_at_period_end === "boolean")
    out.renew = sub.cancel_at_period_end ? "off" : "auto";
  const q = sub?.quota;
  const u = sub?.usage;
  if (!sub?.subscribed || !q || !u) return out;
  const period = {
    startsAt: u.period_start ?? sub.current_period_start,
    resetsAt: u.period_end ?? sub.current_period_end,
  };
  const week = { startsAt: u.week_start, resetsAt: u.week_resets_at };
  for (const w of [
    tokenWindow(
      "月输入",
      u.weighted_input_tokens,
      q.input_tokens_monthly,
      period,
    ),
    tokenWindow(
      "月输出",
      u.weighted_output_tokens,
      q.output_tokens_monthly,
      period,
    ),
    tokenWindow(
      "周输入",
      u.weekly_weighted_input_tokens,
      q.weekly_input_tokens,
      week,
    ),
    tokenWindow(
      "周输出",
      u.weekly_weighted_output_tokens,
      q.weekly_output_tokens,
      week,
    ),
  ]) {
    if (w) out.windows.push(w);
  }
  return out;
}

// ---- models -------------------------------------------------------------------

function modelKey(id) {
  return id.startsWith("deeprelay/") ? id.slice("deeprelay/".length) : id;
}

// tagOf marks a model: whether the flat plan pays for it, and its usage
// factor when it isn't ×1 (glm-5.4 is ×12: 12000).
function tagOf(m) {
  const parts = [m?.plan_covered === true ? "PLAN" : "PAYG"];
  const factor = Number(m?.usage_factor_milli);
  if (Number.isFinite(factor) && factor > 0 && factor !== 1000)
    parts.push(`×${Number((factor / 1000).toFixed(3))}`);
  return parts.join(" ");
}

// runtimeModel is one GET /v1/models?modality=chat entry as an OpenCode model
// keyed without its deeprelay/ prefix; api.id keeps the id the API takes.
function runtimeModel(m) {
  const id = String(m.id);
  const params = Array.isArray(m.supported_parameters)
    ? m.supported_parameters
    : [];
  const efforts = (
    Array.isArray(m.reasoning_efforts) ? m.reasoning_efforts : []
  ).filter((e) => typeof e === "string" && e.trim() !== "");
  const vision = params.includes("vision");
  const variants = Object.fromEntries(
    efforts.map((e) => [e, { reasoningEffort: e }]),
  );
  return {
    id: modelKey(id),
    providerID: PROVIDER,
    name: typeof m.name === "string" && m.name ? m.name : modelKey(id),
    api: { id, url: API, npm: "@ai-sdk/openai-compatible" },
    status: "active",
    headers: {},
    options: {},
    limit: {
      context: Number.isFinite(m.context_length) ? m.context_length : 0,
      output: Number.isFinite(m.max_completion_tokens)
        ? m.max_completion_tokens
        : 0,
    },
    // magpie reads the top-level temperature, OpenCode capabilities.temperature
    temperature: params.includes("temperature"),
    capabilities: {
      temperature: params.includes("temperature"),
      reasoning: efforts.length > 0,
      attachment: vision,
      toolcall: params.includes("tools"),
      input: { text: true, image: vision },
      output: { text: true },
    },
    release_date: "",
    variants,
    tag: tagOf(m),
  };
}

// ---- the plugin -----------------------------------------------------------------

export const DeeprelayPlugin = async () => ({
  config: async (cfg) => {
    cfg.provider ??= {};
    const was = cfg.provider[PROVIDER] ?? {};
    cfg.provider[PROVIDER] = {
      name: "deeprelay",
      npm: "@ai-sdk/openai-compatible",
      api: API,
      ...was,
      models: { ...(was.models ?? {}) },
    };
  },

  auth: {
    provider: PROVIDER,
    keysUrl: KEYS_URL,

    async loader(getAuth) {
      const key = parseKey(await getAuth());
      if (!key) return {};
      return { baseURL: API, apiKey: key, fetch: fetchRetry };
    },

    // magpie's own hook: the subscription's meters and the wallet balance.
    async usage(getAuth, _provider, options) {
      const key = parseKey(await getAuth());
      if (!key) return { windows: [], error: "not signed in" };
      const signal = options?.signal;
      let sub;
      try {
        sub = await api("/billing/subscription", key, signal);
      } catch (e) {
        // magpie marks a lapsed sign-in only on 401; any other error
        // leaves it as it was
        return {
          windows: [],
          error: usageError(e),
          ...(authError(e) ? { signIn: "expired" } : {}),
        };
      }
      const out = windowsOf(sub);
      try {
        const w = balanceWindow(await api("/billing/balance", key, signal));
        if (w) out.windows.push(w);
      } catch (e) {
        if (authError(e))
          return { ...out, error: usageError(e), signIn: "expired" };
      }
      return out;
    },

    methods: [
      {
        type: "api",
        label: "deeprelay API key",
        placeholder: "deeprelay_live_…",
      },
    ],
  },

  provider: {
    id: PROVIDER,
    // the account's own models: GET /v1/models?modality=chat. A failure
    // hands the given list back, so magpie keeps the list it had.
    async models(provider, { auth, signal } = {}) {
      const have = provider?.models ?? {};
      const key = parseKey(auth);
      if (!key) return have;
      let list;
      try {
        list = await api("/models?modality=chat", key, signal);
      } catch (e) {
        if (authError(e))
          throw Object.assign(new Error(e.message), { signIn: "expired" });
        return have;
      }
      const data = Array.isArray(list?.data) ? list.data : [];
      const out = {};
      for (const m of data) {
        if (
          !m ||
          typeof m.id !== "string" ||
          !m.id ||
          m.status === "deprecated" ||
          m.status === "coming_soon"
        )
          continue;
        out[modelKey(m.id)] = runtimeModel(m);
      }
      return Object.keys(out).length ? out : have;
    },
  },
});

// for tests
export const _internal = {
  PROVIDER,
  API,
  KEYS_URL,
  parseKey,
  fetchRetry,
  windowsOf,
  balanceWindow,
  tokenWindow,
  modelKey,
  tagOf,
  runtimeModel,
};

// The shape the plugin host looks for: default {id, server}.
export default { id: PROVIDER, server: DeeprelayPlugin };
