(function () {
  "use strict";

  const { el, showToast, connectSSE, apiJson } = window.PocketUI;
  const statusEl = document.getElementById("statusLine");
  const latencyEl = document.getElementById("latencyPill");
  const canvas = document.getElementById("simCanvas");
  const ctx = canvas.getContext("2d");

  const notebookSelect = document.getElementById("notebookSelect");
  const pageIndicator = document.getElementById("pageIndicator");
  const themeSelect = document.getElementById("themeSelect");
  const simKind = document.getElementById("simKind");
  const simPersona = document.getElementById("simPersona");
  const simTarget = document.getElementById("simTarget");

  const parchmentFrame = document.getElementById("parchmentFrame");
  const sheetTitle = document.getElementById("sheetTitle");
  const parchmentHeaderLabel = document.getElementById("parchmentHeaderLabel");
  const parchmentWhisper = document.getElementById("parchmentWhisper");
  const diaryConversation = document.getElementById("diaryConversation");
  const waxSealArea = document.getElementById("waxSealArea");

  const quickNoteInput = document.getElementById("quickNoteInput");
  const workloadList = document.getElementById("workloadList");
  const memoryList = document.getElementById("memoryList");
  const rollingSummaryBox = document.getElementById("rollingSummaryBox");
  const memorySearchInput = document.getElementById("memorySearchInput");
  const newMemoryInput = document.getElementById("newMemoryInput");
  const snapshotList = document.getElementById("snapshotList");

  const cfgAuto = document.getElementById("cfgAuto");
  const cfgIdle = document.getElementById("cfgIdle");
  const cfgRevealDelay = document.getElementById("cfgRevealDelay");
  const cfgFastModel = document.getElementById("cfgFastModel");
  const cfgHeavyModel = document.getElementById("cfgHeavyModel");
  const cfgPersona = document.getElementById("cfgPersona");

  const tabWorkloadsBtn = document.getElementById("tabWorkloadsBtn");
  const tabMemoryBtn = document.getElementById("tabMemoryBtn");
  const tabSettingsBtn = document.getElementById("tabSettingsBtn");
  const panelWorkloads = document.getElementById("panelWorkloads");
  const panelMemory = document.getElementById("panelMemory");
  const panelSettings = document.getElementById("panelSettings");

  const THEME_PALETTE = {
    parchment: { bg: "rgba(234, 208, 148, 0.25)", line: "rgba(154, 114, 58, 0.45)", margin: "rgba(148, 66, 46, 0.35)" },
    aged_gold: { bg: "rgba(224, 186, 104, 0.25)", line: "rgba(140, 100, 44, 0.48)", margin: "rgba(138, 56, 38, 0.38)" },
    ivory: { bg: "rgba(244, 236, 214, 0.28)", line: "rgba(166, 146, 114, 0.4)", margin: "rgba(166, 92, 74, 0.3)" },
  };

  let state = {
    notebookId: "diary-main",
    pageId: "",
    notebooks: [],
    pages: [],
    activePage: null,
    turns: [],
    memories: [],
    workloads: [],
    paperTheme: "parchment",
  };

  let drawing = false;
  let strokes = [];
  let currentStroke = null;
  let streamingReplyEl = null;
  let streamingBuffer = "";

  function drawPaperLines() {
    const pal = THEME_PALETTE[state.paperTheme] || THEME_PALETTE.parchment;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = pal.bg;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    ctx.strokeStyle = pal.margin;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(46, 0);
    ctx.lineTo(46, canvas.height);
    ctx.stroke();

    ctx.strokeStyle = pal.line;
    ctx.lineWidth = 1;
    for (let y = 38; y < canvas.height; y += 34) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(canvas.width, y);
      ctx.stroke();
    }
  }

  function redrawStrokes() {
    drawPaperLines();
    ctx.strokeStyle = "#1e1610";
    ctx.lineWidth = 2.6;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (const s of strokes) {
      const pts = Array.isArray(s.points) ? s.points : [];
      if (!pts.length) continue;
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) {
        ctx.lineTo(pts[i][0], pts[i][1]);
      }
      ctx.stroke();
    }
  }

  function resetCanvas() {
    strokes = [];
    currentStroke = null;
    drawPaperLines();
  }

  function canvasCoords(ev) {
    const r = canvas.getBoundingClientRect();
    const scaleX = canvas.width / (r.width || 1);
    const scaleY = canvas.height / (r.height || 1);
    return {
      x: Math.round((ev.clientX - r.left) * scaleX * 10) / 10,
      y: Math.round((ev.clientY - r.top) * scaleY * 10) / 10,
    };
  }

  canvas.addEventListener("pointerdown", (ev) => {
    drawing = true;
    canvas.setPointerCapture(ev.pointerId);
    const pt = canvasCoords(ev);
    currentStroke = { color: "#1e1610", width: 2.6, points: [[pt.x, pt.y]] };
    strokes.push(currentStroke);
    ctx.strokeStyle = "#1e1610";
    ctx.lineWidth = 2.6;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(pt.x, pt.y);
  });

  canvas.addEventListener("pointermove", (ev) => {
    if (!drawing || !currentStroke) return;
    const pt = canvasCoords(ev);
    currentStroke.points.push([pt.x, pt.y]);
    ctx.lineTo(pt.x, pt.y);
    ctx.stroke();
  });

  function stopDraw() {
    drawing = false;
    currentStroke = null;
  }
  canvas.addEventListener("pointerup", stopDraw);
  canvas.addEventListener("pointercancel", stopDraw);

  function setActiveTab(tab) {
    const map = [
      [tabWorkloadsBtn, panelWorkloads, tab === "workloads"],
      [tabMemoryBtn, panelMemory, tab === "memory"],
      [tabSettingsBtn, panelSettings, tab === "settings"],
    ];
    for (const [btn, panel, active] of map) {
      btn.classList.toggle("active", active);
      panel.hidden = !active;
    }
  }

  tabWorkloadsBtn.addEventListener("click", () => setActiveTab("workloads"));
  tabMemoryBtn.addEventListener("click", () => setActiveTab("memory"));
  tabSettingsBtn.addEventListener("click", () => setActiveTab("settings"));

  function applyTheme(theme) {
    const clean = ["parchment", "aged_gold", "ivory"].includes(theme) ? theme : "parchment";
    state.paperTheme = clean;
    themeSelect.value = clean;
    parchmentFrame.className = `parchment-sheet theme-${clean}`;
    redrawStrokes();
  }

  function buildSurfaceContext() {
    const kind = simKind.value;
    const target = simTarget.value.trim();
    const base = {
      kind,
      packageName:
        kind === "web"
          ? "com.brave.browser"
          : kind === "pdf"
            ? "com.onyx.kreader"
            : kind === "boox_note"
              ? "com.onyx.android.note"
              : "com.pocketcloud.riddlesdiary",
      appName:
        kind === "web"
          ? "Brave"
          : kind === "pdf"
            ? "NeoReader"
            : kind === "boox_note"
              ? "Boox Notes"
              : "Riddle's Diary",
      viewportWidth: canvas.width,
      viewportHeight: canvas.height,
    };
    if (kind === "web") base.url = target;
    else if (kind === "pdf") {
      base.filePath = target;
      base.pageNumber = 1;
    } else if (kind === "boox_note") {
      base.ksyncDocId = target;
    }
    return base;
  }

  function renderPrintBlockNodes(blocks) {
    if (!Array.isArray(blocks) || !blocks.length) return [];
    const nodes = [];
    for (const b of blocks) {
      if (!b || typeof b !== "object") continue;
      if (b.imageFile) {
        nodes.push(
          el("div", { className: "print-block" }, [
            b.title ? el("p", { className: "parchment-muted", textContent: b.title }) : null,
            el("img", {
              className: "snap-thumb",
              src: `./api/prints/${encodeURIComponent(b.imageFile)}`,
              alt: b.title || "Printed graphic",
            }),
          ])
        );
      } else if (b.type === "schematic") {
        const wireList = (b.wires || [])
          .map((w) => `${w.from}.${w.fromPin || ""} -> ${w.to}.${w.toPin || ""}${w.label ? ` (${w.label})` : ""}`)
          .join("\n");
        nodes.push(
          el("div", { className: "print-block" }, [
            el("strong", { textContent: `Wiring: ${b.title || "Schematic"}` }),
            wireList ? el("p", { className: "parchment-ink", textContent: wireList }) : null,
          ])
        );
      } else if (b.type === "diagram") {
        const summary = (b.nodes || []).map((n) => n.label).join(" -> ");
        nodes.push(
          el("p", { className: "parchment-muted", textContent: `Diagram (${b.title || "Flow"}): ${summary}` })
        );
      }
    }
    return nodes;
  }

  function renderConversation(turns) {
    if (!Array.isArray(turns) || !turns.length) {
      diaryConversation.replaceChildren(
        el("p", {
          className: "parchment-muted",
          textContent: "Write on the parchment above or send a note below — replies ink straight onto the page.",
        })
      );
      return;
    }
    const ordered = [...turns].reverse();
    const nodes = ordered.map((t) => {
      const promptLine = t.voiceTranscript || t.transcription;
      const label = t.role === "workload" ? `Background Work · ${t.transcription || "Result"}` : promptLine ? `You: ${promptLine}` : "";
      return el("div", { className: "parchment-turn" }, [
        label ? el("p", { className: "parchment-user", textContent: label }) : null,
        t.replyText ? el("p", { className: "parchment-ink", textContent: t.replyText }) : null,
        ...renderPrintBlockNodes(t.printBlocks),
      ]);
    });
    diaryConversation.replaceChildren(...nodes);
  }

  function renderWaxSeals(workloads) {
    const active = (workloads || []).filter((w) => w.status === "pending_approval" || w.status === "running");
    if (!active.length) {
      waxSealArea.replaceChildren();
      return;
    }
    const cards = active.map((w) => {
      const isRunning = w.status === "running";
      return el("div", { className: "wax-seal-card" }, [
        el("strong", { textContent: isRunning ? `Working: ${w.title}` : `Approval Needed: ${w.title}` }),
        w.summary ? el("p", { className: "parchment-user", textContent: w.summary }) : null,
        isRunning
          ? el("p", { className: "parchment-muted", textContent: "Running in background — keep chatting freely." })
          : el("div", { className: "btn-row" }, [
              el("button", {
                className: "pc-btn wax-seal-btn",
                type: "button",
                textContent: "Approve & Run",
                on: { click: () => approveWorkload(w.id) },
              }),
              el("button", {
                className: "pc-btn",
                type: "button",
                textContent: "Not Now",
                on: { click: () => dismissWorkload(w.id) },
              }),
            ]),
      ]);
    });
    waxSealArea.replaceChildren(...cards);
  }

  function renderWorkloads(workloads) {
    if (!Array.isArray(workloads) || !workloads.length) {
      workloadList.replaceChildren(el("p", { className: "muted", textContent: "No workloads proposed yet." }));
      return;
    }
    const cards = workloads.map((w) => {
      const buttons =
        w.status === "pending_approval" || w.status === "failed"
          ? [
              el("button", {
                className: "pc-btn primary",
                type: "button",
                textContent: "Approve & Run",
                on: { click: () => approveWorkload(w.id) },
              }),
              el("button", {
                className: "pc-btn",
                type: "button",
                textContent: "Dismiss",
                on: { click: () => dismissWorkload(w.id) },
              }),
            ]
          : [];
      return el("article", { className: "snap-item" }, [
        el("div", { className: "snap-top" }, [
          el("span", { className: "snap-meta", textContent: `${w.title} (${w.kind})` }),
          el("span", { className: "muted", textContent: w.status }),
        ]),
        w.summary ? el("p", { className: "muted", textContent: w.summary }) : null,
        w.resultSummary ? el("p", { className: "diary-ink", textContent: w.resultSummary }) : null,
        w.error ? el("p", { className: "muted", textContent: `Error: ${w.error}` }) : null,
        buttons.length ? el("div", { className: "btn-row" }, buttons) : null,
      ]);
    });
    workloadList.replaceChildren(...cards);
  }

  function renderMemories(memories, ftsMatches = []) {
    const items = [];
    for (const m of memories || []) {
      items.push(
        el("article", { className: "snap-item" }, [
          el("div", { className: "snap-top" }, [
            el("span", { className: "snap-meta", textContent: `${m.kind} · ${m.scope}` }),
            el("button", {
              className: "pc-btn",
              type: "button",
              textContent: "Forget",
              on: { click: () => forgetMemory(m.id) },
            }),
          ]),
          el("p", { textContent: m.content }),
        ])
      );
    }
    for (const hit of ftsMatches || []) {
      items.push(
        el("article", { className: "snap-item" }, [
          el("span", { className: "snap-meta", textContent: `Page Match · ${new Date(hit.createdAt).toLocaleDateString()}` }),
          hit.transcription ? el("p", { className: "muted", textContent: `User: ${hit.transcription}` }) : null,
          hit.replyText ? el("p", { className: "diary-ink", textContent: hit.replyText }) : null,
        ])
      );
    }
    if (!items.length) {
      memoryList.replaceChildren(el("p", { className: "muted", textContent: "No durable memories yet." }));
      return;
    }
    memoryList.replaceChildren(...items);
  }

  function renderSnapshots(list) {
    if (!Array.isArray(list) || !list.length) {
      snapshotList.replaceChildren(el("p", { className: "muted", textContent: "No turns recorded yet." }));
      return;
    }
    const cards = list.map((snap) => {
      const resp = snap.response || {};
      return el("article", { className: "snap-item" }, [
        el("div", { className: "snap-top" }, [
          el("span", { className: "snap-meta", textContent: `${snap.mode || "diary"} · ${resp.model || ""}` }),
          el("span", {
            className: "muted",
            textContent: `${resp.ttftMs ? `${resp.ttftMs}ms TTFT · ` : ""}${new Date(snap.createdAt).toLocaleTimeString()}`,
          }),
        ]),
        snap.imageFile
          ? el("img", {
              className: "snap-thumb",
              src: `./api/snapshots/${encodeURIComponent(snap.id)}/image`,
              alt: "Captured ink",
            })
          : null,
        resp.transcription ? el("p", { className: "muted", textContent: `Ink: ${resp.transcription}` }) : null,
        resp.replyText ? el("p", { className: "diary-ink", textContent: resp.replyText }) : null,
      ]);
    });
    snapshotList.replaceChildren(...cards);
  }

  function applyConfig(cfg) {
    if (!cfg) return;
    cfgAuto.value = cfg.autoTriggerEnabled === false ? "false" : "true";
    cfgIdle.value = String(cfg.idleDelayMs || 850);
    if (cfgRevealDelay) cfgRevealDelay.value = String(cfg.revealWordDelayMs || 110);
    if (cfgFastModel) cfgFastModel.value = cfg.fastModel || "gemini-4-hydrogen-low";
    if (cfgHeavyModel) cfgHeavyModel.value = cfg.heavyModel || "gemini-pro-orchestrator-neon";
    cfgPersona.value = cfg.defaultPersona || "diary";
  }

  async function loadNotebook(nbId, preferredPageId = "") {
    const data = await apiJson(`./api/notebooks/${encodeURIComponent(nbId)}`);
    const nb = data.notebook;
    state.notebookId = nb.id;
    state.pages = data.pages || [];
    state.workloads = data.workloads || [];
    state.memories = data.memories || [];

    const targetPageId = preferredPageId || (data.activePage && data.activePage.id) || (state.pages[0] && state.pages[0].id) || "";
    if (targetPageId) {
      await loadPage(targetPageId);
    }

    rollingSummaryBox.replaceChildren(
      el("p", {
        className: "muted",
        textContent: nb.rollingSummary || "Rolling summary builds automatically as your conversation spans pages.",
      })
    );
    applyTheme(nb.paperTheme || "parchment");
    simPersona.value = nb.persona || "diary";
    renderWorkloads(state.workloads);
    renderWaxSeals(state.workloads);
    renderMemories(state.memories);
  }

  async function loadPage(pageId) {
    const data = await apiJson(`./api/pages/${encodeURIComponent(pageId)}`);
    const pg = data.page;
    state.pageId = pg.id;
    state.activePage = pg;
    strokes = Array.isArray(pg.strokes) ? pg.strokes : [];
    redrawStrokes();

    const idx = Math.max(0, state.pages.findIndex((p) => p.id === pg.id));
    pageIndicator.textContent = `Page ${idx + 1} / ${Math.max(1, state.pages.length)}`;
    const nb = data.notebook || {};
    const heading = `${nb.title || "Riddle's Diary"} · ${pg.title || `Page ${pg.pageNumber}`}`;
    sheetTitle.textContent = heading;
    parchmentHeaderLabel.textContent = heading;

    renderConversation(data.turns || []);
  }

  async function refreshState() {
    try {
      const data = await apiJson(`./api/state?notebookId=${encodeURIComponent(state.notebookId)}`);
      state.notebooks = data.notebooks || [];
      const opts = state.notebooks.map((n) =>
        el("option", { value: n.id, textContent: `${n.title} (${n.pageCount || 1}p)` })
      );
      notebookSelect.replaceChildren(...opts);
      if (state.notebooks.some((n) => n.id === state.notebookId)) {
        notebookSelect.value = state.notebookId;
      } else if (state.notebooks[0]) {
        state.notebookId = state.notebooks[0].id;
        notebookSelect.value = state.notebookId;
      }

      const fastModel = (data.config && data.config.fastModel) || "gemini-4-hydrogen-low";
      statusEl.textContent = `Ready · ${fastModel}`;
      applyConfig(data.config);
      renderSnapshots(data.snapshots);
      await loadNotebook(state.notebookId, state.pageId);
    } catch (err) {
      statusEl.textContent = `Offline: ${err.message}`;
    }
  }

  async function saveCurrentPage() {
    if (!state.pageId) return;
    await apiJson(`./api/pages/${encodeURIComponent(state.pageId)}`, {
      method: "PUT",
      body: {
        strokes,
        surfaceContext: buildSurfaceContext(),
      },
    });
  }

  async function sendTurn({ voiceTranscript = "", includeCanvas = true } = {}) {
    parchmentWhisper.hidden = false;
    parchmentWhisper.textContent = "Listening…";
    streamingBuffer = "";
    streamingReplyEl = null;

    if (state.pageId) {
      saveCurrentPage().catch(() => {});
    }

    const tStart = performance.now();
    let firstDeltaRecorded = false;

    try {
      const resp = await fetch("./api/turn-stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          notebookId: state.notebookId,
          pageId: state.pageId,
          imageBase64: includeCanvas ? canvas.toDataURL("image/png") : "",
          voiceTranscript,
          surfaceContext: buildSurfaceContext(),
          persona: simPersona.value,
          strokeMeta: { strokeCount: Math.max(1, strokes.length) },
        }),
      });
      if (!resp.ok || !resp.body) {
        const errData = await resp.json().catch(() => ({}));
        throw new Error(errData.error || `HTTP ${resp.status}`);
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let sep;
        while ((sep = buf.indexOf("\n\n")) !== -1) {
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          let evName = "message";
          let dataStr = "";
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith("event:")) evName = line.slice(6).trim();
            else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
          }
          if (!dataStr) continue;
          const payload = JSON.parse(dataStr);

          if (evName === "ink_delta" && payload.delta) {
            if (!firstDeltaRecorded) {
              firstDeltaRecorded = true;
              parchmentWhisper.hidden = true;
              const ttft = ((performance.now() - tStart) / 1000).toFixed(2);
              latencyEl.textContent = `TTFT: ${ttft}s`;
              const turnBox = el("div", { className: "parchment-turn" }, [
                voiceTranscript ? el("p", { className: "parchment-user", textContent: `You: ${voiceTranscript}` }) : null,
              ]);
              streamingReplyEl = el("p", { className: "parchment-ink", textContent: "" });
              turnBox.appendChild(streamingReplyEl);
              const emptyMsg = diaryConversation.querySelector(".parchment-muted");
              if (emptyMsg && diaryConversation.children.length === 1) {
                diaryConversation.replaceChildren(turnBox);
              } else {
                diaryConversation.appendChild(turnBox);
              }
            }
            streamingBuffer += payload.delta;
            if (streamingReplyEl) streamingReplyEl.textContent = streamingBuffer;
          } else if (evName === "waiting") {
            parchmentWhisper.hidden = true;
          } else if (evName === "error") {
            throw new Error(payload.error || "Stream error");
          } else if (evName === "done") {
            parchmentWhisper.hidden = true;
            if (payload.ttftMs) {
              latencyEl.textContent = `TTFT: ${(payload.ttftMs / 1000).toFixed(2)}s`;
            }
            await refreshState();
          }
        }
      }
    } catch (err) {
      parchmentWhisper.hidden = true;
      showToast(err.message, "error");
    }
  }

  async function approveWorkload(id) {
    try {
      await apiJson(`./api/workloads/${encodeURIComponent(id)}/approve`, { method: "POST" });
      showToast("Workload approved — running in background");
      await loadNotebook(state.notebookId, state.pageId);
    } catch (err) {
      showToast(err.message, "error");
    }
  }

  async function dismissWorkload(id) {
    try {
      await apiJson(`./api/workloads/${encodeURIComponent(id)}/dismiss`, { method: "POST" });
      await loadNotebook(state.notebookId, state.pageId);
    } catch (err) {
      showToast(err.message, "error");
    }
  }

  async function forgetMemory(id) {
    try {
      await apiJson(`./api/memories/${encodeURIComponent(id)}`, { method: "DELETE" });
      await loadNotebook(state.notebookId, state.pageId);
    } catch (err) {
      showToast(err.message, "error");
    }
  }

  notebookSelect.addEventListener("change", () => {
    state.pageId = "";
    loadNotebook(notebookSelect.value);
    apiJson(`./api/notebooks/${encodeURIComponent(notebookSelect.value)}/warm`, { method: "POST" }).catch(() => {});
  });

  document.getElementById("newBookBtn").addEventListener("click", async () => {
    const title = window.prompt("Name your new diary / notebook:", "Project Notes");
    if (!title) return;
    const data = await apiJson("./api/notebooks", {
      method: "POST",
      body: { title, paperTheme: state.paperTheme, persona: simPersona.value },
    });
    state.notebookId = data.notebook.id;
    state.pageId = data.pages[0] ? data.pages[0].id : "";
    await refreshState();
  });

  document.getElementById("prevPageBtn").addEventListener("click", async () => {
    const idx = state.pages.findIndex((p) => p.id === state.pageId);
    if (idx > 0) {
      await saveCurrentPage();
      await loadPage(state.pages[idx - 1].id);
    }
  });

  document.getElementById("nextPageBtn").addEventListener("click", async () => {
    const idx = state.pages.findIndex((p) => p.id === state.pageId);
    if (idx >= 0 && idx < state.pages.length - 1) {
      await saveCurrentPage();
      await loadPage(state.pages[idx + 1].id);
    }
  });

  document.getElementById("newPageBtn").addEventListener("click", async () => {
    await saveCurrentPage();
    const data = await apiJson(`./api/notebooks/${encodeURIComponent(state.notebookId)}/pages`, {
      method: "POST",
      body: {},
    });
    state.pages = data.pages || [];
    await loadPage(data.page.id);
  });

  themeSelect.addEventListener("change", async () => {
    applyTheme(themeSelect.value);
    await apiJson(`./api/notebooks/${encodeURIComponent(state.notebookId)}`, {
      method: "PUT",
      body: { paperTheme: themeSelect.value },
    });
  });

  simPersona.addEventListener("change", async () => {
    await apiJson(`./api/notebooks/${encodeURIComponent(state.notebookId)}`, {
      method: "PUT",
      body: { persona: simPersona.value },
    });
  });

  simKind.addEventListener("change", () => {
    const k = simKind.value;
    if (k === "web") simTarget.value = "https://pocket-cloud.local:8443/";
    else if (k === "pdf") simTarget.value = "/sdcard/Download/architecture-spec.pdf";
    else if (k === "boox_note") simTarget.value = "00000000000000000000000000000001";
    else simTarget.value = "";
  });

  document.getElementById("clearCanvasBtn").addEventListener("click", () => {
    resetCanvas();
  });

  document.getElementById("savePageBtn").addEventListener("click", async () => {
    await saveCurrentPage();
    showToast("Page strokes saved");
  });

  document.getElementById("respondBtn").addEventListener("click", () => sendTurn({ includeCanvas: true }));

  document.getElementById("noteForm").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const text = quickNoteInput.value.trim();
    if (!text) return;
    quickNoteInput.value = "";
    await sendTurn({ voiceTranscript: text, includeCanvas: false });
  });

  document.getElementById("memorySearchBtn").addEventListener("click", async () => {
    const q = memorySearchInput.value.trim();
    const data = await apiJson(
      `./api/memories?notebookId=${encodeURIComponent(state.notebookId)}&q=${encodeURIComponent(q)}`
    );
    renderMemories(data.memories, data.matches);
  });

  document.getElementById("addMemoryForm").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const content = newMemoryInput.value.trim();
    if (!content) return;
    newMemoryInput.value = "";
    await apiJson("./api/memories", {
      method: "POST",
      body: { notebookId: state.notebookId, content, kind: "fact", importance: 3 },
    });
    await loadNotebook(state.notebookId, state.pageId);
  });

  document.getElementById("refreshWorkloadsBtn").addEventListener("click", () =>
    loadNotebook(state.notebookId, state.pageId)
  );
  document.getElementById("refreshBtn").addEventListener("click", refreshState);

  document.getElementById("saveCfgBtn").addEventListener("click", async () => {
    try {
      const data = await apiJson("./api/config", {
        method: "PUT",
        body: {
          autoTriggerEnabled: cfgAuto.value === "true",
          idleDelayMs: Number(cfgIdle.value) || 850,
          revealWordDelayMs: Number(cfgRevealDelay.value) || 110,
          fastModel: cfgFastModel.value.trim() || "gemini-4-hydrogen-low",
          heavyModel: cfgHeavyModel.value.trim() || "gemini-pro-orchestrator-neon",
          defaultPersona: cfgPersona.value,
        },
      });
      applyConfig(data.config);
      showToast("Pipeline settings saved");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  drawPaperLines();
  refreshState().then(() => {
    apiJson(`./api/notebooks/${encodeURIComponent(state.notebookId)}/warm`, { method: "POST" }).catch(() => {});
  });

  connectSSE("./api/events", {
    events: {
      snapshot: () => refreshState(),
      workload_proposed: () => loadNotebook(state.notebookId, state.pageId),
      workload_update: () => loadNotebook(state.notebookId, state.pageId),
      workload_done: (ev) => {
        showToast(`Completed: ${(ev.workload && ev.workload.title) || "Workload"}`);
        loadNotebook(state.notebookId, state.pageId);
      },
      config: (cfg) => applyConfig(cfg),
    },
  });
})();
