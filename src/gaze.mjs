// gaze-and-think — write the hard, tangled parts of a problem into a board
// (a notebook), then launch a CLEAN, isolated `claude -p` "flow session" whose
// entire world is that board. Freed from the main conversation's context and
// momentum, it gazes at the pieces, thinks about the RELATIONSHIPS between them,
// writes intermediate artifacts that make the thinking inspectable/checkable,
// and returns a synthesis.
//
// Why a fresh session: the caller's context is noisy and goal-driven. A blank
// mind handed only the distilled notebook can hold the whole tangle at once —
// the flow state — and is free to reason about connections instead of driving a
// goal. The board persists, so the thought is a durable product, not chat.
//
// Power level (operator's choice): the flow session gets Read/Write/Edit/Glob/
// Grep + scratchbook search/recall/outline under --permission-mode acceptEdits.
// It can build checkable artifacts and ground claims in real code, but it has NO
// shell — it never runs arbitrary commands. When a relationship needs code to be
// RUN to confirm it, the flow session writes a runnable artifact and says what
// running it would show; the (attended) main session executes it under control.
//
// IMPORTANT: this module runs inside the MCP server whose stdout IS the JSON-RPC
// transport. Never write to stdout here. The child's stdout/stderr are captured
// to files, never inherited.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { CONFIG } from "./config.mjs";

const GAZE_DIR =
  process.env.SCRATCHBOOK_GAZE_DIR || path.join(path.dirname(CONFIG.dbPath), "gaze");
const SERVER_MJS = path.resolve(new URL("./server.mjs", import.meta.url).pathname);

// Board name → filesystem-safe folder. Keeps unicode (CJK boards are fine);
// only strips path separators, control chars and whitespace runs.
function slug(s) {
  return (
    String(s || "")
      .trim()
      .replace(/[/\\:*?"<>|\x00-\x1f]+/g, "-")
      .replace(/\s+/g, "-")
      .replace(/^[-.]+|[-.]+$/g, "")
      .slice(0, 80) || "board"
  );
}
function boardDir(board) {
  return path.join(GAZE_DIR, slug(board));
}
function nowIso() {
  return new Date().toISOString();
}
function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
// The project's git HEAD at gaze time — the "grounded-at" stamp. A synthesis is
// understanding of the code AS OF this commit; it does not auto-update, so when
// it's later remembered into recall this lets a future reader see how stale it is.
function gitHead(project) {
  if (!project) return null;
  try {
    return execFileSync("git", ["-C", project, "rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim() || null;
  } catch {
    return null;
  }
}

async function ensureBoard(board) {
  const dir = boardDir(board);
  await fsp.mkdir(path.join(dir, "artifacts"), { recursive: true });
  await fsp.mkdir(path.join(dir, "sessions"), { recursive: true });
  const bp = path.join(dir, "board.md");
  if (!fs.existsSync(bp)) await fsp.writeFile(bp, `# gaze board: ${slug(board)}\n\n`);
  return dir;
}

// ── notebook ───────────────────────────────────────────────────────────────
export async function addNote(board, text, title) {
  const dir = await ensureBoard(board);
  const bp = path.join(dir, "board.md");
  const block = `\n---\n## ${title ? title + " · " : ""}${nowIso()}\n\n${String(text).trim()}\n`;
  await fsp.appendFile(bp, block);
  const bytes = (await fsp.readFile(bp, "utf8")).length;
  return { dir, bytes };
}

async function reconcile(meta) {
  // A session left "thinking" whose owning process is gone (server restart /
  // child died without the close handler) is reconciled to "interrupted" on read.
  if (meta.status === "thinking" && !isAlive(meta.pid)) {
    return { ...meta, status: "interrupted" };
  }
  return meta;
}

export async function readBoard(board) {
  const dir = boardDir(board);
  if (!fs.existsSync(dir)) return null;
  const bp = path.join(dir, "board.md");
  const material = fs.existsSync(bp) ? await fsp.readFile(bp, "utf8") : "";
  const sessions = [];
  const sdir = path.join(dir, "sessions");
  if (fs.existsSync(sdir)) {
    for (const f of (await fsp.readdir(sdir)).filter((f) => f.endsWith(".json")).sort()) {
      try {
        sessions.push(await reconcile(JSON.parse(await fsp.readFile(path.join(sdir, f), "utf8"))));
      } catch {}
    }
  }
  const artifacts = [];
  const adir = path.join(dir, "artifacts");
  if (fs.existsSync(adir)) {
    for (const f of await fsp.readdir(adir)) {
      try {
        const st = await fsp.stat(path.join(adir, f));
        if (st.isFile()) artifacts.push({ name: f, bytes: st.size });
      } catch {}
    }
  }
  return { dir, material, sessions, artifacts };
}

export async function readSession(board, sessionId) {
  const dir = boardDir(board);
  const metaP = path.join(dir, "sessions", `${sessionId}.json`);
  const outP = path.join(dir, "sessions", `${sessionId}.md`);
  if (!fs.existsSync(metaP)) return null;
  const meta = await reconcile(JSON.parse(await fsp.readFile(metaP, "utf8")));
  let synthesis = fs.existsSync(outP) ? await fsp.readFile(outP, "utf8") : "";
  // The final stdout text is only flushed when the session finishes cleanly; a
  // timed-out/interrupted session leaves it empty. Fall back to the durable
  // SYNTHESIS.md artifact the flow session is told to keep updated as it goes.
  if (!synthesis.trim()) {
    const synFile = path.join(dir, "artifacts", "SYNTHESIS.md");
    if (fs.existsSync(synFile)) synthesis = await fsp.readFile(synFile, "utf8");
  }
  return { ...meta, synthesis };
}

export async function readArtifact(board, name) {
  const p = path.join(boardDir(board), "artifacts", path.basename(String(name)));
  if (!fs.existsSync(p)) return null;
  return await fsp.readFile(p, "utf8");
}

// ── the flow session ─────────────────────────────────────────────────────────
function flowSystemPrompt() {
  return [
    "You are a GAZE-AND-THINK flow session: a clean, isolated mind whose entire world is one scratchbook board. You carry no other task and no prior conversation.",
    "Concentrate solely on the material in ./board.md and the RELATIONSHIPS between its pieces — how they connect, conflict, imply, constrain, or resolve one another. The relationships are the point, not a summary of each piece.",
    "Method: (1) read ./board.md in full; (2) state explicit hypotheses about the relationships; (3) produce INTERMEDIATE ARTIFACTS under ./artifacts/ that make the thinking inspectable and checkable — a relationship map, a table of tensions, a worked example, a diagram-as-text; (4) if a codebase is named, use the scratchbook_search / scratchbook_recall / scratchbook_outline tools (pass its project path) to ground claims in real code rather than guessing; (5) converge.",
    "You have NO shell — you cannot run commands. When confirming a relationship would require RUNNING code, write that check as a small, self-contained runnable artifact under ./artifacts/ and state plainly what running it would confirm or refute; the attended main session will execute it. Ground everything you can via reading and scratchbook search; be explicit about what is verified-by-reading vs. what still needs to be run.",
    "Write your synthesis to ./artifacts/SYNTHESIS.md EARLY and keep updating it as you converge — that file is the durable result and must survive even if the session is cut short. Your FINAL message should be that same synthesis: the key relationships, what you verified vs. what stays a hypothesis (and how to check the rest), and the one or two insights that were hardest to see. Name the artifacts you wrote. Be concrete and specific — no generic restatement.",
  ].join("\n");
}

function flowUserPrompt(focus, project) {
  const parts = [
    "Your notebook is ./board.md in this directory — read it in full first.",
    "",
    "=== YOUR FOCUS ===",
    String(focus).trim(),
  ];
  if (project) {
    parts.push(
      "",
      "=== CODEBASE YOU MAY SEARCH ===",
      `Ground relationship claims in real code: call scratchbook_search / scratchbook_recall / scratchbook_outline with project="${project}".`,
    );
  }
  parts.push(
    "",
    "Write intermediate artifacts into ./artifacts/ as you go, then give your synthesis as your final message.",
  );
  return parts.join("\n");
}

function writeMcpConfig(dir) {
  const cfg = {
    mcpServers: {
      scratchbook: {
        command: process.execPath,
        args: [SERVER_MJS],
        env: {
          SCRATCHBOOK_DB: CONFIG.dbPath,
          ...(process.env.SCRATCHBOOK_EMBED_URL
            ? { SCRATCHBOOK_EMBED_URL: process.env.SCRATCHBOOK_EMBED_URL }
            : {}),
        },
      },
    },
  };
  const p = path.join(dir, ".mcp.json");
  fs.writeFileSync(p, JSON.stringify(cfg, null, 2));
  return p;
}

// No Bash / no bypassPermissions: the flow session can read, write artifacts,
// and search the codebase — but never runs arbitrary commands.
const ALLOWED_TOOLS = [
  "Read",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "mcp__scratchbook__scratchbook_search",
  "mcp__scratchbook__scratchbook_recall",
  "mcp__scratchbook__scratchbook_outline",
];

// Launch a flow session over `board`, focused on `focus`.
//   wait=false (default): detached, returns the "thinking" handle immediately.
//   wait=true: runs to completion (bounded by timeoutS) and returns the result.
export async function launchGaze(board, focus, opts = {}) {
  const { project = null, model = null, wait = false, timeoutS = 900 } = opts;
  const dir = await ensureBoard(board);
  const material = await fsp.readFile(path.join(dir, "board.md"), "utf8");
  if (material.replace(/^#.*$/gm, "").trim().length < 3) {
    throw new Error("board is empty — add notes (note=...) before gazing");
  }
  const sessionId =
    nowIso().replace(/[:.]/g, "-") + "-" + crypto.randomBytes(3).toString("hex");
  const mcpCfg = writeMcpConfig(dir);
  const outP = path.join(dir, "sessions", `${sessionId}.md`);
  const logP = path.join(dir, "sessions", `${sessionId}.log`);
  const metaP = path.join(dir, "sessions", `${sessionId}.json`);
  const meta = {
    sessionId,
    board: slug(board),
    focus,
    project,
    groundedCommit: gitHead(project),
    model,
    status: "thinking",
    pid: null,
    startedAt: nowIso(),
    finishedAt: null,
    exit: null,
  };

  const args = [
    "-p",
    flowUserPrompt(focus, project),
    "--output-format",
    "text",
    "--permission-mode",
    "acceptEdits",
    "--strict-mcp-config",
    "--mcp-config",
    mcpCfg,
    "--add-dir",
    dir,
    "--allowedTools",
    ...ALLOWED_TOOLS,
    "--append-system-prompt",
    flowSystemPrompt(),
  ];
  if (model) args.push("--model", model);

  const outFd = fs.openSync(outP, "w");
  const logFd = fs.openSync(logP, "w");
  const child = spawn("claude", args, {
    cwd: dir,
    stdio: ["ignore", outFd, logFd],
    env: process.env,
    detached: !wait,
  });
  meta.pid = child.pid;
  await fsp.writeFile(metaP, JSON.stringify(meta, null, 2));

  const settle = new Promise((resolve) => {
    let done = false;
    const finish = async (patch) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { fs.closeSync(outFd); } catch {}
      try { fs.closeSync(logFd); } catch {}
      const m = { ...meta, ...patch, finishedAt: nowIso() };
      try { await fsp.writeFile(metaP, JSON.stringify(m, null, 2)); } catch {}
      resolve(m);
    };
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, "SIGTERM"); } catch {}
      try { child.kill("SIGTERM"); } catch {}
      finish({ status: "timeout", exit: null });
    }, timeoutS * 1000);
    child.on("close", (code) => finish({ status: code === 0 ? "done" : "failed", exit: code }));
    child.on("error", (e) => finish({ status: "failed", exit: -1, error: String((e && e.message) || e) }));
  });

  if (wait) return await settle;
  if (child.unref) child.unref();
  settle.catch(() => {}); // keep the close handler alive without blocking the return
  return meta; // async handle
}

export { slug as boardSlug, GAZE_DIR };
