// Language-aware code chunker.
//
// Goal: chunks that align with logical units (functions / classes / defs) so a
// semantic hit lands on a coherent piece of code, plus a compact per-file
// outline (imports + symbols) so the organisation of a codebase can be grasped
// without reading every file.
//
// Two passes:
//   1. Split the file at "anchor" lines (definition starts) into segments.
//   2. Greedily pack small adjacent segments together up to a char budget, and
//      window-split any segment that is larger than the budget (blank-line
//      preferred cut points, small line overlap).
import path from "node:path";
import { CONFIG } from "./config.mjs";

const EXT_LANG = {
  ts: "typescript", tsx: "tsx", js: "javascript", jsx: "jsx", mjs: "javascript", cjs: "javascript",
  py: "python", pyi: "python", rb: "ruby", go: "go", rs: "rust", java: "java", kt: "kotlin", kts: "kotlin",
  c: "c", h: "c", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", cs: "csharp",
  php: "php", swift: "swift", scala: "scala", sh: "shell", bash: "shell", zsh: "shell",
  sql: "sql", css: "css", scss: "scss", less: "less", html: "html", vue: "vue", svelte: "svelte",
  json: "json", yaml: "yaml", yml: "yaml", toml: "toml", ini: "ini", md: "markdown", mdx: "markdown",
  txt: "text", proto: "proto", graphql: "graphql", gql: "graphql", lua: "lua", r: "r", dart: "dart",
  ex: "elixir", exs: "elixir", erl: "erlang", hs: "haskell", ml: "ocaml", clj: "clojure", pl: "perl",
  tf: "terraform", dockerfile: "dockerfile", makefile: "makefile", nix: "nix", vim: "vim",
};

const NAMED_FILES = {
  dockerfile: "dockerfile", makefile: "makefile", "cmakelists.txt": "cmake",
  ".env.example": "dotenv", ".gitignore": "gitignore",
};

export function detectLang(relPath) {
  const base = path.basename(relPath).toLowerCase();
  if (NAMED_FILES[base]) return NAMED_FILES[base];
  const ext = path.extname(relPath).slice(1).toLowerCase();
  return EXT_LANG[ext] || (ext ? null : "text");
}

// Definition-start patterns. Each captures the symbol name in group 1.
// Applied line-by-line across all languages; over-matching only affects chunk
// boundaries / labels, never correctness.
const ANCHORS = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z0-9_$]+)/,
  /^\s*(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z0-9_$]+)/,
  /^\s*(?:export\s+)?(?:interface|type|enum|namespace)\s+([A-Za-z0-9_$]+)/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z0-9_$]+)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z0-9_$<>,\[\]\s]*=>)/,
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z0-9_]+)/,
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|impl|mod|union)\s+(?:for\s+)?([A-Za-z0-9_]+)/,
  /^\s*(?:async\s+)?def\s+([A-Za-z0-9_]+)/,
  /^\s*class\s+([A-Za-z0-9_]+)/,
  /^func\s+(?:\([^)]*\)\s*)?([A-Za-z0-9_]+)/,
  /^\s*type\s+([A-Za-z0-9_]+)\s+(?:struct|interface|=)/,
  // Loose Java/C#/C-like method: requires "type name(args) {" ending in a brace.
  /^\s*(?:@\w+\s*)*(?:public|private|protected|internal|static|final|override|virtual|async|\s)*(?:[A-Za-z_][A-Za-z0-9_<>\[\].]*\s+)+([A-Za-z0-9_]+)\s*\([^;{]*\)\s*(?:throws [^{]+)?\{/,
];

export function anchorName(line) {
  if (line.length > 400) return null; // avoid catastrophic regex on minified lines
  for (const re of ANCHORS) {
    const m = re.exec(line);
    if (m && m[1]) return m[1];
  }
  return null;
}

const IMPORT_PATTERNS = [
  /^\s*import\s+(?:[^'"]*\s+from\s+)?['"]([^'"]+)['"]/, // JS/TS
  /^\s*(?:const|let|var)\s+.*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/, // CJS
  /^\s*from\s+([A-Za-z0-9_.]+)\s+import\b/, // python from
  /^\s*import\s+([A-Za-z0-9_.]+)/, // python/go/java import x
  /^\s*use\s+([A-Za-z0-9_:]+)/, // rust
  /^\s*#include\s*[<"]([^>"]+)[>"]/, // c/c++
];

function extractImports(lines) {
  const out = new Set();
  for (const line of lines) {
    if (out.size >= 40) break;
    for (const re of IMPORT_PATTERNS) {
      const m = re.exec(line);
      if (m && m[1]) {
        out.add(m[1]);
        break;
      }
    }
  }
  return [...out];
}

function charLen(lines, s, e) {
  let n = 0;
  for (let i = s; i < e; i++) n += lines[i].length + 1;
  return n;
}

// Split [s,e) into windows no larger than the char budget, preferring blank
// lines as cut points, with a few lines of overlap between windows.
function windowSplit(lines, s, e) {
  const { chunkMaxChars: MAX, chunkMinChars: MIN, chunkOverlapLines: OV } = CONFIG;
  const res = [];
  let i = s;
  while (i < e) {
    const start = i;
    let size = 0;
    let lastBlank = -1;
    while (i < e) {
      const ln = lines[i].length + 1;
      if (size + ln > MAX && size >= MIN) break;
      size += ln;
      if (lines[i].trim() === "") lastBlank = i;
      i++;
    }
    let end = i;
    if (end < e && lastBlank > start + 2) {
      end = lastBlank + 1;
      i = end;
    }
    res.push([start, end]);
    if (i < e) i = Math.max(end - OV, start + 1);
  }
  return res;
}

// Returns { lang, lines, chunks:[{startLine,endLine,symbol,content}], imports:[], symbols:[{line,name}] }
export function chunkFile(relPath, text) {
  const lang = detectLang(relPath);
  const lines = text.split(/\r?\n/);
  const n = lines.length;

  // Pass 0: anchors → symbols + enclosing-symbol-per-line.
  const symbols = [];
  const enclosing = new Array(n).fill("");
  let cur = "";
  for (let i = 0; i < n; i++) {
    const name = anchorName(lines[i]);
    if (name) {
      symbols.push({ line: i + 1, name });
      cur = name;
    }
    enclosing[i] = cur;
  }

  // Pass 1: segment boundaries at anchor line indices.
  const anchorLines = symbols.map((s) => s.line - 1);
  const bounds = [...new Set([0, ...anchorLines, n])].sort((a, b) => a - b);
  const segments = [];
  for (let b = 0; b < bounds.length - 1; b++) segments.push([bounds[b], bounds[b + 1]]);

  // Pass 2: pack small segments, window-split big ones.
  const { chunkMaxChars: MAX, chunkMinChars: MIN } = CONFIG;
  const rawChunks = [];
  let bufStart = -1;
  let bufEnd = -1;
  let bufSize = 0;
  const flush = () => {
    if (bufStart >= 0 && bufEnd > bufStart) rawChunks.push([bufStart, bufEnd]);
    bufStart = -1;
    bufEnd = -1;
    bufSize = 0;
  };
  for (const [s, e] of segments) {
    const len = charLen(lines, s, e);
    if (len > MAX) {
      flush();
      for (const w of windowSplit(lines, s, e)) rawChunks.push(w);
      continue;
    }
    if (bufSize + len > MAX && bufSize >= MIN) flush();
    if (bufStart < 0) bufStart = s;
    bufEnd = e;
    bufSize += len;
  }
  flush();

  // Materialise chunks, dropping whitespace-only ranges.
  const chunks = [];
  for (const [s, e] of rawChunks) {
    const content = lines.slice(s, e).join("\n");
    if (content.trim() === "") continue;
    chunks.push({
      startLine: s + 1,
      endLine: e,
      symbol: enclosing[s] || "",
      content,
    });
  }

  return { lang, nLines: n, chunks, imports: extractImports(lines), symbols };
}

// Compact human-readable outline for the files table / outline tool.
export function buildOutline(imports, symbols) {
  const parts = [];
  if (imports.length) parts.push("imports: " + imports.join(", "));
  if (symbols.length) {
    const shown = symbols.slice(0, 80);
    parts.push("symbols:");
    for (const s of shown) parts.push(`  L${s.line} ${s.name}`);
    if (symbols.length > shown.length) parts.push(`  … +${symbols.length - shown.length} more`);
  }
  return parts.join("\n");
}
