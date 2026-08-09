#!/usr/bin/env node
// Scratchbook MCP — a personal codebase memory for Claude Code.
//
// Purpose: when working in an unfamiliar codebase, grep only finds what you can
// name and mostly within one directory. This gives you (a) semantic search over
// the *whole* repo so you can locate behaviour by meaning, (b) a structural
// outline so you can grasp organisation fast, and (c) a journal so you can
// remember what you were doing and what looked suspicious. It augments — does
// not replace — grep/Read; the point is to spend attention on design and on
// hunting real bugs instead of on locating code.
//
// IMPORTANT: stdout is reserved for the JSON-RPC transport. Never console.log
// here; diagnostics go to stderr only.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import crypto from "node:crypto";

import { CONFIG, canonicalProject } from "./config.mjs";
import { indexProject, forgetProject, isLexicalProject } from "./indexer.mjs";
import { embedOne, embedHealth, embedAvailability } from "./embed.mjs";
import {
  vectorSearch,
  hybridSearch,
  rebuildFtsIndex,
  queryRows,
  countRows,
  addRows,
  deleteWhere,
  listProjects,
  sqlStr,
} from "./store.mjs";
import { addNote, readBoard, readSession, readArtifact, launchGaze } from "./gaze.mjs";
import { findRefs, findEvents } from "./refs.mjs";

function resolveProject(input) {
  if (input === "global") return "global";
  return canonicalProject(input || process.cwd());
}

function textResult(text) {
  return { content: [{ type: "text", text }] };
}
function errResult(text) {
  return { content: [{ type: "text", text }], isError: true };
}

function clip(s, max) {
  if (s == null) return "";
  return s.length > max ? s.slice(0, max) + "\n… [truncated]" : s;
}

// Make C0 control characters + DEL visible with `cat -A`-style caret notation
// (NUL → ^@, VT → ^K, CR → ^M, DEL → ^?, …). Tab and newline are left as-is so
// real indentation and the snippet's line structure are preserved. Without this,
// an invisible byte — e.g. a raw NUL used as an in-band sentinel — renders as
// blank in the snippet and gets misread as a space, hiding what the source
// actually contains (exactly the trap that once masked a NUL sentinel as ` V0 `).
function visibleCtrl(s) {
  if (s == null) return "";
  return String(s).replace(/[\x00-\x08\x0B-\x1F\x7F]/g, (c) => {
    const code = c.charCodeAt(0);
    return "^" + String.fromCharCode(code === 0x7f ? 0x3f : code + 0x40);
  });
}

// Human-readable age of an ISO timestamp — surfaced on recall so a stale note
// (esp. a remembered gaze synthesis, which never auto-updates) reads as old at a
// glance instead of masquerading as current understanding.
function ageHint(ts) {
  try {
    const ms = Date.now() - new Date(ts).getTime();
    if (!Number.isFinite(ms) || ms < 0) return "";
    const d = Math.floor(ms / 86400000);
    if (d >= 1) return `${d}d ago`;
    const h = Math.floor(ms / 3600000);
    if (h >= 1) return `${h}h ago`;
    return "recent";
  } catch {
    return "";
  }
}

// Semantic arm is optional: return a query vector when the embedder is up and
// the project's index actually has real vectors; otherwise null + a note, and
// hybridSearch degrades to its lexical (BM25) arm alone.
async function semanticArm(text, proj = null) {
  if (proj && proj !== "global" && isLexicalProject(proj)) {
    return { qv: null, note: "lexical-only index (indexed without an embedder) — run scratchbook_index to upgrade to semantic search" };
  }
  const h = await embedAvailability();
  if (!h.ok) return { qv: null, note: `lexical-only (BM25) — ${h.hint || h.error}` };
  return { qv: await embedOne(text), note: null };
}

// Journal rows need a vector column; when the embedder is down store zeros —
// the note still surfaces via BM25, it just won't rank semantically.
async function embedOrZero(text) {
  const h = await embedAvailability();
  if (!h.ok) return { vec: new Array(CONFIG.embedDim).fill(0), lexical: true };
  return { vec: await embedOne(text), lexical: false };
}

// ---------------------------------------------------------------------------

const server = new McpServer({ name: "scratchbook", version: "0.1.0" });

server.registerTool(
  "scratchbook_index",
  {
    title: "Index codebase",
    description:
      "Index or refresh a codebase into the scratchbook so it can be semantically searched. " +
      "Incremental — only files changed since last run are re-read and re-embedded. Respects .gitignore " +
      "(uses `git ls-files` when available). Run once when you start working on a project, and again after " +
      "significant edits. Pass the absolute project root as `path`.",
    inputSchema: {
      path: z.string().optional().describe("Absolute path to the codebase root. Defaults to the server's cwd."),
      reindex: z.boolean().optional().describe("Force a full re-embed of every file, ignoring change detection."),
    },
  },
  async ({ path, reindex }) => {
    try {
      const s = await indexProject(path || process.cwd(), { reindex: !!reindex });
      const lines = [
        `Indexed ${s.project}`,
        `  scanned=${s.filesScanned} indexed=${s.filesIndexed} unchanged=${s.filesUnchanged} touched=${s.filesTouched} deleted=${s.filesDeleted}`,
        `  chunks added=${s.chunksAdded}  elapsed=${(s.elapsedMs / 1000).toFixed(1)}s${s.reindex ? "  (full reindex)" : ""}`,
      ];
      if (s.mode === "lexical-only") {
        lines.push(`  ⚠ lexical-only mode: ${s.embedHint || "no embedding service"}`);
        lines.push("    (search/refs/events/outline/journal all work — BM25 instead of semantic; re-run scratchbook_index once an embedder is up to upgrade)");
      } else if (s.upgraded) {
        lines.push("  ⬆ upgraded: embedder is back — full reindex added real vectors, semantic search enabled");
      }
      if (s.filesIndexed === 0 && s.chunksAdded === 0 && !reindex) {
        lines.push("  (nothing changed — index already up to date)");
      }
      return textResult(lines.join("\n"));
    } catch (e) {
      return errResult(`index failed: ${e.message || e}`);
    }
  },
);

server.registerTool(
  "scratchbook_search",
  {
    title: "Semantic code search",
    description:
      "Semantic search across a codebase's indexed code. Returns the most relevant code chunks with " +
      "file:line locations, enclosing symbol and a snippet — across the whole repo, not just one directory " +
      "(unlike grep). Use it to locate where a concept or behaviour lives before reading files. Ask in natural " +
      "language ('where are TTS chunks cached', 'auth token verification'). The project must be indexed first.",
    inputSchema: {
      query: z.string().describe("Natural-language description of the code/behaviour you're looking for."),
      project: z.string().optional().describe("Absolute project root. Defaults to the server's cwd."),
      k: z.number().int().min(1).max(30).optional().describe("Number of results (default 8)."),
      path_prefix: z.string().optional().describe("Restrict to paths starting with this prefix, e.g. 'lib/tts'."),
      lang: z.string().optional().describe("Restrict to a language, e.g. 'typescript', 'python'."),
    },
  },
  async ({ query, project, k, path_prefix, lang }) => {
    try {
      const proj = resolveProject(project);
      const total = await countRows("chunks", `project = ${sqlStr(proj)}`);
      if (total === 0) {
        return textResult(`No index for ${proj}. Run scratchbook_index with path="${proj}" first.`);
      }
      const clauses = [`project = ${sqlStr(proj)}`];
      if (path_prefix) clauses.push(`path LIKE ${sqlStr(path_prefix + "%")}`);
      if (lang) clauses.push(`lang = ${sqlStr(lang)}`);
      // Hybrid: semantic (embedding) + lexical (BM25) fused by RRF. Semantic finds
      // behaviour by meaning; lexical nails exact identifiers the embedding would
      // rank below near-synonyms. `via` marks which arm(s) surfaced each hit.
      // With no embedder (or a lexical-only index) qv is null → BM25 alone.
      const { qv, note } = await semanticArm(query, proj);
      const rows = await hybridSearch("chunks", {
        queryVec: qv,
        queryText: query,
        k: k || 8,
        filter: clauses.join(" AND "),
        columns: ["path", "start_line", "end_line", "lang", "symbol", "content"],
        textColumn: "content",
      });
      if (!rows.length) return textResult(`No matches in ${proj} for: ${query}${note ? `\n(${note})` : ""}`);
      const out = [`${rows.length} results in ${proj} for: ${query}${note ? `  [${note}]` : ""}`, ""];
      rows.forEach((r, i) => {
        const sym = r.symbol ? ` ${r.symbol}` : "";
        out.push(`${i + 1}. ${r.path}:${r.start_line}-${r.end_line}  [${r.lang}]${sym}  (${r.via || "sem"})`);
        out.push("```" + (r.lang || ""));
        out.push(visibleCtrl(clip(r.content, 1200)));
        out.push("```");
      });
      return textResult(out.join("\n"));
    } catch (e) {
      return errResult(`search failed: ${e.message || e}`);
    }
  },
);

server.registerTool(
  "scratchbook_refs",
  {
    title: "Exact reference lookup",
    description:
      "Exhaustive, exact-token reference lookup for one identifier across a codebase's indexed code — " +
      "grep-shaped, not ranked: EVERY definition and reference line, definitions separated out, references " +
      "grouped by file with line numbers. Use it for 'who uses / who calls X' before changing X, or to trace a " +
      "string event name. Complements scratchbook_search: that finds code by MEANING, this enumerates an exact " +
      "name (case-sensitive). Works where no shell/grep is available. The project must be indexed first (results " +
      "reflect the index, not unsaved edits).",
    inputSchema: {
      symbol: z.string().describe("The exact identifier or string to enumerate, e.g. 'broadcastAll' or 'player_renamed'."),
      project: z.string().optional().describe("Absolute project root. Defaults to the server's cwd."),
      path_prefix: z.string().optional().describe("Restrict to paths starting with this prefix, e.g. 'server/core'."),
      lang: z.string().optional().describe("Restrict to a language, e.g. 'javascript'."),
      limit: z.number().int().min(1).max(2000).optional().describe("Max reference lines to print (default 200). Counts are always exact."),
    },
  },
  async ({ symbol, project, path_prefix, lang, limit }) => {
    try {
      const proj = resolveProject(project);
      const total = await countRows("chunks", `project = ${sqlStr(proj)}`);
      if (total === 0) return textResult(`No index for ${proj}. Run scratchbook_index with path="${proj}" first.`);
      const sym = String(symbol || "").trim();
      if (!sym) return errResult("symbol must be non-empty");
      const { defs, refs } = await findRefs(proj, sym, { pathPrefix: path_prefix || null, lang: lang || null });
      if (!defs.length && !refs.length) return textResult(`No occurrences of \`${sym}\` in ${proj}.`);

      const nFiles = new Set([...defs, ...refs].map((h) => h.path)).size;
      const out = [`\`${sym}\` in ${proj} — ${defs.length} definition${defs.length === 1 ? "" : "s"}, ${refs.length} references, ${nFiles} files`];
      const fmtLine = (h) => `  ${h.line}\t${visibleCtrl(clip(h.text, 170))}`;
      if (defs.length) {
        out.push("", "── definitions ──");
        for (const h of defs.slice(0, 40)) out.push(`${h.path}:${h.line}  ${visibleCtrl(clip(h.text, 170))}`);
        if (defs.length > 40) out.push(`… +${defs.length - 40} more definitions`);
      }
      if (refs.length) {
        const cap = limit || 200;
        out.push("", "── references ──");
        let printed = 0;
        let curPath = null;
        for (const h of refs) {
          if (printed >= cap) break;
          if (h.path !== curPath) {
            curPath = h.path;
            const n = refs.filter((r) => r.path === h.path).length;
            // enclosing-symbol label is approximate (see chunk.mjs) — hint only
            const sym0 = h.symbol ? `  ~${h.symbol}` : "";
            out.push(`${h.path} (${n})${sym0}`);
          }
          out.push(fmtLine(h));
          printed++;
        }
        if (refs.length > printed) out.push(`… +${refs.length - printed} more (raise limit or narrow path_prefix)`);
      }
      return textResult(out.join("\n"));
    } catch (e) {
      return errResult(`refs failed: ${e.message || e}`);
    }
  },
);

server.registerTool(
  "scratchbook_events",
  {
    title: "Event cross-reference",
    description:
      "Cross-reference string EVENT NAMES across a codebase: scans indexed code for .emit/.on/.once and " +
      "wrapper methods (broadcastAll, sendToPlayer, … — extend via `methods`) and builds an 'event → send " +
      "sites / listen sites' table with file:line for each side. These string edges are the architecture a " +
      "syntactic call graph can't see (socket.io protocols, event buses). Flags one-sided events — sent but " +
      "never listened for, or vice versa — which are dead code or a missing handler. Literal names only.",
    inputSchema: {
      project: z.string().optional().describe("Absolute project root. Defaults to the server's cwd."),
      event: z.string().optional().describe("Only events whose name contains this substring; also lifts the per-side location cap."),
      path_prefix: z.string().optional().describe("Restrict to paths starting with this prefix."),
      methods: z.string().optional().describe("Extra comma-separated method specs 'name[:argIndex][:send|listen]', e.g. 'publish, subscribe:0:listen'."),
      limit: z.number().int().min(1).max(500).optional().describe("Max events to print (default 120)."),
    },
  },
  async ({ project, event, path_prefix, methods, limit }) => {
    try {
      const proj = resolveProject(project);
      const total = await countRows("chunks", `project = ${sqlStr(proj)}`);
      if (total === 0) return textResult(`No index for ${proj}. Run scratchbook_index with path="${proj}" first.`);
      const extraMethods = (methods || "").split(",").map((s) => s.trim()).filter(Boolean);
      const { events } = await findEvents(proj, { pathPrefix: path_prefix || null, extraMethods, eventFilter: event || null });
      if (!events.size) return textResult(`No string events found in ${proj}${event ? ` matching '${event}'` : ""}.`);

      const names = [...events.keys()].sort();
      const oneSided = names.filter((n) => !events.get(n).send.length || !events.get(n).listen.length);
      const out = [
        `${events.size} events in ${proj}${event ? ` matching '${event}'` : ""} — ${oneSided.length} one-sided ⚠`,
      ];
      const perSide = event ? 1000 : 6;
      const cap = limit || 120;
      const side = (label, sites) => {
        if (!sites.length) return [`  ${label}: (none) ⚠`];
        const rows = sites.slice(0, perSide).map((s) => `  ${label}: ${s.path}:${s.line}  .${s.method}`);
        if (sites.length > perSide) rows.push(`  ${label}: … +${sites.length - perSide} more`);
        return rows;
      };
      for (const n of names.slice(0, cap)) {
        const e = events.get(n);
        out.push("", `${n}  — send×${e.send.length} listen×${e.listen.length}${!e.send.length || !e.listen.length ? "  ⚠ one-sided" : ""}`);
        out.push(...side("send", e.send));
        out.push(...side("listen", e.listen));
      }
      if (names.length > cap) out.push("", `… +${names.length - cap} more events (raise limit or filter with event=)`);
      return textResult(out.join("\n"));
    } catch (e) {
      return errResult(`events failed: ${e.message || e}`);
    }
  },
);

server.registerTool(
  "scratchbook_outline",
  {
    title: "Codebase outline",
    description:
      "Structural map of a codebase (or a subtree / single file): each file's imports and top-level symbols " +
      "with line numbers. Use it to grasp how a project is organised without reading every file. Provide `path` " +
      "to focus on a file or a directory prefix.",
    inputSchema: {
      project: z.string().optional().describe("Absolute project root. Defaults to the server's cwd."),
      path: z.string().optional().describe("File path or directory prefix to focus on, e.g. 'lib/ai'."),
      limit: z.number().int().min(1).max(400).optional().describe("Max files to list (default 60)."),
    },
  },
  async ({ project, path, limit }) => {
    try {
      const proj = resolveProject(project);
      const clauses = [`project = ${sqlStr(proj)}`];
      if (path) clauses.push(`path LIKE ${sqlStr(path + "%")}`);
      const rows = await queryRows("files", {
        filter: clauses.join(" AND "),
        columns: ["path", "lang", "n_lines", "n_chunks", "outline"],
        limit: 100000,
      });
      if (!rows.length) {
        const anyIdx = await countRows("files", `project = ${sqlStr(proj)}`);
        if (anyIdx === 0) return textResult(`No index for ${proj}. Run scratchbook_index first.`);
        return textResult(`No files under '${path}' in ${proj}.`);
      }
      rows.sort((a, b) => a.path.localeCompare(b.path));
      const cap = limit || 60;
      const shown = rows.slice(0, cap);
      const out = [`Outline of ${proj}${path ? " / " + path : ""} — ${rows.length} files, showing ${shown.length}`, ""];
      const singleFile = shown.length === 1;
      for (const r of shown) {
        out.push(`── ${r.path}  [${r.lang}] ${r.n_lines} lines, ${r.n_chunks} chunks`);
        if (r.outline && r.outline.trim()) {
          const ol = singleFile ? r.outline : r.outline.split("\n").slice(0, 14).join("\n");
          out.push(visibleCtrl(ol));
        }
        out.push("");
      }
      if (rows.length > shown.length) out.push(`… +${rows.length - shown.length} more files (raise limit or narrow path)`);
      return textResult(out.join("\n"));
    } catch (e) {
      return errResult(`outline failed: ${e.message || e}`);
    }
  },
);

server.registerTool(
  "scratchbook_journal",
  {
    title: "Write work-note",
    description:
      "Write a dated work-note / diary entry into the scratchbook: what you're doing, a decision, a finding, or " +
      "a suspected bug. Namespaced to a project (default) or 'global' for cross-project notes. Recall later with " +
      "scratchbook_recall. Keep each note self-contained.",
    inputSchema: {
      text: z.string().describe("The note. Be specific: what, where (file:line), why it matters."),
      tags: z.string().optional().describe("Comma-separated tags, e.g. 'bug, tts, cache'."),
      project: z.string().optional().describe("Absolute project root, or 'global'. Defaults to the server's cwd."),
    },
  },
  async ({ text, tags, project }) => {
    try {
      const proj = resolveProject(project);
      const ts = new Date().toISOString();
      const { vec, lexical } = await embedOrZero(text);
      await addRows("journal", [
        { id: crypto.randomUUID(), project: proj, ts, tags: tags || "", text, vector: vec },
      ]);
      await rebuildFtsIndex("journal", "text").catch(() => {}); // keep the lexical arm current
      return textResult(`noted (${proj}) @ ${ts}${tags ? ` [${tags}]` : ""}${lexical ? "  (no embedder — recallable via keyword match only)" : ""}`);
    } catch (e) {
      return errResult(`journal failed: ${e.message || e}`);
    }
  },
);

server.registerTool(
  "scratchbook_recall",
  {
    title: "Recall work-notes",
    description:
      "Search your past journal / work-notes by meaning. Use it to remember what you were doing, prior decisions, " +
      "or issues you flagged. Scope to the current project, 'global', or all projects.",
    inputSchema: {
      query: z.string().describe("What you want to remember."),
      project: z.string().optional().describe("Absolute project root. Defaults to the server's cwd."),
      scope: z.enum(["project", "global", "all"]).optional().describe("Where to look (default 'project')."),
      k: z.number().int().min(1).max(30).optional().describe("Number of notes (default 6)."),
    },
  },
  async ({ query, project, scope, k }) => {
    try {
      const sc = scope || "project";
      let filter = null;
      if (sc === "project") filter = `project = ${sqlStr(resolveProject(project))}`;
      else if (sc === "global") filter = `project = ${sqlStr("global")}`;
      const { qv, note } = await semanticArm(query);
      const rows = await hybridSearch("journal", {
        queryVec: qv,
        queryText: query,
        k: k || 6,
        filter,
        columns: ["project", "ts", "tags", "text"],
        textColumn: "text",
      });
      if (!rows.length) return textResult(`No notes found for: ${query}${note ? `\n(${note})` : ""}`);
      const out = [`${rows.length} notes for: ${query}${note ? `  [${note}]` : ""}`, ""];
      for (const r of rows) {
        const age = ageHint(r.ts);
        out.push(`• ${r.ts}${age ? `  (${age})` : ""}  ${r.tags ? "[" + r.tags + "] " : ""}(${r.via || "sem"}) — ${r.project}`);
        out.push(visibleCtrl(clip(r.text, 600)));
        out.push("");
      }
      return textResult(out.join("\n"));
    } catch (e) {
      return errResult(`recall failed: ${e.message || e}`);
    }
  },
);

server.registerTool(
  "scratchbook_status",
  {
    title: "Scratchbook status",
    description:
      "Scratchbook health and what's indexed: embedding-service status, the list of indexed projects with chunk / " +
      "note counts, and detail for one project if given.",
    inputSchema: {
      project: z.string().optional().describe("Absolute project root to detail. Optional."),
    },
  },
  async ({ project }) => {
    try {
      const health = await embedHealth();
      const projects = await listProjects();
      const out = [
        `Scratchbook @ ${CONFIG.dbPath}`,
        `Embedding: ${health.ok ? `OK (${health.model}, dim=${health.dim})` : `DOWN — ${health.error}`} @ ${health.url}`,
      ];
      if (!health.ok) {
        out.push(`  → running in lexical-only (BM25) mode. ${health.hint || ""}`);
      }
      out.push("", `Indexed projects (${projects.length}):`);
      for (const p of projects) {
        const lex = isLexicalProject(p.project) ? "  [lexical-only — reindex with an embedder to enable semantic search]" : "";
        out.push(`  ${p.project}  — ${p.chunks} chunks, ${p.notes} notes${lex}`);
      }
      if (project) {
        const proj = resolveProject(project);
        const chunks = await countRows("chunks", `project = ${sqlStr(proj)}`);
        const files = await countRows("files", `project = ${sqlStr(proj)}`);
        const notes = await countRows("journal", `project = ${sqlStr(proj)}`);
        out.push("", `Detail for ${proj}:`, `  ${files} files, ${chunks} chunks, ${notes} notes`);
      }
      return textResult(out.join("\n"));
    } catch (e) {
      return errResult(`status failed: ${e.message || e}`);
    }
  },
);

server.registerTool(
  "scratchbook_forget",
  {
    title: "Forget codebase index",
    description:
      "Remove a project's indexed code chunks and file outlines from the scratchbook (journal notes are kept). " +
      "Use to clean up or before a fresh full re-index.",
    inputSchema: {
      project: z.string().optional().describe("Absolute project root. Defaults to the server's cwd."),
    },
  },
  async ({ project }) => {
    try {
      const proj = resolveProject(project);
      const before = await countRows("chunks", `project = ${sqlStr(proj)}`);
      await forgetProject(proj);
      return textResult(`Forgot code index for ${proj} (${before} chunks removed). Journal notes kept.`);
    } catch (e) {
      return errResult(`forget failed: ${e.message || e}`);
    }
  },
);

// ── gaze-and-think ───────────────────────────────────────────────────────────

function boardSummary(b, board) {
  const material = b.material.replace(/^# gaze board:.*\n?/, "").trim();
  const out = [`gaze board: ${board}`, `  ${b.dir}`, "", `── notebook (${b.material.length}b) ──`, visibleCtrl(clip(material || "(empty)", 2500)), "", `── sessions (${b.sessions.length}) ──`];
  if (!b.sessions.length) out.push("  (none yet)");
  for (const s of b.sessions.slice(-8)) out.push(`• ${s.sessionId}  [${s.status}]  ${String(s.focus || "").slice(0, 90)}`);
  out.push("", `── artifacts (${b.artifacts.length}) ──`);
  if (!b.artifacts.length) out.push("  (none yet)");
  for (const a of b.artifacts) out.push(`• ${a.name} (${a.bytes}b)`);
  return out.join("\n");
}

server.registerTool(
  "scratchbook_gaze",
  {
    title: "Gaze and think (flow session)",
    description:
      "gaze-and-think: write the hard, tangled parts of a problem into a BOARD (a notebook), then launch a CLEAN, isolated flow session — a fresh `claude -p` that carries no other context and concentrates SOLELY on that board — to reason about the RELATIONSHIPS between the pieces, write intermediate artifacts you can inspect/verify, and converge on a synthesis. " +
      "Use it when a problem is too tangled to hold in the working session: dump the pieces with note=…, then focus a flow session on them with focus=…. " +
      "The flow session runs in the BACKGROUND — poll with scratchbook_gaze_read; pass wait=true to block for the synthesis. Give project=<abs codebase root> to let it ground its thinking in real code. It can read/write files and search the codebase, but has no shell.",
    inputSchema: {
      board: z.string().describe("Board name — a persistent thinking workspace; reuse it to accumulate material."),
      note: z.string().optional().describe("A piece of material to append to the board's notebook first."),
      title: z.string().optional().describe("Optional heading for the note."),
      focus: z.string().optional().describe("The relationship/question to concentrate on. When given, launches a flow session over the whole board."),
      project: z.string().optional().describe("Absolute codebase root the flow session may search to ground claims in real code."),
      model: z.string().optional().describe("Model for the flow session (default: the configured claude -p model)."),
      wait: z.boolean().optional().describe("Block until the flow session finishes and return its synthesis (bounded by timeout_s). Default false — runs in the background."),
      timeout_s: z.number().int().min(30).max(3600).optional().describe("Max seconds for the flow session (default 900)."),
    },
  },
  async ({ board, note, title, focus, project, model, wait, timeout_s }) => {
    try {
      const out = [];
      if (note != null && String(note).trim()) {
        const { bytes } = await addNote(board, note, title);
        out.push(`📝 note added to board "${board}" (notebook now ${bytes}b).`);
      }
      if (focus != null && String(focus).trim()) {
        const proj = project ? resolveProject(project) : null;
        const res = await launchGaze(board, focus, {
          project: proj,
          model: model || null,
          wait: wait === true,
          timeoutS: timeout_s || 900,
        });
        if (wait === true) {
          const s = await readSession(board, res.sessionId);
          const b = await readBoard(board);
          out.push(
            `🌀 flow session ${res.sessionId} — status: ${res.status}${res.exit != null ? ` (exit ${res.exit})` : ""}`,
            "",
            "── synthesis ──",
            visibleCtrl(clip((s && s.synthesis) || "(no final synthesis — session ended without producing final text; its artifacts may still be useful)", 6000)),
          );
          if (b && b.artifacts.length) {
            out.push("", "── artifacts ──", ...b.artifacts.map((a) => `• ${a.name} (${a.bytes}b)`), `read one: scratchbook_gaze_read board="${board}" artifact="<name>"`);
          }
        } else {
          out.push(
            `🌀 flow session ${res.sessionId} started on board "${board}" — thinking in the background.`,
            `A clean claude -p is now focused only on this board${proj ? `, grounding in ${proj}` : ""}.`,
            `Poll: scratchbook_gaze_read board="${board}"  (synthesis + artifacts appear when status → done).`,
          );
        }
      }
      if (!out.length) {
        const b = await readBoard(board);
        if (!b) return textResult(`No board "${board}" yet. Add material with note="…", then gaze with focus="…".`);
        return textResult(boardSummary(b, board));
      }
      return textResult(out.join("\n"));
    } catch (e) {
      return errResult(`gaze failed: ${e.message || e}`);
    }
  },
);

server.registerTool(
  "scratchbook_gaze_read",
  {
    title: "Read a gaze board",
    description:
      "Read a gaze board: its notebook, the flow sessions run against it (with status), their syntheses, and the intermediate artifacts they produced. " +
      "Call with just board= to see the board plus the latest session's synthesis; add session=<id> for a specific session, or artifact=<name> to read one artifact file's full content. " +
      "Pass remember=true to persist that session's converged synthesis into recall (scratchbook_recall) as durable memory — stamped with the commit it was grounded in, so a future session can reuse the understanding (and see how old it is).",
    inputSchema: {
      board: z.string().describe("Board name."),
      session: z.string().optional().describe("A specific flow-session id (default: the latest done one)."),
      artifact: z.string().optional().describe("An artifact filename to read in full."),
      remember: z.boolean().optional().describe("Persist the (chosen) session's synthesis into recall/journal, grounded-at-stamped. Use once you've judged the synthesis worth keeping."),
    },
  },
  async ({ board, session, artifact, remember }) => {
    try {
      if (remember) {
        const b = await readBoard(board);
        if (!b) return textResult(`No board "${board}" to remember from.`);
        const target = session
          ? b.sessions.find((s) => s.sessionId === session)
          : [...b.sessions].reverse().find((s) => s.status === "done") ||
            [...b.sessions].reverse().find((s) => ["timeout", "interrupted", "failed"].includes(s.status)) ||
            b.sessions[b.sessions.length - 1];
        if (!target) return textResult(`No session to remember on board "${board}".`);
        const full = await readSession(board, target.sessionId);
        const synth = ((full && full.synthesis) || "").trim();
        if (!synth) return textResult(`Session ${target.sessionId} has no synthesis yet — nothing to remember.`);
        const proj = target.project ? resolveProject(target.project) : resolveProject();
        const ts = new Date().toISOString();
        const grounded = target.groundedCommit ? `commit ${target.groundedCommit}` : "commit unknown";
        const asOf = (target.startedAt || ts).slice(0, 10);
        // Grounded-at header travels WITH the note so recall always shows what code
        // state this understanding reflects — the synthesis has no source file to
        // re-derive from, so it never auto-updates and must announce its own age.
        const header =
          `[gaze synthesis · board "${board}" · session ${target.sessionId}]\n` +
          `grounded-at: ${grounded} · ${asOf} · project ${proj}\n` +
          `⚠ Understanding as of the date above — it does NOT auto-update; verify against current code before acting.\n\n`;
        const noteText = header + synth;
        const { vec } = await embedOrZero(noteText);
        await addRows("journal", [
          { id: crypto.randomUUID(), project: proj, ts, tags: `gaze,${board}`, text: noteText, vector: vec },
        ]);
        await rebuildFtsIndex("journal", "text").catch(() => {}); // keep the lexical arm current
        return textResult(
          `🧠 remembered gaze synthesis into recall.\n` +
            `  board "${board}" · session ${target.sessionId} · grounded-at ${grounded} (${asOf})\n` +
            `  project ${proj} · tags [gaze,${board}]\n` +
            `  → surfaces in scratchbook_recall. ⚠ it won't auto-update — recall shows its age.`,
        );
      }
      if (artifact) {
        const content = await readArtifact(board, artifact);
        if (content == null) return textResult(`No artifact "${artifact}" on board "${board}".`);
        return textResult(`── artifact: ${artifact} ──\n${visibleCtrl(clip(content, 12000))}`);
      }
      const b = await readBoard(board);
      if (!b) return textResult(`No board "${board}" yet.`);
      const out = [boardSummary(b, board)];
      const target = session
        ? b.sessions.find((s) => s.sessionId === session)
        : [...b.sessions].reverse().find((s) => s.status === "done") || b.sessions[b.sessions.length - 1];
      if (target) {
        const full = await readSession(board, target.sessionId);
        out.push(
          "",
          `── synthesis (${target.sessionId}, ${target.status}) ──`,
          visibleCtrl(clip((full && full.synthesis) || `(no synthesis text — session status: ${target.status})`, 6000)),
        );
      }
      return textResult(out.join("\n"));
    } catch (e) {
      return errResult(`gaze_read failed: ${e.message || e}`);
    }
  },
);

// ---------------------------------------------------------------------------

const transport = new StdioServerTransport();
await server.connect(transport);
process.stderr.write(`[scratchbook] MCP server up — db=${CONFIG.dbPath} embed=${CONFIG.embedModel}@${CONFIG.embedUrl}\n`);
