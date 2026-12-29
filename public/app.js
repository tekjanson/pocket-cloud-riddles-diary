(function () {
  "use strict";

  const { el, showToast, connectSSE, apiJson, motion } = window.PocketUI;
  const tabBar = document.querySelector(".tab-bar");
  const rdTabGlider = document.getElementById("rdTabGlider");
  const statusEl = document.getElementById("statusLine");
  const latencyEl = document.getElementById("latencyPill");
  const penLatencyEl = document.getElementById("penLatencyPill");
  const canvas = document.getElementById("simCanvas");
  const liveCanvas = document.getElementById("liveInkCanvas");

  const notebookSelect = document.getElementById("notebookSelect");
  const pageIndicator = document.getElementById("pageIndicator");
  const themeSelect = document.getElementById("themeSelect");
  const simKind = document.getElementById("simKind");
  const simPersona = document.getElementById("simPersona");
  const simTarget = document.getElementById("simTarget");

  const parchmentFrame = document.getElementById("parchmentFrame");
  const sheetTitle = document.getElementById("sheetTitle");
  const parchmentHeaderLabel = document.getElementById("parchmentHeaderLabel");
  const parchmentThinking = document.getElementById("parchmentThinking");
  const diaryConversation = document.getElementById("diaryConversation");
  const waxSealArea = document.getElementById("waxSealArea");
  let lastDoneRefreshAt = 0;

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
    revealWordDelayMs: 110,
  };

  let strokes = [];
  let streamingReplyEl = null;
  let streamingBuffer = "";
  let inkQueue = [];
  let inkRevealTimer = null;

  function stopInkRevealQueue({ flushAll = false } = {}) {
    if (inkRevealTimer) {
      clearTimeout(inkRevealTimer);
      inkRevealTimer = null;
    }
    if (flushAll && inkQueue.length) {
      streamingBuffer += inkQueue.join("");
      inkQueue = [];
    } else if (!flushAll) {
      inkQueue = [];
    }
    if (flushAll && streamingReplyEl) {
      streamingReplyEl.textContent = streamingBuffer;
    }
  }

  function stepInkRevealQueue() {
    inkRevealTimer = null;
    if (!inkQueue.length) {
      if (streamingReplyEl && streamingReplyEl.querySelector(".ink-token")) {
        streamingReplyEl.textContent = streamingBuffer;
      }
      return;
    }
    const token = inkQueue.shift();
    streamingBuffer += token;
    if (streamingReplyEl) {
      if (motion.prefersReducedMotion()) {
        streamingReplyEl.textContent = streamingBuffer;
      } else {
        streamingReplyEl.appendChild(el("span", { className: "ink-token", textContent: token }));
      }
    }
    const delay = Math.max(0, Math.min(260, Number(state.revealWordDelayMs) || 0));
    if (inkQueue.length) {
      inkRevealTimer = setTimeout(stepInkRevealQueue, Math.max(18, Math.round(delay * 0.45)));
    } else {
      setTimeout(() => {
        if (!inkQueue.length && streamingReplyEl && streamingReplyEl.querySelector(".ink-token")) {
          streamingReplyEl.textContent = streamingBuffer;
        }
      }, 420);
    }
  }

  function enqueueInkReveal(delta) {
    const delay = Number(state.revealWordDelayMs) || 0;
    if (delay <= 0) {
      streamingBuffer += delta;
      if (streamingReplyEl) streamingReplyEl.textContent = streamingBuffer;
      return;
    }
    const tokens = String(delta || "").match(/\S+\s*|\s+/g);
    if (!tokens || !tokens.length) return;
    for (const tok of tokens) inkQueue.push(tok);
    if (!inkRevealTimer) stepInkRevealQueue();
  }

  function svgEl(tag, attrs = {}, children = []) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== null && v !== undefined) node.setAttribute(k, String(v));
    }
    for (const c of children) {
      if (c) node.appendChild(c);
    }
    return node;
  }

  function renderDiagramSvg(b) {
    const nodesList = Array.isArray(b.nodes) ? b.nodes.slice(0, 6) : [];
    const width = Math.max(260, nodesList.length * 116);
    const height = 78;
    const svg = svgEl("svg", {
      class: "parchment-svg",
      viewBox: `0 0 ${width} ${height}`,
      role: "img",
      "aria-label": b.title || "Flow diagram",
    });
    nodesList.forEach((n, idx) => {
      const x = 12 + idx * 116;
      const y = 18;
      svg.appendChild(
        svgEl("rect", {
          x,
          y,
          width: 88,
          height: 36,
          rx: 6,
          fill: "rgba(245, 232, 198, 0.72)",
          stroke: "#6f4b23",
          "stroke-width": 1.4,
        })
      );
      const txt = svgEl("text", {
        x: x + 44,
        y: y + 22,
        "text-anchor": "middle",
        fill: "#3a2510",
        "font-size": 10.5,
        "font-family": "Georgia, serif",
      });
      txt.textContent = String(n.label || n.id || "").slice(0, 14);
      svg.appendChild(txt);
      if (idx < nodesList.length - 1) {
        svg.appendChild(
          svgEl("line", {
            x1: x + 88,
            y1: y + 18,
            x2: x + 112,
            y2: y + 18,
            stroke: "#6f4b23",
            "stroke-width": 1.5,
          })
        );
      }
    });
    return svg;
  }

  function renderSchematicSvg(b) {
    const wires = Array.isArray(b.wires) ? b.wires.slice(0, 6) : [];
    const height = Math.max(66, 20 + wires.length * 24);
    const svg = svgEl("svg", {
      class: "parchment-svg",
      viewBox: `0 0 320 ${height}`,
      role: "img",
      "aria-label": b.title || "Wiring schematic",
    });
    wires.forEach((w, idx) => {
      const y = 14 + idx * 24;
      const left = `${w.from || "?"}${w.fromPin ? `.${w.fromPin}` : ""}`.slice(0, 14);
      const right = `${w.to || "?"}${w.toPin ? `.${w.toPin}` : ""}`.slice(0, 14);
      const tL = svgEl("text", { x: 8, y: y + 10, fill: "#3a2510", "font-size": 10, "font-family": "monospace" });
      tL.textContent = left;
      const tR = svgEl("text", { x: 312, y: y + 10, "text-anchor": "end", fill: "#3a2510", "font-size": 10, "font-family": "monospace" });
      tR.textContent = right;
      svg.appendChild(tL);
      svg.appendChild(
        svgEl("line", { x1: 108, y1: y + 6, x2: 212, y2: y + 6, stroke: "#7a3b2e", "stroke-width": 1.4, "stroke-dasharray": "4 2" })
      );
      if (w.label) {
        const tM = svgEl("text", { x: 160, y: y + 3, "text-anchor": "middle", fill: "#6f4b23", "font-size": 9, "font-family": "Georgia, serif" });
        tM.textContent = String(w.label).slice(0, 14);
        svg.appendChild(tM);
      }
      svg.appendChild(tR);
    });
    return svg;
  }

  const inkController = window.RiddlesInkEngine.createInkController({
    baseCanvas: canvas,
    liveCanvas,
    getThemePalette: (theme) => THEME_PALETTE[theme] || THEME_PALETTE.parchment,
    onStrokeComplete: () => {
      strokes = inkController.getStrokes();
    },
    onLatencyUpdate: (summary) => {
      if (!penLatencyEl || !summary || !summary.sampleCount) return;
      const flags = [];
      if (summary.features && summary.features.desynchronized) flags.push("desync");
      if (summary.features && summary.features.rawUpdate) flags.push("raw");
      if (summary.features && summary.features.inkApi) flags.push("inkAPI");
      const drawLabel = summary.p50 < 1 ? `${summary.p50.toFixed(2)}ms` : `${summary.p50.toFixed(1)}ms`;
      penLatencyEl.textContent = `Pen: ${drawLabel}`;
      penLatencyEl.title = `Draw p50=${summary.p50}ms p95=${summary.p95}ms · Input lag p50=${summary.inputP50}ms p95=${summary.inputP95}ms (${flags.join(" + ") || "2D"})`;
    },
  });

  function drawPaperLines() {
    inkController.setTheme(state.paperTheme);
  }

  function redrawStrokes() {
    inkController.redrawBase(strokes);
  }

  function resetCanvas() {
    strokes = [];
    inkController.reset();
  }

  function setActiveTab(tab) {
    const map = [
      [tabWorkloadsBtn, panelWorkloads, tab === "workloads"],
      [tabMemoryBtn, panelMemory, tab === "memory"],
      [tabSettingsBtn, panelSettings, tab === "settings"],
    ];
    let activeBtn = tabWorkloadsBtn;
    for (const [btn, panel, active] of map) {
      btn.classList.toggle("active", active);
      panel.hidden = !active;
      if (active) {
        activeBtn = btn;
        motion.pulse(panel, "pc-stage-enter");
      }
    }
    motion.glideIndicator(tabBar, activeBtn, rdTabGlider);
  }

  tabWorkloadsBtn.addEventListener("click", () => setActiveTab("workloads"));
  tabMemoryBtn.addEventListener("click", () => setActiveTab("memory"));
  tabSettingsBtn.addEventListener("click", () => setActiveTab("settings"));

  function applyTheme(theme) {
    const clean = ["parchment", "aged_gold", "ivory"].includes(theme) ? theme : "parchment";
    state.paperTheme = clean;
    themeSelect.value = clean;
    parchmentFrame.className = `parchment-sheet theme-${clean}`;
    inkController.setTheme(clean);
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
      viewportWidth: window.RiddlesInkEngine.LOGICAL_WIDTH,
      viewportHeight: window.RiddlesInkEngine.LOGICAL_HEIGHT,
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
      const imgSrc = b.imageFile
        ? `./api/prints/${encodeURIComponent(b.imageFile)}`
        : b.imageBase64
          ? `data:image/png;base64,${b.imageBase64}`
          : "";
      if (imgSrc) {
        nodes.push(
          el("div", { className: "print-block" }, [
            b.title ? el("p", { className: "parchment-muted print-block-title", textContent: b.title }) : null,
            el("img", {
              className: "snap-thumb print-block-img",
              src: imgSrc,
              alt: b.title || "Printed graphic",
            }),
            b.caption && b.caption !== b.title
              ? el("p", { className: "parchment-muted print-block-caption", textContent: b.caption })
              : null,
          ])
        );
      } else if (b.type === "schematic") {
        const wireList = (b.wires || [])
          .map((w) => `${w.from}.${w.fromPin || ""} -> ${w.to}.${w.toPin || ""}${w.label ? ` (${w.label})` : ""}`)
          .join("\n");
        const box = el("div", { className: "print-block" }, [
          el("strong", { textContent: `Wiring: ${b.title || "Schematic"}` }),
        ]);
        if ((b.wires || []).length) {
          box.appendChild(el("div", { className: "parchment-svg-box" }, [renderSchematicSvg(b)]));
        } else if (wireList) {
          box.appendChild(el("p", { className: "parchment-ink", textContent: wireList }));
        }
        nodes.push(box);
      } else if (b.type === "diagram") {
        const box = el("div", { className: "print-block" }, [
          el("p", { className: "parchment-muted", textContent: `Sketch: ${b.title || "Flow"}` }),
        ]);
        if ((b.nodes || []).length) {
          box.appendChild(el("div", { className: "parchment-svg-box" }, [renderDiagramSvg(b)]));
        }
        nodes.push(box);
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
      const label =
        t.role === "workload"
          ? `Note from the margin · ${t.transcription || "Result"}`
          : promptLine
          ? `You: ${promptLine}`
          : "";
      return el("div", { className: "parchment-turn" }, [
        label ? el("p", { className: "parchment-user", textContent: label }) : null,
        t.replyText ? el("p", { className: "parchment-ink", textContent: t.replyText }) : null,
        ...renderPrintBlockNodes(t.printBlocks),
      ]);
    });
    diaryConversation.replaceChildren(...nodes);
    requestAnimationFrame(() => {
      for (const svg of diaryConversation.querySelectorAll(".parchment-svg")) {
        motion.drawSvg(svg, { duration: 480, staggerMs: 55 });
      }
    });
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
                on: { click: (e) => approveWorkload(w.id, e.currentTarget) },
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
                on: { click: (e) => approveWorkload(w.id, e.currentTarget) },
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
    state.revealWordDelayMs = Number(cfg.revealWordDelayMs) >= 0 ? Number(cfg.revealWordDelayMs) : 110;
    if (cfgRevealDelay) cfgRevealDelay.value = String(state.revealWordDelayMs);
    if (cfgFastModel) cfgFastModel.value = cfg.fastModel || "gemini-helium-low";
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

      const fastModel = (data.config && data.config.fastModel) || "gemini-helium-low";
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
    if (parchmentThinking) {
      parchmentThinking.hidden = false;
      parchmentThinking.textContent = "Listening…";
    }
    streamingBuffer = "";
    streamingReplyEl = null;
    stopInkRevealQueue({ flushAll: false });

    if (includeCanvas) {
      inkController.flushActiveStroke();
      strokes = inkController.getStrokes();
    }
    if (state.pageId) {
      saveCurrentPage().catch(() => {});
    }

    const tStart = performance.now();
    let firstDeltaRecorded = false;
    let streamingTurnBox = null;

    function ensureStreamingTurnBox() {
      if (streamingTurnBox) return streamingTurnBox;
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
      streamingTurnBox = turnBox;
      return turnBox;
    }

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
              if (parchmentThinking) parchmentThinking.hidden = true;
              const ttft = ((performance.now() - tStart) / 1000).toFixed(2);
              latencyEl.textContent = `TTFT: ${ttft}s`;
              ensureStreamingTurnBox();
            }
            enqueueInkReveal(payload.delta);
          } else if (evName === "print_block" && payload.block) {
            if (parchmentThinking) parchmentThinking.hidden = true;
            const turnBox = ensureStreamingTurnBox();
            for (const pNode of renderPrintBlockNodes([payload.block])) {
              turnBox.appendChild(pNode);
            }
          } else if (evName === "waiting") {
            if (parchmentThinking) parchmentThinking.hidden = true;
          } else if (evName === "error") {
            stopInkRevealQueue({ flushAll: false });
            throw new Error(payload.error || "Stream error");
          } else if (evName === "done") {
            stopInkRevealQueue({ flushAll: true });
            if (parchmentThinking) parchmentThinking.hidden = true;
            if (payload.ttftMs) {
              latencyEl.textContent = `TTFT: ${(payload.ttftMs / 1000).toFixed(2)}s`;
            }
            lastDoneRefreshAt = Date.now();
            await refreshState();
          }
        }
      }
    } catch (err) {
      stopInkRevealQueue({ flushAll: false });
      if (parchmentThinking) parchmentThinking.hidden = true;
      showToast(err.message, "error");
    }
  }

  async function approveWorkload(id, sourceEl) {
    try {
      await apiJson(`./api/workloads/${encodeURIComponent(id)}/approve`, { method: "POST" });
      if (sourceEl) motion.arcFly(sourceEl, tabWorkloadsBtn, { label: "Approved" });
      else motion.pulse(tabWorkloadsBtn, "pc-catch-pulse");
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
      motion.pulse(parchmentFrame, "rd-turn-prev");
    }
  });

  document.getElementById("nextPageBtn").addEventListener("click", async () => {
    const idx = state.pages.findIndex((p) => p.id === state.pageId);
    if (idx >= 0 && idx < state.pages.length - 1) {
      await saveCurrentPage();
      await loadPage(state.pages[idx + 1].id);
      motion.pulse(parchmentFrame, "rd-turn-next");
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
    motion.pulse(parchmentFrame, "rd-turn-next");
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
    motion.arcFly(document.getElementById("addMemoryBtn"), tabMemoryBtn, { label: "Memory" });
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
          fastModel: cfgFastModel.value.trim() || "gemini-helium-low",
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

  window.addEventListener("resize", () => {
    const activeBtn = tabBar.querySelector(".tab-btn.active");
    if (activeBtn) motion.glideIndicator(tabBar, activeBtn, rdTabGlider);
  });

  drawPaperLines();
  requestAnimationFrame(() => motion.glideIndicator(tabBar, tabWorkloadsBtn, rdTabGlider));
  refreshState().then(() => {
    apiJson(`./api/notebooks/${encodeURIComponent(state.notebookId)}/warm`, { method: "POST" }).catch(() => {});
  });

  connectSSE("./api/events", {
    events: {
      snapshot: () => {
        if (Date.now() - lastDoneRefreshAt < 1500) return;
        refreshState();
      },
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
