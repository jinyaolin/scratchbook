#!/usr/bin/env node
// Thin CLI over the same core the MCP server uses — handy for manual indexing,
// quick searches, and debugging. Unlike server.mjs, this one prints to stdout.
import { canonicalProject, CONFIG } from "./config.mjs";
import { indexProject, forgetProject, isLexicalProject } from "./indexer.mjs";
import { embedOne, embedHealth, embedAvailability } from "./embed.mjs";
import { hybridSearch, rebuildFtsIndex, queryRows, countRows, addRows, listProjects, sqlStr } from "./store.mjs";
import crypto from "node:crypto";

// Semantic arm when possible, BM25 alone otherwise (no embedder / lexical index).
async function queryVec(text, proj = null) {
  if (proj && isLexicalProject(proj)) return null;
  const h = await embedAvailability();
  return h.ok ? await embedOne(text) : null;
}

function parseFlags(args) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      if (i + 1 < args.length && !args[i + 1].startsWith("--")) flags[key] = args[++i];
      else flags[key] = true;
    } else pos.push(a);
  }
  return { flags, pos };
}

const [cmd, ...rest] = process.argv.slice(2);
const { flags, pos } = parseFlags(rest);
const proj = () => canonicalProject(flags.project || process.cwd());

async function main() {
  switch (cmd) {
    case "index": {
      const s = await indexProject(pos[0] || flags.project || process.cwd(), { reindex: !!flags.reindex });
      console.log(JSON.stringify(s, null, 2));
      break;
    }
    case "search": {
      const query = pos.join(" ");
      const p = proj();
      const clauses = [`project = ${sqlStr(p)}`];
      if (flags.path) clauses.push(`path LIKE ${sqlStr(flags.path + "%")}`);
      if (flags.lang) clauses.push(`lang = ${sqlStr(flags.lang)}`);
      const qv = await queryVec(query, p);
      if (!qv) console.log("(lexical-only — BM25 without the semantic arm)");
      const rows = await hybridSearch("chunks", {
        queryVec: qv,
        queryText: query,
        k: Number(flags.k || 8),
        filter: clauses.join(" AND "),
        columns: ["path", "start_line", "end_line", "lang", "symbol", "content"],
        textColumn: "content",
      });
      for (const r of rows) {
        console.log(`\n${r.path}:${r.start_line}-${r.end_line} [${r.lang}] ${r.symbol}  (${r.via || "sem"} ${r.score.toFixed(3)})`);
        if (flags.full) console.log(r.content);
      }
      break;
    }
    case "outline": {
      const p = proj();
      const clauses = [`project = ${sqlStr(p)}`];
      if (flags.path) clauses.push(`path LIKE ${sqlStr(flags.path + "%")}`);
      const rows = await queryRows("files", {
        filter: clauses.join(" AND "),
        columns: ["path", "lang", "n_lines", "n_chunks", "outline"],
        limit: 100000,
      });
      rows.sort((a, b) => a.path.localeCompare(b.path));
      for (const r of rows.slice(0, Number(flags.limit || 60))) {
        console.log(`\n── ${r.path} [${r.lang}] ${r.n_lines}L ${r.n_chunks}c`);
        if (r.outline) console.log(r.outline);
      }
      break;
    }
    case "note": {
      const p = flags.project === "global" ? "global" : proj();
      const vec = (await queryVec(pos.join(" "))) || new Array(CONFIG.embedDim).fill(0);
      await addRows("journal", [
        { id: crypto.randomUUID(), project: p, ts: new Date().toISOString(), tags: flags.tags || "", text: pos.join(" "), vector: vec },
      ]);
      await rebuildFtsIndex("journal", "text").catch(() => {}); // keep the lexical arm current
      console.log("noted.");
      break;
    }
    case "recall": {
      const scope = flags.scope || "project";
      let filter = null;
      if (scope === "project") filter = `project = ${sqlStr(proj())}`;
      else if (scope === "global") filter = `project = ${sqlStr("global")}`;
      const q = pos.join(" ");
      const qv = await queryVec(q);
      const rows = await hybridSearch("journal", {
        queryVec: qv,
        queryText: q,
        k: Number(flags.k || 6),
        filter,
        columns: ["project", "ts", "tags", "text"],
        textColumn: "text",
      });
      for (const r of rows) console.log(`\n[${r.ts}] ${r.tags} (${r.via || "sem"} ${r.score.toFixed(3)}) ${r.project}\n${r.text}`);
      break;
    }
    case "forget": {
      const before = await countRows("chunks", `project = ${sqlStr(proj())}`);
      await forgetProject(proj());
      console.log(`forgot ${before} chunks for ${proj()}`);
      break;
    }
    case "status":
    default: {
      const health = await embedHealth();
      console.log(`db: ${CONFIG.dbPath}`);
      console.log(`embed: ${health.ok ? `OK ${health.model} dim=${health.dim}` : `DOWN ${health.error}`} @ ${health.url}`);
      const projects = await listProjects();
      console.log(`projects (${projects.length}):`);
      for (const pr of projects) console.log(`  ${pr.project} — ${pr.chunks} chunks, ${pr.notes} notes`);
      if (cmd && cmd !== "status") console.log(`\n(unknown command '${cmd}' — showing status)`);
    }
  }
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
