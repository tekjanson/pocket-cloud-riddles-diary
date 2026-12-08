"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { schemaRegistry, slugify } = require("./schema");

let sqliteMod = null;
try {
  // Concatenate prefix so Node v16 static checks do not fail on node:sqlite
  sqliteMod = require("node:" + "sqlite");
} catch {
  sqliteMod = null;
}

function createCollectorRegistry() {
  const collectors = new Map();

  function registerCollector(id, handler, meta = {}) {
    const cleanId = String(id || "").trim();
    if (!cleanId) throw new Error("registerCollector requires a non-empty id");
    if (typeof handler !== "function") throw new Error("registerCollector requires a handler function");
    collectors.set(cleanId, {
      id: cleanId,
      namespace: String(meta.namespace || "custom").trim(),
      description: String(meta.description || "").trim(),
      builtin: Boolean(meta.builtin),
      handler,
    });
    return { id: cleanId, namespace: String(meta.namespace || "custom").trim() };
  }

  function unregisterCollector(id) {
    return collectors.delete(String(id || "").trim());
  }

  function listCollectors() {
    return Array.from(collectors.values()).map(({ id, namespace, description, builtin }) => ({
      id,
      namespace,
      description,
      builtin,
    }));
  }

  async function runCollectors(store, ctx = {}) {
    const results = {};
    for (const entry of collectors.values()) {
      if (Array.isArray(ctx.only) && ctx.only.length && !ctx.only.includes(entry.id)) continue;
      if (Array.isArray(ctx.skip) && ctx.skip.includes(entry.id)) continue;
      try {
        const res = await entry.handler(store, ctx);
        results[entry.id] = res && typeof res === "object" ? res : { ok: true };
      } catch (err) {
        results[entry.id] = { ok: false, error: err && err.message ? err.message : String(err) };
      }
    }
    return results;
  }

  return {
    registerCollector,
    unregisterCollector,
    listCollectors,
    runCollectors,
  };
}

const collectorRegistry = createCollectorRegistry();

collectorRegistry.registerCollector(
  "riddles-diary",
  (store, ctx = {}) => {
    const dbPath =
      ctx.riddlesDiaryDbPath ||
      path.join(os.homedir(), ".cluster", "data", "riddles-diary", "diary.db");
    if (!sqliteMod || typeof sqliteMod.DatabaseSync !== "function" || !fs.existsSync(dbPath)) {
      return { ok: false, skipped: true, reason: "diary.db unavailable" };
    }

    schemaRegistry.registerNodeType("notebook", {
      namespace: "memory",
      privacyScope: "private",
      uri: "schema:CreativeWork",
      description: "Riddle's Diary e-ink notebook",
    });

    let db;
    try {
      db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
    } catch {
      db = new sqliteMod.DatabaseSync(dbPath);
    }

    let notebookCount = 0;
    let memoryCount = 0;
    const appExists = Boolean(store.getNode("app:riddles-diary"));

    try {
      const notebooks = db
        .prepare("SELECT id, title, kind, surface_key, rolling_summary, updated_at, created_at FROM notebooks ORDER BY updated_at DESC LIMIT 30")
        .all();
      for (const nb of notebooks) {
        const nbNodeId = `notebook:${slugify(nb.id) || nb.id}`;
        store.upsertNode({
          id: nbNodeId,
          type: "notebook",
          label: nb.title || nb.id,
          aliases: [nb.id],
          tags: ["riddles-diary", nb.kind || "diary"].filter(Boolean),
          namespace: "memory",
          privacyScope: "private",
          source: "riddles-diary",
          observedAt: nb.updated_at || nb.created_at || null,
          attrs: {
            notebookId: nb.id,
            kind: nb.kind || "diary",
            surfaceKey: nb.surface_key || null,
            summary: nb.rolling_summary ? String(nb.rolling_summary).slice(0, 400) : null,
          },
        });
        notebookCount += 1;
        if (appExists) {
          store.upsertEdge({
            from: nbNodeId,
            to: "app:riddles-diary",
            type: "STORED_IN",
            namespace: "memory",
            privacyScope: "private",
            source: "riddles-diary",
          });
        }
      }

      const memories = db
        .prepare("SELECT id, scope, notebook_id, kind, content, importance, updated_at, created_at FROM memories WHERE archived = 0 ORDER BY updated_at DESC LIMIT 100")
        .all();
      for (const m of memories) {
        const memNodeId = `memory:diary_${slugify(m.id) || m.id}`;
        const rawContent = String(m.content || "").trim();
        const label = rawContent ? rawContent.slice(0, 64) : m.id;
        store.upsertNode({
          id: memNodeId,
          type: "memory",
          label,
          aliases: [m.id],
          tags: ["riddles-diary", m.kind || "note", m.scope || "notebook"].filter(Boolean),
          namespace: "memory",
          privacyScope: "private",
          source: "riddles-diary",
          confidence: m.importance ? Math.min(1, 0.6 + Number(m.importance) * 0.1) : 0.75,
          observedAt: m.updated_at || m.created_at || null,
          attrs: {
            category: `Diary (${m.kind || "memory"})`,
            content: rawContent.slice(0, 600),
            importance: m.importance || 1,
            notebookId: m.notebook_id || null,
            source: "riddles-diary",
          },
        });
        memoryCount += 1;
        if (m.notebook_id) {
          const nbNodeId = `notebook:${slugify(m.notebook_id) || m.notebook_id}`;
          if (store.getNode(nbNodeId)) {
            store.upsertEdge({
              from: memNodeId,
              to: nbNodeId,
              type: "STORED_IN",
              namespace: "memory",
              privacyScope: "private",
              source: "riddles-diary",
            });
          }
        } else if (appExists) {
          store.upsertEdge({
            from: memNodeId,
            to: "app:riddles-diary",
            type: "STORED_IN",
            namespace: "memory",
            privacyScope: "private",
            source: "riddles-diary",
          });
        }
      }
    } finally {
      try { db.close(); } catch {}
    }

    return { ok: true, notebookCount, memoryCount };
  },
  {
    namespace: "memory",
    description: "Ingests Riddle's Diary SQLite notebooks and non-archived memories",
    builtin: true,
  }
);

collectorRegistry.registerCollector(
  "even-caster-palace",
  (store, ctx = {}) => {
    const palacePath =
      ctx.evenCasterPalacePath ||
      path.join(os.homedir(), ".cluster", "even-caster", "palace.json");
    if (!fs.existsSync(palacePath)) {
      return { ok: false, skipped: true, reason: "palace.json unavailable" };
    }
    const parsed = JSON.parse(fs.readFileSync(palacePath, "utf8"));
    const items = Array.isArray(parsed && parsed.memories) ? parsed.memories.slice(0, 100) : [];
    const appExists = Boolean(store.getNode("app:even-caster"));
    let memoryCount = 0;

    for (const m of items) {
      if (!m || !m.id) continue;
      const memNodeId = `memory:palace_${slugify(m.id) || m.id}`;
      store.upsertNode({
        id: memNodeId,
        type: "memory",
        label: String(m.title || m.id).slice(0, 80),
        aliases: [m.id],
        tags: ["even-caster", "mental-palace", m.category || "memory"].filter(Boolean),
        namespace: "memory",
        privacyScope: "private",
        source: m.source || "even-caster-palace",
        observedAt: m.updated || parsed.updatedAt || null,
        attrs: {
          category: m.category || "Mental Palace",
          content: m.content ? String(m.content).slice(0, 600) : "",
          status: m.status || "Active",
          source: m.source || "even-caster-palace",
        },
      });
      memoryCount += 1;
      if (appExists) {
        store.upsertEdge({
          from: memNodeId,
          to: "app:even-caster",
          type: "STORED_IN",
          namespace: "memory",
          privacyScope: "private",
          source: "even-caster-palace",
        });
      }
    }

    return { ok: true, memoryCount };
  },
  {
    namespace: "memory",
    description: "Ingests Even Caster Mental Palace distilled memories",
    builtin: true,
  }
);

module.exports = {
  createCollectorRegistry,
  collectorRegistry,
};
