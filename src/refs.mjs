// Exact cross-reference over indexed chunks — grep-shaped, not search-shaped.
//
// refs is an ENUMERATION problem: "who uses X" needs every site, so ranked
// top-k retrieval (FTS/BM25) is the wrong tool — its tokenizer splits
// snake_case identifiers into an OR-flood and truncation silently drops sites.
// Instead: a cheap `content LIKE` prefilter narrows the chunk set (its `_`/`%`
// wildcards over-match harmlessly), then a line-level regex is the precision
// layer. Same mechanism powers the event cross-reference: string event names
// (socket.io emit/on and wrapper methods) are the architecture edges a
// syntactic call graph cannot see.
import { canonicalProject } from "./config.mjs";
import { queryRows, sqlStr } from "./store.mjs";
import { anchorName } from "./chunk.mjs";

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const byPathLine = (a, b) => a.path.localeCompare(b.path) || a.line - b.line;

async function chunksMatching(project, clauses) {
  return queryRows("chunks", {
    filter: [`project = ${sqlStr(project)}`, ...clauses].join(" AND "),
    columns: ["path", "start_line", "lang", "symbol", "content"],
    limit: 100000,
  });
}

// Every definition and reference line of `symbol`, deduped by (path, absolute
// line) — windowSplit overlaps chunks, so the same line can appear twice.
// Case-sensitive: identifiers are. The chunk's enclosing-symbol label is
// carried as a HINT only (anchor detection misses sync class methods and
// packing can mislabel), so callers must always show path:line.
export async function findRefs(root, symbol, { pathPrefix = null, lang = null } = {}) {
  const project = canonicalProject(root);
  const clauses = [`content LIKE ${sqlStr("%" + symbol + "%")}`];
  if (pathPrefix) clauses.push(`path LIKE ${sqlStr(pathPrefix + "%")}`);
  if (lang) clauses.push(`lang = ${sqlStr(lang)}`);
  const rows = await chunksMatching(project, clauses);

  const re = new RegExp(`(^|[^\\w$])${escapeRe(symbol)}(?![\\w$])`);
  // Bare class / object-literal methods (`broadcastAll(event, data) {`) are
  // invisible to ANCHORS (its C-like pattern wants a type word before the
  // name), so def detection adds a symbol-anchored pattern: with the name
  // fixed, `if (…) {`-style keyword lines can't false-positive. Covers method
  // defs, `sym: function`, and `sym = [async] (…) =>` / `sym = function`.
  const defRe = new RegExp(
    `^\\s*(?:export\\s+)?(?:public\\s+|private\\s+|protected\\s+)?(?:async\\s+)?(?:static\\s+)?(?:get\\s+|set\\s+)?\\*?\\s*${escapeRe(symbol)}\\s*` +
      `(?:\\([^;{}]*\\)\\s*\\{|:\\s*(?:async\\s+)?function\\b|=\\s*(?:async\\s+)?(?:function\\b|\\([^)]*\\)\\s*(?::[^=]+)?=>))`,
  );
  const seen = new Set();
  const defs = [];
  const refs = [];
  for (const r of rows) {
    const lines = r.content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      if (!re.test(ln)) continue;
      const line = r.start_line + i;
      const key = `${r.path}:${line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const hit = { path: r.path, line, lang: r.lang, symbol: r.symbol || "", text: ln.trim() };
      (anchorName(ln) === symbol || defRe.test(ln) ? defs : refs).push(hit);
    }
  }
  defs.sort(byPathLine);
  refs.sort(byPathLine);
  return { project, symbol, defs, refs, chunksScanned: rows.length };
}

// ── event cross-reference ────────────────────────────────────────────────────

// Methods whose string argument names an event. `arg` = position of the event
// name; imgame's GameSession wrappers are included because they are exactly the
// edges docs/architecture.md §4 tabulates by hand.
const DEFAULT_EVENT_METHODS = [
  { name: "emit", arg: 0, kind: "send" },
  { name: "on", arg: 0, kind: "listen" },
  { name: "once", arg: 0, kind: "listen" },
  { name: "off", arg: 0, kind: "listen" },
  { name: "broadcastAll", arg: 0, kind: "send" },
  { name: "broadcastPlayers", arg: 0, kind: "send" },
  { name: "broadcastDisplay", arg: 0, kind: "send" },
  { name: "sendToHost", arg: 0, kind: "send" },
  { name: "sendToPlayer", arg: 1, kind: "send" },
];

// Only surfaces where string-event code lives; keeps markdown/json tables from
// polluting the xref (the point is to CHECK the docs, not to echo them).
const EVENT_LANGS = new Set(["javascript", "typescript", "jsx", "tsx", "html", "vue", "svelte"]);

// "name", "name:1", "name:1:listen" → { name, arg, kind }
export function parseMethodSpec(spec) {
  const [name, arg, kind] = String(spec).trim().split(":");
  if (!name) return null;
  return {
    name,
    arg: Math.max(0, parseInt(arg, 10) || 0),
    kind: kind === "send" || kind === "listen" ? kind : /^(on|once|off|add)/.test(name) ? "listen" : "send",
  };
}

const EVENT_NAME = "([A-Za-z0-9_:.$\\-\\/]+)";

function methodRegex({ name, arg }) {
  const skipArgs = "(?:[^,()'\"`]+,\\s*)".repeat(arg);
  return new RegExp(`\\.${escapeRe(name)}\\(\\s*${skipArgs}['"\`]${EVENT_NAME}['"\`]`, "g");
}

// Full-project scan → { event → { send: [site], listen: [site] } }.
// site = { path, line, method, text }. Literal names only — template
// interpolation can't be resolved statically and is skipped.
export async function findEvents(root, { pathPrefix = null, extraMethods = [], eventFilter = null } = {}) {
  const project = canonicalProject(root);
  const clauses = [];
  if (pathPrefix) clauses.push(`path LIKE ${sqlStr(pathPrefix + "%")}`);
  const rows = await chunksMatching(project, clauses);

  const methods = [...DEFAULT_EVENT_METHODS];
  for (const spec of extraMethods) {
    const m = parseMethodSpec(spec);
    if (m && !methods.some((x) => x.name === m.name)) methods.push(m);
  }
  const matchers = methods.map((m) => ({ ...m, re: methodRegex(m) }));

  const events = new Map();
  const seen = new Set();
  for (const r of rows) {
    if (!EVENT_LANGS.has(r.lang)) continue;
    const lines = r.content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      if (!ln.includes("(")) continue;
      const line = r.start_line + i;
      for (const m of matchers) {
        m.re.lastIndex = 0;
        let hit;
        while ((hit = m.re.exec(ln)) !== null) {
          const ev = hit[1];
          if (eventFilter && !ev.includes(eventFilter)) continue;
          const key = `${ev}\n${m.kind}\n${r.path}:${line}`;
          if (seen.has(key)) continue; // chunk overlap dedup
          seen.add(key);
          if (!events.has(ev)) events.set(ev, { send: [], listen: [] });
          events.get(ev)[m.kind].push({ path: r.path, line, method: m.name, text: ln.trim() });
        }
      }
    }
  }
  for (const e of events.values()) {
    e.send.sort(byPathLine);
    e.listen.sort(byPathLine);
  }
  return { project, events, chunksScanned: rows.length };
}
