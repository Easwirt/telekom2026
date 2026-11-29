// LLM client (task 08). Server-side only: the API key never leaves this
// module, and nothing here is ever imported by code under public/.
// Speaks the OpenAI-compatible /chat/completions dialect with plain fetch.
// Env is read at call time (like server/auth.js) so tests and scripts can
// set variables after import.
const DEFAULT_TIMEOUT_MS = 30_000;

export class LlmError extends Error {
  constructor(code, { status } = {}) {
    super(code);
    this.name = 'LlmError';
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

function env(name) {
  const value = process.env[name];
  return value === undefined || value === '' ? null : value;
}

function baseUrl() {
  return (env('LLM_BASE_URL') ?? '').replace(/\/+$/, '');
}

// `model` may be a concrete model name or the literal 'fast' to pick
// LLM_FAST_MODEL (falling back to LLM_MODEL). Empty -> default LLM_MODEL.
export function resolveModel(model) {
  if (model === 'fast') return env('LLM_FAST_MODEL') ?? env('LLM_MODEL');
  return model ?? env('LLM_MODEL');
}

function pickContent(payload) {
  const content = payload?.choices?.[0]?.message?.content;
  return typeof content === 'string' ? content : null;
}

// ---- usage metering (task 21) ----------------------------------------------
// Every real LLM call records one ai_usage row (feature, model, tokens, ok).
// Token counts come from the API `usage` object when present, else are
// estimated as chars/4. Metering failures are swallowed: an analytics insert
// must never break an answer. `meter` = { pool, eventId, userId, feature }.

export function estimateTokens(text) {
  const len = typeof text === 'string' ? text.length : JSON.stringify(text ?? '')?.length ?? 0;
  return Math.max(1, Math.ceil(len / 4));
}

export async function recordUsage(
  pool,
  { eventId = null, userId = null, feature = 'unknown', model = '', promptTokens = 0, completionTokens = 0, ok = true } = {}
) {
  if (!pool) return;
  try {
    await pool.query(
      `insert into ai_usage (event_id, user_id, feature, model, prompt_tokens, completion_tokens, ok)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [eventId, userId, String(feature), String(model), promptTokens | 0, completionTokens | 0, ok === true]
    );
  } catch {
    /* metering must never break the call */
  }
}

// Daily caps from ai_limits (scope 'global'): total calls/day across the
// deployment and calls/day per user. Counted over attempts (ok or failed), so
// a broken provider cannot loop unbounded. Throws LlmError('ai_limit_reached')
// — routes map that to HTTP 429.
export async function checkLimit(pool, { userId = null } = {}) {
  if (!pool) return;
  const { rows } = await pool.query(
    `select daily_calls, per_user_daily from ai_limits where scope = 'global' limit 1`
  );
  if (!rows[0]) return;
  const { daily_calls: dailyCalls, per_user_daily: perUser } = rows[0];
  const since = `created_at >= date_trunc('day', now())`;
  if (Number.isFinite(dailyCalls) && dailyCalls >= 0) {
    const { rows: [all] } = await pool.query(
      `select count(*)::int as n from ai_usage where ${since}`
    );
    if (all.n >= dailyCalls) throw new LlmError('ai_limit_reached');
  }
  if (userId && Number.isFinite(perUser) && perUser >= 0) {
    const { rows: [mine] } = await pool.query(
      `select count(*)::int as n from ai_usage where user_id = $1 and ${since}`,
      [userId]
    );
    if (mine.n >= perUser) throw new LlmError('ai_limit_reached');
  }
}

// Transport shared by chat() and chatWithTools(): posts the body to
// $LLM_BASE_URL/chat/completions and returns the raw assistant message
// (content + optional tool_calls). Env (base URL, key) is read per call.
async function postChatCompletions(body, timeoutMs) {
  const base = baseUrl();
  if (!base) throw new LlmError('llm_not_configured');

  const headers = { 'content-type': 'application/json' };
  const apiKey = env('LLM_API_KEY');
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  let res;
  try {
    res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new LlmError('llm_timeout');
    }
    throw new LlmError('llm_unreachable');
  }

  if (!res.ok) throw new LlmError('llm_http_error', { status: res.status });

  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new LlmError('llm_bad_response');
  }
  const message = payload?.choices?.[0]?.message;
  if (!message || typeof message !== 'object') throw new LlmError('llm_bad_response');
  return { message, usage: payload?.usage ?? null };
}

// Runs one transport call and records it in ai_usage when `meter` is given
// (task 21): failures as ok=false, successes with API token counts or a
// chars/4 estimate. `check(message)` validates the reply before it counts as ok.
async function meteredCall({ body, timeoutMs, meter, messages, check }) {
  const fail = async () => {
    if (meter?.pool) {
      await recordUsage(meter.pool, {
        eventId: meter.eventId ?? null, userId: meter.userId ?? null,
        feature: meter.feature ?? 'unknown', model: body.model, ok: false,
      });
    }
  };
  let out;
  try {
    out = await postChatCompletions(body, timeoutMs);
    check(out.message);
  } catch (err) {
    await fail();
    throw err;
  }
  if (meter?.pool) {
    const pt = Number(out.usage?.prompt_tokens);
    const ct = Number(out.usage?.completion_tokens);
    await recordUsage(meter.pool, {
      eventId: meter.eventId ?? null, userId: meter.userId ?? null,
      feature: meter.feature ?? 'unknown', model: body.model,
      promptTokens: Number.isFinite(pt) ? pt : estimateTokens(messages),
      completionTokens: Number.isFinite(ct) ? ct : estimateTokens(out.message.content ?? out.message.tool_calls ?? ''),
      ok: true,
    });
  }
  return out.message;
}

// One chat completion. Returns the assistant message text.
//   chat({ messages, model, json, meter })  — json adds response_format:json_object;
//   meter = { pool, eventId, userId, feature } records the call in ai_usage.
export async function chat({ messages, model, json = false, timeoutMs = DEFAULT_TIMEOUT_MS, meter = null } = {}) {
  if (!baseUrl()) throw new LlmError('llm_not_configured'); // not metered: nothing was attempted
  const chosen = resolveModel(model);
  if (!chosen) throw new LlmError('llm_not_configured');
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new LlmError('llm_bad_request');
  }

  const body = { model: chosen, messages };
  if (json) body.response_format = { type: 'json_object' };

  const message = await meteredCall({
    body, timeoutMs, meter, messages,
    check: (m) => { if (pickContent({ choices: [{ message: m }] }) === null) throw new LlmError('llm_bad_response'); },
  });
  return message.content;
}

// One tool-calling chat completion (task 29). `tools` follows the
// OpenAI-compatible tools param; returns the full assistant message so the
// agent loop can read message.tool_calls ([]-shaped entries with
// { id, type, function: { name, arguments } }). Content may be empty when
// the model only wants to call tools.
export async function chatWithTools({ messages, tools, model, timeoutMs = DEFAULT_TIMEOUT_MS, meter = null } = {}) {
  if (!baseUrl()) throw new LlmError('llm_not_configured'); // not metered: nothing was attempted
  const chosen = resolveModel(model);
  if (!chosen) throw new LlmError('llm_not_configured');
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new LlmError('llm_bad_request');
  }

  const body = { model: chosen, messages };
  if (Array.isArray(tools) && tools.length) body.tools = tools;

  return meteredCall({
    body, timeoutMs, meter, messages,
    check: (m) => {
      const hasContent = typeof m.content === 'string';
      const hasToolCalls = Array.isArray(m.tool_calls) && m.tool_calls.length > 0;
      if (!hasContent && !hasToolCalls) throw new LlmError('llm_bad_response');
    },
  });
}

// Strips optional markdown fences some models wrap JSON in.
function parseJsonLoose(text) {
  const trimmed = String(text ?? '').trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  const raw = fenced ? fenced[1] : trimmed;
  return JSON.parse(raw);
}

// JSON-mode helper with one retry: asks for JSON, parses leniently, and on a
// parse failure (or a non-object reply) retries the identical call once
// before giving up. Returns the parsed object.
export async function chatJson(options = {}) {
  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    const text = await chat({ ...options, json: true });
    try {
      const parsed = parseJsonLoose(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      lastError = new LlmError('llm_bad_json');
    } catch {
      lastError = new LlmError('llm_bad_json');
    }
  }
  throw lastError;
}
