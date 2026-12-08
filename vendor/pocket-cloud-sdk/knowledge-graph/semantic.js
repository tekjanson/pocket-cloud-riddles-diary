"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

function buildSemanticNodeText(node) {
  if (!node) return "";
  const attrs = node.attrs || {};
  return [
    node.type ? `type:${node.type}` : "",
    node.namespace ? `namespace:${node.namespace}` : "",
    node.label || node.id,
    ...(node.aliases || []).slice(0, 6),
    ...(node.tags || []).slice(0, 8),
    node.notes || "",
    attrs.roomName ? `room:${attrs.roomName}` : "",
    attrs.description || "",
    attrs.summary || "",
    attrs.content ? String(attrs.content).slice(0, 400) : "",
  ]
    .filter(Boolean)
    .map((x) => String(x).trim())
    .join(" | ")
    .slice(0, 1200);
}

function hashText(text) {
  return crypto.createHash("sha256").update(String(text || ""), "utf8").digest("hex").slice(0, 16);
}

/**
 * Create a JSON sidecar vector store (<graphPath>.vectors.json) keeping embeddings out of knowledge-graph.json.
 */
function createVectorStore(filePath) {
  let loaded = false;
  let state = { version: 1, model: "nomic-embed-text", updatedAt: null, vectors: {} };

  function load() {
    loaded = true;
    try {
      if (filePath && fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
        if (parsed && typeof parsed === "object" && parsed.vectors && typeof parsed.vectors === "object") {
          state = {
            version: parsed.version || 1,
            model: parsed.model || "nomic-embed-text",
            updatedAt: parsed.updatedAt || null,
            vectors: parsed.vectors,
          };
          return state;
        }
      }
    } catch {}
    state = { version: 1, model: "nomic-embed-text", updatedAt: null, vectors: {} };
    return state;
  }

  function ensureLoaded() {
    if (!loaded) load();
    return state;
  }

  function save() {
    ensureLoaded();
    if (!filePath) return state;
    state.updatedAt = new Date().toISOString();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state) + "\n", "utf8");
    fs.renameSync(tmp, filePath);
    return state;
  }

  function getVector(nodeId) {
    ensureLoaded();
    const rec = state.vectors[nodeId];
    return rec && Array.isArray(rec.vector) ? rec.vector : null;
  }

  function getRecord(nodeId) {
    ensureLoaded();
    return state.vectors[nodeId] || null;
  }

  function setRecord(nodeId, { hash, model, vector }) {
    ensureLoaded();
    state.vectors[nodeId] = {
      hash,
      model,
      updatedAt: new Date().toISOString(),
      vector,
    };
  }

  function stats() {
    ensureLoaded();
    return {
      filePath,
      model: state.model,
      updatedAt: state.updatedAt,
      count: Object.keys(state.vectors).length,
    };
  }

  return {
    filePath,
    load,
    save,
    getVector,
    getRecord,
    setRecord,
    stats,
  };
}

/**
 * Incrementally embed Knowledge Graph nodes using a local GPU embedding client.
 */
async function embedGraphNodes(
  store,
  localAi,
  { vectorStore = null, model = "nomic-embed-text", limit = 1500, force = false, concurrency = 4 } = {}
) {
  store.ensureLoaded();
  if (!localAi || typeof localAi.embed !== "function") {
    return { ok: false, error: "Local AI client unavailable", embedded: 0, skipped: 0, failed: 0, totalVectors: 0 };
  }
  const vsPath =
    vectorStore ||
    createVectorStore(store.filePath ? store.filePath.replace(/\.json$/i, "") + ".vectors.json" : null);

  const nodes = Object.values(store.state.nodes || {}).slice(0, Math.max(1, Number(limit) || 1500));
  const pending = [];
  let skipped = 0;

  for (const n of nodes) {
    const text = buildSemanticNodeText(n);
    const hash = hashText(text);
    const existing = vsPath.getRecord(n.id);
    if (!force && existing && existing.hash === hash && existing.model === model && Array.isArray(existing.vector)) {
      skipped += 1;
      continue;
    }
    pending.push({ id: n.id, text, hash });
  }

  const t0 = Date.now();
  let embedded = 0;
  let failed = 0;
  let cursor = 0;
  const workerCount = Math.min(Math.max(1, Number(concurrency) || 4), Math.max(1, pending.length));

  async function worker() {
    while (cursor < pending.length) {
      const idx = cursor++;
      const item = pending[idx];
      const res = await localAi.embed(item.text, { model });
      if (res && res.ok && Array.isArray(res.vector)) {
        vsPath.setRecord(item.id, { hash: item.hash, model: res.model || model, vector: res.vector });
        embedded += 1;
      } else {
        failed += 1;
      }
    }
  }

  if (pending.length > 0) {
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    if (embedded > 0) vsPath.save();
  }

  return {
    ok: failed === 0 || embedded > 0 || skipped > 0,
    model,
    nodeCount: nodes.length,
    embedded,
    skipped,
    failed,
    totalVectors: vsPath.stats().count,
    elapsedMs: Date.now() - t0,
  };
}

/**
 * Compile privacy-scoped hybrid context combining FTS5, lexical matching, and sidecar vector cosine similarity.
 */
async function semanticContextSearch(
  store,
  query,
  {
    localAi = null,
    vectorStore = null,
    privacyMax = "lan",
    namespaces = null,
    tokenBudget = 1200,
    surface = "general",
    asOf = null,
    model = "nomic-embed-text",
  } = {}
) {
  store.ensureLoaded();
  const vs =
    vectorStore ||
    (store.filePath ? createVectorStore(store.filePath.replace(/\.json$/i, "") + ".vectors.json") : null);

  let queryVector = null;
  let embeddingUsed = false;
  if (query && localAi && typeof localAi.embed === "function" && vs && vs.stats().count > 0) {
    const emb = await localAi.embed(query, { model, timeoutMs: 2500 });
    if (emb && emb.ok && Array.isArray(emb.vector)) {
      queryVector = emb.vector;
      embeddingUsed = true;
    }
  }

  const result = store.compileContext({
    query,
    surface,
    namespaces,
    privacyMax,
    tokenBudget,
    asOf,
    queryVector,
    vectorLookup: vs ? (id) => vs.getVector(id) : null,
  });

  return {
    ...result,
    embeddingUsed,
    vectorCount: vs ? vs.stats().count : 0,
  };
}

/**
 * Ask a local GPU LLM for structured resolution advice on open Knowledge Graph contradictions.
 */
async function adviseContradictions(store, localAi, { limit = 5, model = "qwen2.5:3b" } = {}) {
  store.ensureLoaded();
  const inf = store.state.inferences || {};
  const contradictions = Array.isArray(inf.contradictions) ? inf.contradictions.slice(0, limit) : [];
  if (contradictions.length === 0) {
    return { ok: true, recommendations: [], count: 0 };
  }
  if (!localAi || typeof localAi.extractJson !== "function") {
    return { ok: false, error: "Local AI client unavailable", recommendations: [], count: contradictions.length };
  }
  const res = await localAi.extractJson({
    model,
    system:
      "You are auditing a smart-home & compute cluster knowledge graph. Given contradictions, return JSON: {\"recommendations\":[{\"id\":\"...\",\"likelyTruth\":\"...\",\"confidence\":0.0,\"action\":\"...\"}]}",
    prompt: JSON.stringify(contradictions),
    timeoutMs: 8000,
  });
  if (!res.ok || !res.data) {
    return { ok: false, error: res.error || "Advice failed", recommendations: [], count: contradictions.length };
  }
  const recs = Array.isArray(res.data.recommendations) ? res.data.recommendations : [];
  return {
    ok: true,
    count: contradictions.length,
    recommendations: recs,
    latencyMs: res.latencyMs,
    tokPerSec: res.tokPerSec,
  };
}

module.exports = {
  buildSemanticNodeText,
  createVectorStore,
  embedGraphNodes,
  semanticContextSearch,
  adviseContradictions,
};
