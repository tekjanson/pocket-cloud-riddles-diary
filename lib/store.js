"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createDiaryDb } = require("./db");

const DEFAULT_CONFIG = Object.freeze({
  autoTriggerEnabled: true,
  idleDelayMs: 850,
  revealWordDelayMs: 110,
  minStrokes: 2,
  gateConfidenceThreshold: 0.65,
  fastModel: "gemini-helium-low",
  heavyModel: "gemini-pro-orchestrator-neon",
  gateModel: "gemini-helium-low",
  respondModel: "gemini-helium-low",
  defaultPersona: "diary",
  paperTheme: "parchment",
  replyStyle: "cursive",
});

function resolveDefaultDataDir() {
  const envDir = String(process.env.POCKET_CLOUD_DATA_DIR || "").trim();
  if (envDir) return path.join(envDir, "riddles-diary");
  return path.join(os.homedir(), ".cluster", "data", "riddles-diary");
}

function decodeBase64Image(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  const cleaned = s.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "");
  return Buffer.from(cleaned, "base64");
}

function turnToSnapshot(turn) {
  if (!turn) return null;
  return {
    id: turn.id,
    createdAt: turn.createdAt,
    notebookId: turn.notebookId,
    pageId: turn.pageId,
    mode: (turn.surfaceContext && turn.surfaceContext.kind) || turn.modality || "diary",
    persona: "diary",
    surfaceContext: turn.surfaceContext || {},
    strokeMeta: turn.strokeMeta || {},
    voiceTranscript: turn.voiceTranscript || "",
    imageFile: turn.capturePng || "",
    gateResult: null,
    response: {
      transcription: turn.transcription || "",
      replyText: turn.replyText || "",
      summary: turn.replyText || "",
      printBlocks: turn.printBlocks || [],
      suggestedActions: turn.suggestedActions || [],
      model: turn.model || "",
      latencyMs: turn.latencyMs || 0,
      ttftMs: turn.ttftMs || 0,
    },
    actionResults: [],
  };
}

function createStore(opts = {}) {
  const dataDir = opts.dataDir || resolveDefaultDataDir();
  const capturesDir = path.join(dataDir, "captures");
  const legacyConfigPath = path.join(dataDir, "config.json");
  const legacySnapshotsPath = path.join(dataDir, "snapshots.json");
  const legacySessionsPath = path.join(dataDir, "sessions.json");

  fs.mkdirSync(capturesDir, { recursive: true });
  const db = createDiaryDb({ dataDir, dbPath: opts.dbPath || null });

  function readJson(filePath, fallback) {
    try {
      if (!fs.existsSync(filePath)) return fallback;
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
      return fallback;
    }
  }

  function normalizeLoadedConfig(raw = {}) {
    const merged = { ...DEFAULT_CONFIG, ...(raw || {}) };
    if (merged.idleDelayMs === 1200 && !raw._v2IdleCustomized) {
      merged.idleDelayMs = DEFAULT_CONFIG.idleDelayMs;
    }
    if (
      !merged.fastModel ||
      merged.fastModel === "pocket-cloud-fast" ||
      merged.fastModel === "gemini-4-neon-low" ||
      merged.fastModel === "gemini-4-hydrogen-low"
    ) {
      merged.fastModel = DEFAULT_CONFIG.fastModel;
    }
    if (!merged.heavyModel) {
      merged.heavyModel = DEFAULT_CONFIG.heavyModel;
    }
    if (
      !merged.gateModel ||
      merged.gateModel === "pocket-cloud-fast" ||
      merged.gateModel === "gemini-4-hydrogen-low"
    ) {
      merged.gateModel = merged.fastModel;
    }
    if (
      !merged.respondModel ||
      merged.respondModel === "gemini-pro-orchestrator-neon" ||
      merged.respondModel === "gemini-4-hydrogen-low"
    ) {
      merged.respondModel = merged.fastModel;
    }
    if (!["parchment", "aged_gold", "ivory"].includes(merged.paperTheme)) {
      merged.paperTheme = DEFAULT_CONFIG.paperTheme;
    }
    return merged;
  }

  // Ensure default notebook exists
  const defaultNb = db.ensureDefaultNotebook();

  // One-time legacy migration from config.json / snapshots.json / sessions.json into SQLite
  let storedConfig = db.getKv("pipeline_config", null);
  if (!storedConfig) {
    const legacyCfg = readJson(legacyConfigPath, {});
    storedConfig = normalizeLoadedConfig(legacyCfg);
    db.setKv("pipeline_config", storedConfig);
  } else {
    const normalized = normalizeLoadedConfig(storedConfig);
    if (
      normalized.fastModel !== storedConfig.fastModel ||
      normalized.gateModel !== storedConfig.gateModel ||
      normalized.respondModel !== storedConfig.respondModel
    ) {
      db.setKv("pipeline_config", normalized);
    }
    storedConfig = normalized;
  }

  let legacySessions = db.getKv("legacy_sessions", null);
  if (!legacySessions) {
    legacySessions = readJson(legacySessionsPath, {});
    if (legacySessions && typeof legacySessions === "object" && !Array.isArray(legacySessions)) {
      db.setKv("legacy_sessions", legacySessions);
    } else {
      legacySessions = {};
    }
  }

  if (db.countTurns() === 0 && fs.existsSync(legacySnapshotsPath)) {
    const legacySnaps = readJson(legacySnapshotsPath, []);
    if (Array.isArray(legacySnaps) && legacySnaps.length > 0) {
      const pages = db.listPages(defaultNb.id);
      const firstPageId = pages[0] ? pages[0].id : null;
      const ordered = [...legacySnaps].reverse();
      for (const s of ordered) {
        if (!s || typeof s !== "object") continue;
        const resp = s.response || {};
        db.addTurn({
          id: s.id,
          notebookId: defaultNb.id,
          pageId: firstPageId,
          role: "exchange",
          modality: s.voiceTranscript ? "voice" : "ink",
          transcription: resp.transcription || "",
          voiceTranscript: s.voiceTranscript || "",
          replyText: resp.replyText || resp.summary || "",
          printBlocks: Array.isArray(resp.printBlocks) ? resp.printBlocks : [],
          suggestedActions: Array.isArray(resp.suggestedActions) ? resp.suggestedActions : [],
          surfaceContext: s.surfaceContext || {},
          strokeMeta: s.strokeMeta || {},
          capturePng: s.imageFile || "",
          model: resp.model || "",
          createdAt: s.createdAt || new Date().toISOString(),
        });
      }
    }
  }

  let config = { ...storedConfig };

  function getConfig() {
    return { ...config };
  }

  function updateConfig(patch = {}) {
    const next = { ...config };
    if (typeof patch.autoTriggerEnabled === "boolean") {
      next.autoTriggerEnabled = patch.autoTriggerEnabled;
    }
    if (patch.idleDelayMs !== undefined) {
      const n = Number(patch.idleDelayMs);
      if (Number.isFinite(n) && n >= 400 && n <= 30000) {
        next.idleDelayMs = Math.round(n);
        next._v2IdleCustomized = true;
      }
    }
    if (patch.revealWordDelayMs !== undefined) {
      const n = Number(patch.revealWordDelayMs);
      if (Number.isFinite(n) && n >= 50 && n <= 800) next.revealWordDelayMs = Math.round(n);
    }
    if (patch.minStrokes !== undefined) {
      const n = Number(patch.minStrokes);
      if (Number.isFinite(n) && n >= 1 && n <= 50) next.minStrokes = Math.round(n);
    }
    if (patch.gateConfidenceThreshold !== undefined) {
      const n = Number(patch.gateConfidenceThreshold);
      if (Number.isFinite(n) && n >= 0.1 && n <= 1) next.gateConfidenceThreshold = Math.round(n * 100) / 100;
    }
    if (typeof patch.fastModel === "string" && patch.fastModel.trim()) {
      next.fastModel = patch.fastModel.trim().slice(0, 120);
      next.gateModel = next.fastModel;
      next.respondModel = next.fastModel;
    }
    if (typeof patch.heavyModel === "string" && patch.heavyModel.trim()) {
      next.heavyModel = patch.heavyModel.trim().slice(0, 120);
    }
    if (typeof patch.gateModel === "string" && patch.gateModel.trim()) {
      next.gateModel = patch.gateModel.trim().slice(0, 120);
    }
    if (typeof patch.respondModel === "string" && patch.respondModel.trim()) {
      next.respondModel = patch.respondModel.trim().slice(0, 120);
    }
    if (typeof patch.defaultPersona === "string" && patch.defaultPersona.trim()) {
      next.defaultPersona = patch.defaultPersona.trim().slice(0, 40);
    }
    if (typeof patch.paperTheme === "string" && ["parchment", "aged_gold", "ivory"].includes(patch.paperTheme.trim())) {
      next.paperTheme = patch.paperTheme.trim();
    }
    if (typeof patch.replyStyle === "string" && patch.replyStyle.trim()) {
      next.replyStyle = patch.replyStyle.trim().slice(0, 40);
    }
    config = next;
    db.setKv("pipeline_config", config);
    return getConfig();
  }

  function saveCapturePng(id, bufferOrBase64, suffix = "capture") {
    const buf = Buffer.isBuffer(bufferOrBase64) ? bufferOrBase64 : decodeBase64Image(bufferOrBase64);
    if (!buf || !buf.length) {
      throw Object.assign(new Error("Missing or empty PNG image"), { statusCode: 400 });
    }
    const safeId = String(id || crypto.randomBytes(6).toString("hex")).replace(/[^a-zA-Z0-9._-]/g, "");
    const safeSuffix = String(suffix || "capture").replace(/[^a-zA-Z0-9._-]/g, "");
    const filename = `${safeId}-${safeSuffix}.png`;
    const filePath = path.join(capturesDir, filename);
    fs.writeFileSync(filePath, buf);
    return { filename, filePath, bytes: buf.length };
  }

  function addSnapshot(rec) {
    const resp = rec.response || {};
    const nbId = rec.notebookId && db.getNotebook(rec.notebookId) ? rec.notebookId : "diary-main";
    const turn = db.addTurn({
      id: rec.id,
      notebookId: nbId,
      pageId: rec.pageId || null,
      role: "exchange",
      modality: rec.voiceTranscript ? "voice" : "ink",
      transcription: resp.transcription || "",
      voiceTranscript: rec.voiceTranscript || "",
      replyText: resp.replyText || resp.summary || "",
      printBlocks: Array.isArray(resp.printBlocks) ? resp.printBlocks : [],
      suggestedActions: Array.isArray(resp.suggestedActions) ? resp.suggestedActions : [],
      surfaceContext: rec.surfaceContext || {},
      strokeMeta: rec.strokeMeta || {},
      capturePng: rec.imageFile || "",
      model: resp.model || "",
      latencyMs: resp.latencyMs || 0,
      ttftMs: resp.ttftMs || 0,
      createdAt: rec.createdAt || new Date().toISOString(),
    });
    return turnToSnapshot(turn);
  }

  function listSnapshots(limit = 40) {
    return db.listTurns({ limit }).map(turnToSnapshot);
  }

  function getSnapshot(id) {
    return turnToSnapshot(db.getTurn(id));
  }

  function updateSnapshot(id, updater) {
    const cur = getSnapshot(id);
    if (!cur) return null;
    const updated = typeof updater === "function" ? updater(cur) : { ...cur, ...updater };
    const resp = updated.response || {};
    const turn = db.updateTurn(id, {
      transcription: resp.transcription !== undefined ? resp.transcription : cur.response.transcription,
      replyText: resp.replyText !== undefined ? resp.replyText : cur.response.replyText,
      printBlocks: resp.printBlocks !== undefined ? resp.printBlocks : cur.response.printBlocks,
      suggestedActions:
        resp.suggestedActions !== undefined ? resp.suggestedActions : cur.response.suggestedActions,
    });
    return turnToSnapshot(turn);
  }

  function deleteSnapshot(id) {
    const removed = db.deleteTurn(id);
    if (!removed) return false;
    if (removed.capturePng) {
      const p = path.join(capturesDir, path.basename(removed.capturePng));
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {}
    }
    return true;
  }

  function getSnapshotImagePath(id) {
    const turn = db.getTurn(id);
    if (!turn || !turn.capturePng) return null;
    const filePath = path.join(capturesDir, path.basename(turn.capturePng));
    return fs.existsSync(filePath) ? filePath : null;
  }

  function getSessionId(key) {
    const k = String(key || "").trim();
    if (!k) return null;
    const nb = db.getNotebook(k);
    if (nb && nb.fastConversationId) return nb.fastConversationId;
    return typeof legacySessions[k] === "string" ? legacySessions[k] : null;
  }

  function setSessionId(key, sid) {
    const k = String(key || "").trim();
    if (!k || !sid) return;
    if (db.getNotebook(k)) {
      db.updateNotebook(k, { fastConversationId: String(sid) });
      return;
    }
    legacySessions[k] = String(sid);
    db.setKv("legacy_sessions", legacySessions);
  }

  return {
    dataDir,
    capturesDir,
    db,
    getConfig,
    updateConfig,
    saveCapturePng,
    addSnapshot,
    listSnapshots,
    getSnapshot,
    updateSnapshot,
    deleteSnapshot,
    getSnapshotImagePath,
    getSessionId,
    setSessionId,
    // Notebook, Page, Turn, Memory & Workload methods
    getNotebook: db.getNotebook,
    findNotebookBySurfaceKey: db.findNotebookBySurfaceKey,
    listNotebooks: db.listNotebooks,
    createNotebook: db.createNotebook,
    ensureDefaultNotebook: db.ensureDefaultNotebook,
    updateNotebook: db.updateNotebook,
    listPages: db.listPages,
    getPage: db.getPage,
    getPreviousPage: db.getPreviousPage,
    findPageBySurfaceKey: db.findPageBySurfaceKey,
    createPage: db.createPage,
    updatePage: db.updatePage,
    appendBlockToPage: db.appendBlockToPage,
    deletePage: db.deletePage,
    addTurn: db.addTurn,
    getTurn: db.getTurn,
    listTurns: db.listTurns,
    listTurnsBySurfaceKey: db.listTurnsBySurfaceKey,
    countTurns: db.countTurns,
    updateTurn: db.updateTurn,
    searchTurns: db.searchTurns,
    addMemory: db.addMemory,
    listMemories: db.listMemories,
    resolveMemoryByText: db.resolveMemoryByText,
    archiveMemory: db.archiveMemory,
    createWorkload: db.createWorkload,
    getWorkload: db.getWorkload,
    listWorkloads: db.listWorkloads,
    updateWorkload: db.updateWorkload,
    getStats: db.getStats,
    close: db.close,
  };
}

module.exports = {
  DEFAULT_CONFIG,
  decodeBase64Image,
  createStore,
};
