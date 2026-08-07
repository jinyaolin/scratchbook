// LanceDB storage layer.
//
// One database at CONFIG.dbPath, three tables, every row namespaced by the
// canonical project root so a single server serves every codebase. Schemas are
// declared explicitly (Arrow) rather than inferred, so empty tables and int /
// fixed-size-vector columns behave predictably.
import * as lancedb from "@lancedb/lancedb";
import * as arrow from "apache-arrow";
import fs from "node:fs";
import path from "node:path";
import { CONFIG } from "./config.mjs";

const DIM = CONFIG.embedDim;

function vecField(name) {
  return new arrow.Field(name, new arrow.FixedSizeList(DIM, new arrow.Field("item", new arrow.Float32(), true)), true);
}
const utf8 = (n) => new arrow.Field(n, new arrow.Utf8(), true);
const i32 = (n) => new arrow.Field(n, new arrow.Int32(), true);
const f64 = (n) => new arrow.Field(n, new arrow.Float64(), true);

const SCHEMAS = {
  chunks: new arrow.Schema([
    utf8("id"), utf8("project"), utf8("path"), utf8("abs_path"), utf8("lang"),
    utf8("symbol"), i32("start_line"), i32("end_line"), utf8("file_hash"),
    utf8("content"), f64("mtime"), utf8("indexed_at"), vecField("vector"),
  ]),
  files: new arrow.Schema([
    utf8("id"), utf8("project"), utf8("path"), utf8("lang"), i32("size"),
    i32("n_lines"), utf8("file_hash"), utf8("imports"), utf8("outline"),
    i32("n_chunks"), f64("mtime"), utf8("indexed_at"),
  ]),
  journal: new arrow.Schema([
    utf8("id"), utf8("project"), utf8("ts"), utf8("tags"), utf8("text"),
    vecField("vector"),
  ]),
};

let _db = null;
const _tables = {};

async function db() {
  if (!_db) _db = await lancedb.connect(CONFIG.dbPath);
  return _db;
}

async function table(name) {
  if (_tables[name]) return _tables[name];
  const conn = await db();
  const names = await conn.tableNames();
  _tables[name] = names.includes(name)
    ? await conn.openTable(name)
    : await conn.createEmptyTable(name, SCHEMAS[name]);
  return _tables[name];
}

// ── 多寫者自保 ─────────────────────────────────────────────────
// 寫這個 db 的進程不只一個:MCP server(長駐)與 CLI(Stop hook,每次 turn 都跑)。
// 外部進程 compact(optimize)後,本進程快取的 manifest 會指向已刪除的 fragment,
// 任何讀寫都炸 LanceError(Not found: *.lance)。修法:失敗時清快取重連
// (拿到最新 manifest)重試一次 — server 不再需要重啟才能自愈。
function resetCache() {
  _db = null;
  for (const k of Object.keys(_tables)) delete _tables[k];
}

const looksLikeLanceTear = (e) => /LanceError|Not found:|\.lance/i.test(String(e?.message || e));

async function withRetry(fn) {
  try {
    return await fn();
  } catch (e) {
    if (!looksLikeLanceTear(e)) throw e;
    resetCache();
    return await fn();
  }
}

// SQL string literal escaping for filter predicates.
export function sqlStr(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}

export async function addRows(name, rows) {
  if (!rows.length) return;
  await withRetry(async () => {
    const t = await table(name);
    await t.add(rows);
  });
}

export async function deleteWhere(name, predicate) {
  await withRetry(async () => {
    const t = await table(name);
    await t.delete(predicate);
  });
}

// Vector search returning plain rows (vector column excluded), with score = 1 - cosine_distance.
export async function vectorSearch(name, queryVec, { k = 8, filter = null, columns = null } = {}) {
  return withRetry(async () => {
    const t = await table(name);
    let q = t.search(queryVec).distanceType("cosine").limit(k);
    if (filter) q = q.where(filter);
    if (columns) q = q.select(columns);
    const rows = await q.toArray();
    return rows.map((r) => {
      const { _distance, vector, ...rest } = r;
      return { ...rest, score: typeof _distance === "number" ? 1 - _distance : null };
    });
  });
}

// ── Full-text (BM25) + hybrid retrieval ──────────────────────────────────────
// Semantic (embedding) search misses exact identifiers — a query for the symbol
// `resolveAnnotatedMap` can rank semantically-similar-but-differently-named code
// above the exact hit. A lexical BM25 arm nails those; fusing the two (RRF) gives
// concept recall AND exact-term precision. LanceDB has native FTS (Tantivy).

async function hasFtsIndex(t, column) {
  try {
    const idx = await t.listIndices();
    return idx.some((i) => i.indexType === "FTS" && (i.columns || []).includes(column));
  } catch {
    return false;
  }
}

// Create the FTS index if missing (cheap after the first build). Called lazily at
// search time so projects indexed before this feature still get a lexical arm.
export async function ensureFtsIndex(name, column) {
  await withRetry(async () => {
    const t = await table(name);
    if (await hasFtsIndex(t, column)) return;
    try {
      await t.createIndex(column, { config: lancedb.Index.fts() });
    } catch {
      // FTS unavailable → hybridSearch degrades to vector-only.
    }
  });
}

// Rebuild the FTS index so it reflects freshly (re)indexed rows — a plain FTS
// index does not auto-absorb later inserts. Called at the end of indexProject.
export async function rebuildFtsIndex(name, column) {
  await withRetry(async () => {
    const t = await table(name);
    try {
      await t.createIndex(column, { config: lancedb.Index.fts(), replace: true });
    } catch {
      // best-effort; search still works via the vector arm.
    }
  });
}

// Lexical BM25 search over `textColumn`. Returns rows (vector stripped) with
// score = BM25 _score. Query is sanitised to word/CJK tokens so FTS operators in
// user text can't break the parser; on any failure returns [] (vector covers it).
export async function ftsSearch(name, queryText, { k = 8, filter = null, columns = null, textColumn = "content" } = {}) {
  const q = String(queryText || "").replace(/[^\p{L}\p{N}_\s]/gu, " ").replace(/\s+/g, " ").trim();
  if (!q) return [];
  await ensureFtsIndex(name, textColumn);
  const cols = columns ? [...new Set(["id", ...columns])] : null;
  return withRetry(async () => {
    const t = await table(name);
    try {
      let query = t.query().nearestToText(q, [textColumn]);
      if (filter) query = query.where(filter);
      if (cols) query = query.select(cols);
      query = query.limit(k);
      const rows = await query.toArray();
      return rows.map((r) => {
        const { _score, vector, ...rest } = r;
        return { ...rest, score: typeof _score === "number" ? _score : null };
      });
    } catch {
      return [];
    }
  });
}

// Hybrid: run the semantic + lexical arms and fuse by Reciprocal Rank Fusion.
// RRF is rank-based (not score-scale-based), so cosine and BM25 combine without
// normalisation. `via` records which arm(s) surfaced each row (sem / lex / both).
export async function hybridSearch(name, { queryVec, queryText, k = 8, filter = null, columns = null, textColumn = "content" }) {
  const pool = Math.max(k * 4, 24);
  const cols = columns ? [...new Set(["id", ...columns])] : null;
  const [vec, fts] = await Promise.all([
    queryVec ? vectorSearch(name, queryVec, { k: pool, filter, columns: cols }).catch(() => []) : Promise.resolve([]),
    queryText ? ftsSearch(name, queryText, { k: pool, filter, columns: cols, textColumn }).catch(() => []) : Promise.resolve([]),
  ]);
  const RRF_K = 60;
  const merged = new Map();
  const fuse = (rows, tag) =>
    rows.forEach((r, i) => {
      const key = r.id ?? JSON.stringify(r);
      const e = merged.get(key) || { row: r, rrf: 0, via: new Set() };
      e.rrf += 1 / (RRF_K + i + 1);
      e.via.add(tag);
      merged.set(key, e);
    });
  fuse(vec, "sem");
  fuse(fts, "lex");
  return [...merged.values()]
    .sort((a, b) => b.rrf - a.rrf)
    .slice(0, k)
    .map((e) => ({ ...e.row, score: e.rrf, via: [...e.via].sort().join("+") }));
}

// Non-vector query (structural browse), ordered client-side.
export async function queryRows(name, { filter = null, columns = null, limit = 1000 } = {}) {
  return withRetry(async () => {
    const t = await table(name);
    let q = t.query();
    if (filter) q = q.where(filter);
    if (columns) q = q.select(columns);
    q = q.limit(limit);
    const rows = await q.toArray();
    return rows.map((r) => {
      const { vector, ...rest } = r;
      return rest;
    });
  });
}

export async function countRows(name, filter = null) {
  return withRetry(async () => {
    const t = await table(name);
    return filter ? await t.countRows(filter) : await t.countRows();
  });
}

// Compact fragments and prune old manifest versions to keep the store lean.
// Horizon = call time: every version written during the index is older than
// this and gets pruned, while compaction's freshly-written version (created
// after this instant) and the always-retained latest manifest survive. A
// margin of -1s would strand fragments from the final flush, leaving the store
// ~2x larger, so prune right up to "now".
//
// 節流:compact 會讓其他進程快取的 manifest 失效,而且本身很貴。
// 用 dbPath 下的戳記檔限制每張表每 10 分鐘最多 compact 一次(跨進程有效);
// forgetProject 等需要立即清理的呼叫傳 minIntervalMs: 0。
const stampsFile = () => path.join(CONFIG.dbPath, ".optimize-stamps.json");
function readStamps() {
  try { return JSON.parse(fs.readFileSync(stampsFile(), "utf8")); } catch { return {}; }
}

export async function optimizeTable(name, { minIntervalMs = 10 * 60 * 1000 } = {}) {
  const stamps = readStamps();
  if (minIntervalMs > 0 && Date.now() - (stamps[name] || 0) < minIntervalMs) return false;
  await withRetry(async () => {
    const t = await table(name);
    await t.optimize({ cleanupOlderThan: new Date() });
  });
  fs.mkdirSync(CONFIG.dbPath, { recursive: true });
  fs.writeFileSync(stampsFile(), JSON.stringify({ ...stamps, [name]: Date.now() }));
  return true;
}

// Distinct project roots seen across chunks + journal, with counts.
export async function listProjects() {
  const seen = new Map();
  for (const name of ["chunks", "journal"]) {
    let rows;
    try {
      rows = await queryRows(name, { columns: ["project"], limit: 100000 });
    } catch {
      rows = [];
    }
    for (const r of rows) {
      const p = r.project;
      if (!seen.has(p)) seen.set(p, { project: p, chunks: 0, notes: 0 });
      if (name === "chunks") seen.get(p).chunks++;
      else seen.get(p).notes++;
    }
  }
  return [...seen.values()].sort((a, b) => b.chunks - a.chunks);
}
