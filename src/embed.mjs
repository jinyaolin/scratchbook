// Embedding client for an Ollama-style bge-m3 `/api/embed` endpoint.
// Batches, retries transient failures, and bounds concurrency so a large
// index run doesn't stampede the box.
import { CONFIG } from "./config.mjs";

async function embedBatchOnce(texts) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONFIG.embedTimeoutMs);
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

// Cheap liveness probe for status reporting.
export async function embedHealth() {
  try {
    const v = await embedOne("healthcheck");
    return { ok: true, dim: v.length, url: CONFIG.embedUrl, model: CONFIG.embedModel };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e), url: CONFIG.embedUrl, model: CONFIG.embedModel };
  }
}
