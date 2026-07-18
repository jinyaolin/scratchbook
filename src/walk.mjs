// File enumeration for a project root.
//
// Primary path: `git ls-files` (tracked + untracked-but-not-ignored) which
// respects .gitignore perfectly, including nested ignores. Fallback: a manual
// recursive walk with a built-in ignore list for non-git directories.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import ignore from "ignore";
import { detectLang } from "./chunk.mjs";
import { CONFIG } from "./config.mjs";

const execFileP = promisify(execFile);

const DEFAULT_IGNORE_DIRS = new Set([
  ".git", "node_modules", "dist", "build", ".next", "out", "target", "vendor",
  ".venv", "venv", "__pycache__", ".cache", "coverage", ".turbo", ".parcel-cache",
  ".pytest_cache", ".mypy_cache", ".gradle", ".idea", ".vscode", ".svelte-kit",
  "bower_components", ".terraform", ".serverless", "tmp", ".scratchbook",
]);

// Files we never want indexed even if git tracks them.
const SKIP_BASENAME = /(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|composer\.lock|Cargo\.lock|poetry\.lock|Gemfile\.lock)$/i;
const SKIP_PATTERN = /(?:\.min\.(?:js|css)|\.map|\.lock)$/i;
const BINARY_EXT = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg", "pdf", "zip", "gz", "tar",
  "tgz", "bz2", "xz", "7z", "rar", "mp3", "mp4", "wav", "flac", "ogg", "avi", "mov",
  "mkv", "webm", "woff", "woff2", "ttf", "otf", "eot", "wasm", "so", "dylib", "dll",
  "exe", "bin", "o", "a", "class", "jar", "node", "db", "sqlite", "sqlite3", "wal",
  "shm", "parquet", "lance", "npy", "pt", "pth", "onnx", "gguf", "safetensors",
  "heic", "psd", "ai", "sketch",
]);

function isBinaryPath(relPath) {
  const ext = path.extname(relPath).slice(1).toLowerCase();
  return BINARY_EXT.has(ext);
}

function looksBinary(absPath) {
  try {
    const fd = fs.openSync(absPath, "r");
    const buf = Buffer.alloc(4096);
    const bytes = fs.readSync(fd, buf, 0, 4096, 0);
    fs.closeSync(fd);
    for (let i = 0; i < bytes; i++) if (buf[i] === 0) return true;
    return false;
  } catch {
    return true;
  }
}

function keep(relPath) {
  const base = path.basename(relPath);
  if (SKIP_BASENAME.test(base)) return false;
  if (SKIP_PATTERN.test(relPath)) return false;
  if (isBinaryPath(relPath)) return false;
  if (detectLang(relPath) === null) return false; // unknown / non-text extension
  return true;
}

async function gitFiles(root) {
  try {
    const { stdout } = await execFileP(
      "git",
      ["-C", root, "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      { maxBuffer: 64 * 1024 * 1024 },
    );
    if (!stdout) return [];
    return stdout.split("\0").filter(Boolean);
  } catch {
    return null; // not a git repo / git unavailable
  }
}

async function manualWalk(root) {
  const ig = ignore();
  try {
    ig.add(await fsp.readFile(path.join(root, ".gitignore"), "utf8"));
  } catch {
    /* no .gitignore */
  }
  const out = [];
  async function recurse(dir, rel) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (DEFAULT_IGNORE_DIRS.has(ent.name)) continue;
        if (ig.ignores(childRel + "/")) continue;
        await recurse(path.join(dir, ent.name), childRel);
      } else if (ent.isFile()) {
        if (ig.ignores(childRel)) continue;
        out.push(childRel);
      }
    }
  }
  await recurse(root, "");
  return out;
}

// Returns [{ relPath, absPath, size, mtimeMs }] for indexable files.
export async function walkProject(root) {
  let rels = await gitFiles(root);
  if (rels == null) rels = await manualWalk(root);

  const maxBytes = CONFIG.maxFileKb * 1024;
  const results = [];
  for (const rel of rels) {
    if (!keep(rel)) continue;
    const abs = path.join(root, rel);
    let st;
    try {
      st = await fsp.stat(abs);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size === 0 || st.size > maxBytes) continue;
    if (looksBinary(abs)) continue;
    results.push({ relPath: rel, absPath: abs, size: st.size, mtimeMs: st.mtimeMs });
  }
  return results;
}
