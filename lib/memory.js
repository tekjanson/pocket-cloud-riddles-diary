"use strict";

const { normalizeSurfaceContext } = require("./surface-context");

function deriveSurfaceKey(rawCtx) {
  const ctx = normalizeSurfaceContext(rawCtx);
  if (ctx.kind === "pdf" && ctx.filePath) {
    return `pdf:${ctx.filePath}`;
  }
  if (ctx.kind === "web" && ctx.url) {
    try {
      const u = new URL(ctx.url);
      return `web:${u.hostname}${u.pathname}`.slice(0, 320);
    } catch {
      return `web:${ctx.url.split("?")[0]}`.slice(0, 320);
    }
  }
  if (ctx.kind === "boox_note" && ctx.ksyncDocId) {
    return `boox:${ctx.ksyncDocId}`;
  }
  if (ctx.kind === "app" && ctx.packageName && !/riddlesdiary/i.test(ctx.packageName)) {
    return `app:${ctx.packageName}`;
  }
  return "";
}

function deriveSurfaceTitle(rawCtx) {
  const ctx = normalizeSurfaceContext(rawCtx);
  if (ctx.kind === "web" && ctx.url) {
    try {
      const u = new URL(ctx.url);
      return ctx.pageTitle ? `${ctx.pageTitle} (${u.hostname})` : u.hostname;
    } catch {
      return ctx.url.slice(0, 80);
    }
  }
  if (ctx.kind === "pdf" && ctx.filePath) {
    const parts = ctx.filePath.split("/");
    return parts[parts.length - 1] || ctx.filePath;
  }
  if (ctx.kind === "boox_note" && ctx.ksyncDocId) {
    return ctx.docTitle || `Boox Note ${ctx.ksyncDocId.slice(0, 8)}`;
  }
  if (ctx.appName) return ctx.appName;
  return "Riddle's Diary";
}

function buildMemoryContext({
  store,
  notebookId = "diary-main",
  pageId = "",
  surfaceContext = {},
  queryHint = "",
  compactForWarm = false,
} = {}) {
  const nb = store.getNotebook(notebookId) || store.ensureDefaultNotebook();
  const page = pageId ? store.getPage(pageId) : nb.lastPageId ? store.getPage(nb.lastPageId) : null;
  const surfaceKey = deriveSurfaceKey(surfaceContext);

  const sections = [];

  // Active Pending / Running Workloads (critical so handwritten "Do it" works cleanly!)
  const allWorkloads = store.listWorkloads({ notebookId: nb.id, limit: 15 });
  const activeWorkloads = allWorkloads.filter(
    (w) => w.status === "pending_approval" || w.status === "approved" || w.status === "running"
  );
  if (activeWorkloads.length) {
    const lines = ["Active Workloads in this notebook:"];
    for (const w of activeWorkloads) {
      lines.push(`- [${w.id}] (${w.status}) "${w.title}": ${w.summary || w.prompt.slice(0, 140)}`);
    }
    sections.push(lines.join("\n"));
  }

  // L3 Long-Term Memories
  const memories = store.listMemories({
    notebookId: nb.id,
    surfaceKey,
    limit: compactForWarm ? 8 : 12,
  });
  if (memories.length) {
    if (typeof store.touchMemoriesRecalled === "function") {
      try {
        store.touchMemoriesRecalled(memories.map((m) => m.id));
      } catch {}
    }
    const lines = ["Durable Diary Memories:"];
    for (const m of memories) {
      lines.push(`- [${m.kind}] ${m.content}`);
    }
    sections.push(lines.join("\n"));
  }

  // L2 Rolling Summary & Page Continuity
  const l2Lines = [];
  if (nb.rollingSummary) {
    l2Lines.push(`Earlier Notebook Summary: ${nb.rollingSummary}`);
  }
  if (page && page.pageNumber > 1) {
    const prevPage = store.getPreviousPage(nb.id, page.pageNumber);
    if (prevPage && prevPage.closingNote) {
      l2Lines.push(`Previous Page (${prevPage.title || `Page ${prevPage.pageNumber}`}) ended with: ${prevPage.closingNote}`);
    }
  }
  if (surfaceKey) {
    const surfaceTurns = store
      .listTurnsBySurfaceKey(surfaceKey, 4)
      .filter((t) => !page || t.pageId !== page.id)
      .reverse();
    if (surfaceTurns.length) {
      l2Lines.push(`Prior notes on this same surface (${surfaceKey}):`);
      for (const t of surfaceTurns) {
        const userText = t.voiceTranscript || t.transcription || "";
        const reply = t.replyText || "";
        if (userText || reply) {
          l2Lines.push(`  • User: "${userText.slice(0, 140)}" -> Diary: "${reply.slice(0, 180)}"`);
        }
      }
    }
  }
  if (l2Lines.length) {
    sections.push(l2Lines.join("\n"));
  }

  // L1 Active Working Thread (recent turns across pages in this notebook)
  const recentLimit = compactForWarm ? 4 : 8;
  const recentTurns = store.listTurns({ notebookId: nb.id, limit: recentLimit }).reverse();
  if (recentTurns.length) {
    const pageNames = new Map();
    for (const p of store.listPages(nb.id)) {
      pageNames.set(p.id, p.title || `Page ${p.pageNumber}`);
    }
    const lines = [`Recent conversation in "${nb.title}"${page ? ` (currently on ${page.title || `Page ${page.pageNumber}`})` : ""}:`];
    let lastPg = null;
    for (const t of recentTurns) {
      const pgLabel = pageNames.get(t.pageId) || "";
      if (pgLabel && pgLabel !== lastPg) {
        lines.push(`[${pgLabel}]`);
        lastPg = pgLabel;
      }
      const userText = t.voiceTranscript || t.transcription || "";
      if (t.role === "workload") {
        lines.push(`- Background Work Result: ${t.replyText.slice(0, 260)}`);
      } else if (userText || t.replyText) {
        lines.push(`- User: "${userText.slice(0, 180)}" | Diary: "${t.replyText.slice(0, 240)}"`);
      }
    }
    sections.push(lines.join("\n"));
  }

  // L3 FTS5 Cross-Page / Cross-Book Recall when queryHint has keywords
  const cleanHint = String(queryHint || "").trim();
  if (cleanHint.length >= 4) {
    const recentIds = new Set(recentTurns.map((t) => t.id));
    const hits = store
      .searchTurns(cleanHint, { limit: 4 })
      .filter((t) => !recentIds.has(t.id));
    if (hits.length) {
      const lines = ["Recalled earlier entries matching this topic:"];
      for (const h of hits) {
        const u = h.voiceTranscript || h.transcription || "";
        lines.push(`- (${h.createdAt.slice(0, 10)}) User: "${u.slice(0, 140)}" -> Diary: "${h.replyText.slice(0, 180)}"`);
      }
      sections.push(lines.join("\n"));
    }
  }

  return {
    notebook: nb,
    page,
    surfaceKey,
    activeWorkloads,
    memories,
    recentTurns,
    promptBlock: sections.join("\n\n"),
  };
}

function applyMemoryOps({ store, notebookId, surfaceKey = "", turnId = "", memoryOps = [] } = {}) {
  if (!Array.isArray(memoryOps) || !memoryOps.length) return [];
  const applied = [];
  for (const op of memoryOps.slice(0, 3)) {
    if (!op || typeof op !== "object") continue;
    const action = String(op.op || op.action || "remember").toLowerCase();
    const content = String(op.content || op.text || "").trim();
    if (!content) continue;
    if (action === "resolve" || action === "forget") {
      if (store.resolveMemoryByText(content, notebookId)) {
        applied.push({ op: "resolve", content });
      }
    } else {
      const mem = store.addMemory({
        scope: op.scope || (surfaceKey ? "surface" : "notebook"),
        notebookId,
        surfaceKey,
        kind: op.kind || "fact",
        content,
        importance: op.importance || 2,
        sourceTurnId: turnId,
      });
      if (mem) applied.push({ op: "remember", memory: mem });
    }
  }
  return applied;
}

function clipAtSentenceEnd(text, maxLen = 140) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean || clean.length <= maxLen) return clean;
  const slice = clean.slice(0, maxLen);
  const punctIdx = Math.max(slice.lastIndexOf("."), slice.lastIndexOf("!"), slice.lastIndexOf("?"));
  if (punctIdx >= Math.floor(maxLen * 0.45)) {
    return slice.slice(0, punctIdx + 1).trim();
  }
  const spaceIdx = slice.lastIndexOf(" ");
  return `${(spaceIdx >= Math.floor(maxLen * 0.5) ? slice.slice(0, spaceIdx) : slice).trim()}…`;
}

function maybeCompactNotebookSummary({ store, notebookId, pageId = "" } = {}) {
  const nb = store.getNotebook(notebookId);
  if (!nb) return null;
  const total = store.countTurns(nb.id);
  const delta = total - (nb.summaryTurnCount || 0);

  if (pageId) {
    const pageTurns = store.listTurns({ pageId, limit: 6 });
    if (pageTurns.length) {
      const latest = pageTurns[0];
      const u = clipAtSentenceEnd(latest.voiceTranscript || latest.transcription || "", 95);
      const a = clipAtSentenceEnd(latest.replyText || "", 135);
      const note = [u ? `User: ${u}` : "", a ? `Diary: ${a}` : ""].filter(Boolean).join(" -> ");
      if (note) store.updatePage(pageId, { closingNote: note });
    }
  }

  if (delta < 8) return nb;

  const recent = store.listTurns({ notebookId: nb.id, limit: 12 }).reverse();
  const snippets = [];
  for (const t of recent) {
    const u = clipAtSentenceEnd(t.voiceTranscript || t.transcription || "", 80);
    const a = clipAtSentenceEnd(t.replyText || "", 115);
    if (u || a) snippets.push(`${u ? `"${u}"` : "note"} -> ${a}`);
  }
  const existing = nb.rollingSummary ? nb.rollingSummary.split(/\s*\|\s*/).filter(Boolean) : [];
  const nextChunk = snippets.slice(-6).join("; ");
  const merged = [...existing.slice(-3), nextChunk].filter(Boolean);
  let combined = merged.join(" | ");
  if (combined.length > 1100) {
    while (merged.length > 1 && combined.length > 1100) {
      merged.shift();
      combined = merged.join(" | ");
    }
    if (combined.length > 1100) {
      combined = clipAtSentenceEnd(combined.slice(-1100), 1100);
    }
  }
  return store.updateNotebook(nb.id, {
    rollingSummary: combined,
    summaryTurnCount: total,
  });
}

module.exports = {
  deriveSurfaceKey,
  deriveSurfaceTitle,
  buildMemoryContext,
  applyMemoryOps,
  maybeCompactNotebookSummary,
};
