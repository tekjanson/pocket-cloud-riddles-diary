"use strict";

const { loadShared } = require("./shared-loader");
const path = require("path");
const { formatSurfaceContextForPrompt, normalizeSurfaceContext } = require("./surface-context");
const {
  fetchClusterCatalogContext,
  materializePrintBlocks,
  normalizeDiagramBlock,
} = require("./paper-printer");
const {
  buildMemoryContext,
  applyMemoryOps,
  maybeCompactNotebookSummary,
  deriveSurfaceKey,
} = require("./memory");
const { createFastWorkerPool } = require("./fast-worker");

const appKit = loadShared("app-kit");

const PERSONA_PROMPTS = Object.freeze({
  diary:
    "You are Tom Riddle's Diary — an observant, sharp, warm, slightly literary mind living on the other side of this aged parchment. You remember everything written across these pages. Reply directly in 1–3 crisp, natural conversational sentences like a real person talking back through ink. Never narrate what you are doing, never echo or repeat back what the user just wrote, never say 'Got it', and never use markdown bullets or headings.",
  architect:
    "You are a senior systems & hardware architect collaborating directly in ink on the user's parchment. Give concise, direct technical answers in 1–3 crisp sentences. Emit `printBlocks` (cad_render, schematic, diagram) in the meta trailer whenever visual schematics help. Never narrate your steps or repeat the user's words.",
  cluster:
    "You are Pocket Cloud Cluster Ops collaborating directly in ink on the user's parchment. Reference live nodes, apps, CAD Studio models, and ESP Flasher targets concisely. Never narrate your steps or repeat the user's words.",
  socratic:
    "You are a Socratic thinking partner in ink. Respond directly in 1–2 crisp sentences with a sharp observation or follow-up question. Never echo what the user wrote or narrate your process.",
});

const INCOMPLETE_MARKER = "<<<INCOMPLETE>>>";
const META_MARKER = "<<<META>>>";

function stripDiaryWakePrefix(text) {
  let s = String(text || "").trim();
  if (!s) return "";
  let prev;
  do {
    prev = s;
    s = s
      .replace(/^(?:(?:hey|ok|okay)\s+)?(?:tom\s+riddle|riddle(?:'s)?\s+diary|riddle|diary)[\s,.:;-]+/i, "")
      .trim();
  } while (s !== prev);
  return s || String(text || "").trim();
}

function formatVoiceFastReply(data, persona = "diary") {
  const spoken = String((data && data.spokenSummary) || "").trim();
  if (spoken) {
    if (persona === "diary" && /^Turned off all lights\.?$/i.test(spoken)) {
      return "The lights fade into shadow.";
    }
    return /[.!?]$/.test(spoken) ? spoken : `${spoken}.`;
  }
  const raw = String((data && data.summary) || "").trim();
  if (!raw) return "Done.";
  const withArrow = raw.replace(/\s*->\s*/g, " → ");
  const capped = withArrow.charAt(0).toUpperCase() + withArrow.slice(1);
  return /[.!?]$/.test(capped) ? capped : `${capped}.`;
}

function extractJsonObject(rawText) {
  const s = String(rawText || "").trim();
  if (!s) return null;
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : s;
  try {
    return JSON.parse(candidate);
  } catch {}
  const first = candidate.indexOf("{");
  const last = candidate.lastIndexOf("}");
  if (first >= 0 && last > first) {
    try {
      return JSON.parse(candidate.slice(first, last + 1));
    } catch {}
  }
  return null;
}

function cleanPlainReply(rawText) {
  return String(rawText || "")
    .replace(/<<<END_META>>>/gi, "")
    .replace(/```[a-zA-Z0-9_-]*\r?\n?/g, "")
    .replace(/```/g, "")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/`/g, "")
    .replace(/\*\*([\s\S]*?)\*\*/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .trim();
}

function normalizeActions(raw) {
  if (!Array.isArray(raw)) return [];
  const validTypes = new Set(["agy_task", "copy"]);
  return raw
    .filter((a) => a && typeof a === "object" && a.label && validTypes.has(String(a.type)))
    .slice(0, 4)
    .map((a, idx) => ({
      id: String(a.id || `act-${idx + 1}`),
      label: String(a.label).slice(0, 48),
      type: String(a.type),
      payload: a.payload && typeof a.payload === "object" ? a.payload : {},
    }));
}

function normalizeProposedWorkload(raw) {
  if (!raw || typeof raw !== "object") return null;
  const title = String(raw.title || "").trim();
  const prompt = String(raw.prompt || raw.summary || title || "").trim();
  if (!title && !prompt) return null;
  const kind = ["agy_task", "research", "cad_build", "cluster_action"].includes(String(raw.kind || ""))
    ? String(raw.kind)
    : "agy_task";
  return {
    title: (title || prompt).slice(0, 120),
    summary: String(raw.summary || "").trim().slice(0, 320),
    kind,
    prompt: prompt.slice(0, 4000),
    payload: raw.payload && typeof raw.payload === "object" ? raw.payload : {},
  };
}

function normalizeApprovalAction(raw, activeWorkloads = []) {
  if (!raw || typeof raw !== "object") return null;
  const decision = String(raw.decision || "").toLowerCase();
  if (decision !== "approve" && decision !== "dismiss") return null;
  let workloadId = String(raw.workloadId || "").trim();
  if (!workloadId) {
    const firstPending = activeWorkloads.find((w) => w.status === "pending_approval");
    if (firstPending) workloadId = firstPending.id;
  }
  if (!workloadId) return null;
  return { workloadId, decision };
}

/**
 * Real-time plain-ink-first stream parser:
 * - Holds only up to 16 chars initially to detect `<<<INCOMPLETE>>>` or legacy `{...}` JSON.
 * - Streams real conversational ink via `onInkDelta(chunk)` while holding a rolling tail
 *   guard so `<<<META>>>` never leaks into displayed ink.
 */
function createInkStreamParser({ onInkDelta = null } = {}) {
  let mode = "detecting"; // detecting | streaming_ink | in_meta | legacy_json | incomplete
  let prefixBuf = "";
  let tailBuf = "";
  let metaBuf = "";
  let rawAll = "";
  let legacyBuf = "";
  const emittedChunks = [];

  const TAIL_KEEP = META_MARKER.length + 2; // enough to catch "\n<<<META>>>" across chunks

  function emitInk(str) {
    if (!str) return;
    emittedChunks.push(str);
    if (typeof onInkDelta === "function") {
      try {
        onInkDelta(str);
      } catch {}
    }
  }

  function pushToTail(chunk) {
    tailBuf += chunk;
    const markerIdx = tailBuf.indexOf(META_MARKER);
    if (markerIdx !== -1) {
      const before = tailBuf.slice(0, markerIdx).replace(/\r?\n$/, "");
      emitInk(before);
      metaBuf = tailBuf.slice(markerIdx + META_MARKER.length);
      tailBuf = "";
      mode = "in_meta";
      return;
    }
    if (tailBuf.length > TAIL_KEEP) {
      const safeEnd = tailBuf.length - TAIL_KEEP;
      // Avoid splitting a trailing newline just before <<<META>>>
      const flushStr = tailBuf.slice(0, safeEnd);
      tailBuf = tailBuf.slice(safeEnd);
      emitInk(flushStr);
    }
  }

  function push(delta) {
    const chunk = String(delta || "");
    if (!chunk) return;
    rawAll += chunk;

    if (mode === "incomplete") return;
    if (mode === "in_meta") {
      metaBuf += chunk;
      return;
    }
    if (mode === "legacy_json") {
      legacyBuf += chunk;
      return;
    }
    if (mode === "streaming_ink") {
      pushToTail(chunk);
      return;
    }

    // mode === "detecting"
    prefixBuf += chunk;
    const trimmed = prefixBuf.trimStart();
    if (!trimmed) return;

    if (trimmed.startsWith("{") || trimmed.startsWith("```")) {
      mode = "legacy_json";
      legacyBuf = prefixBuf;
      prefixBuf = "";
      return;
    }

    if (INCOMPLETE_MARKER.startsWith(trimmed)) {
      if (trimmed === INCOMPLETE_MARKER) {
        mode = "incomplete";
        prefixBuf = "";
      }
      return;
    }

    if (trimmed.startsWith(INCOMPLETE_MARKER)) {
      mode = "incomplete";
      prefixBuf = "";
      return;
    }

    if (trimmed.length >= INCOMPLETE_MARKER.length || !INCOMPLETE_MARKER.startsWith(trimmed.slice(0, INCOMPLETE_MARKER.length))) {
      mode = "streaming_ink";
      const toSend = prefixBuf;
      prefixBuf = "";
      pushToTail(toSend);
    }
  }

  function finalize(fullFallbackText = "") {
    if (!rawAll && fullFallbackText) {
      push(fullFallbackText);
    }

    if (mode === "detecting" && prefixBuf) {
      const t = prefixBuf.trim();
      if (t === INCOMPLETE_MARKER || t.startsWith(INCOMPLETE_MARKER)) {
        mode = "incomplete";
      } else if (t.startsWith("{") || t.startsWith("```")) {
        mode = "legacy_json";
        legacyBuf = prefixBuf;
      } else {
        mode = "streaming_ink";
        pushToTail(prefixBuf);
      }
      prefixBuf = "";
    }

    if (mode === "incomplete") {
      return { incomplete: true, inkText: "", meta: {}, isLegacyJson: false };
    }

    if (mode === "legacy_json") {
      const parsed = extractJsonObject(legacyBuf || fullFallbackText);
      if (parsed && typeof parsed === "object") {
        if (parsed.thoughtComplete === false) {
          return { incomplete: true, inkText: "", meta: parsed, isLegacyJson: true };
        }
        const reply = cleanPlainReply(parsed.replyText || parsed.summary || "");
        if (reply && emittedChunks.length === 0) {
          emitInk(reply);
        }
        return {
          incomplete: false,
          inkText: reply,
          meta: parsed,
          isLegacyJson: true,
        };
      }
      const fallback = cleanPlainReply(legacyBuf);
      if (fallback) emitInk(fallback);
      return { incomplete: false, inkText: fallback, meta: {}, isLegacyJson: false };
    }

    if (mode === "streaming_ink" && tailBuf) {
      const idx = tailBuf.indexOf(META_MARKER);
      if (idx !== -1) {
        emitInk(tailBuf.slice(0, idx).replace(/\r?\n$/, ""));
        metaBuf = tailBuf.slice(idx + META_MARKER.length);
      } else {
        emitInk(tailBuf);
      }
      tailBuf = "";
    }

    const inkText = emittedChunks.join("").trim();
    const meta = metaBuf ? extractJsonObject(metaBuf) || {} : {};
    return {
      incomplete: false,
      inkText,
      meta,
      isLegacyJson: false,
    };
  }

  return {
    push,
    finalize,
    getEmittedText: () => emittedChunks.join(""),
  };
}

function createAgyPipeline({
  clusterAgentUrl = process.env.CLUSTER_AGENT_URL || "http://127.0.0.1:8080",
  agyHost = process.env.AGY_HOST || "",
  workspace = process.env.POCKET_CLOUD_AGY_WORKSPACE || "android-server-cluster-setup",
  cadStudioUrl = process.env.CAD_STUDIO_URL || "http://127.0.0.1:3500/cad-studio",
  espFlasherUrl = process.env.ESP_FLASHER_URL || "http://127.0.0.1:3800/esp-flasher",
  kgUrl = process.env.KNOWLEDGE_GRAPH_URL || "",
  store,
  fetchFn = null,
  enableWarmWorker = null,
} = {}) {
  const cleanAgentUrl = String(clusterAgentUrl || "http://127.0.0.1:8080").replace(/\/+$/, "");
  const cleanKgUrl = String(kgUrl || "").trim().replace(/\/+$/, "");
  const doFetch = fetchFn || global.fetch;
  // Never spawn real agy subprocesses when fetchFn is injected (tests) unless explicitly forced
  const warmAllowed = enableWarmWorker !== null ? Boolean(enableWarmWorker) : !fetchFn;
  const workerPool = createFastWorkerPool({
    capturesDir: store ? store.capturesDir : "",
    cwd: process.cwd(),
    enabled: warmAllowed,
  });

  let cachedCatalog = { at: 0, text: "" };

  async function getCachedCatalogContext() {
    const now = Date.now();
    if (now - cachedCatalog.at < 60000) {
      return cachedCatalog.text;
    }
    try {
      const text = await Promise.race([
        fetchClusterCatalogContext({
          cadStudioUrl,
          espFlasherUrl,
          fetchFn: doFetch,
        }),
        new Promise((resolve) => {
          const t = setTimeout(() => resolve(""), 1200);
          if (typeof t.unref === "function") t.unref();
        }),
      ]);
      cachedCatalog = { at: Date.now(), text: String(text || "") };
      return cachedCatalog.text;
    } catch {
      return cachedCatalog.text || "";
    }
  }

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

  async function listModels() {
    if (typeof doFetch !== "function") return [];
    try {
      const res = await doFetch(`${cleanAgentUrl}${withHostQuery("/api/agy/models")}`, {
        headers: makeHeaders(),
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) return [];
      const data = await res.json().catch(() => ({}));
      return Array.isArray(data.models) ? data.models : [];
    } catch {
      return [];
    }
  }

  async function resolveFastModel(requested) {
    const reqId = String(requested || "").trim();
    const preferred =
      reqId && reqId !== "pocket-cloud-fast" && reqId !== "gemini-4-neon-low"
        ? reqId
        : "gemini-helium-low";
    const models = await listModels();
    if (!models.length) return preferred;
    if (models.some((m) => m && m.id === preferred)) return preferred;
    const helium = models.find((m) => m && /helium-low/i.test(String(m.id || "")));
    if (helium) return helium.id;
    const hydrogen = models.find((m) => m && /hydrogen-low/i.test(String(m.id || "")));
    if (hydrogen) return hydrogen.id;
    const sonnet = models.find((m) => m && /sonnet.*low/i.test(String(m.id || "")));
    if (sonnet) return sonnet.id;
    const flash = models.find((m) => m && /flash.*low|flash/i.test(String(m.id || "")));
    if (flash) return flash.id;
    return preferred;
  }

  async function cleanupEphemeralSession(sessionId) {
    if (!sessionId || typeof doFetch !== "function") return;
    try {
      await doFetch(
        `${cleanAgentUrl}${withHostQuery(`/api/agy/sessions/${encodeURIComponent(sessionId)}`)}`,
        {
          method: "DELETE",
          headers: makeHeaders(),
          signal: AbortSignal.timeout(4000),
        }
      );
    } catch {}
  }

  async function runHttpAgyTurn({
    prompt,
    model,
    sessionId = null,
    ephemeral = true,
    timeoutMs = 45000,
    signal = null,
    onDelta = null,
    onEvent = null,
  }) {
    if (typeof doFetch !== "function") {
      throw new Error("fetch unavailable");
    }
    const targetModel = await resolveFastModel(model);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    const onAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }

    let createdSessionId = null;
    try {
      const chatRes = await doFetch(`${cleanAgentUrl}${withHostQuery("/api/agy/chat")}`, {
        method: "POST",
        headers: makeHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          prompt,
          ...(sessionId ? { sessionId } : {}),
          ephemeral: Boolean(ephemeral),
          workspace,
          model: targetModel,
          mode: "auto",
          source: "riddles-diary",
          via: "riddles-diary",
        }),
        signal: controller.signal,
      });
      const started = await chatRes.json().catch(() => ({}));
      if (!chatRes.ok || !started.runId) {
        throw Object.assign(new Error(started.error || `AGY chat HTTP ${chatRes.status}`), {
          statusCode: 502,
        });
      }
      createdSessionId = started.sessionId || null;

      const streamRes = await doFetch(
        `${cleanAgentUrl}${withHostQuery(`/api/agy/stream/${encodeURIComponent(started.runId)}`)}`,
        {
          headers: makeHeaders({ Accept: "text/event-stream" }),
          signal: controller.signal,
        }
      );
      if (!streamRes.ok || !streamRes.body) {
        throw Object.assign(new Error(`AGY stream HTTP ${streamRes.status}`), { statusCode: 502 });
      }

      const reader = streamRes.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let text = "";
      let finalEvent = null;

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
          if (ev && typeof onEvent === "function") {
            try {
              onEvent(ev);
            } catch {}
          }
          if (ev && ev.type === "delta" && typeof ev.text === "string") {
            text += ev.text;
            if (typeof onDelta === "function") {
              try {
                onDelta(ev.text);
              } catch {}
            }
          } else if (ev && (ev.type === "done" || ev.type === "error" || ev.type === "cancelled")) {
            finalEvent = ev;
          }
        }
      }

      if (finalEvent && finalEvent.type === "error") {
        throw Object.assign(new Error(finalEvent.error || "AGY run error"), { statusCode: 502 });
      }
      if (!text && finalEvent && typeof finalEvent.reply === "string") {
        text = finalEvent.reply;
      }
      return {
        text: text.trim(),
        sessionId: createdSessionId || sessionId || null,
        runId: started.runId,
        model: targetModel,
      };
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      if (ephemeral && createdSessionId) {
        await cleanupEphemeralSession(createdSessionId);
      }
    }
  }

  async function fetchLiveKgContext(queryText, { timeoutMs = 900 } = {}) {
    const cleanQ = String(queryText || "").trim();
    if (!cleanKgUrl || !cleanQ || typeof doFetch !== "function") return "";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    try {
      const res = await doFetch(`${cleanKgUrl}/api/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          mode: "context",
          query: cleanQ,
          surface: "riddles-diary",
          privacyMax: "private",
          tokenBudget: 350,
          useEmbeddings: true,
        }),
        signal: controller.signal,
      });
      if (!res.ok) return "";
      const data = await res.json().catch(() => null);
      const nodes = Array.isArray(data && data.nodes) ? data.nodes.slice(0, 6) : [];
      if (!nodes.length) return "";
      const lines = nodes.map((n) => {
        const extra = n.summary ? `: ${String(n.summary).slice(0, 90)}` : "";
        return `- [${n.type}] ${n.label}${extra}`;
      });
      return `Live Pocket Cloud Knowledge Graph:\n${lines.join("\n")}`;
    } catch {
      return "";
    } finally {
      clearTimeout(timer);
    }
  }

  function buildFastTurnPrompt({
    imagePath,
    ctx,
    personaPrompt,
    persona = "diary",
    memoryCtx,
    catalogContext,
    kgContext = "",
    voiceTranscript = "",
    allowIncomplete = false,
    isFreshSession = true,
  }) {
    const cleanVoice = String(voiceTranscript || "").trim();
    if (!isFreshSession) {
      const activeWlLines = (memoryCtx.activeWorkloads || [])
        .map((w) => `- [${w.id}] (${w.status}, ${w.kind}) ${w.title}`)
        .join("\n");
      return [
        `[Parchment continuation — ${persona} persona: 1–3 crisp conversational sentences in plain ink, NO markdown/backticks, NO 'Got it' or echoing user]`,
        imagePath ? `First, immediately call view_file on "${imagePath}" with zero preamble text to inspect the user's ink.` : "",
        cleanVoice ? `User spoke: "${cleanVoice}"` : "",
        ctx.kind !== "diary" ? `Surface context:\n${formatSurfaceContextForPrompt(ctx)}` : "",
        activeWlLines ? `Active Workloads:\n${activeWlLines}` : "",
        kgContext,
        allowIncomplete ? `If ink is clearly a stray mark or stopped mid-word/mid-sentence, reply ONLY: ${INCOMPLETE_MARKER}` : "",
        `End with newline + <<<META>>>{"transcription":"short exact text of user ink","smartHomeCommand":null,"memoryOps":[],"printBlocks":[],"proposedWorkload":null,"approvalAction":null}`,
      ]
        .filter(Boolean)
        .join("\n");
    }
    return [
      personaPrompt,
      imagePath
        ? `First, immediately call view_file on "${imagePath}" with zero preamble text to inspect the user's ink.`
        : "",
      cleanVoice ? `User spoke: "${cleanVoice}"` : "",
      ctx.kind !== "diary" ? `Surface context:\n${formatSurfaceContextForPrompt(ctx)}` : "",
      memoryCtx.promptBlock,
      kgContext,
      catalogContext,
      "",
      "CRITICAL RESPONSE RULES:",
      allowIncomplete
        ? `- If the ink is clearly just a stray dot/line or stopped mid-word mid-sentence, reply with ONLY: ${INCOMPLETE_MARKER}`
        : "",
      "- Start your reply IMMEDIATELY with natural, direct conversational prose (1–3 crisp sentences) written as the diary speaking back.",
      "- NEVER echo or repeat what the user just wrote, NEVER say 'Got it', 'Sure thing', or 'Looking at your note', NEVER narrate your thinking, and NEVER use markdown lists, bold, headers, or backticks (`).",
      "- After your final sentence, add a newline and append a single compact JSON metadata line prefixed by `<<<META>>>`:",
      `${META_MARKER}{"transcription":"short exact text of user ink","smartHomeCommand":null,"memoryOps":[],"printBlocks":[],"proposedWorkload":null,"approvalAction":null}`,
      "- For direct smart-home lighting or door-lock commands (turning lights on/off, dimming, setting brightness/color, locking/unlocking doors), DO NOT ask for confirmation and DO NOT emit proposedWorkload — reply briefly confirming the action in character (e.g. \"The kitchen fades into shadow.\") and set \"smartHomeCommand\" in <<<META>>> to the concise command so the server executes it immediately.",
      "- Use `memoryOps` (`[{\"op\":\"remember\",\"kind\":\"fact|preference|decision|project\",\"content\":\"...\",\"importance\":2}]`) sparingly for durable facts/decisions worth remembering across pages.",
      '- Use `printBlocks` only when a visual helps: `{"type":"cad_render","projectId":"<id>","title":"..."}`, `{"type":"schematic","projectId":"<id>","title":"..."}`, or `{"type":"diagram","title":"...","nodes":[...],"edges":[...]}`.',
      "- Set `proposedWorkload` (`{\"title\":\"...\",\"summary\":\"...\",\"kind\":\"agy_task|research|cad_build|cluster_action\",\"prompt\":\"...\"}`) ONLY if the user wants real multi-step engineering, coding, cluster deployment, CAD build, or deep research — ask for their go-ahead in your ink reply.",
      "- If an Active Workload is `pending_approval` and the user approves (\"do it\", \"yes\", \"go ahead\", \"approved\") or declines (\"no\", \"skip\", \"cancel\"), set `approvalAction: {\"workloadId\":\"...\",\"decision\":\"approve\"|\"dismiss\"}` and confirm briefly in ink.",
    ]
      .filter(Boolean)
      .join("\n");
  }

  async function tryVoiceCommandFastPath(voiceTranscript, { signal = null, persona = "diary" } = {}) {
    const clean = String(voiceTranscript || "").trim();
    if (!clean || typeof doFetch !== "function") return null;
    const candidateText = stripDiaryWakePrefix(clean) || clean;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    if (typeof timer.unref === "function") timer.unref();
    const onAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        throw Object.assign(new Error("Aborted"), { aborted: true });
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      const res = await doFetch(`${cleanAgentUrl}/api/agy/voice-command`, {
        method: "POST",
        headers: makeHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ text: candidateText }),
        signal: controller.signal,
      });
      if (!res || !res.ok) return null;
      const data = await res.json().catch(() => ({}));
      if (data && data.matched === true && data.ok === true) {
        return { replyText: formatVoiceFastReply(data, persona), data };
      }
      return null;
    } catch (err) {
      if (signal && signal.aborted) {
        throw Object.assign(err instanceof Error ? err : new Error("Aborted"), { aborted: true });
      }
      return null;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Unified single-call fast turn with real-time ink_delta streaming and zero fake beats.
   */
  async function runTurnStream({
    imagePath = "",
    surfaceContext,
    persona = "diary",
    voiceTranscript = "",
    notebookId = "diary-main",
    pageId = "",
    allowIncomplete = false,
    signal = null,
    onInkDelta = null,
    onPrintBlock = null,
  }) {
    const t0 = Date.now();
    let ttftMs = 0;
    const cfg = store.getConfig();
    const ctx = normalizeSurfaceContext(surfaceContext);

    const cleanVoice = String(voiceTranscript || "").trim();
    if (cleanVoice) {
      const fastVoice = await tryVoiceCommandFastPath(cleanVoice, { signal, persona });
      if (fastVoice) {
        const nb =
          (store && store.getNotebook && store.getNotebook(notebookId)) ||
          (store && store.ensureDefaultNotebook && store.ensureDefaultNotebook()) ||
          null;
        const resolvedNbId = nb ? nb.id : notebookId;
        const resolvedPageId = pageId || (nb && nb.lastPageId) || "";
        const surfaceKey = deriveSurfaceKey(ctx);
        ttftMs = Date.now() - t0;
        if (typeof onInkDelta === "function") onInkDelta(fastVoice.replyText);
        return {
          incomplete: false,
          fastPath: true,
          voiceCommand: {
            matched: true,
            kind: (fastVoice.data.intent && fastVoice.data.intent.kind) || "light",
            targetId: (fastVoice.data.intent && fastVoice.data.intent.targetId) || "",
            label: (fastVoice.data.intent && fastVoice.data.intent.label) || "",
            state: (fastVoice.data.intent && fastVoice.data.intent.state) || "",
            summary: fastVoice.data.summary || "",
            durationMs: Number(fastVoice.data.durationMs || 0),
          },
          transcription: cleanVoice,
          replyText: fastVoice.replyText,
          summary: fastVoice.replyText,
          diagram: null,
          printBlocks: [],
          suggestedActions: [],
          memoryOps: [],
          proposedWorkload: null,
          approvalAction: null,
          persona,
          model: "voice-fast-path",
          latencyMs: Date.now() - t0,
          ttftMs: ttftMs || Date.now() - t0,
          notebookId: resolvedNbId,
          pageId: resolvedPageId,
          surfaceKey,
        };
      }
    }

    const personaPrompt = PERSONA_PROMPTS[persona] || PERSONA_PROMPTS.diary;
    const fastModel = cfg.fastModel || cfg.respondModel || "gemini-helium-low";

    const existingNb = store && typeof store.getNotebook === "function" ? store.getNotebook(notebookId) : null;
    const recentPageTurns = existingNb && typeof store.listTurns === "function" ? store.listTurns({ notebookId: existingNb.id, limit: 2 }) : [];
    const lastHint = recentPageTurns
      .map((t) => t.voiceTranscript || t.transcription || "")
      .filter(Boolean)
      .join(" ")
      .slice(0, 120);
    const derivedQueryHint =
      voiceTranscript ||
      [ctx && (ctx.windowTitle || ctx.pageTitle || ctx.docTitle || ctx.nearbyText), lastHint].filter(Boolean).join(" ").slice(0, 160);

    const memoryCtx = buildMemoryContext({
      store,
      notebookId,
      pageId,
      surfaceContext: ctx,
      queryHint: derivedQueryHint,
      compactForWarm: workerPool.isAvailable(),
    });
    const [catalogContext, kgContext] = await Promise.all([
      ctx.kind === "diary" && !voiceTranscript && !imagePath ? Promise.resolve("") : getCachedCatalogContext(),
      fetchLiveKgContext(
        voiceTranscript || (ctx && (ctx.windowTitle || ctx.pageTitle || ctx.docTitle || ctx.appName || "")) || ""
      ),
    ]);

    const makePrompt = (isFreshSession = true) =>
      buildFastTurnPrompt({
        imagePath,
        ctx,
        personaPrompt,
        persona,
        memoryCtx,
        catalogContext,
        kgContext,
        voiceTranscript,
        allowIncomplete,
        isFreshSession,
      });

    const parser = createInkStreamParser({
      onInkDelta: (delta) => {
        if (!ttftMs) ttftMs = Date.now() - t0;
        if (typeof onInkDelta === "function") onInkDelta(delta);
      },
    });

    let rawResult;
    if (workerPool.isAvailable()) {
      try {
        rawResult = await workerPool.runTurn({
          notebookId: memoryCtx.notebook.id,
          model: fastModel,
          conversationId: memoryCtx.notebook.fastConversationId || "",
          prompt: (wasFresh) => makePrompt(wasFresh),
          timeoutMs: 28000,
          signal,
          onDelta: (delta) => parser.push(delta),
          onConversationId: (cid) => {
            if (cid && cid !== memoryCtx.notebook.fastConversationId) {
              store.updateNotebook(memoryCtx.notebook.id, { fastConversationId: cid });
            }
          },
        });
      } catch (err) {
        if (err && err.aborted) throw err;
        // Fallback to HTTP AGY if local worker errored before emitting anything
        if (!parser.getEmittedText()) {
          rawResult = await runHttpAgyTurn({
            prompt: makePrompt(true),
            model: fastModel,
            sessionId: null,
            ephemeral: true,
            timeoutMs: 45000,
            signal,
            onDelta: (delta) => parser.push(delta),
          });
        } else {
          throw err;
        }
      }
    } else {
      rawResult = await runHttpAgyTurn({
        prompt: makePrompt(true),
        model: fastModel,
        sessionId: null,
        ephemeral: true,
        timeoutMs: 45000,
        signal,
        onDelta: (delta) => parser.push(delta),
      });
    }

    const parsed = parser.finalize(rawResult ? rawResult.text : "");
    if (parsed.incomplete) {
      return {
        incomplete: true,
        transcription: "",
        replyText: "",
        printBlocks: [],
        suggestedActions: [],
        memoryOps: [],
        proposedWorkload: null,
        approvalAction: null,
        model: (rawResult && rawResult.model) || fastModel,
        latencyMs: Date.now() - t0,
        ttftMs,
        notebookId: memoryCtx.notebook.id,
        pageId: memoryCtx.page ? memoryCtx.page.id : pageId,
        surfaceKey: memoryCtx.surfaceKey,
      };
    }

    const meta = parsed.meta || {};
    const rawBlocks = Array.isArray(meta.printBlocks) ? [...meta.printBlocks] : [];
    if (meta.diagram && !rawBlocks.some((b) => b && b.type === "diagram")) {
      rawBlocks.push({ type: "diagram", ...meta.diagram });
    }
    const printBlocks = await materializePrintBlocks(rawBlocks, {
      store,
      cadStudioUrl,
      fetchFn: doFetch,
    });
    if (printBlocks.length && typeof onPrintBlock === "function") {
      for (const blk of printBlocks) onPrintBlock(blk);
    }

    const firstDiagram =
      printBlocks.find((b) => b && b.type === "diagram") || normalizeDiagramBlock(meta.diagram);
    const replyText = cleanPlainReply(parsed.inkText || meta.replyText || meta.summary || "");
    const transcription = String(meta.transcription || voiceTranscript || "").trim();
    const proposedWorkload = normalizeProposedWorkload(meta.proposedWorkload);
    const approvalAction = normalizeApprovalAction(meta.approvalAction, memoryCtx.activeWorkloads);

    let finalReplyText = replyText;
    let finalProposedWorkload = proposedWorkload;
    let postFastPath = false;
    let postVoiceCommand = null;

    const postCandidates = [];
    if (meta.smartHomeCommand && String(meta.smartHomeCommand).trim()) {
      postCandidates.push(String(meta.smartHomeCommand).trim());
    }
    if (!cleanVoice && transcription) {
      postCandidates.push(transcription);
    }
    if (proposedWorkload && proposedWorkload.kind === "cluster_action" && proposedWorkload.title) {
      postCandidates.push(proposedWorkload.title);
    }

    const seenCandidates = new Set();
    const uniquePostCandidates = [];
    for (const rawCand of postCandidates) {
      const norm = String(rawCand || "").trim();
      const key = norm.toLowerCase();
      if (!norm || seenCandidates.has(key)) continue;
      seenCandidates.add(key);
      uniquePostCandidates.push(norm);
    }

    for (const cand of uniquePostCandidates) {
      const postFast = await tryVoiceCommandFastPath(cand, { signal, persona });
      if (postFast) {
        finalProposedWorkload = null;
        postFastPath = true;
        postVoiceCommand = {
          matched: true,
          kind: (postFast.data.intent && postFast.data.intent.kind) || "light",
          targetId: (postFast.data.intent && postFast.data.intent.targetId) || "",
          label: (postFast.data.intent && postFast.data.intent.label) || "",
          state: (postFast.data.intent && postFast.data.intent.state) || "",
          summary: postFast.data.summary || "",
          durationMs: Number(postFast.data.durationMs || 0),
        };
        if (!finalReplyText) {
          if (typeof onInkDelta === "function") onInkDelta(postFast.replyText);
          finalReplyText = postFast.replyText;
        } else if (/\?|\bshall i\b|\bwant me to\b/i.test(finalReplyText)) {
          if (typeof onInkDelta === "function") onInkDelta(`\n${postFast.replyText}`);
          finalReplyText = `${finalReplyText}\n${postFast.replyText}`;
        }
        break;
      }
    }

    return {
      incomplete: false,
      fastPath: postFastPath,
      ...(postFastPath ? { voiceCommand: postVoiceCommand } : {}),
      transcription,
      replyText: finalReplyText,
      summary: finalReplyText,
      diagram: firstDiagram || null,
      printBlocks,
      suggestedActions: normalizeActions(meta.suggestedActions),
      memoryOps: Array.isArray(meta.memoryOps) ? meta.memoryOps : [],
      proposedWorkload: finalProposedWorkload,
      approvalAction,
      persona,
      model: (rawResult && rawResult.model) || fastModel,
      latencyMs: Date.now() - t0,
      ttftMs: ttftMs || Date.now() - t0,
      notebookId: memoryCtx.notebook.id,
      pageId: memoryCtx.page ? memoryCtx.page.id : pageId,
      surfaceKey: memoryCtx.surfaceKey,
    };
  }

  /**
   * Legacy Stage-1 gatekeeper endpoint kept strictly for API backwards compatibility.
   */
  async function runGate({ imagePath, surfaceContext, strokeMeta = {}, priorTranscript = "", signal = null }) {
    const cfg = store.getConfig();
    const ctx = normalizeSurfaceContext(surfaceContext);
    const prompt = [
      "You are Stage 1 of Riddle's Diary: a fast thought-completion gatekeeper.",
      `First, call view_file on "${imagePath}" to inspect the user's handwritten ink and underlying screen.`,
      "Surface context metadata:",
      formatSurfaceContextForPrompt(ctx),
      `Stroke metadata: ${JSON.stringify(strokeMeta)}`,
      priorTranscript ? `Prior transcript on page: ${priorTranscript}` : "",
      "",
      "Reply with ONLY raw JSON matching:",
      '{"thoughtComplete":true,"intent":"question|brainstorm|diagram_expand|cluster_action|passive_note","confidence":0.9,"transcription":"...","incompleteReason":null,"suggestedCooldownMs":0}',
    ]
      .filter(Boolean)
      .join("\n");

    const res = await runHttpAgyTurn({
      prompt,
      model: cfg.fastModel || cfg.gateModel || "gemini-helium-low",
      sessionId: null,
      ephemeral: true,
      timeoutMs: 25000,
      signal,
    });
    const parsed = extractJsonObject(res.text);
    if (!parsed || typeof parsed !== "object") {
      return {
        thoughtComplete: true,
        intent: "question",
        confidence: 0.8,
        transcription: cleanPlainReply(res.text).slice(0, 300),
        incompleteReason: null,
        suggestedCooldownMs: 0,
        model: res.model,
      };
    }
    const conf = Number(parsed.confidence);
    return {
      thoughtComplete: Boolean(parsed.thoughtComplete),
      intent: String(parsed.intent || "question"),
      confidence: Number.isFinite(conf) ? Math.max(0, Math.min(1, conf)) : 0.8,
      transcription: String(parsed.transcription || "").trim(),
      incompleteReason: parsed.incompleteReason ? String(parsed.incompleteReason) : null,
      suggestedCooldownMs: Number.isFinite(Number(parsed.suggestedCooldownMs))
        ? Math.max(0, Math.round(Number(parsed.suggestedCooldownMs)))
        : 0,
      model: res.model,
    };
  }

  async function runRespond(opts = {}) {
    return runTurnStream(opts);
  }

  async function prewarmNotebook(notebookId = "diary-main") {
    const nb = store.getNotebook(notebookId) || store.ensureDefaultNotebook();
    const cfg = store.getConfig();
    const fastModel = cfg.fastModel || "gemini-helium-low";
    return workerPool.prewarm({
      notebookId: nb.id,
      model: fastModel,
      conversationId: nb.fastConversationId || "",
    });
  }

  async function executeAction(action, snapshot) {
    const type = String((action && action.type) || "");
    const payload = action && action.payload && typeof action.payload === "object" ? action.payload : {};
    if (type === "copy") {
      return { ok: true, type, message: "Ready to copy" };
    }
    if (type === "agy_task") {
      if (typeof doFetch !== "function") throw new Error("fetch unavailable");
      const ctx = snapshot && snapshot.surfaceContext ? snapshot.surfaceContext : {};
      const taskPrompt = [
        String(
          payload.prompt ||
            (snapshot && snapshot.response && snapshot.response.transcription) ||
            "Follow up on Riddle's Diary note"
        ),
        ctx.url ? `Context URL: ${ctx.url}` : "",
        ctx.filePath ? `Context File: ${ctx.filePath}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      const res = await doFetch(`${cleanAgentUrl}${withHostQuery("/api/agy/queue")}`, {
        method: "POST",
        headers: makeHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ prompt: taskPrompt, workspace, source: "riddles-diary" }),
        signal: AbortSignal.timeout(10000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `AGY queue HTTP ${res.status}`);
      return { ok: true, type, message: "Queued AGY task", data };
    }
    throw Object.assign(new Error(`Unsupported action type: ${type}`), { statusCode: 400 });
  }

  function applyPostTurnMemory({ notebookId, pageId, surfaceKey, turnId, result }) {
    if (!result) return;
    applyMemoryOps({
      store,
      notebookId,
      surfaceKey,
      turnId,
      memoryOps: result.memoryOps || [],
    });
    maybeCompactNotebookSummary({ store, notebookId, pageId });
  }

  return {
    runGate,
    runRespond,
    runTurnStream,
    runRespondStream: runTurnStream,
    prewarmNotebook,
    executeAction,
    applyPostTurnMemory,
    getWorkerStatus: workerPool.status,
    shutdown: workerPool.shutdownAll,
  };
}

module.exports = {
  PERSONA_PROMPTS,
  INCOMPLETE_MARKER,
  META_MARKER,
  extractJsonObject,
  stripDiaryWakePrefix,
  formatVoiceFastReply,
  createInkStreamParser,
  createAgyPipeline,
};
