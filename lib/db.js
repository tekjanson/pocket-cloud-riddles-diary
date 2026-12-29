"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

function makeId(prefix) {
  return `${prefix}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
}

function safeJsonParse(raw, fallback) {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function createDiaryDb({ dataDir, dbPath = null } = {}) {
  const resolvedDir = path.resolve(dataDir);
  const resolvedDbPath = dbPath ? path.resolve(dbPath) : path.join(resolvedDir, "diary.db");
  fs.mkdirSync(path.dirname(resolvedDbPath), { recursive: true });

  const db = new DatabaseSync(resolvedDbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    PRAGMA temp_store = MEMORY;
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS notebooks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'diary',
      surface_key TEXT DEFAULT '',
      persona TEXT NOT NULL DEFAULT 'diary',
      paper_theme TEXT NOT NULL DEFAULT 'parchment',
      fast_conversation_id TEXT DEFAULT '',
      rolling_summary TEXT DEFAULT '',
      summary_turn_count INTEGER NOT NULL DEFAULT 0,
      last_page_id TEXT DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_notebooks_surface ON notebooks(surface_key, updated_at DESC);

    CREATE TABLE IF NOT EXISTS pages (
      id TEXT PRIMARY KEY,
      notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
      page_number INTEGER NOT NULL,
      title TEXT DEFAULT '',
      surface_kind TEXT NOT NULL DEFAULT 'diary',
      surface_key TEXT DEFAULT '',
      surface_context_json TEXT DEFAULT '{}',
      strokes_json TEXT NOT NULL DEFAULT '[]',
      blocks_json TEXT NOT NULL DEFAULT '[]',
      scroll_y REAL NOT NULL DEFAULT 0,
      preview_png TEXT DEFAULT '',
      closing_note TEXT DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_pages_nb_num ON pages(notebook_id, page_number);
    CREATE INDEX IF NOT EXISTS idx_pages_surface ON pages(surface_key, updated_at DESC);

    CREATE TABLE IF NOT EXISTS turns (
      id TEXT PRIMARY KEY,
      notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
      page_id TEXT REFERENCES pages(id) ON DELETE SET NULL,
      role TEXT NOT NULL,
      modality TEXT NOT NULL DEFAULT 'ink',
      transcription TEXT DEFAULT '',
      voice_transcript TEXT DEFAULT '',
      reply_text TEXT DEFAULT '',
      print_blocks_json TEXT DEFAULT '[]',
      suggested_actions_json TEXT DEFAULT '[]',
      surface_context_json TEXT DEFAULT '{}',
      stroke_meta_json TEXT DEFAULT '{}',
      capture_png TEXT DEFAULT '',
      model TEXT DEFAULT '',
      latency_ms INTEGER DEFAULT 0,
      ttft_ms INTEGER DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_turns_nb_created ON turns(notebook_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_turns_page_created ON turns(page_id, created_at ASC);

    CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
      turn_id UNINDEXED,
      notebook_id UNINDEXED,
      content
    );

    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL DEFAULT 'notebook',
      notebook_id TEXT DEFAULT '',
      surface_key TEXT DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'fact',
      content TEXT NOT NULL,
      importance INTEGER NOT NULL DEFAULT 2,
      source_turn_id TEXT DEFAULT '',
      archived INTEGER NOT NULL DEFAULT 0,
      last_recalled_at TEXT DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memories_active ON memories(archived, scope, notebook_id, importance DESC, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_memories_surface ON memories(archived, surface_key);

    CREATE TABLE IF NOT EXISTS workloads (
      id TEXT PRIMARY KEY,
      notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
      page_id TEXT REFERENCES pages(id) ON DELETE SET NULL,
      turn_id TEXT DEFAULT '',
      title TEXT NOT NULL,
      summary TEXT DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'agy_task',
      prompt TEXT NOT NULL,
      payload_json TEXT DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'pending_approval',
      agy_run_id TEXT DEFAULT '',
      agy_session_id TEXT DEFAULT '',
      result_summary TEXT DEFAULT '',
      result_blocks_json TEXT DEFAULT '[]',
      error TEXT DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      resolved_at TEXT DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_workloads_nb_status ON workloads(notebook_id, status, created_at DESC);

    CREATE TABLE IF NOT EXISTS kv_config (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    );
  `);

  try {
    db.exec("ALTER TABLE turns ADD COLUMN persona TEXT DEFAULT 'diary'");
  } catch {}

  function hydrateNotebook(row) {
    if (!row) return null;
    return {
      id: row.id,
      title: row.title,
      kind: row.kind,
      surfaceKey: row.surface_key || "",
      persona: row.persona || "diary",
      paperTheme: row.paper_theme || "parchment",
      fastConversationId: row.fast_conversation_id || "",
      rollingSummary: row.rolling_summary || "",
      summaryTurnCount: Number(row.summary_turn_count) || 0,
      lastPageId: row.last_page_id || "",
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function hydratePage(row, { includePayloads = true } = {}) {
    if (!row) return null;
    const base = {
      id: row.id,
      notebookId: row.notebook_id,
      pageNumber: Number(row.page_number) || 1,
      title: row.title || "",
      surfaceKind: row.surface_kind || "diary",
      surfaceKey: row.surface_key || "",
      surfaceContext: safeJsonParse(row.surface_context_json, {}),
      scrollY: Number(row.scroll_y) || 0,
      previewPng: row.preview_png || "",
      closingNote: row.closing_note || "",
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    if (includePayloads) {
      base.strokes = safeJsonParse(row.strokes_json, []);
      base.blocks = safeJsonParse(row.blocks_json, []);
    }
    return base;
  }

  function hydrateTurn(row) {
    if (!row) return null;
    const printBlocks = safeJsonParse(row.print_blocks_json, []);
    const suggestedActions = safeJsonParse(row.suggested_actions_json, []);
    const surfaceContext = safeJsonParse(row.surface_context_json, {});
    const strokeMeta = safeJsonParse(row.stroke_meta_json, {});
    return {
      id: row.id,
      notebookId: row.notebook_id,
      pageId: row.page_id || "",
      role: row.role,
      modality: row.modality || "ink",
      transcription: row.transcription || "",
      voiceTranscript: row.voice_transcript || "",
      replyText: row.reply_text || "",
      printBlocks: Array.isArray(printBlocks) ? printBlocks : [],
      suggestedActions: Array.isArray(suggestedActions) ? suggestedActions : [],
      surfaceContext,
      strokeMeta,
      capturePng: row.capture_png || "",
      persona: row.persona || "diary",
      model: row.model || "",
      latencyMs: Number(row.latency_ms) || 0,
      ttftMs: Number(row.ttft_ms) || 0,
      createdAt: row.created_at,
    };
  }

  function hydrateMemory(row) {
    if (!row) return null;
    return {
      id: row.id,
      scope: row.scope,
      notebookId: row.notebook_id || "",
      surfaceKey: row.surface_key || "",
      kind: row.kind || "fact",
      content: row.content,
      importance: Number(row.importance) || 2,
      sourceTurnId: row.source_turn_id || "",
      archived: Boolean(row.archived),
      lastRecalledAt: row.last_recalled_at || "",
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function hydrateWorkload(row) {
    if (!row) return null;
    return {
      id: row.id,
      notebookId: row.notebook_id,
      pageId: row.page_id || "",
      turnId: row.turn_id || "",
      title: row.title,
      summary: row.summary || "",
      kind: row.kind || "agy_task",
      prompt: row.prompt,
      payload: safeJsonParse(row.payload_json, {}),
      status: row.status,
      agyRunId: row.agy_run_id || "",
      agySessionId: row.agy_session_id || "",
      resultSummary: row.result_summary || "",
      resultBlocks: safeJsonParse(row.result_blocks_json, []),
      error: row.error || "",
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      resolvedAt: row.resolved_at || "",
    };
  }

  function getKv(key, fallback = null) {
    const row = db.prepare("SELECT value_json FROM kv_config WHERE key = ?").get(String(key));
    if (!row) return fallback;
    return safeJsonParse(row.value_json, fallback);
  }

  function setKv(key, value) {
    db.prepare(
      "INSERT INTO kv_config (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json"
    ).run(String(key), JSON.stringify(value));
  }

  function getNotebook(id) {
    const row = db.prepare("SELECT * FROM notebooks WHERE id = ?").get(String(id));
    return hydrateNotebook(row);
  }

  function findNotebookBySurfaceKey(surfaceKey) {
    if (!surfaceKey) return null;
    const row = db
      .prepare("SELECT * FROM notebooks WHERE surface_key = ? ORDER BY updated_at DESC LIMIT 1")
      .get(String(surfaceKey));
    return hydrateNotebook(row);
  }

  function listNotebooks() {
    const rows = db
      .prepare(
        `SELECT n.*,
          (SELECT COUNT(*) FROM pages p WHERE p.notebook_id = n.id) AS page_count,
          (SELECT COUNT(*) FROM workloads w WHERE w.notebook_id = n.id AND w.status = 'pending_approval') AS pending_workloads,
          (SELECT COUNT(*) FROM turns t WHERE t.notebook_id = n.id) AS turn_count
         FROM notebooks n
         ORDER BY CASE WHEN n.id = 'diary-main' THEN 0 ELSE 1 END, n.updated_at DESC`
      )
      .all();
    return rows.map((r) => ({
      ...hydrateNotebook(r),
      pageCount: Number(r.page_count) || 0,
      pendingWorkloads: Number(r.pending_workloads) || 0,
      turnCount: Number(r.turn_count) || 0,
    }));
  }

  function createNotebook({
    id = null,
    title = "Riddle's Diary",
    kind = "diary",
    surfaceKey = "",
    persona = "diary",
    paperTheme = "parchment",
    surfaceContext = {},
  } = {}) {
    const now = new Date().toISOString();
    const nbId = String(id || makeId("nb"));
    const cleanKind = ["diary", "project", "surface"].includes(kind) ? kind : "diary";
    const cleanTheme = ["parchment", "aged_gold", "ivory"].includes(paperTheme) ? paperTheme : "parchment";

    db.prepare(
      `INSERT INTO notebooks (id, title, kind, surface_key, persona, paper_theme, fast_conversation_id, rolling_summary, summary_turn_count, last_page_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, '', '', 0, '', ?, ?)`
    ).run(nbId, String(title || "Untitled Book").slice(0, 120), cleanKind, String(surfaceKey || ""), String(persona || "diary"), cleanTheme, now, now);

    const page = createPage(nbId, {
      title: "Page 1",
      surfaceKind: cleanKind === "surface" ? surfaceContext.kind || "app" : "diary",
      surfaceKey: String(surfaceKey || ""),
      surfaceContext,
    });
    updateNotebook(nbId, { lastPageId: page.id });
    return getNotebook(nbId);
  }

  function ensureDefaultNotebook() {
    let nb = getNotebook("diary-main");
    if (!nb) {
      nb = createNotebook({
        id: "diary-main",
        title: "Riddle's Diary",
        kind: "diary",
        persona: "diary",
        paperTheme: "parchment",
      });
    } else {
      const pages = listPages(nb.id);
      if (!pages.length) {
        const p = createPage(nb.id, { title: "Page 1", surfaceKind: "diary" });
        updateNotebook(nb.id, { lastPageId: p.id });
        nb = getNotebook(nb.id);
      }
    }
    return nb;
  }

  function updateNotebook(id, patch = {}) {
    const cur = getNotebook(id);
    if (!cur) return null;
    const now = new Date().toISOString();
    const title = patch.title !== undefined ? String(patch.title).trim().slice(0, 120) || cur.title : cur.title;
    const persona = patch.persona !== undefined ? String(patch.persona).trim().slice(0, 40) || cur.persona : cur.persona;
    const paperTheme =
      patch.paperTheme !== undefined && ["parchment", "aged_gold", "ivory"].includes(patch.paperTheme)
        ? patch.paperTheme
        : cur.paperTheme;
    const fastConversationId =
      patch.fastConversationId !== undefined ? String(patch.fastConversationId || "") : cur.fastConversationId;
    const rollingSummary = patch.rollingSummary !== undefined ? String(patch.rollingSummary || "") : cur.rollingSummary;
    const summaryTurnCount =
      patch.summaryTurnCount !== undefined ? Number(patch.summaryTurnCount) || 0 : cur.summaryTurnCount;
    const lastPageId = patch.lastPageId !== undefined ? String(patch.lastPageId || "") : cur.lastPageId;

    db.prepare(
      `UPDATE notebooks
       SET title = ?, persona = ?, paper_theme = ?, fast_conversation_id = ?, rolling_summary = ?, summary_turn_count = ?, last_page_id = ?, updated_at = ?
       WHERE id = ?`
    ).run(title, persona, paperTheme, fastConversationId, rollingSummary, summaryTurnCount, lastPageId, now, cur.id);

    return getNotebook(cur.id);
  }

  function listPages(notebookId, { includePayloads = false } = {}) {
    const rows = db
      .prepare("SELECT * FROM pages WHERE notebook_id = ? ORDER BY page_number ASC, created_at ASC")
      .all(String(notebookId));
    return rows.map((r) => hydratePage(r, { includePayloads }));
  }

  function getPage(pageId) {
    const row = db.prepare("SELECT * FROM pages WHERE id = ?").get(String(pageId));
    return hydratePage(row, { includePayloads: true });
  }

  function getPreviousPage(notebookId, currentPageNumber) {
    const row = db
      .prepare("SELECT * FROM pages WHERE notebook_id = ? AND page_number < ? ORDER BY page_number DESC LIMIT 1")
      .get(String(notebookId), Number(currentPageNumber) || 1);
    return hydratePage(row, { includePayloads: false });
  }

  function findPageBySurfaceKey(notebookId, surfaceKey) {
    if (!surfaceKey) return null;
    const row = db
      .prepare("SELECT * FROM pages WHERE notebook_id = ? AND surface_key = ? ORDER BY updated_at DESC LIMIT 1")
      .get(String(notebookId), String(surfaceKey));
    return hydratePage(row, { includePayloads: true });
  }

  function createPage(
    notebookId,
    {
      id = null,
      title = "",
      surfaceKind = "diary",
      surfaceKey = "",
      surfaceContext = {},
      strokes = [],
      blocks = [],
      scrollY = 0,
    } = {}
  ) {
    const nb = getNotebook(notebookId);
    if (!nb) return null;
    const now = new Date().toISOString();
    const maxRow = db
      .prepare("SELECT COALESCE(MAX(page_number), 0) AS max_num FROM pages WHERE notebook_id = ?")
      .get(String(notebookId));
    const pageNumber = (Number(maxRow && maxRow.max_num) || 0) + 1;
    const pageId = String(id || makeId("pg"));
    const pageTitle = String(title || `Page ${pageNumber}`).slice(0, 120);

    db.prepare(
      `INSERT INTO pages (id, notebook_id, page_number, title, surface_kind, surface_key, surface_context_json, strokes_json, blocks_json, scroll_y, preview_png, closing_note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, ?)`
    ).run(
      pageId,
      nb.id,
      pageNumber,
      pageTitle,
      String(surfaceKind || "diary"),
      String(surfaceKey || ""),
      JSON.stringify(surfaceContext || {}),
      JSON.stringify(Array.isArray(strokes) ? strokes : []),
      JSON.stringify(Array.isArray(blocks) ? blocks : []),
      Number(scrollY) || 0,
      now,
      now
    );

    db.prepare("UPDATE notebooks SET last_page_id = ?, updated_at = ? WHERE id = ?").run(pageId, now, nb.id);
    return getPage(pageId);
  }

  function updatePage(pageId, patch = {}) {
    const cur = getPage(pageId);
    if (!cur) return null;
    const now = new Date().toISOString();
    const title = patch.title !== undefined ? String(patch.title).slice(0, 120) : cur.title;
    const surfaceKind = patch.surfaceKind !== undefined ? String(patch.surfaceKind) : cur.surfaceKind;
    const surfaceKey = patch.surfaceKey !== undefined ? String(patch.surfaceKey) : cur.surfaceKey;
    const surfaceContext = patch.surfaceContext !== undefined ? patch.surfaceContext || {} : cur.surfaceContext;
    const strokes = patch.strokes !== undefined && Array.isArray(patch.strokes) ? patch.strokes : cur.strokes;
    const blocks = patch.blocks !== undefined && Array.isArray(patch.blocks) ? patch.blocks : cur.blocks;
    const scrollY = patch.scrollY !== undefined && Number.isFinite(Number(patch.scrollY)) ? Number(patch.scrollY) : cur.scrollY;
    const previewPng = patch.previewPng !== undefined ? String(patch.previewPng || "") : cur.previewPng;
    const closingNote = patch.closingNote !== undefined ? String(patch.closingNote || "") : cur.closingNote;

    db.prepare(
      `UPDATE pages
       SET title = ?, surface_kind = ?, surface_key = ?, surface_context_json = ?, strokes_json = ?, blocks_json = ?, scroll_y = ?, preview_png = ?, closing_note = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      title,
      surfaceKind,
      surfaceKey,
      JSON.stringify(surfaceContext),
      JSON.stringify(strokes),
      JSON.stringify(blocks),
      scrollY,
      previewPng,
      closingNote,
      now,
      cur.id
    );
    db.prepare("UPDATE notebooks SET last_page_id = ?, updated_at = ? WHERE id = ?").run(cur.id, now, cur.notebookId);
    return getPage(cur.id);
  }

  function appendBlockToPage(pageId, block) {
    const cur = getPage(pageId);
    if (!cur || !block) return null;
    const blocks = Array.isArray(cur.blocks) ? [...cur.blocks, block] : [block];
    return updatePage(pageId, { blocks });
  }

  function deletePage(pageId) {
    const cur = getPage(pageId);
    if (!cur) return false;
    db.prepare("DELETE FROM pages WHERE id = ?").run(cur.id);
    const remaining = listPages(cur.notebookId);
    if (!remaining.length) {
      createPage(cur.notebookId, { title: "Page 1" });
    } else {
      updateNotebook(cur.notebookId, { lastPageId: remaining[remaining.length - 1].id });
    }
    return true;
  }

  function indexTurnFts(turn) {
    const text = [turn.transcription, turn.voiceTranscript, turn.replyText]
      .filter(Boolean)
      .join("\n")
      .trim();
    db.prepare("DELETE FROM turns_fts WHERE turn_id = ?").run(turn.id);
    if (text) {
      db.prepare("INSERT INTO turns_fts (turn_id, notebook_id, content) VALUES (?, ?, ?)").run(
        turn.id,
        turn.notebookId,
        text
      );
    }
  }

  function addTurn(rec = {}) {
    const nbId = String(rec.notebookId || "diary-main");
    if (!getNotebook(nbId)) {
      createNotebook({ id: nbId, title: nbId === "diary-main" ? "Riddle's Diary" : nbId });
    }
    let pageId = rec.pageId ? String(rec.pageId) : "";
    if (pageId && !getPage(pageId)) pageId = "";
    if (!pageId) {
      const nb = getNotebook(nbId);
      const pages = listPages(nbId);
      pageId = (nb && nb.lastPageId && getPage(nb.lastPageId) ? nb.lastPageId : "") || (pages[0] && pages[0].id) || "";
      if (!pageId) {
        pageId = createPage(nbId, { title: "Page 1" }).id;
      }
    }

    const now = rec.createdAt || new Date().toISOString();
    const id = String(rec.id || makeId("turn"));
    const turn = {
      id,
      notebookId: nbId,
      pageId,
      role: String(rec.role || "exchange"),
      modality: String(rec.modality || (rec.voiceTranscript ? "voice" : "ink")),
      transcription: String(rec.transcription || ""),
      voiceTranscript: String(rec.voiceTranscript || ""),
      replyText: String(rec.replyText || ""),
      printBlocks: Array.isArray(rec.printBlocks) ? rec.printBlocks : [],
      suggestedActions: Array.isArray(rec.suggestedActions) ? rec.suggestedActions : [],
      surfaceContext: rec.surfaceContext && typeof rec.surfaceContext === "object" ? rec.surfaceContext : {},
      strokeMeta: rec.strokeMeta && typeof rec.strokeMeta === "object" ? rec.strokeMeta : {},
      capturePng: String(rec.capturePng || ""),
      persona: String(rec.persona || "diary"),
      model: String(rec.model || ""),
      latencyMs: Number(rec.latencyMs) || 0,
      ttftMs: Number(rec.ttftMs) || 0,
      createdAt: now,
    };

    db.prepare(
      `INSERT INTO turns (id, notebook_id, page_id, role, modality, transcription, voice_transcript, reply_text, print_blocks_json, suggested_actions_json, surface_context_json, stroke_meta_json, capture_png, persona, model, latency_ms, ttft_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      turn.id,
      turn.notebookId,
      turn.pageId || null,
      turn.role,
      turn.modality,
      turn.transcription,
      turn.voiceTranscript,
      turn.replyText,
      JSON.stringify(turn.printBlocks),
      JSON.stringify(turn.suggestedActions),
      JSON.stringify(turn.surfaceContext),
      JSON.stringify(turn.strokeMeta),
      turn.capturePng,
      turn.persona,
      turn.model,
      turn.latencyMs,
      turn.ttftMs,
      turn.createdAt
    );

    indexTurnFts(turn);
    db.prepare("UPDATE notebooks SET updated_at = ? WHERE id = ?").run(now, nbId);
    return getTurn(turn.id);
  }

  function getTurn(id) {
    const row = db.prepare("SELECT * FROM turns WHERE id = ?").get(String(id));
    return hydrateTurn(row);
  }

  function listTurns({ notebookId = null, pageId = null, limit = 40 } = {}) {
    const lim = Math.max(1, Math.min(200, Number(limit) || 40));
    let rows;
    if (pageId) {
      rows = db
        .prepare("SELECT * FROM turns WHERE page_id = ? ORDER BY created_at DESC LIMIT ?")
        .all(String(pageId), lim);
    } else if (notebookId) {
      rows = db
        .prepare("SELECT * FROM turns WHERE notebook_id = ? ORDER BY created_at DESC LIMIT ?")
        .all(String(notebookId), lim);
    } else {
      rows = db.prepare("SELECT * FROM turns ORDER BY created_at DESC LIMIT ?").all(lim);
    }
    return rows.map(hydrateTurn);
  }

  function listTurnsBySurfaceKey(surfaceKey, limit = 6) {
    if (!surfaceKey) return [];
    const lim = Math.max(1, Math.min(20, Number(limit) || 6));
    const rows = db
      .prepare(
        `SELECT t.* FROM turns t
         JOIN pages p ON t.page_id = p.id
         WHERE p.surface_key = ?
         ORDER BY t.created_at DESC
         LIMIT ?`
      )
      .all(String(surfaceKey), lim);
    return rows.map(hydrateTurn);
  }

  function countTurns(notebookId) {
    if (notebookId) {
      const r = db.prepare("SELECT COUNT(*) AS cnt FROM turns WHERE notebook_id = ?").get(String(notebookId));
      return Number(r && r.cnt) || 0;
    }
    const r = db.prepare("SELECT COUNT(*) AS cnt FROM turns").get();
    return Number(r && r.cnt) || 0;
  }

  function updateTurn(id, patch = {}) {
    const cur = getTurn(id);
    if (!cur) return null;
    const next = {
      ...cur,
      ...patch,
    };
    db.prepare(
      `UPDATE turns
       SET transcription = ?, voice_transcript = ?, reply_text = ?, print_blocks_json = ?, suggested_actions_json = ?, model = ?, latency_ms = ?, ttft_ms = ?
       WHERE id = ?`
    ).run(
      next.transcription,
      next.voiceTranscript,
      next.replyText,
      JSON.stringify(next.printBlocks || []),
      JSON.stringify(next.suggestedActions || []),
      next.model || "",
      Number(next.latencyMs) || 0,
      Number(next.ttftMs) || 0,
      cur.id
    );
    indexTurnFts(next);
    return getTurn(cur.id);
  }

  function deleteTurn(id) {
    const cur = getTurn(id);
    if (!cur) return false;
    db.prepare("DELETE FROM turns_fts WHERE turn_id = ?").run(cur.id);
    db.prepare("DELETE FROM turns WHERE id = ?").run(cur.id);
    return cur;
  }

  function searchTurns(query, { notebookId = null, limit = 6 } = {}) {
    const tokens = String(query || "")
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((t) => t.length >= 3)
      .slice(0, 6);
    if (!tokens.length) return [];
    const matchExpr = tokens.map((t) => `${t}*`).join(" OR ");
    const lim = Math.max(1, Math.min(20, Number(limit) || 6));
    try {
      let rows;
      if (notebookId) {
        rows = db
          .prepare(
            `SELECT t.* FROM turns_fts f
             JOIN turns t ON f.turn_id = t.id
             WHERE turns_fts MATCH ? AND f.notebook_id = ?
             ORDER BY bm25(turns_fts)
             LIMIT ?`
          )
          .all(matchExpr, String(notebookId), lim);
      } else {
        rows = db
          .prepare(
            `SELECT t.* FROM turns_fts f
             JOIN turns t ON f.turn_id = t.id
             WHERE turns_fts MATCH ?
             ORDER BY bm25(turns_fts)
             LIMIT ?`
          )
          .all(matchExpr, lim);
      }
      return rows.map(hydrateTurn);
    } catch {
      return [];
    }
  }

  function addMemory({
    scope = "notebook",
    notebookId = "diary-main",
    surfaceKey = "",
    kind = "fact",
    content,
    importance = 2,
    sourceTurnId = "",
  } = {}) {
    const clean = String(content || "").trim().slice(0, 500);
    if (!clean) return null;
    const cleanScope = ["global", "notebook", "surface"].includes(scope) ? scope : "notebook";
    const cleanKind = ["fact", "preference", "decision", "project", "thread"].includes(kind) ? kind : "fact";
    const imp = Math.max(1, Math.min(3, Math.round(Number(importance) || 2)));
    const now = new Date().toISOString();

    const existing = db
      .prepare(
        `SELECT * FROM memories WHERE archived = 0 AND scope = ? AND notebook_id = ? AND lower(content) = lower(?) LIMIT 1`
      )
      .get(cleanScope, String(notebookId || ""), clean);
    if (existing) {
      db.prepare("UPDATE memories SET importance = MAX(importance, ?), updated_at = ? WHERE id = ?").run(
        imp,
        now,
        existing.id
      );
      return hydrateMemory(db.prepare("SELECT * FROM memories WHERE id = ?").get(existing.id));
    }

    const id = makeId("mem");
    db.prepare(
      `INSERT INTO memories (id, scope, notebook_id, surface_key, kind, content, importance, source_turn_id, archived, last_recalled_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, '', ?, ?)`
    ).run(
      id,
      cleanScope,
      String(notebookId || ""),
      String(surfaceKey || ""),
      cleanKind,
      clean,
      imp,
      String(sourceTurnId || ""),
      now,
      now
    );
    return hydrateMemory(db.prepare("SELECT * FROM memories WHERE id = ?").get(id));
  }

  function listMemories({ notebookId = null, surfaceKey = "", query = "", limit = 30 } = {}) {
    const lim = Math.max(1, Math.min(100, Number(limit) || 30));
    const q = String(query || "").trim().toLowerCase();
    let rows;
    if (notebookId) {
      rows = db
        .prepare(
          `SELECT * FROM memories
           WHERE archived = 0 AND (scope = 'global' OR notebook_id = ? OR (surface_key != '' AND surface_key = ?))
           ORDER BY importance DESC, updated_at DESC
           LIMIT ?`
        )
        .all(String(notebookId), String(surfaceKey || ""), lim);
    } else {
      rows = db
        .prepare("SELECT * FROM memories WHERE archived = 0 ORDER BY importance DESC, updated_at DESC LIMIT ?")
        .all(lim);
    }
    const list = rows.map(hydrateMemory);
    if (!q) return list;
    return list.filter((m) => m.content.toLowerCase().includes(q) || m.kind.toLowerCase().includes(q));
  }

  function resolveMemoryByText(contentSubstr, notebookId = null) {
    const needle = String(contentSubstr || "").trim().toLowerCase();
    if (!needle) return false;
    const rows = listMemories({ notebookId, limit: 50 });
    const match = rows.find((m) => m.content.toLowerCase().includes(needle));
    if (!match) return false;
    return archiveMemory(match.id);
  }

  function archiveMemory(id) {
    const now = new Date().toISOString();
    const res = db
      .prepare("UPDATE memories SET archived = 1, updated_at = ? WHERE id = ?")
      .run(now, String(id));
    return res.changes > 0;
  }

  function touchMemoriesRecalled(ids = []) {
    const cleanIds = Array.isArray(ids) ? ids.map((x) => String(x || "").trim()).filter(Boolean) : [];
    if (!cleanIds.length) return 0;
    const now = new Date().toISOString();
    const stmt = db.prepare("UPDATE memories SET last_recalled_at = ? WHERE id = ?");
    let touched = 0;
    for (const id of cleanIds) {
      const res = stmt.run(now, id);
      touched += res.changes || 0;
    }
    return touched;
  }

  function countMemories() {
    const r = db.prepare("SELECT COUNT(*) AS cnt FROM memories WHERE archived = 0").get();
    return Number(r && r.cnt) || 0;
  }

  function createWorkload({
    id = null,
    notebookId = "diary-main",
    pageId = "",
    turnId = "",
    title,
    summary = "",
    kind = "agy_task",
    prompt,
    payload = {},
    status = "pending_approval",
  } = {}) {
    const now = new Date().toISOString();
    const wId = String(id || makeId("wl"));
    const cleanKind = ["agy_task", "research", "cad_build", "cluster_action"].includes(kind)
      ? kind
      : "agy_task";
    const cleanStatus = ["pending_approval", "approved", "running", "completed", "failed", "dismissed"].includes(status)
      ? status
      : "pending_approval";

    db.prepare(
      `INSERT INTO workloads (id, notebook_id, page_id, turn_id, title, summary, kind, prompt, payload_json, status, agy_run_id, agy_session_id, result_summary, result_blocks_json, error, created_at, updated_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', '', '[]', '', ?, ?, '')`
    ).run(
      wId,
      String(notebookId || "diary-main"),
      pageId ? String(pageId) : null,
      String(turnId || ""),
      String(title || "Diary Task").slice(0, 120),
      String(summary || "").slice(0, 400),
      cleanKind,
      String(prompt || title || "").slice(0, 4000),
      JSON.stringify(payload || {}),
      cleanStatus,
      now,
      now
    );
    return getWorkload(wId);
  }

  function getWorkload(id) {
    const row = db.prepare("SELECT * FROM workloads WHERE id = ?").get(String(id));
    return hydrateWorkload(row);
  }

  function listWorkloads({ notebookId = null, status = null, limit = 40 } = {}) {
    const lim = Math.max(1, Math.min(100, Number(limit) || 40));
    const clauses = [];
    const args = [];
    if (notebookId) {
      clauses.push("notebook_id = ?");
      args.push(String(notebookId));
    }
    if (status) {
      clauses.push("status = ?");
      args.push(String(status));
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = db
      .prepare(`SELECT * FROM workloads ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...args, lim);
    return rows.map(hydrateWorkload);
  }

  function updateWorkload(id, patch = {}) {
    const cur = getWorkload(id);
    if (!cur) return null;
    const now = new Date().toISOString();
    const status = patch.status !== undefined ? String(patch.status) : cur.status;
    const agyRunId = patch.agyRunId !== undefined ? String(patch.agyRunId || "") : cur.agyRunId;
    const agySessionId = patch.agySessionId !== undefined ? String(patch.agySessionId || "") : cur.agySessionId;
    const resultSummary = patch.resultSummary !== undefined ? String(patch.resultSummary || "") : cur.resultSummary;
    const resultBlocks =
      patch.resultBlocks !== undefined && Array.isArray(patch.resultBlocks) ? patch.resultBlocks : cur.resultBlocks;
    const error = patch.error !== undefined ? String(patch.error || "") : cur.error;
    const resolvedAt = patch.resolvedAt !== undefined ? String(patch.resolvedAt || "") : cur.resolvedAt;

    db.prepare(
      `UPDATE workloads
       SET status = ?, agy_run_id = ?, agy_session_id = ?, result_summary = ?, result_blocks_json = ?, error = ?, updated_at = ?, resolved_at = ?
       WHERE id = ?`
    ).run(
      status,
      agyRunId,
      agySessionId,
      resultSummary,
      JSON.stringify(resultBlocks),
      error,
      now,
      resolvedAt,
      cur.id
    );
    return getWorkload(cur.id);
  }

  function getStats() {
    const nb = db.prepare("SELECT COUNT(*) AS cnt FROM notebooks").get();
    const pg = db.prepare("SELECT COUNT(*) AS cnt FROM pages").get();
    const tr = db.prepare("SELECT COUNT(*) AS cnt FROM turns").get();
    const mem = db.prepare("SELECT COUNT(*) AS cnt FROM memories WHERE archived = 0").get();
    const wl = db.prepare("SELECT COUNT(*) AS cnt FROM workloads WHERE status = 'pending_approval'").get();
    return {
      notebookCount: Number(nb && nb.cnt) || 0,
      pageCount: Number(pg && pg.cnt) || 0,
      turnCount: Number(tr && tr.cnt) || 0,
      memoryCount: Number(mem && mem.cnt) || 0,
      pendingWorkloads: Number(wl && wl.cnt) || 0,
    };
  }

  function close() {
    try {
      db.close();
    } catch {}
  }

  return {
    dbPath: resolvedDbPath,
    getKv,
    setKv,
    getNotebook,
    findNotebookBySurfaceKey,
    listNotebooks,
    createNotebook,
    ensureDefaultNotebook,
    updateNotebook,
    listPages,
    getPage,
    getPreviousPage,
    findPageBySurfaceKey,
    createPage,
    updatePage,
    appendBlockToPage,
    deletePage,
    addTurn,
    getTurn,
    listTurns,
    listTurnsBySurfaceKey,
    countTurns,
    updateTurn,
    deleteTurn,
    searchTurns,
    addMemory,
    listMemories,
    resolveMemoryByText,
    archiveMemory,
    touchMemoriesRecalled,
    countMemories,
    createWorkload,
    getWorkload,
    listWorkloads,
    updateWorkload,
    getStats,
    close,
  };
}

module.exports = {
  createDiaryDb,
};
