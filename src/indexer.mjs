// Incremental project indexer: walk → detect changed files → chunk → embed →
// upsert into LanceDB. Only changed files are re-read and re-embedded; unchanged
// files are skipped by (mtime,size) and, failing that, by content hash.
//
// Writes are batched per flush: a whole flush's chunk rows go in one `add`, and
// deletes use IN-lists — LanceDB commits a manifest per write, so per-file
// writes would bloat the store and crawl. First index does zero deletes (no
// prior rows), then compacts at the end to prune versions.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { CONFIG, canonicalProject } from "./config.mjs";
import { walkProject } from "./walk.mjs";
import { chunkFile, buildOutline } from "./chunk.mjs";
import { embedTexts, embedAvailability } from "./embed.mjs";
import { addRows, deleteWhere, queryRows, sqlStr, optimizeTable, rebuildFtsIndex } from "./store.mjs";

const sha1 = (s) => crypto.createHash("sha1").update(s).digest("hex");

// ── lexical-only bookkeeping ────────────────────────────────────────────────
// Projects indexed while the embedder was unreachable get zero vectors — the
// BM25 arm and every non-vector tool (refs/events/outline) work fine, but the
// semantic arm must be skipped until a healthy index run re-embeds them. A
// marker file in the db dir records which projects are in that state, so the
// next run with a live embedder auto-upgrades with a full reindex.
const lexicalMarkerFile = () => path.join(CONFIG.dbPath, ".lexical-only.json");
function readLexicalMarker() {
  try { return JSON.parse(fs.readFileSync(lexicalMarkerFile(), "utf8")); } catch { return {}; }
}
function writeLexicalMarker(marker) {
  fs.mkdirSync(CONFIG.dbPath, { recursive: true });
  fs.writeFileSync(lexicalMarkerFile(), JSON.stringify(marker, null, 2));
}
export function isLexicalProject(project) {
  return !!readLexicalMarker()[project];
}
const zeroVec = () => new Array(CONFIG.embedDim).fill(0);

function embedText(relPath, symbol, content) {
  const header = `// ${relPath}${symbol ? " › " + symbol : ""}\n`;
  return header + content;
}

const FLUSH_CHUNKS = 1500; // bound memory + give partial progress on big repos
const IN_BATCH = 400; // keep IN() predicates a sane length

// Delete rows for a set of (project, path) pairs using batched IN-lists.
async function deleteByPaths(name, project, paths) {
  if (!paths.length) return;
  for (let i = 0; i < paths.length; i += IN_BATCH) {
    const slice = paths.slice(i, i + IN_BATCH).map(sqlStr).join(", ");
    await deleteWhere(name, `project = ${sqlStr(project)} AND path IN (${slice})`);
  }
}

export async function indexProject(root, { reindex = false, onProgress = null } = {}) {
  const project = canonicalProject(root);
  const startedAt = Date.now();

  // Embedder present → hybrid index; absent → lexical-only (zero vectors).
  // If this project was previously indexed lexical-only and the embedder is
  // back, force a full reindex so every chunk gains a real vector.
  const health = await embedAvailability();
  const vectorMode = health.ok;
  let upgraded = false;
  if (vectorMode && !reindex && isLexicalProject(project)) {
    reindex = true;
    upgraded = true;
  }

  const files = await walkProject(project);
  const existingRows = await queryRows("files", {
    filter: `project = ${sqlStr(project)}`,
    limit: 500000,
  });
  const existing = new Map(existingRows.map((r) => [r.path, r]));
  const existingPaths = new Set(existing.keys());
  const walkedPaths = new Set(files.map((f) => f.relPath));

  const changed = [];
  const touched = [];
  let unchanged = 0;
  for (const f of files) {
    const ex = existing.get(f.relPath);
    if (!reindex && ex && ex.mtime === f.mtimeMs && ex.size === f.size) {
      unchanged++;
      continue;
    }
    let content;
    try {
      content = await fsp.readFile(f.absPath, "utf8");
    } catch {
      continue;
    }
    const hash = sha1(content);
    if (!reindex && ex && ex.file_hash === hash) {
      touched.push({ f, ex });
      continue;
    }
    changed.push({ f, content, hash });
  }

  const deleted = existingRows.filter((r) => !walkedPaths.has(r.path));

  const stats = {
    project,
    filesScanned: files.length,
    filesIndexed: 0,
    filesUnchanged: unchanged,
    filesTouched: touched.length,
    filesDeleted: deleted.length,
    chunksAdded: 0,
    reindex,
    mode: vectorMode ? "hybrid" : "lexical-only",
    upgraded,
    ...(vectorMode ? {} : { embedHint: health.hint }),
  };

  // --- write changed files in flushes (batched adds + IN-deletes) ---
  let pending = []; // { f, hash, lang, nLines, imports, outline, chunkMeta }
  let pendingCount = 0;

  async function flush() {
    if (!pending.length) return;
    const texts = [];
    for (const pf of pending) for (const c of pf.chunkMeta) texts.push(embedText(pf.f.relPath, c.symbol, c.content));
    const vecs = vectorMode ? await embedTexts(texts) : texts.map(zeroVec);
    const indexedAt = new Date().toISOString();

    // delete prior rows only for files that previously existed
    const toDelete = pending.filter((pf) => existingPaths.has(pf.f.relPath)).map((pf) => pf.f.relPath);
    await deleteByPaths("chunks", project, toDelete);
    await deleteByPaths("files", project, toDelete);

    const chunkRows = [];
    const fileRows = [];
    let vi = 0;
    for (const pf of pending) {
      pf.chunkMeta.forEach((c, i) => {
        chunkRows.push({
          id: sha1(`${project}\n${pf.f.relPath}\n${c.startLine}\n${i}`),
          project,
          path: pf.f.relPath,
          abs_path: pf.f.absPath,
          lang: pf.lang,
          symbol: c.symbol || "",
          start_line: c.startLine,
          end_line: c.endLine,
          file_hash: pf.hash,
          content: c.content,
          mtime: pf.f.mtimeMs,
          indexed_at: indexedAt,
          vector: vecs[vi++],
        });
      });
      fileRows.push({
        id: sha1(`file\n${project}\n${pf.f.relPath}`),
        project,
        path: pf.f.relPath,
        lang: pf.lang,
        size: pf.f.size,
        n_lines: pf.nLines,
        file_hash: pf.hash,
        imports: pf.imports.join(", "),
        outline: pf.outline,
        n_chunks: pf.chunkMeta.length,
        mtime: pf.f.mtimeMs,
        indexed_at: indexedAt,
      });
      stats.filesIndexed++;
      stats.chunksAdded += pf.chunkMeta.length;
    }
    if (chunkRows.length) await addRows("chunks", chunkRows);
    if (fileRows.length) await addRows("files", fileRows);
    if (onProgress) onProgress({ ...stats });
    pending = [];
    pendingCount = 0;
  }

  for (const { f, content, hash } of changed) {
    const parsed = chunkFile(f.relPath, content);
    pending.push({
      f,
      hash,
      lang: parsed.lang || "text",
      nLines: parsed.nLines,
      imports: parsed.imports,
      outline: buildOutline(parsed.imports, parsed.symbols),
      chunkMeta: parsed.chunks,
    });
    pendingCount += parsed.chunks.length || 1;
    if (pendingCount >= FLUSH_CHUNKS) await flush();
  }
  await flush();

  // --- refresh mtime for touched-but-identical files (batched) ---
  if (touched.length) {
    const nowIso = new Date().toISOString();
    await deleteByPaths("files", project, touched.map((t) => t.f.relPath));
    await addRows(
      "files",
      touched.map((t) => ({ ...stripMeta(t.ex), mtime: t.f.mtimeMs, indexed_at: nowIso })),
    );
  }

  // --- drop deleted files (batched) ---
  if (deleted.length) {
    const paths = deleted.map((r) => r.path);
    await deleteByPaths("chunks", project, paths);
    await deleteByPaths("files", project, paths);
  }

  // --- compact to prune old manifest versions / reclaim space ---
  if (stats.filesIndexed > 0 || deleted.length || touched.length) {
    await optimizeTable("chunks").catch(() => {});
    await optimizeTable("files").catch(() => {});
    // Keep the lexical (BM25) arm current — a plain FTS index doesn't absorb the
    // chunks we just added/removed, so rebuild it after any content change.
    await rebuildFtsIndex("chunks", "content").catch(() => {});
  }

  // Record / clear the lexical-only marker only after the run succeeded.
  const marker = readLexicalMarker();
  if (!vectorMode && !marker[project]) {
    marker[project] = new Date().toISOString();
    writeLexicalMarker(marker);
  } else if (vectorMode && marker[project]) {
    delete marker[project];
    writeLexicalMarker(marker);
  }

  stats.elapsedMs = Date.now() - startedAt;
  return stats;
}

function stripMeta(row) {
  const { score, _distance, ...rest } = row;
  return rest;
}

export async function forgetProject(root) {
  const project = canonicalProject(root);
  const marker = readLexicalMarker();
  if (marker[project]) {
    delete marker[project];
    writeLexicalMarker(marker);
  }
  const pred = `project = ${sqlStr(project)}`;
  await deleteWhere("chunks", pred);
  await deleteWhere("files", pred);
  await optimizeTable("chunks", { minIntervalMs: 0 }).catch(() => {});
  await optimizeTable("files", { minIntervalMs: 0 }).catch(() => {});
  return { project };
}
