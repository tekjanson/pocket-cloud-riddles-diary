"use strict";

const { loadShared } = require("./shared-loader");
const { extractJsonObject, stripDiaryWakePrefix, formatVoiceFastReply } = require("./agy-pipeline");
const { materializePrintBlocks } = require("./paper-printer");
const { buildMemoryContext, applyMemoryOps } = require("./memory");

const appKit = loadShared("app-kit");

function createWorkloadRunner({
  store,
  clusterAgentUrl = process.env.CLUSTER_AGENT_URL || "http://127.0.0.1:8080",
  agyHost = process.env.AGY_HOST || "",
  workspace = process.env.POCKET_CLOUD_AGY_WORKSPACE || "android-server-cluster-setup",
  cadStudioUrl = process.env.CAD_STUDIO_URL || "http://127.0.0.1:3500/cad-studio",
  fetchFn = null,
  broadcastSse = () => {},
} = {}) {
  const cleanAgentUrl = String(clusterAgentUrl || "http://127.0.0.1:8080").replace(/\/+$/, "");
  const doFetch = fetchFn || global.fetch;
  const inflight = new Map();

  function makeHeaders(extra = {}) {
    const tok = appKit.resolveClusterToken();
    const headers = { ...extra };
    if (tok) headers["X-Cluster-Token"] = tok;
    return headers;
  }

  function withHostQuery(p) {
    if (!agyHost) return p;
    const sep = p.includes("?") ? "&" : "?";
    return `${p}${sep}host=${encodeURIComponent(agyHost)}`;
  }

  function proposeWorkload({ notebookId, pageId = "", turnId = "", proposal }) {
    if (!proposal || typeof proposal !== "object") return null;
    const wl = store.createWorkload({
      notebookId: notebookId || "diary-main",
      pageId,
      turnId,
      title: proposal.title || "Diary Workload",
      summary: proposal.summary || "",
      kind: proposal.kind || "agy_task",
      prompt: proposal.prompt || proposal.title || "",
      payload: proposal.payload || {},
      status: "pending_approval",
    });
    broadcastSse("workload_proposed", { workload: wl });
    return wl;
  }

  async function executeWorkloadAsync(wl) {
    const cfg = store.getConfig();
    const heavyModel = cfg.heavyModel || "gemini-pro-orchestrator-neon";

    try {
      if (wl.kind === "cluster_idea") {
        if (typeof doFetch !== "function") throw new Error("fetch unavailable");
        const res = await doFetch(`${cleanAgentUrl}/api/ideas`, {
          method: "POST",
          headers: makeHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({
            title: wl.title,
            body: wl.prompt || wl.summary,
            source: "riddles-diary",
          }),
          signal: AbortSignal.timeout(10000),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `Ideas HTTP ${res.status}`);
        return completeWorkload(wl, {
          resultSummary: `Saved "${wl.title}" to Cluster Ideas.`,
          resultBlocks: [],
          model: "cluster-ideas",
        });
      }

      if (typeof doFetch !== "function") {
        throw new Error("fetch unavailable");
      }

      if (wl.kind === "cluster_action" || wl.kind === "agy_task") {
        const candidates = [];
        for (const raw of [wl.title, wl.prompt]) {
          const clean = stripDiaryWakePrefix(raw);
          if (clean && clean.length <= 160 && !candidates.includes(clean)) {
            candidates.push(clean);
          }
        }
        for (const candidate of candidates) {
          try {
            const vRes = await doFetch(`${cleanAgentUrl}/api/agy/voice-command`, {
              method: "POST",
              headers: makeHeaders({ "Content-Type": "application/json" }),
              body: JSON.stringify({ text: candidate }),
              signal: AbortSignal.timeout(4500),
            });
            if (vRes && vRes.ok) {
              const vData = await vRes.json().catch(() => ({}));
              if (vData && vData.matched === true && vData.ok === true) {
                return completeWorkload(wl, {
                  resultSummary: formatVoiceFastReply(vData),
                  resultBlocks: [],
                  model: "voice-fast-path",
                });
              }
            }
          } catch {}
        }
      }

      const memCtx = buildMemoryContext({
        store,
        notebookId: wl.notebookId,
        pageId: wl.pageId,
      });

      const prompt = [
        `You are executing an approved background workload from Riddle's Diary (${wl.kind}).`,
        `Task Title: ${wl.title}`,
        `Task Brief:\n${wl.prompt}`,
        memCtx.promptBlock ? `Context from the user's diary:\n${memCtx.promptBlock}` : "",
        "",
        "Complete the task thoroughly. At the end, reply with ONLY raw JSON (no markdown fences) matching:",
        '{"summary":"2-3 crisp conversational sentences summarizing what was done and the key result for the diary page","printBlocks":[],"memoryOps":[]}',
      ]
        .filter(Boolean)
        .join("\n\n");

      const chatRes = await doFetch(`${cleanAgentUrl}${withHostQuery("/api/agy/chat")}`, {
        method: "POST",
        headers: makeHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          prompt,
          ephemeral: false,
          workspace,
          model: heavyModel,
          mode: "auto",
          source: "riddles-diary-workload",
          via: "riddles-diary",
        }),
        signal: AbortSignal.timeout(20000),
      });
      const started = await chatRes.json().catch(() => ({}));
      if (!chatRes.ok || !started.runId) {
        throw new Error(started.error || `AGY chat HTTP ${chatRes.status}`);
      }

      store.updateWorkload(wl.id, {
        agyRunId: started.runId,
        agySessionId: started.sessionId || "",
      });

      const streamRes = await doFetch(
        `${cleanAgentUrl}${withHostQuery(`/api/agy/stream/${encodeURIComponent(started.runId)}`)}`,
        {
          headers: makeHeaders({ Accept: "text/event-stream" }),
          signal: AbortSignal.timeout(240000),
        }
      );
      if (!streamRes.ok || !streamRes.body) {
        throw new Error(`AGY stream HTTP ${streamRes.status}`);
      }

      const reader = streamRes.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let text = "";
      let finalEv = null;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let sep;
        while ((sep = buf.indexOf("\n\n")) !== -1) {
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          let dataStr = "";
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith("data:")) dataStr += line.slice(5).trim();
          }
          if (!dataStr) continue;
          let ev;
          try {
            ev = JSON.parse(dataStr);
          } catch {
            continue;
          }
          if (ev && ev.type === "delta" && typeof ev.text === "string") {
            text += ev.text;
          } else if (ev && (ev.type === "done" || ev.type === "error" || ev.type === "cancelled")) {
            finalEv = ev;
          }
        }
      }

      if (finalEv && finalEv.type === "error") {
        throw new Error(finalEv.error || "Background workload failed");
      }
      if (!text && finalEv && typeof finalEv.reply === "string") {
        text = finalEv.reply;
      }

      const parsed = extractJsonObject(text);
      const summary =
        (parsed && typeof parsed.summary === "string" && parsed.summary.trim()) ||
        String(text || "").trim().slice(0, 600) ||
        `Finished "${wl.title}".`;
      const rawBlocks = parsed && Array.isArray(parsed.printBlocks) ? parsed.printBlocks : [];
      const resultBlocks = await materializePrintBlocks(rawBlocks, {
        store,
        cadStudioUrl,
        fetchFn: doFetch,
      });
      const memoryOps = parsed && Array.isArray(parsed.memoryOps) ? parsed.memoryOps : [];

      return completeWorkload(wl, {
        resultSummary: summary,
        resultBlocks,
        memoryOps,
        model: heavyModel,
      });
    } catch (err) {
      const failed = store.updateWorkload(wl.id, {
        status: "failed",
        error: err && err.message ? err.message : String(err),
        resolvedAt: new Date().toISOString(),
      });
      broadcastSse("workload_update", { workload: failed });
      return failed;
    } finally {
      inflight.delete(wl.id);
    }
  }

  function completeWorkload(wl, { resultSummary, resultBlocks = [], memoryOps = [], model = "" }) {
    const now = new Date().toISOString();
    const updated = store.updateWorkload(wl.id, {
      status: "completed",
      resultSummary,
      resultBlocks,
      resolvedAt: now,
    });

    const turn = store.addTurn({
      notebookId: wl.notebookId,
      pageId: wl.pageId || null,
      role: "workload",
      modality: "workload",
      transcription: wl.title,
      replyText: resultSummary,
      printBlocks: resultBlocks,
      model,
    });

    if (wl.pageId) {
      store.appendBlockToPage(wl.pageId, {
        type: "workload_result",
        workloadId: wl.id,
        title: wl.title,
        text: resultSummary,
        printBlocks: resultBlocks,
        createdAt: now,
      });
    }

    if (memoryOps.length) {
      applyMemoryOps({
        store,
        notebookId: wl.notebookId,
        turnId: turn ? turn.id : "",
        memoryOps,
      });
    } else {
      store.addMemory({
        scope: "notebook",
        notebookId: wl.notebookId,
        kind: "project",
        content: `Completed "${wl.title}": ${resultSummary.slice(0, 220)}`,
        importance: 2,
        sourceTurnId: turn ? turn.id : "",
      });
    }

    broadcastSse("workload_update", { workload: updated });
    broadcastSse("workload_done", {
      workload: updated,
      turn,
      notebookId: wl.notebookId,
      pageId: wl.pageId || "",
    });
    return updated;
  }

  function approveWorkload(workloadId) {
    const cur = store.getWorkload(workloadId);
    if (!cur) {
      throw Object.assign(new Error("Workload not found"), { statusCode: 404 });
    }
    if (cur.status === "running" || cur.status === "completed") {
      return { workload: cur, promise: inflight.get(cur.id) || Promise.resolve(cur) };
    }
    if (cur.status !== "pending_approval" && cur.status !== "failed") {
      throw Object.assign(new Error(`Workload cannot be approved from status '${cur.status}'`), {
        statusCode: 409,
      });
    }
    const running = store.updateWorkload(cur.id, { status: "running", error: "" });
    broadcastSse("workload_update", { workload: running });

    const promise = executeWorkloadAsync(running);
    inflight.set(cur.id, promise);
    return { workload: running, promise };
  }

  function dismissWorkload(workloadId) {
    const cur = store.getWorkload(workloadId);
    if (!cur) {
      throw Object.assign(new Error("Workload not found"), { statusCode: 404 });
    }
    const updated = store.updateWorkload(cur.id, {
      status: "dismissed",
      resolvedAt: new Date().toISOString(),
    });
    broadcastSse("workload_update", { workload: updated });
    return updated;
  }

  async function waitAll() {
    if (!inflight.size) return;
    await Promise.allSettled([...inflight.values()]);
  }

  return {
    proposeWorkload,
    approveWorkload,
    dismissWorkload,
    waitAll,
  };
}

module.exports = {
  createWorkloadRunner,
};
