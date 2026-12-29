"use strict";

const { loadShared } = require("./shared-loader");
const { extractJsonObject, stripDiaryWakePrefix, formatVoiceFastReply, PERSONA_PROMPTS } = require("./agy-pipeline");
const { materializePrintBlocks } = require("./paper-printer");
const { buildMemoryContext, applyMemoryOps } = require("./memory");

const appKit = loadShared("app-kit");

function createWorkloadRunner({
  store,
  clusterAgentUrl = process.env.CLUSTER_AGENT_URL || "http://127.0.0.1:8080",
  agyHost = process.env.AGY_HOST || "",
  workspace = process.env.POCKET_CLOUD_AGY_WORKSPACE || "android-server-cluster-setup",
  cadStudioUrl = process.env.CAD_STUDIO_URL || "http://127.0.0.1:3500/cad-studio",
  streamTimeoutMs = 900000,
  reconcileIntervalMs = 30000,
  fetchFn = null,
  broadcastSse = () => {},
} = {}) {
  const cleanAgentUrl = String(clusterAgentUrl || "http://127.0.0.1:8080").replace(/\/+$/, "");
  const doFetch = fetchFn || global.fetch;
  const inflight = new Map();
  let closed = false;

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
    const wlNotebook = store.getNotebook(wl.notebookId);
    const wlPersona = (wlNotebook && wlNotebook.persona) || "diary";
    const personaVoice = PERSONA_PROMPTS[wlPersona] || PERSONA_PROMPTS.diary;

    let sessionId = "";
    let runId = "";

    try {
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
                  resultSummary: formatVoiceFastReply(vData, wlPersona),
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
        `Notebook Voice (${wlPersona}): ${personaVoice}`,
        `Task Title: ${wl.title}`,
        `Task Brief:\n${wl.prompt}`,
        memCtx.promptBlock ? `Context from the user's diary:\n${memCtx.promptBlock}` : "",
        "",
        "Complete the task thoroughly. At the end, reply with ONLY raw JSON (no markdown fences) matching:",
        '{"summary":"2-3 crisp conversational sentences matching the Notebook Voice above, summarizing what was done and the key result without markdown or robotic filler","printBlocks":[],"memoryOps":[]}',
      ]
        .filter(Boolean)
        .join("\n\n");

      const chatRes = await doFetch(`${cleanAgentUrl}${withHostQuery("/api/agy/chat")}`, {
        method: "POST",
        headers: makeHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          prompt,
          ephemeral: false,
          suppressPush: true,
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

      runId = started.runId;
      sessionId = started.sessionId || "";
      store.updateWorkload(wl.id, {
        agyRunId: runId,
        agySessionId: sessionId,
      });

      const streamRes = await doFetch(
        `${cleanAgentUrl}${withHostQuery(`/api/agy/stream/${encodeURIComponent(runId)}`)}`,
        {
          headers: makeHeaders({ Accept: "text/event-stream" }),
          signal: AbortSignal.timeout(streamTimeoutMs),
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

      if (!text && sessionId) {
        const st = await fetchAgySessionState(sessionId, runId);
        if (st.state === "done") {
          return await finalizeWorkloadFromText(wl, st.text, heavyModel);
        }
        if (st.state === "running") {
          return await pollUntilSessionComplete(wl, sessionId, st.activeRunId || runId, heavyModel, 300000);
        }
        if (st.state === "failed") {
          throw new Error(st.error || "Background workload failed");
        }
      }

      return await finalizeWorkloadFromText(wl, text, heavyModel);
    } catch (err) {
      if (closed) return null;
      if (sessionId) {
        try {
          const st = await fetchAgySessionState(sessionId, runId);
          if (st.state === "done") {
            return await finalizeWorkloadFromText(wl, st.text, heavyModel);
          }
          if (st.state === "running") {
            return await pollUntilSessionComplete(wl, sessionId, st.activeRunId || runId, heavyModel, 300000);
          }
        } catch (fallbackErr) {
          return markWorkloadFailed(wl, fallbackErr && fallbackErr.message ? fallbackErr.message : String(fallbackErr));
        }
      }
      return markWorkloadFailed(wl, err && err.message ? err.message : String(err));
    } finally {
      inflight.delete(wl.id);
    }
  }

  /**
   * Inspect a persisted AGY session to recover the assistant's workload reply
   * if the SSE stream dropped or the Diary server restarted mid-run.
   */
  async function fetchAgySessionState(sessionId, runId = "") {
    if (!sessionId || typeof doFetch !== "function") return { state: "unknown" };
    try {
      const res = await doFetch(
        `${cleanAgentUrl}${withHostQuery(`/api/agy/sessions/${encodeURIComponent(sessionId)}`)}`,
        {
          headers: makeHeaders(),
          signal: AbortSignal.timeout(8000),
        }
      );
      if (res.status === 404) return { state: "missing" };
      if (!res.ok) return { state: "unknown" };
      const data = await res.json().catch(() => ({}));
      const sess = (data && data.session) || data || {};
      const msgs = Array.isArray(sess.messages) ? sess.messages : [];
      const firstUserIdx = msgs.findIndex((m) => m && m.role === "user");
      const startIdx = firstUserIdx >= 0 ? firstUserIdx + 1 : 0;

      for (let i = startIdx; i < msgs.length; i += 1) {
        const msg = msgs[i];
        if (!msg || msg.role !== "assistant") continue;
        const msgStatus = String(msg.status || "").trim().toLowerCase();
        const msgText = String(msg.text || msg.content || "").trim();
        if (msgStatus === "error" || msgStatus === "cancelled") {
          return { state: "failed", error: String(msg.error || "Background workload failed") };
        }
        if ((msgStatus === "done" || !msgStatus) && msgText) {
          return { state: "done", text: msgText };
        }
        if (msgStatus === "streaming" || (sess.activeRunId && (!runId || sess.activeRunId === runId))) {
          return { state: "running", activeRunId: sess.activeRunId || runId };
        }
      }

      if (sess.activeRunId && (!runId || sess.activeRunId === runId)) {
        return { state: "running", activeRunId: sess.activeRunId || runId };
      }
      return { state: "missing" };
    } catch {
      return { state: "unknown" };
    }
  }

  function markWorkloadFailed(wl, message) {
    if (closed) return null;
    try {
      const cur = store.getWorkload(wl.id);
      if (!cur || cur.status !== "running") return cur || null;
      const failed = store.updateWorkload(cur.id, {
        status: "failed",
        error: message || "Background workload failed",
        resolvedAt: new Date().toISOString(),
      });
      broadcastSse("workload_update", { workload: failed });
      return failed;
    } catch {
      return null;
    }
  }

  async function finalizeWorkloadFromText(wl, text, model) {
    if (closed) return null;
    const latest = store.getWorkload(wl.id);
    if (!latest || latest.status !== "running") return latest || null;

    const parsed = extractJsonObject(text);
    const summary =
      (parsed && typeof parsed.summary === "string" && parsed.summary.trim()) ||
      String(text || "").trim().slice(0, 600) ||
      `Finished "${latest.title}".`;
    const rawBlocks = parsed && Array.isArray(parsed.printBlocks) ? parsed.printBlocks : [];
    const resultBlocks = await materializePrintBlocks(rawBlocks, {
      store,
      cadStudioUrl,
      fetchFn: doFetch,
    });
    const memoryOps = parsed && Array.isArray(parsed.memoryOps) ? parsed.memoryOps : [];

    const recheck = store.getWorkload(latest.id);
    if (!recheck || recheck.status !== "running") return recheck || null;

    return completeWorkload(recheck, {
      resultSummary: summary,
      resultBlocks,
      memoryOps,
      model,
    });
  }

  async function pollUntilSessionComplete(wl, sessionId, runId, model, maxWaitMs = 300000) {
    const deadline = Date.now() + Math.max(5000, maxWaitMs);
    while (!closed && Date.now() < deadline) {
      const cur = store.getWorkload(wl.id);
      if (!cur || cur.status !== "running") return cur || null;
      const waitMs = Math.min(5000, Math.max(200, deadline - Date.now()));
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      if (closed) return null;
      const st = await fetchAgySessionState(sessionId, runId);
      if (st.state === "done") {
        return await finalizeWorkloadFromText(cur, st.text, model);
      }
      if (st.state === "failed") {
        throw new Error(st.error || "Background workload failed");
      }
      if (st.state === "missing") {
        throw new Error("AGY workload session disappeared");
      }
    }
    throw new Error("Background workload timed out waiting for AGY session");
  }

  function completeWorkload(wl, { resultSummary, resultBlocks = [], memoryOps = [], model = "" }) {
    if (closed) return null;
    const now = new Date().toISOString();
    const updated = store.updateWorkload(wl.id, {
      status: "completed",
      resultSummary,
      resultBlocks,
      resolvedAt: now,
    });

    const nbForTurn = store.getNotebook(wl.notebookId);
    const turn = store.addTurn({
      notebookId: wl.notebookId,
      pageId: wl.pageId || null,
      role: "workload",
      modality: "workload",
      transcription: wl.title,
      replyText: resultSummary,
      printBlocks: resultBlocks,
      persona: (nbForTurn && nbForTurn.persona) || "diary",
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

  async function reconcileOne(wl) {
    try {
      const cfg = store.getConfig();
      const heavyModel = cfg.heavyModel || "gemini-pro-orchestrator-neon";
      const parsedUpdated = Date.parse(wl.updatedAt || wl.createdAt || "");
      const ageMs = Number.isFinite(parsedUpdated) ? Date.now() - parsedUpdated : 0;

      if (wl.agySessionId) {
        const st = await fetchAgySessionState(wl.agySessionId, wl.agyRunId);
        if (st.state === "done") {
          return await finalizeWorkloadFromText(wl, st.text, heavyModel);
        }
        if (st.state === "running") {
          return await pollUntilSessionComplete(
            wl,
            wl.agySessionId,
            st.activeRunId || wl.agyRunId,
            heavyModel,
            streamTimeoutMs
          );
        }
        if (st.state === "failed") {
          return markWorkloadFailed(wl, st.error || "Background workload failed");
        }
        if (st.state === "missing" && ageMs > 60000) {
          return markWorkloadFailed(wl, "Interrupted by server restart");
        }
        return null;
      }

      if (ageMs > 120000) {
        return markWorkloadFailed(wl, "Interrupted before AGY run started");
      }
      return null;
    } catch (err) {
      return markWorkloadFailed(wl, err && err.message ? err.message : String(err));
    } finally {
      inflight.delete(wl.id);
    }
  }

  /**
   * Reconcile DB workloads left in 'running' state after a server restart or dropped stream.
   */
  async function reconcile() {
    if (closed || typeof doFetch !== "function") return [];
    const runningList = store.listWorkloads({ status: "running", limit: 40 });
    const promises = [];
    for (const wl of runningList) {
      if (!wl || inflight.has(wl.id)) continue;
      const promise = reconcileOne(wl);
      inflight.set(wl.id, promise);
      promises.push(promise);
    }
    if (!promises.length) return [];
    const settled = await Promise.allSettled(promises);
    return settled.map((r) => (r.status === "fulfilled" ? r.value : null)).filter(Boolean);
  }

  const reconcileTimer =
    reconcileIntervalMs > 0
      ? setInterval(() => {
          reconcile().catch(() => {});
        }, reconcileIntervalMs)
      : null;
  if (reconcileTimer && typeof reconcileTimer.unref === "function") {
    reconcileTimer.unref();
  }

  async function waitAll() {
    if (!inflight.size) return;
    await Promise.allSettled([...inflight.values()]);
  }

  return {
    proposeWorkload,
    approveWorkload,
    dismissWorkload,
    reconcile,
    waitAll,
    close: () => {
      closed = true;
      if (reconcileTimer) clearInterval(reconcileTimer);
    },
  };
}

module.exports = {
  createWorkloadRunner,
};
