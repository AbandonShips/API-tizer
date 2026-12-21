// Streaming chat adapters for each provider.
// Common message format: [{ role: 'system'|'user'|'assistant', content }]
// streamChat(model, messages, { signal, onChunk }) -> Promise<fullText>
import { t } from './i18n.js';

async function* sseLines(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).replace(/\r$/, '');
      buffer = buffer.slice(nl + 1);
      yield line;
    }
  }
  if (buffer) yield buffer;
}

// Parse an HTTP error body into a short human-readable detail. Handles the shapes
// providers actually return:
//   OpenAI/Anthropic/Gemini: { error: { message } } (or { message })
//   xAI Grok auth/billing:   { code, error: "<string>" } — error is a plain string,
//                             so the old `?.error?.message` lookup missed it and users
//                             saw the raw JSON blob instead.
export function errorDetail(bodyText) {
  if (!bodyText) return '';
  try {
    const json = JSON.parse(bodyText);
    if (typeof json?.error === 'string') return json.error;
    if (json?.error?.message != null) return String(json.error.message);
    if (typeof json?.message === 'string') return json.message;
    return bodyText;
  } catch { return bodyText; }
}

// Billing/credit exhaustion and spend caps are a HARD stop — not a key problem and not a
// transient rate limit, so retrying only wastes time and makes it look like a hang/timeout.
// Each provider signals it differently (confirmed against their Dec 2026 docs):
//   OpenAI   : HTTP 429 with error.type/code "insufficient_quota" ("You exceeded your current
//              quota, please check your plan and billing details"). 429 is ALSO the rate-limit
//              code, so we treat it as billing ONLY when the credit/quota markers are present.
//   Anthropic: HTTP 400 invalid_request_error "Your credit balance is too low to access the
//              Anthropic API" (or a self-set usage limit); payment issues can also be 402.
//   xAI Grok : HTTP 402, or 403 permission-denied "used all available credits or reached its
//              monthly spending limit".
//   Gemini   : a plain per-minute 429 RESOURCE_EXHAUSTED is a transient rate limit (keep
//              retrying); only an explicit credit/billing marker is treated as a hard stop.
// Status-gated (402, or markers on 400/403/429) so a stray "credit" word in a 5xx body is
// never misread as billing.
const BILLING_MARKERS = /permission-denied|used all available credits|spend(?:ing)? limit|organization_spend_limit|out of credit|credit[_ ]balance|balance is too low|too low to access|insufficient[_ ]quota|exceeded your current quota|purchase credits|plans? ?& ?billing/i;
export function isBillingExhausted(status, detail) {
  if (status === 402) return true; // Payment Required — unambiguous
  if (status !== 400 && status !== 403 && status !== 429) return false;
  return BILLING_MARKERS.test(detail || '');
}

// True when an error (the object readError throws, or a plain message string) is a billing/credit
// stop — so the retry loop can skip it and the UI can show a "top up credits" message + pill.
export function isBillingError(err) {
  if (err && typeof err === 'object' && err.billing === true) return true;
  return BILLING_MARKERS.test(String(err?.message || err || ''));
}

// Per-provider "you're out of credits" guidance pointing at the right top-up/billing console.
function billingHint(model) {
  switch (model?.type) {
    case 'openai': return t('ext.billing_openai');
    case 'anthropic': return t('ext.billing_anthropic');
    case 'gemini': return t('ext.billing_gemini');
    case 'grok': return t('ext.billing_grok');
    default: return t('ext.billing_generic');
  }
}

// Auth/billing failures must NOT trigger the Grok chat-completions fallback: the
// second call uses the same key and team balance, so it would fail identically
// and only add latency. Fall back only for empty responses or transport/endpoint
// issues (e.g. a deprecated endpoint answering 404/410).
const NO_GROK_FALLBACK_ERR = /HTTP 40[13]\b|invalid api key|incorrect api key|unauthorized|permission-denied|used all available credits|spending limit/i;
export function isGrokFallbackable(err) {
  if (isBillingError(err)) return false; // out of credits → the plain-chat retry fails identically
  return !NO_GROK_FALLBACK_ERR.test(String(err?.message || err || ''));
}

async function readError(response, model) {
  let text = '';
  try { text = await response.text(); } catch { /* ignore */ }
  const detail = errorDetail(text); // errorDetail never throws — it falls back to the raw body
  // Test the RAW body (it also carries stable type/code fields like "insufficient_quota") so a
  // billing stop is caught even when the human message is generic.
  const billing = isBillingExhausted(response.status, text || detail);
  let msg = `HTTP ${response.status} ${response.statusText}${detail ? ' — ' + detail.slice(0, 300) : ''}`;
  if (billing) msg += ' · ' + billingHint(model);
  const err = new Error(msg);
  err.status = response.status;
  err.billing = billing;
  err.provider = model?.type;
  return err;
}

// Split a data URL (data:image/png;base64,XXXX) into mime + base64 payload.
function splitDataUrl(url) {
  const m = /^data:([^;]+);base64,(.*)$/s.exec(url || '');
  return m ? { mime: m[1], data: m[2] } : null;
}
function hasImages(m) { return Array.isArray(m.images) && m.images.length > 0; }

// Normalise a provider's citation array into [{ url, title }], deduped by url.
function normalizeCitations(citations) {
  if (!citations || !citations.length) return [];
  const seen = new Set();
  const out = [];
  for (const c of citations) {
    const url = typeof c === 'string' ? c : (c && (c.url || c.uri));
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const title = (c && typeof c === 'object' && c.title) ? c.title : '';
    out.push({ url, title });
  }
  return out;
}

// ---------- OpenAI-compatible (OpenAI, Grok, local Ollama/LM Studio) ----------
function openAIContent(m) {
  if (!hasImages(m)) return m.content;
  const parts = [];
  if (m.content) parts.push({ type: 'text', text: m.content });
  for (const url of m.images) parts.push({ type: 'image_url', image_url: { url } });
  return parts;
}

async function streamOpenAICompatible(model, messages, { signal, onChunk, onCitations, onActivity, cacheKey }) {
  const base = (model.baseUrl || '').replace(/\/$/, '');
  const body = {
    model: model.model,
    messages: messages.map((m) => ({ role: m.role, content: openAIContent(m) })),
    stream: true,
  };
  // Prompt caching: OpenAI and xAI Grok automatically cache long prompt prefixes and bill the
  // reused tokens at a fraction of the base input rate. A stable prompt_cache_key routes a
  // chat's same-prefix requests (its system + growing history) to the same cache to lift the
  // hit rate — xAI recommends it explicitly. Skip local servers, which may reject the field.
  if (cacheKey && model.type !== 'local') body.prompt_cache_key = cacheKey;
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    signal,
    headers: {
      'Content-Type': 'application/json',
      ...(model.apiKey ? { Authorization: `Bearer ${model.apiKey}` } : {}),
    },
    body: JSON.stringify(body),
  });
  if (!res.ok || !res.body) throw await readError(res, model);

  let full = '';
  let citations = null;
  for await (const line of sseLines(res)) {
    onActivity?.();
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (data === '[DONE]') break;
    if (!data) continue;
    try {
      const json = JSON.parse(data);
      if (Array.isArray(json.citations)) citations = json.citations;
      const delta = json.choices?.[0]?.delta?.content ?? json.choices?.[0]?.message?.content ?? '';
      if (delta) { full += delta; onChunk?.(delta, full); }
    } catch { /* partial json, ignore */ }
  }
  const urls = normalizeCitations(citations);
  if (urls.length) onCitations?.(urls);
  return full;
}

// ---------- OpenAI Responses API (web search tool) ----------
function responsesInput(messages) {
  // Convert chat messages -> Responses API input items. System -> instructions.
  const items = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    const isUser = m.role !== 'assistant';
    // Only user turns carry images in this app; assistant turns are always plain
    // text. Guard on isUser so an assistant message is never mislabeled as user.
    if (isUser && hasImages(m)) {
      const content = [];
      if (m.content) content.push({ type: 'input_text', text: m.content });
      for (const url of m.images) content.push({ type: 'input_image', image_url: url });
      items.push({ role: 'user', content });
    } else {
      items.push({
        role: isUser ? 'user' : 'assistant',
        content: [{ type: isUser ? 'input_text' : 'output_text', text: m.content || '' }],
      });
    }
  }
  return items;
}

async function streamOpenAIResponses(model, messages, { signal, onChunk, onCitations, onActivity, cacheKey }) {
  const base = (model.baseUrl || 'https://api.openai.com/v1').replace(/\/$/, '');
  const instructions = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const res = await fetch(`${base}/responses`, {
    method: 'POST',
    signal,
    headers: {
      'Content-Type': 'application/json',
      ...(model.apiKey ? { Authorization: `Bearer ${model.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: model.model,
      ...(instructions ? { instructions } : {}),
      tools: [{ type: 'web_search' }],
      input: responsesInput(messages),
      // Route same-prefix requests to the same prompt cache (see streamOpenAICompatible).
      ...(cacheKey ? { prompt_cache_key: cacheKey } : {}),
      stream: true,
    }),
  });
  if (!res.ok || !res.body) throw await readError(res, model);

  let full = '';
  const cites = [];
  const pushCite = (ann) => {
    if (!ann) return;
    const url = ann.url || ann.uri;
    if (url) cites.push({ url, title: ann.title || '' });
  };
  for await (const line of sseLines(res)) {
    onActivity?.();
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try {
      const json = JSON.parse(data);
      if (json.type === 'response.output_text.delta' && json.delta) {
        full += json.delta; onChunk?.(json.delta, full);
      }
      // url_citation annotations: handle the several shapes the API emits.
      if (json.type === 'response.output_text.annotation.added') {
        pushCite(json.annotation || json.delta);
      }
      // Final event carries the full output with all annotations — harvest any
      // we might have missed during streaming.
      if (json.type === 'response.completed' && json.response?.output) {
        for (const item of json.response.output) {
          for (const part of (item.content || [])) {
            for (const ann of (part.annotations || [])) {
              if (ann.type === 'url_citation' || ann.url) pushCite(ann);
            }
          }
        }
      }
    } catch { /* ignore */ }
  }
  const urls = normalizeCitations(cites);
  if (urls.length) onCitations?.(urls);
  return full;
}

// ---------- Anthropic (Claude) ----------
function anthropicContent(m) {
  if (!hasImages(m)) return m.content;
  const parts = [];
  for (const url of m.images) {
    const s = splitDataUrl(url);
    if (s) parts.push({ type: 'image', source: { type: 'base64', media_type: s.mime, data: s.data } });
  }
  if (m.content) parts.push({ type: 'text', text: m.content });
  return parts;
}

async function streamAnthropic(model, messages, { signal, onChunk, onCitations, webSearch, maxTokens, onActivity }) {
  const base = (model.baseUrl || 'https://api.anthropic.com/v1').replace(/\/$/, '');
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const convo = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: anthropicContent(m) }));

  const body = {
    model: model.model,
    max_tokens: maxTokens && maxTokens > 0 ? maxTokens : 8192,
    ...(system ? { system } : {}),
    messages: convo,
    // Prompt caching (now GA — no beta header needed): a single top-level ephemeral
    // cache_control turns on automatic caching, so Claude caches the longest stable prefix
    // (tools → system → earlier turns) and advances the breakpoint as the conversation grows.
    // Cache reads cost ~0.1× base input (0.05× on Sonnet/Opus 5.5), so this chat's re-sent
    // system + history — and the master/cross-check reusing them — get much cheaper on
    // follow-ups. Below a model's minimum cacheable length it's a silent no-op.
    cache_control: { type: 'ephemeral' },
    stream: true,
  };
  if (webSearch) {
    body.tools = [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }];
  }
  const res = await fetch(`${base}/messages`, {
    method: 'POST',
    signal,
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': model.apiKey,
      // 2026-10-21 is the current API version. It removes temperature/top_p/top_k (this app
      // sends none) and keeps the app aligned with the docs that enable top-level automatic
      // prompt caching above. The streaming event shapes this parser reads are unchanged.
      'anthropic-version': '2026-10-21',
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok || !res.body) throw await readError(res, model);

  let full = '';
  const cites = [];
  for await (const line of sseLines(res)) {
    onActivity?.();
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data) continue;
    try {
      const json = JSON.parse(data);
      if (json.type === 'content_block_delta' && json.delta?.text) {
        full += json.delta.text;
        onChunk?.(json.delta.text, full);
      }
      // web_search_tool_result blocks carry the visited URLs
      if (json.type === 'content_block_start' && json.content_block?.type === 'web_search_tool_result') {
        const r = json.content_block.content;
        if (Array.isArray(r)) for (const item of r) { if (item?.url) cites.push(item.url); }
      }
      const cit = json.delta?.citation || json.content_block?.citations;
      if (cit) {
        const arr = Array.isArray(cit) ? cit : [cit];
        for (const c of arr) { if (c?.url) cites.push(c.url); }
      }
    } catch { /* ignore */ }
  }
  const urls = normalizeCitations(cites);
  if (urls.length) onCitations?.(urls);
  return full;
}

// ---------- Google Gemini ----------
function geminiParts(m) {
  const parts = [];
  if (m.content) parts.push({ text: m.content });
  if (hasImages(m)) {
    for (const url of m.images) {
      const s = splitDataUrl(url);
      if (s) parts.push({ inlineData: { mimeType: s.mime, data: s.data } });
    }
  }
  return parts.length ? parts : [{ text: '' }];
}

async function streamGemini(model, messages, { signal, onChunk, onCitations, webSearch, onActivity }) {
  const base = (model.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, '');
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const contents = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: geminiParts(m) }));

  // Prompt caching on Gemini is implicit and automatic (Gemini 2.5+, incl. 3.x/4.x): a shared
  // leading prefix is cached and discounted (≈95% off on Gemini 4, 90% on 3.x) with no setup
  // and no cache-write fee. Keeping the systemInstruction + contents order stable (as here) is
  // all that's needed to benefit — there is no request field to toggle it.
  const body = {
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    contents,
  };
  // Google Search grounding via the google_search tool (Gemini 2.x, 3.x and 4.x).
  if (webSearch) body.tools = [{ google_search: {} }];

  const url = `${base}/models/${encodeURIComponent(model.model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(model.apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok || !res.body) throw await readError(res, model);

  let full = '';
  let citations = null;
  for await (const line of sseLines(res)) {
    onActivity?.();
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data) continue;
    try {
      const json = JSON.parse(data);
      const cand = json.candidates?.[0];
      const parts = cand?.content?.parts || [];
      for (const p of parts) {
        // Skip "thought" parts: Gemini 3.x/4.x reason by default, so if thought summaries are
        // ever surfaced (p.thought === true) they must not be mixed into the visible answer.
        if (p.thought) continue;
        if (p.text) { full += p.text; onChunk?.(p.text, full); }
      }
      const chunks = cand?.groundingMetadata?.groundingChunks;
      if (Array.isArray(chunks)) {
        // Gemini returns vertexaisearch redirect URLs — show the source title
        // instead so the list isn't 13× the same domain.
        citations = chunks
          .filter((c) => c?.web?.uri)
          .map((c) => ({ url: c.web.uri, title: c.web.title || '' }));
      }
    } catch { /* ignore */ }
  }
  const urls = normalizeCitations(citations);
  if (urls.length) onCitations?.(urls);
  return full;
}

// Grok web search runs through xAI's Agent Tools API on the Responses endpoint
// (tools: [{ type: 'web_search' }]) — the same shape the app uses for OpenAI. xAI's older
// Chat Completions `search_parameters` (Live Search) is now deprecated → HTTP 410. If the
// web-search attempt yields nothing (or fails before any token streamed), fall back to a
// plain chat completion so the user still gets an answer instead of "(응답 없음)".
// Auth/billing failures (401/403, exhausted credits) never fall back — plain chat
// would fail identically on the same key/balance.
async function streamGrokWithSearch(model, messages, opts) {
  let emitted = false;
  const guarded = { ...opts, onChunk: (d, f) => { emitted = true; opts.onChunk?.(d, f); } };
  try {
    const out = await streamOpenAIResponses(model, messages, guarded);
    if (emitted || (out && out.trim())) return out;
  } catch (e) {
    if (emitted || opts.signal?.aborted || !isGrokFallbackable(e)) throw e;
  }
  return streamOpenAICompatible(model, messages, opts);
}

function streamChatOnce(model, messages, opts = {}) {
  switch (model.type) {
    case 'anthropic': return streamAnthropic(model, messages, opts);
    case 'gemini': return streamGemini(model, messages, opts);
    case 'openai':
      // OpenAI web search runs through the Responses API (web_search tool).
      if (opts.webSearch) return streamOpenAIResponses(model, messages, opts);
      return streamOpenAICompatible(model, messages, opts);
    case 'grok':
      if (opts.webSearch) return streamGrokWithSearch(model, messages, opts);
      return streamOpenAICompatible(model, messages, opts);
    case 'local':
    default: return streamOpenAICompatible(model, messages, opts);
  }
}

// Transient upstream hiccups — e.g. Gemini's "high demand" / "model is overloaded" (503) or
// 429 rate limits — are common when a popular model (like gemini-3.6-flash) is busy, and they
// clear on their own. These spikes are server-side (they hit paid tiers too), so auto-retry a
// couple of times with a few seconds' backoff — but ONLY before any tokens have streamed (so
// output is never duplicated), never on auth/bad-request errors, and never after the user Stops.
const RETRYABLE_ERR = /HTTP (408|409|425|429|500|502|503|504|529)\b|overloaded|high demand|UNAVAILABLE|RESOURCE_EXHAUSTED|Failed to fetch|NetworkError|network error|ECONNRESET|ETIMEDOUT/i;

function retryDelay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
  });
}

// Combine per-attempt error messages: identical errors collapse to one; distinct errors are
// listed in order so a "503 then 409 then 409" surfaces both causes to the user.
function combineErrors(errs) {
  const distinct = [];
  for (const e of errs) if (!distinct.includes(e)) distinct.push(e);
  if (distinct.length === 1) return distinct[0];
  return t('ext.all_attempts_failed', { n: errs.length }) + ' · ' + distinct.map((e, i) => `(${i + 1}) ${e}`).join(' · ');
}

const EMPTY_RESP = t('ext.empty_resp');

export async function streamChat(model, messages, opts = {}) {
  const maxAttempts = 3; // up to 2 retries on transient failures — for ANY provider (incl. local)
  let emitted = false;
  const wrapped = { ...opts, onChunk: (d, f) => { emitted = true; opts.onChunk?.(d, f); } };
  const errs = [];
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let err = null;
    try {
      const result = await streamChatOnce(model, messages, wrapped);
      if (result && result.trim()) return result; // success (even after earlier errors) → return normally
      // Some servers reply 200 with an empty stream during hiccups (no error code). Treat a
      // blank result as a transient failure so it retries too — instead of silently showing nothing.
      err = new Error(EMPTY_RESP);
    } catch (e) {
      err = e;
    }
    const msg = String(err?.message || err);
    // Billing/credit stops never retry — the next attempt uses the same key/balance and fails
    // identically (and the 429 ones would otherwise look like a timeout to the user).
    const retryable = !err?.billing && (msg === EMPTY_RESP || RETRYABLE_ERR.test(msg));
    errs.push(msg);
    // Stop once tokens started (avoid duplicates), on abort, on the last attempt, or for a
    // non-transient error. When retries are exhausted with multiple distinct errors, combine.
    if (emitted || opts.signal?.aborted || attempt >= maxAttempts || !retryable) {
      throw (attempt >= maxAttempts && errs.length > 1) ? new Error(combineErrors(errs)) : err;
    }
    const delay = (attempt === 1 ? 3000 : 5000) + Math.floor(Math.random() * 1000); // ~3s then ~5s (+jitter)
    opts.onRetry?.(attempt, delay);
    await retryDelay(delay, opts.signal);
  }
  throw new Error(combineErrors(errs)); // unreachable (loop always returns/throws) — keeps control flow total
}

// Which provider types support built-in web search in this app.
export const WEB_SEARCH_TYPES = new Set(['openai', 'anthropic', 'gemini', 'grok']);
export function supportsWebSearch(model) {
  return WEB_SEARCH_TYPES.has(model.type);
}
