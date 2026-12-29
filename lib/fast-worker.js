"use strict";

const { loadShared } = require("./shared-loader");

const agentHarness = loadShared("agent-harness");

function resolveAgyBinary(harness = null) {
  const driver = agentHarness.resolveDriver(harness);
  const res = driver.resolveBinary();
  return res ? res.bin : null;
}

function createFastWorkerPool({
  capturesDir,
  cwd = process.cwd(),
  idleTtlMs = 15 * 60 * 1000,
  enabled = true,
  harness = null,
} = {}) {
  const pool = agentHarness.createHarnessWarmPool({
    harness,
    cwd,
    addDirs: capturesDir ? [capturesDir] : [],
    idleTtlMs,
    enabled,
  });

  async function prewarm({ notebookId = "diary-main", model, conversationId = "" } = {}) {
    if (!model) return { ok: false, warm: false };
    const key = `${notebookId}::${model}`;
    return await pool.prewarm({ key, model, conversationId });
  }

  async function runTurn({
    notebookId = "diary-main",
    model,
    conversationId = "",
    prompt,
    timeoutMs = 25000,
    signal = null,
    onDelta = null,
    onTool = null,
    onConversationId = null,
  }) {
    if (!pool.isAvailable()) {
      throw new Error("Local harness binary unavailable for warm worker");
    }
    const key = `${notebookId}::${model}`;
    try {
      return await pool.runTurn({
        key,
        model,
        conversationId,
        prompt,
        collisionPolicy: "barge_in",
        timeoutMs,
        signal,
        onDelta,
        onTool,
        onConversationId,
      });
    } catch (err) {
      if (err && (err.aborted || err.name === "AbortError")) {
        throw Object.assign(new Error(err.message || "Turn aborted"), { aborted: true });
      }
      if (conversationId) {
        // Stale or invalid conversationId — retry fresh once
        pool.cancelTurn(key);
        return await pool.runTurn({
          key,
          model,
          conversationId: "",
          prompt,
          collisionPolicy: "barge_in",
          timeoutMs,
          signal,
          onDelta,
          onTool,
          onConversationId,
        });
      }
      throw err;
    }
  }

  return {
    isAvailable: () => pool.isAvailable(),
    setHarness: (id) => pool.setHarness(id),
    prewarm,
    runTurn,
    status: () => pool.status(),
    shutdownAll: () => pool.close(),
  };
}

module.exports = {
  resolveAgyBinary,
  createFastWorkerPool,
};
