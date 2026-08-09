// Embedding client for an Ollama-style bge-m3 `/api/embed` endpoint.
// Batches, retries transient failures, and bounds concurrency so a large
// index run doesn't stampede the box.
//
// The embedder is an OPTIONAL accelerator, not a hard dependency: callers use
// embedAvailability() to decide between hybrid (semantic+BM25) and
// lexical-only (BM25) mode, so a fresh install works with no embedding
// service at all.
import { CONFIG } from "./config.mjs";

async function embedBatchOnce(texts, timeoutMs = CONFIG.embedTimeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(CONFIG.embedUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: CONFIG.embedModel, input: texts }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`embed HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
    const data = await res.json();
    const emb = data.embeddings;
    if (!Array.isArray(emb) || emb.length !== texts.length) {
      throw new Error(`embed returned ${emb ? emb.length : "no"} vectors for ${texts.length} inputs`);
    }
    return emb;
  } finally {
    clearTimeout(timer);
  }
}

async function withRetry(fn, tries = 4) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (i < tries - 1) {
        const delay = Math.min(8000, 400 * 2 ** i);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }
  throw lastErr;
}

// Embed an array of strings; returns vectors aligned 1:1 with the input.
// Empty strings are replaced with a single space (Ollama rejects empty input).
export async function embedTexts(texts) {
  if (texts.length === 0) return [];
  const safe = texts.map((t) => (t && t.trim() ? t : " "));

  const batches = [];
  for (let i = 0; i < safe.length; i += CONFIG.embedBatch) {
    batches.push({ start: i, items: safe.slice(i, i + CONFIG.embedBatch) });
  }

  const out = new Array(safe.length);
  let cursor = 0;
  async function worker() {
    for (;;) {
      const b = batches[cursor++];
      if (!b) return;
      const vecs = await withRetry(() => embedBatchOnce(b.items));
      for (let j = 0; j < vecs.length; j++) out[b.start + j] = vecs[j];
    }
  }
  const n = Math.min(CONFIG.embedConcurrency, batches.length);
  await Promise.all(Array.from({ length: n }, worker));
  return out;
}

export async function embedOne(text) {
  const [v] = await embedTexts([text]);
  return v;
}

// Classify a probe failure into an actionable hint for the user.
function failureHint(err) {
  const msg = String(err && err.message ? err.message : err);
  if (/HTTP 404|not found|no such model|model .* not/i.test(msg)) {
    return `model '${CONFIG.embedModel}' missing on the endpoint — run: ollama pull ${CONFIG.embedModel}`;
  }
  return `no embedding service at ${CONFIG.embedUrl} — install Ollama + \`ollama pull ${CONFIG.embedModel}\`, or set SCRATCHBOOK_EMBED_URL. Meanwhile scratchbook runs in lexical-only (BM25) mode.`;
}

// Single-attempt probe with a short timeout — NEVER the retrying path above,
// which can hang for minutes against a dead endpoint. This is the basis for
// the hybrid vs lexical-only decision, so it must fail fast.
async function probeOnce(timeoutMs = 3000) {
  try {
    const [v] = await embedBatchOnce(["healthcheck"], timeoutMs);
    return { ok: true, dim: v.length, url: CONFIG.embedUrl, model: CONFIG.embedModel };
  } catch (e) {
    return {
      ok: false,
      error: String(e && e.message ? e.message : e),
      hint: failureHint(e),
      url: CONFIG.embedUrl,
      model: CONFIG.embedModel,
    };
  }
}

// Cached availability check (60s TTL) — cheap enough to call before every
// search/index without re-probing a dead endpoint on each tool call.
let _avail = null; // { at, health }
export async function embedAvailability({ ttlMs = 60_000 } = {}) {
  if (_avail && Date.now() - _avail.at < ttlMs) return _avail.health;
  const health = await probeOnce();
  _avail = { at: Date.now(), health };
  return health;
}

// Cheap liveness probe for status reporting.
export async function embedHealth() {
  return probeOnce(5000);
}
