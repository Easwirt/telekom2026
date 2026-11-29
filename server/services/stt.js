// Speech-to-text client (task 30). Server-side only: like llm.js, the API key
// never leaves this module. Speaks the OpenAI-compatible
// POST /audio/transcriptions dialect (multipart) with plain fetch and asks for
// response_format=verbose_json so segment timestamps come back and every
// segment can become a caption with start_ms/end_ms.
//
// Env (read at call time so tests can set variables after import):
//   STT_BASE_URL — defaults to LLM_BASE_URL when unset
//   STT_API_KEY  — defaults to LLM_API_KEY when unset
//   STT_MODEL    — e.g. whisper-1 (no default; empty STT = not configured)

const DEFAULT_TIMEOUT_MS = 60_000;

export class SttError extends Error {
  constructor(code, { status } = {}) {
    super(code);
    this.name = 'SttError';
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

function env(name) {
  const value = process.env[name];
  return value === undefined || value === '' ? null : value;
}

export function sttConfig() {
  const baseUrl = (env('STT_BASE_URL') ?? env('LLM_BASE_URL') ?? '').replace(/\/+$/, '');
  const apiKey = env('STT_API_KEY') ?? env('LLM_API_KEY');
  const model = env('STT_MODEL');
  if (!baseUrl || !model) return null;
  return { baseUrl, apiKey, model };
}

// A ~0.25 s 16 kHz mono PCM WAV with a quiet sine tone — small, valid audio
// used only to probe whether the endpoint really transcribes.
function probeWav() {
  const rate = 16000;
  const seconds = 0.25;
  const samples = Math.floor(rate * seconds);
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    data.writeInt16LE(Math.round(1200 * Math.sin((2 * Math.PI * 440 * i) / rate)), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

// ---- one-shot probe (cached for the process lifetime) ----------------------
// True when the STT endpoint answered 200 for a real transcription request;
// false when it is unreachable, unconfigured or has no /audio/transcriptions
// ("needs STT endpoint"). Tests can override the cached result.
let probeCache = null; // true | false | null (not probed yet)

export function setSttProbeOverride(value) {
  probeCache = value;
}

export function sttProbeCached() {
  return probeCache;
}

export async function probeStt({ force = false } = {}) {
  if (!force && probeCache !== null) return probeCache;
  const cfg = sttConfig();
  if (!cfg) {
    probeCache = false;
    return false;
  }
  const form = new FormData();
  form.append('file', new Blob([probeWav()], { type: 'audio/wav' }), 'probe.wav');
  form.append('model', cfg.model);
  form.append('response_format', 'json');
  try {
    const headers = {};
    if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
    const res = await fetch(`${cfg.baseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers,
      body: form,
      signal: AbortSignal.timeout(20_000),
    });
    probeCache = res.ok;
  } catch {
    probeCache = false;
  }
  return probeCache;
}

// Transcribes one audio chunk. Returns
//   { text, segments: [{ start_ms, end_ms, text }] }
// with timings converted from the API's seconds to milliseconds. Segments are
// optional — a plain-text answer becomes one segment starting at 0.
export async function transcribeAudio(buffer, { mimeType = 'audio/webm', filename = 'chunk.webm', lang = 'en', timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const cfg = sttConfig();
  if (!cfg) throw new SttError('stt_not_configured');

  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mimeType }), filename);
  form.append('model', cfg.model);
  form.append('response_format', 'verbose_json');
  if (lang) form.append('language', lang);

  const headers = {};
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;

  let res;
  try {
    res = await fetch(`${cfg.baseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers,
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') throw new SttError('stt_timeout');
    throw new SttError('stt_unreachable');
  }
  if (!res.ok) throw new SttError('stt_http_error', { status: res.status });

  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new SttError('stt_bad_response');
  }

  const toMs = (value) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? Math.round(n * 1000) : null;
  };
  const clean = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
  const rawSegments = Array.isArray(payload?.segments) ? payload.segments : [];
  const segments = rawSegments
    .map((seg) => ({ start_ms: toMs(seg?.start), end_ms: toMs(seg?.end), text: clean(seg?.text) }))
    .filter((seg) => seg.text.length > 0);

  const text = clean(payload?.text);
  if (!text && segments.length === 0) throw new SttError('stt_empty');
  return {
    text,
    segments: segments.length > 0 ? segments : [{ start_ms: 0, end_ms: null, text }],
  };
}
