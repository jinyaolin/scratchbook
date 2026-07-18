// Central configuration for the scratchbook MCP.
// Everything is overridable via env so the server can point at a different
// embedding box / model / db location without code changes.
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

function envNum(name, fallback) {
  const v = process.env[name];
  if (v == null || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export const CONFIG = {
  // Ollama bge-m3 by default (1024-dim, batched). Point SCRATCHBOOK_EMBED_URL at
  // any Ollama-style `/api/embed` endpoint — local, LAN, or a remote GPU box.
  embedUrl: process.env.SCRATCHBOOK_EMBED_URL || "http://localhost:11434/api/embed",
  embedModel: process.env.SCRATCHBOOK_EMBED_MODEL || "bge-m3",
  embedDim: envNum("SCRATCHBOOK_EMBED_DIM", 1024),
  embedBatch: envNum("SCRATCHBOOK_EMBED_BATCH", 16),
  embedConcurrency: envNum("SCRATCHBOOK_EMBED_CONCURRENCY", 4),
  embedTimeoutMs: envNum("SCRATCHBOOK_EMBED_TIMEOUT_MS", 60000),

  // LanceDB lives outside any single repo so one server serves every project.
  dbPath: process.env.SCRATCHBOOK_DB || path.join(os.homedir(), ".scratchbook", "lancedb"),

  // Indexing knobs.
  maxFileKb: envNum("SCRATCHBOOK_MAX_FILE_KB", 512),
  chunkMaxChars: envNum("SCRATCHBOOK_CHUNK_MAX_CHARS", 1600),
  chunkMinChars: envNum("SCRATCHBOOK_CHUNK_MIN_CHARS", 240),
  chunkOverlapLines: envNum("SCRATCHBOOK_CHUNK_OVERLAP_LINES", 8),
};

// Canonicalise a project root: absolute, symlink-resolved, no trailing slash.
// This string is the namespace key for every row belonging to a codebase.
export function canonicalProject(p) {
  const abs = path.resolve(p || process.cwd());
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}
