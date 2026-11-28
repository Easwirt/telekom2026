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

// One chat completion. Returns the assistant message text.
//   chat({ messages, model, json })  — json adds response_format:json_object
export async function chat({ messages, model, json = false, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const base = baseUrl();
  if (!base) throw new LlmError('llm_not_configured');
  const chosen = resolveModel(model);
  if (!chosen) throw new LlmError('llm_not_configured');
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new LlmError('llm_bad_request');
  }

  const body = { model: chosen, messages };
  if (json) body.response_format = { type: 'json_object' };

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
  const content = pickContent(payload);
  if (content === null) throw new LlmError('llm_bad_response');
  return content;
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
