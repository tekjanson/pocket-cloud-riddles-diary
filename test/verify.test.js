"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { createRiddlesDiaryApp } = require("../server");
const { normalizeSurfaceContext, formatSurfaceContextForPrompt } = require("../lib/surface-context");
const {
  createInkStreamParser,
  stripDiaryWakePrefix,
  formatVoiceFastReply,
  META_MARKER,
  INCOMPLETE_MARKER,
} = require("../lib/agy-pipeline");
const { pcm16ToWavBuffer } = require("../lib/transcribe");
const { materializePrintBlocks, resolveProjectId } = require("../lib/paper-printer");

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const BANNED_FILLER_RE =
  /Looking at your note|Thinking through your note|Got it — reading|Got it — heard|Checking the details|Printing the visual/i;

function makeToneWavBase64(sampleRate = 16000, durationMs = 250, amplitude = 8000) {
  const numSamples = Math.floor((sampleRate * durationMs) / 1000);
  const pcm = Buffer.alloc(numSamples * 2);
  for (let i = 0; i < numSamples; i++) {
    const val = Math.round(amplitude * Math.sin((2 * Math.PI * 440 * i) / sampleRate));
    pcm.writeInt16LE(val, i * 2);
  }
  return pcm16ToWavBuffer(pcm, sampleRate).toString("base64");
}

function makeSseStream(events) {
  const text = events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join("");
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function parseSseEvents(rawSse) {
  return String(rawSse || "")
    .split("\n\n")
    .map((chunk) => {
      let name = "";
      let data = "";
      for (const line of chunk.split(/\r?\n/)) {
        if (line.startsWith("event:")) name = line.slice(6).trim();
        else if (line.startsWith("data:")) data += line.slice(5).trim();
      }
      return name && data ? { name, data: JSON.parse(data) } : null;
    })
    .filter(Boolean);
}

function makeMockFetch(calls = [], opts = {}) {
  let runSeq = 0;
  return async (url, init = {}) => {
    const method = init.method || "GET";
    let parsedBody = null;
    if (typeof init.body === "string") {
      try {
        parsedBody = JSON.parse(init.body);
      } catch {}
    }
    calls.push({ url, method, body: parsedBody });

    if (url.includes(":8787/inference")) {
      const txt = typeof opts.getWhisperText === "function" ? opts.getWhisperText() : "How should I wire the pogo pins?";
      return new Response(JSON.stringify({ text: txt }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (url.includes("/cad-studio/api/projects") && !url.includes("/files/") && !url.includes("/circuit")) {
      if (url.endsWith("/projects")) {
        return new Response(
          JSON.stringify({ ok: true, projects: [{ id: "tricorder", title: "Tricorder", bbox: { x: 100, y: 50, z: 20 } }] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          project: {
            id: "tricorder",
            title: "Tricorder",
            metrics: { bbox: { x: 100, y: 50, z: 20 }, files: { previewPng: "preview.png", stl: "missing.stl" } },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (url.includes("/cad-studio/api/projects/tricorder/files/preview.png")) {
      return new Response(Buffer.from(TINY_PNG_B64, "base64"), { status: 200, headers: { "Content-Type": "image/png" } });
    }
    if (url.includes("/esp-flasher/api/overview")) {
      return new Response(JSON.stringify({ ok: true, scan: { nodes: [] } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("/api/agy/voice-command")) {
      if (typeof opts.handleVoiceCommand === "function") {
        return opts.handleVoiceCommand(parsedBody);
      }
      return new Response(JSON.stringify({ ok: true, matched: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("/api/agy/models")) {
      return new Response(
        JSON.stringify({
          models: [
            { id: "gemini-4-hydrogen-low" },
            { id: "claude-sonnet-5-5-low" },
            { id: "gemini-pro-orchestrator-neon" },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (url.includes("/api/agy/chat")) {
      runSeq += 1;
      const isHeavy = parsedBody && parsedBody.source === "riddles-diary-workload";
      const runId = isHeavy ? `run-heavy-${runSeq}` : `run-fast-${runSeq}`;
      opts._lastPrompts = opts._lastPrompts || new Map();
      opts._lastPrompts.set(runId, parsedBody ? parsedBody.prompt : "");
      return new Response(
        JSON.stringify({
          runId,
          sessionId: isHeavy ? `sess-heavy-${runSeq}` : `sess-fast-${runSeq}`,
        }),
        { status: 202, headers: { "Content-Type": "application/json" } }
      );
    }
    if (url.includes("/api/agy/sessions/") && method === "DELETE") {
      return new Response(JSON.stringify({ ok: true, deleted: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("/api/agy/sessions/") && method === "GET") {
      if (typeof opts.handleGetSession === "function") {
        return opts.handleGetSession(url);
      }
      return new Response(JSON.stringify({ error: "Not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("/api/agy/stream/run-heavy-")) {
      return new Response(
        makeSseStream([
          {
            type: "delta",
            text: JSON.stringify({
              summary: "Wired the two-tier approval loop and verified the ESP32 pogo pin clearance.",
              printBlocks: [],
              memoryOps: [],
            }),
          },
          { type: "done" },
        ]),
        { status: 200, headers: { "Content-Type": "text/event-stream" } }
      );
    }
    if (url.includes("/api/agy/stream/run-fast-")) {
      const mode = typeof opts.getNextStreamMode === "function" ? opts.getNextStreamMode() : "normal";
      if (mode === "incomplete") {
        return new Response(
          makeSseStream([{ type: "delta", text: INCOMPLETE_MARKER }, { type: "done" }]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } }
        );
      }
      if (mode === "propose_workload") {
        const meta = JSON.stringify({
          transcription: "Build the two-tier approval flow",
          memoryOps: [
            { op: "remember", kind: "decision", content: "User wants <5s fast ink chat with approval gate", importance: 3 },
          ],
          printBlocks: [{ type: "cad_render", projectId: "tricorder", title: "Tricorder" }],
          proposedWorkload: {
            title: "Build Two-Tier Approval Flow",
            summary: "Wire SQLite memory and async worker approval into Riddle's Diary",
            kind: "agy_task",
            prompt: "Implement the fast-chat + approval loop in Riddle's Diary",
          },
          approvalAction: null,
        });
        return new Response(
          makeSseStream([
            { type: "delta", text: "Clean flow — keep quick replies looping on the fast model " },
            { type: "delta", text: "and let me queue the heavy build. Want me to start?\n" },
            { type: "delta", text: `${META_MARKER}${meta}` },
            { type: "done" },
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } }
        );
      }
      if (mode === "approve_handwritten") {
        const meta = JSON.stringify({
          transcription: "Do it",
          memoryOps: [],
          printBlocks: [],
          proposedWorkload: null,
          approvalAction: { decision: "approve" },
        });
        return new Response(
          makeSseStream([
            { type: "delta", text: "Sending that off now — keep writing while it runs.\n" },
            { type: "delta", text: `${META_MARKER}${meta}` },
            { type: "done" },
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } }
        );
      }
      if (mode === "ink_smarthome") {
        const meta = JSON.stringify({
          transcription: "off all lights",
          smartHomeCommand: "turn off all lights",
          memoryOps: [],
          printBlocks: [],
          proposedWorkload: {
            title: "Turn off all lights",
            kind: "cluster_action",
            prompt: "Turn off all lights",
          },
          approvalAction: null,
        });
        return new Response(
          makeSseStream([
            { type: "delta", text: "Ready to dim the house—shall I turn off all lights?\n" },
            { type: "delta", text: `${META_MARKER}${meta}` },
            { type: "done" },
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } }
        );
      }
      const meta = JSON.stringify({
        transcription: "Show me the tricorder 3D print",
        memoryOps: [],
        printBlocks: [{ type: "cad_render", projectId: "tricorder", title: "Tricorder" }],
        proposedWorkload: null,
        approvalAction: null,
      });
      return new Response(
        makeSseStream([
          { type: "delta", text: "Here is the Tricorder blueprint straight on the parchment.\n" },
          { type: "delta", text: `${META_MARKER}${meta}` },
          { type: "done" },
        ]),
        { status: 200, headers: { "Content-Type": "text/event-stream" } }
      );
    }
    return new Response(JSON.stringify({ error: "unexpected mock url" }), { status: 404 });
  };
}

test("surfaceContext normalizes URL, PDF filePath, and Boox note metadata", () => {
  const webCtx = normalizeSurfaceContext({ url: "https://example.com/docs", packageName: "com.brave.browser" });
  assert.equal(webCtx.kind, "web");
  assert.equal(webCtx.url, "https://example.com/docs");

  const pdfCtx = normalizeSurfaceContext({
    filePath: "/sdcard/Download/spec.pdf",
    pageNumber: "4",
    totalPages: 22,
  });
  assert.equal(pdfCtx.kind, "pdf");
  assert.equal(pdfCtx.pageNumber, 4);
  assert.match(formatSurfaceContextForPrompt(pdfCtx), /Document File Path: \/sdcard\/Download\/spec\.pdf/);
  assert.match(formatSurfaceContextForPrompt(pdfCtx), /Page: 4 \/ 22/);
});

test("ink stream parser streams ink_delta without leaking META or INCOMPLETE markers", () => {
  const chunks = [];
  const p = createInkStreamParser({ onInkDelta: (d) => chunks.push(d) });
  p.push("Hello there, ");
  p.push("I remember your sketch.\n<<<ME");
  p.push('TA>>>{"transcription":"hi","memoryOps":[]}');
  const res = p.finalize();
  assert.equal(res.incomplete, false);
  assert.equal(chunks.join(""), "Hello there, I remember your sketch.");
  assert.equal(res.inkText, "Hello there, I remember your sketch.");
  assert.equal(res.meta.transcription, "hi");

  const incChunks = [];
  const pInc = createInkStreamParser({ onInkDelta: (d) => incChunks.push(d) });
  pInc.push("<<<INCOM");
  pInc.push("PLETE>>>");
  const resInc = pInc.finalize();
  assert.equal(resInc.incomplete, true);
  assert.equal(incChunks.length, 0);
});

test("SQLite migration, multi-page notebooks, 3-tier memory, zero-filler streaming, and workload approval flow", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "riddles-diary-v2-test-"));
  // Seed legacy snapshots.json + config.json to verify automatic non-destructive migration
  fs.writeFileSync(
    path.join(dataDir, "config.json"),
    JSON.stringify({ idleDelayMs: 1200, gateModel: "pocket-cloud-fast", respondModel: "gemini-pro-orchestrator-neon" }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(dataDir, "snapshots.json"),
    JSON.stringify([
      {
        id: "legacy-1",
        createdAt: "2026-12-07T13:00:00Z",
        surfaceContext: { kind: "diary" },
        response: { transcription: "Legacy note", replyText: "Legacy reply from earlier today." },
      },
    ]),
    "utf8"
  );

  const calls = [];
  let streamMode = "propose_workload";
  const promptMap = new Map();
  const app = createRiddlesDiaryApp({
    port: 0,
    basePath: "/riddles-diary",
    nodeId: "test-host",
    agyHost: "test-host",
    dataDir,
    disableMqtt: true,
    enableWarmWorker: false,
    fetchFn: makeMockFetch(calls, {
      getNextStreamMode: () => streamMode,
      _lastPrompts: promptMap,
    }),
  });

  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}/riddles-diary`;

  try {
    const health = await fetch(`${baseUrl}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.dbReady, true);
    assert.equal(health.fastModel, "gemini-helium-low");
    assert.equal(health.turnCount, 1, "Legacy snapshot migrated into SQLite turns");

    const cfgRes = await fetch(`${baseUrl}/api/config`).then((r) => r.json());
    assert.equal(cfgRes.config.idleDelayMs, 850);
    assert.equal(cfgRes.config.revealWordDelayMs, 110);
    assert.equal(cfgRes.config.paperTheme, "parchment");

    // Multi-page notebook persistence
    const nbData = await fetch(`${baseUrl}/api/notebooks/diary-main`).then((r) => r.json());
    assert.equal(nbData.ok, true);
    const page1Id = nbData.pages[0].id;

    const savedPage = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(page1Id)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        strokes: [{ color: -14871026, width: 4.5, points: [[10, 20], [30, 40]] }],
        blocks: [{ type: "ink_text", text: "Saved ink", worldTop: 120 }],
        scrollY: 42,
      }),
    }).then((r) => r.json());
    assert.equal(savedPage.page.strokes.length, 1);
    assert.equal(savedPage.page.scrollY, 42);

    const newPageRes = await fetch(`${baseUrl}/api/notebooks/diary-main/pages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    }).then((r) => r.json());
    assert.equal(newPageRes.pages.length, 2);
    const page2Id = newPageRes.page.id;

    // Surface isolation: resolving a PDF creates a separate surface notebook
    const pdfSurface = await fetch(`${baseUrl}/api/surface/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ surfaceContext: { filePath: "/sdcard/Books/spec.pdf", pageNumber: 3 } }),
    }).then((r) => r.json());
    assert.notEqual(pdfSurface.notebook.id, "diary-main");

    // Turn 1: fast stream with zero guided-reading filler + memoryOp + proposedWorkload
    const sse1 = await fetch(`${baseUrl}/api/turn-stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        notebookId: "diary-main",
        pageId: page2Id,
        imageBase64: TINY_PNG_B64,
        surfaceContext: { kind: "diary" },
        persona: "diary",
      }),
    });
    const raw1 = await sse1.text();
    assert.equal(BANNED_FILLER_RE.test(raw1), false, "Must NEVER emit guided-reading or thinking filler");
    const ev1 = parseSseEvents(raw1);
    const ink1 = ev1.filter((e) => e.name === "ink_delta").map((e) => e.data.delta).join("");
    assert.match(ink1, /keep quick replies looping/);
    assert.equal(ink1.includes("<<<META>>>"), false);

    const proposedEv = ev1.find((e) => e.name === "workload_proposed");
    assert.ok(proposedEv && proposedEv.data.workload.status === "pending_approval");
    const wlId = proposedEv.data.workload.id;

    // Memory persisted & searchable via FTS5
    const memRes = await fetch(`${baseUrl}/api/memories?notebookId=diary-main&q=fast`).then((r) => r.json());
    assert.ok(memRes.memories.some((m) => /fast ink chat/i.test(m.content)));
    const ftsRes = await fetch(`${baseUrl}/api/memories?notebookId=diary-main&q=looping`).then((r) => r.json());
    assert.ok(ftsRes.matches.some((t) => /keep quick replies looping/i.test(t.replyText)));

    // Turn 2: Incomplete pause emits waiting and zero ink_delta
    streamMode = "incomplete";
    const sseInc = await fetch(`${baseUrl}/api/turn-stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        notebookId: "diary-main",
        pageId: page2Id,
        imageBase64: TINY_PNG_B64,
        allowIncomplete: true,
      }),
    });
    const evInc = parseSseEvents(await sseInc.text());
    assert.ok(evInc.some((e) => e.name === "waiting" && e.data.incomplete === true));
    assert.equal(evInc.filter((e) => e.name === "ink_delta").length, 0);

    // Turn 3: Handwritten "Do it" triggers approvalAction -> async heavy execution -> completed
    streamMode = "approve_handwritten";
    const sseDoIt = await fetch(`${baseUrl}/api/turn-stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        notebookId: "diary-main",
        pageId: page2Id,
        imageBase64: TINY_PNG_B64,
      }),
    });
    const evDoIt = parseSseEvents(await sseDoIt.text());
    const doneDoIt = evDoIt.find((e) => e.name === "done");
    assert.ok(doneDoIt && doneDoIt.data.actedWorkload && doneDoIt.data.actedWorkload.id === wlId);

    // Verify fast-chat prompt saw the active pending_approval workload and legacy memory!
    const doItPrompt = [...promptMap.values()].find((p) => p.includes(wlId));
    assert.ok(doItPrompt, "Prompt must include active pending workload id for handwritten approval");

    await app.workloadRunner.waitAll();
    const wlAfter = await fetch(`${baseUrl}/api/workloads?notebookId=diary-main`).then((r) => r.json());
    const finished = wlAfter.workloads.find((w) => w.id === wlId);
    assert.equal(finished.status, "completed");
    assert.match(finished.resultSummary, /two-tier approval loop/i);

    const page2After = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(page2Id)}`).then((r) => r.json());
    assert.ok(
      page2After.page.blocks.some((b) => b.type === "workload_result" && b.workloadId === wlId),
      "Completed workload result must be saved onto target page"
    );
  } finally {
    await app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("riddles-diary /api/transcribe and voice /api/turn-stream flow", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "riddles-diary-voice-test-"));
  const calls = [];
  let whisperReply = "How should I wire the pogo pins?";
  const app = createRiddlesDiaryApp({
    port: 0,
    basePath: "/riddles-diary",
    nodeId: "test-host",
    agyHost: "test-host",
    dataDir,
    disableMqtt: true,
    enableWarmWorker: false,
    fetchFn: makeMockFetch(calls, { getWhisperText: () => whisperReply }),
  });

  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}/riddles-diary`;

  try {
    const sttOk = await fetch(`${baseUrl}/api/transcribe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        audioBase64: makeToneWavBase64(16000, 250, 8000),
        format: "wav",
        sampleRate: 16000,
      }),
    }).then((r) => r.json());
    assert.equal(sttOk.ok, true);
    assert.equal(sttOk.transcript, "How should I wire the pogo pins?");

    const sttSilentResp = await fetch(`${baseUrl}/api/transcribe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        audioBase64: makeToneWavBase64(16000, 250, 0),
        format: "wav",
        sampleRate: 16000,
      }),
    });
    assert.equal(sttSilentResp.status, 422);

    whisperReply = "[BLANK_AUDIO]";
    const sttBlankResp = await fetch(`${baseUrl}/api/transcribe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        audioBase64: makeToneWavBase64(16000, 250, 8000),
        format: "wav",
        sampleRate: 16000,
      }),
    });
    assert.equal(sttBlankResp.status, 422);

    const voiceSse = await fetch(`${baseUrl}/api/turn-stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        voiceTranscript: "How should I wire the pogo pins?",
        surfaceContext: { kind: "diary", packageName: "com.pocketcloud.riddlesdiary" },
        strokeMeta: { strokeCount: 4, idleMs: 850, measuredStrokeHeightPx: 44, matchedTextSizePx: 55 },
        persona: "diary",
      }),
    });
    assert.equal(voiceSse.status, 200);
    const rawSse = await voiceSse.text();
    assert.equal(BANNED_FILLER_RE.test(rawSse), false);
    const events = parseSseEvents(rawSse);
    const doneEv = events.find((e) => e.name === "done");
    assert.ok(doneEv && doneEv.data.snapshot.voiceTranscript === "How should I wire the pogo pins?");
    assert.equal(doneEv.data.snapshot.strokeMeta.matchedTextSizePx, 55);
  } finally {
    await app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("security guards block cross-site writes, enforce CSP on PNGs, validate print paths, and restrict image_print", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rd-sec-"));
  const app = createRiddlesDiaryApp({
    port: 0,
    disableMqtt: true,
    dataDir,
    enableWarmWorker: false,
    fetchFn: async () => ({
      ok: true,
      headers: { get: () => "application/json" },
      json: async () => ({ ok: true }),
    }),
  });
  const { port } = await app.start();
  const baseUrl = `http://127.0.0.1:${port}/riddles-diary`;

  try {
    // 1. CSRF check: cross-site POST must be blocked with 403
    const csrfRes = await fetch(`${baseUrl}/api/notebooks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Sec-Fetch-Site": "cross-site",
      },
      body: JSON.stringify({ title: "Evil Notebook" }),
    });
    assert.equal(csrfRes.status, 403);

    // 2. Invalid print filename must be rejected with 400
    const badPrintRes = await fetch(`${baseUrl}/api/prints/bad-file.txt`);
    assert.equal(badPrintRes.status, 400);

    // 3. Valid PNG print serves CSP sandbox header
    const pngBuf = Buffer.from(TINY_PNG_B64, "base64");
    const saved = app.store.saveCapturePng("sec-check", pngBuf, "print");
    const okPrintRes = await fetch(`${baseUrl}/api/prints/${encodeURIComponent(saved.filename)}`);
    assert.equal(okPrintRes.status, 200);
    assert.equal(okPrintRes.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.equal(okPrintRes.headers.get("x-content-type-options"), "nosniff");

    // 4. materializePrintBlocks rejects image/svg+xml and external URLs, allows generic RFC1918 raster PNGs
    const seenUrls = [];
    const blocks = await materializePrintBlocks(
      [
        { type: "image_print", title: "External", url: "https://example.com/x.png" },
        { type: "image_print", title: "SVG", url: "http://192.168.1.254/chart.svg" },
        { type: "image_print", title: "LocalPNG", url: "http://192.168.1.254/chart.png" },
      ],
      {
        store: app.store,
        fetchFn: async (url) => {
          seenUrls.push(url);
          if (url.endsWith(".svg")) {
            return {
              ok: true,
              headers: { get: () => "image/svg+xml" },
              arrayBuffer: async () => Buffer.from("<svg/>"),
            };
          }
          return {
            ok: true,
            headers: { get: () => "image/png" },
            arrayBuffer: async () => pngBuf,
          };
        },
      }
    );
    assert.equal(seenUrls.includes("https://example.com/x.png"), false);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].title, "LocalPNG");
  } finally {
    await app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("riddles-diary voice fast-path short-circuits smart-home commands before AGY", async () => {
  assert.equal(stripDiaryWakePrefix("Hey Riddle, turn on the kitchen sink light"), "turn on the kitchen sink light");
  assert.equal(stripDiaryWakePrefix("Tom Riddle: turn off the foyer light"), "turn off the foyer light");
  assert.equal(
    formatVoiceFastReply({ summary: "kitchen sink light -> ON (30%)" }),
    "Kitchen sink light → ON (30%)."
  );

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rd-voice-fast-"));
  const calls = [];
  let voiceMode = "match";
  const app = createRiddlesDiaryApp({
    port: 0,
    basePath: "/riddles-diary",
    nodeId: "test-host",
    agyHost: "test-host",
    dataDir,
    disableMqtt: true,
    enableWarmWorker: false,
    fetchFn: makeMockFetch(calls, {
      handleVoiceCommand: (body) => {
        if (voiceMode === "error500") {
          return new Response(JSON.stringify({ ok: false, error: "agent down" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (voiceMode === "matched_fail") {
          return new Response(JSON.stringify({ ok: false, matched: true, error: "home-hub offline" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        const txt = String((body && body.text) || "");
        const isFoyer = /foyer/i.test(txt);
        return new Response(
          JSON.stringify({
            ok: true,
            matched: true,
            fastPath: true,
            durationMs: 32,
            summary: isFoyer ? "foyer light -> OFF" : "kitchen sink light -> ON",
            intent: {
              kind: "light",
              targetId: isFoyer ? "foyer" : "kitchen_sink",
              label: isFoyer ? "foyer light" : "kitchen sink light",
              state: isFoyer ? "OFF" : "ON",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
    }),
  });

  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}/riddles-diary`;

  try {
    // 1. /api/turn-stream short-circuits with zero AGY / catalog calls
    calls.length = 0;
    const sseResp = await fetch(`${baseUrl}/api/turn-stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        voiceTranscript: "Hey Riddle, turn on the kitchen sink light",
        surfaceContext: { kind: "diary" },
        persona: "diary",
      }),
    });
    assert.equal(sseResp.status, 200);
    const events = parseSseEvents(await sseResp.text());
    const inkDelta = events.filter((e) => e.name === "ink_delta").map((e) => e.data.delta).join("");
    assert.equal(inkDelta, "Kitchen sink light → ON.");
    const doneEv = events.find((e) => e.name === "done");
    assert.ok(doneEv);
    assert.equal(doneEv.data.fastPath, true);
    assert.equal(doneEv.data.response.model, "voice-fast-path");
    assert.equal(doneEv.data.snapshot.voiceTranscript, "Hey Riddle, turn on the kitchen sink light");

    const voiceCall = calls.find((c) => c.url.includes("/api/agy/voice-command"));
    assert.ok(voiceCall);
    assert.equal(voiceCall.body.text, "turn on the kitchen sink light");
    assert.equal(calls.some((c) => c.url.includes("/api/agy/chat")), false);
    assert.equal(calls.some((c) => c.url.includes("/api/agy/models")), false);
    assert.equal(calls.some((c) => c.url.includes("/cad-studio/api/projects")), false);
    assert.equal(calls.some((c) => c.url.includes("/esp-flasher/api/overview")), false);

    // 2. /api/respond also short-circuits cleanly
    calls.length = 0;
    const respJson = await fetch(`${baseUrl}/api/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        voiceTranscript: "Turn off the foyer light",
        surfaceContext: { kind: "diary" },
      }),
    }).then((r) => r.json());
    assert.equal(respJson.ok, true);
    assert.equal(respJson.fastPath, true);
    assert.equal(respJson.response.replyText, "Foyer light → OFF.");
    assert.equal(calls.some((c) => c.url.includes("/api/agy/chat")), false);

    // 3. Matched-but-failed or HTTP 500 falls through cleanly to AGY
    for (const mode of ["matched_fail", "error500"]) {
      voiceMode = mode;
      calls.length = 0;
      const fallbackResp = await fetch(`${baseUrl}/api/turn-stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          voiceTranscript: "Hey Riddle, turn on the kitchen sink light",
          surfaceContext: { kind: "diary" },
        }),
      });
      assert.equal(fallbackResp.status, 200);
      const fbEvents = parseSseEvents(await fallbackResp.text());
      const fbDone = fbEvents.find((e) => e.name === "done");
      assert.ok(fbDone);
      assert.equal(fbDone.data.fastPath, false);
      assert.equal(calls.some((c) => c.url.includes("/api/agy/chat")), true);
    }
  } finally {
    await app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("riddles-diary handwritten ink smart-home commands and cluster_action workloads short-circuit via voice fast-path", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rd-ink-fast-"));
  const calls = [];
  let streamMode = "ink_smarthome";
  const app = createRiddlesDiaryApp({
    port: 0,
    basePath: "/riddles-diary",
    nodeId: "test-host",
    agyHost: "test-host",
    dataDir,
    disableMqtt: true,
    enableWarmWorker: false,
    fetchFn: makeMockFetch(calls, {
      getNextStreamMode: () => streamMode,
      handleVoiceCommand: (body) => {
        const txt = String((body && body.text) || "");
        if (/all lights/i.test(txt)) {
          return new Response(
            JSON.stringify({
              ok: true,
              matched: true,
              fastPath: true,
              durationMs: 28,
              summary: "all lights -> OFF",
              intent: { kind: "light", targetId: "all_lights", label: "all lights", state: "OFF" },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(JSON.stringify({ ok: true, matched: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    }),
  });

  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}/riddles-diary`;

  try {
    // 1. Handwritten ink turn emits smartHomeCommand -> suppresses proposedWorkload & executes fast-path
    calls.length = 0;
    const sseResp = await fetch(`${baseUrl}/api/turn-stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        imageBase64: TINY_PNG_B64,
        surfaceContext: { kind: "diary" },
        persona: "diary",
      }),
    });
    assert.equal(sseResp.status, 200);
    const events = parseSseEvents(await sseResp.text());
    const inkDelta = events.filter((e) => e.name === "ink_delta").map((e) => e.data.delta).join("");
    assert.match(inkDelta, /All lights → OFF\./);
    assert.equal(events.some((e) => e.name === "workload_proposed"), false);
    const doneEv = events.find((e) => e.name === "done");
    assert.ok(doneEv);
    assert.equal(doneEv.data.fastPath, true);
    assert.equal(doneEv.data.proposedWorkload, null);
    assert.ok(calls.some((c) => c.url.includes("/api/agy/voice-command") && c.body.text === "turn off all lights"));

    // 2. Approving a cluster_action workload titled "Turn off all lights" also uses voice-fast-path with zero AGY heavy chat
    calls.length = 0;
    const wl = app.workloadRunner.proposeWorkload({
      notebookId: "diary-main",
      proposal: {
        title: "Turn off all lights",
        kind: "cluster_action",
        prompt: "Turn off all lights",
      },
    });
    const approveRes = await fetch(`${baseUrl}/api/workloads/${encodeURIComponent(wl.id)}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }).then((r) => r.json());
    assert.equal(approveRes.ok, true);
    await app.workloadRunner.waitAll();

    const wlAfter = await fetch(`${baseUrl}/api/workloads?notebookId=diary-main`).then((r) => r.json());
    const completed = wlAfter.workloads.find((w) => w.id === wl.id);
    assert.equal(completed.status, "completed");
    assert.equal(completed.resultSummary, "All lights → OFF.");
    assert.equal(calls.some((c) => c.url.includes("/api/agy/chat")), false);
  } finally {
    await app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("ink-engine low-latency geometry, kinematic prediction, O(1) 2000-point benchmark, and palm rejection", () => {
  const engine = require("../public/ink-engine");
  const {
    computeStrokeWidth,
    computeSegmentCurve,
    predictNextPoints,
    computeDirtyRect,
    LatencyTracker,
    createInkController,
  } = engine;

  // 1. Quadratic midpoint smoothing geometry
  const curve = computeSegmentCurve([0, 0], [10, 20], [30, 10]);
  assert.deepEqual(curve.start, [5, 10]);
  assert.deepEqual(curve.ctrl, [10, 20]);
  assert.deepEqual(curve.end, [20, 15]);

  // 2. Pressure & velocity stroke width modulation
  const lightPen = computeStrokeWidth(2.6, 0.1, 0.2, "pen");
  const heavyPen = computeStrokeWidth(2.6, 0.9, 0.2, "pen");
  assert.ok(heavyPen > lightPen, "Higher pen pressure produces thicker stroke");
  assert.ok(lightPen >= 1.4 && heavyPen <= 4.3);

  // 3. Kinematic prediction: clamps max distance & suppresses overshoot on 90-degree corners
  const straightPred = predictNextPoints([
    [10, 10, 0],
    [30, 10, 4],
    [50, 10, 8],
  ]);
  assert.equal(straightPred.length, 1);
  const dx = straightPred[0][0] - 50;
  assert.ok(dx > 0 && dx <= 28.01, "Straight motion predicts forward clamped <= 28px");

  const cornerPred = predictNextPoints([
    [10, 10, 0],
    [40, 10, 5],
    [40, 40, 10],
  ]);
  assert.equal(cornerPred.length, 0, "Sharp 90-degree corner suppresses prediction overshoot");

  // 4. Dirty rect integer snapping
  const dr = computeDirtyRect([[10.2, 20.8], [24.4, 31.1]], 6, 760, 420);
  assert.deepEqual(dr, { x: 4, y: 14, w: 27, h: 24 });

  // 5. LatencyTracker p50/p95/avg
  const tracker = new LatencyTracker(10);
  for (let i = 1; i <= 10; i++) tracker.record(i * 0.1, i * 0.5);
  const sum = tracker.summary();
  assert.equal(sum.sampleCount, 10);
  assert.ok(sum.p50 >= 0.4 && sum.p50 <= 0.6);
  assert.ok(sum.p95 >= 0.9);

  // 6. Dual-layer controller O(1) 2000-point benchmark + dirty rect + palm rejection
  function makeMockCanvas() {
    const listeners = new Map();
    let rectCalls = 0;
    const stats = {
      beginPath: 0,
      stroke: 0,
      clearRect: 0,
      desyncRequested: false,
      opaqueRequested: false,
      quadraticCurveTo: 0,
    };
    const ctx = {
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "round",
      lineJoin: "round",
      setTransform() {},
      save() {},
      restore() {},
      clearRect() {
        stats.clearRect += 1;
      },
      fillRect() {},
      beginPath() {
        stats.beginPath += 1;
      },
      moveTo() {},
      lineTo() {},
      quadraticCurveTo() {
        stats.quadraticCurveTo += 1;
      },
      arc() {},
      fill() {},
      stroke() {
        stats.stroke += 1;
      },
    };
    return {
      width: 760,
      height: 420,
      stats,
      getRectCalls: () => rectCalls,
      getContext(_type, opts) {
        if (opts && opts.desynchronized) stats.desyncRequested = true;
        if (opts && opts.alpha === false) stats.opaqueRequested = true;
        return ctx;
      },
      getBoundingClientRect() {
        rectCalls += 1;
        return { left: 0, top: 0, width: 760, height: 420 };
      },
      setPointerCapture() {},
      addEventListener(name, fn) {
        listeners.set(name, fn);
      },
      removeEventListener(name) {
        listeners.delete(name);
      },
      dispatch(name, ev) {
        const fn = listeners.get(name);
        if (fn) fn(ev);
      },
    };
  }

  const baseCanvas = makeMockCanvas();
  const liveCanvas = makeMockCanvas();
  let completedCount = 0;
  let latencyUpdates = 0;

  const ctrl = createInkController({
    baseCanvas,
    liveCanvas,
    onStrokeComplete: () => {
      completedCount += 1;
    },
    onLatencyUpdate: () => {
      latencyUpdates += 1;
    },
  });

  assert.equal(baseCanvas.stats.desyncRequested, true, "Base canvas requests desynchronized direct scanout");
  assert.equal(baseCanvas.stats.opaqueRequested, true, "Base canvas requests opaque alpha:false for hardware overlay");
  assert.equal(liveCanvas.stats.desyncRequested, true);
  const rectCallsBefore = baseCanvas.getRectCalls();

  const t0 = performance.now();
  baseCanvas.dispatch("pointerdown", {
    pointerId: 7,
    pointerType: "pen",
    button: 0,
    clientX: 20,
    clientY: 40,
    pressure: 0.6,
    timeStamp: t0,
  });

  for (let i = 1; i <= 2000; i++) {
    const x = 20 + (i % 650);
    const y = 40 + Math.floor(i / 650) * 30 + Math.sin(i * 0.1) * 8;
    baseCanvas.dispatch("pointerrawupdate", {
      pointerId: 7,
      pointerType: "pen",
      clientX: x,
      clientY: y,
      pressure: 0.55 + (i % 5) * 0.05,
      timeStamp: t0 + i * 4,
    });
  }

  baseCanvas.dispatch("pointerup", {
    pointerId: 7,
    pointerType: "pen",
    clientX: 200,
    clientY: 200,
    pressure: 0.4,
    timeStamp: t0 + 8004,
  });
  const totalElapsedMs = performance.now() - t0;

  assert.equal(completedCount, 1);
  assert.equal(latencyUpdates, 1, "DOM latency pill only updates on pen up, never mid-stroke");
  assert.ok(totalElapsedMs / 2000 < 0.5, `Expected < 0.5ms avg per sample, got ${(totalElapsedMs / 2000).toFixed(4)}ms`);
  assert.ok(baseCanvas.getRectCalls() - rectCallsBefore <= 1, "Zero getBoundingClientRect calls during move events");
  assert.ok(baseCanvas.stats.stroke <= 2200, `O(N) base strokes expected, got ${baseCanvas.stats.stroke}`);
  assert.ok(liveCanvas.stats.stroke <= 2200, `O(N) live strokes expected, got ${liveCanvas.stats.stroke}`);
  assert.ok(liveCanvas.stats.clearRect >= 2, "Live overlay clears predicted tail dirty rect and clears on pen up");
  assert.equal(baseCanvas.stats.clearRect, 0, "Confirmed ink on base canvas is never erased mid-stroke");

  // Palm rejection: touch within 900ms of pen must be ignored
  baseCanvas.dispatch("pointerdown", {
    pointerId: 99,
    pointerType: "touch",
    clientX: 300,
    clientY: 300,
    pressure: 0.5,
    timeStamp: performance.now(),
  });
  baseCanvas.dispatch("pointerup", {
    pointerId: 99,
    pointerType: "touch",
    clientX: 300,
    clientY: 300,
    timeStamp: performance.now() + 10,
  });
  assert.equal(completedCount, 1, "Touch within palm-rejection window after pen input must be ignored");
  ctrl.destroy();
});

test("ink-engine wires navigator.ink on pointermove even when pointerrawupdate fires and hides liveCanvas", async () => {
  const engine = require("../public/ink-engine");
  const trailCalls = [];
  const origNav = globalThis.navigator;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      ink: {
        requestPresenter: async () => ({
          updateInkTrailStartPoint(ev, style) {
            trailCalls.push({ type: ev.type, color: style.color });
          },
        }),
      },
    },
  });

  try {
    function makeSimpleCanvas() {
      const listeners = new Map();
      const ctx = {
        fillStyle: "",
        strokeStyle: "",
        lineWidth: 1,
        lineCap: "round",
        lineJoin: "round",
        setTransform() {},
        save() {},
        restore() {},
        clearRect() {},
        fillRect() {},
        beginPath() {},
        moveTo() {},
        lineTo() {},
        quadraticCurveTo() {},
        arc() {},
        fill() {},
        stroke() {},
      };
      return {
        width: 760,
        height: 420,
        hidden: false,
        getContext: () => ctx,
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 760, height: 420 }),
        setPointerCapture() {},
        addEventListener: (n, fn) => listeners.set(n, fn),
        removeEventListener: (n) => listeners.delete(n),
        dispatch: (n, ev) => listeners.get(n) && listeners.get(n)(ev),
      };
    }

    const baseCanvas = makeSimpleCanvas();
    const liveCanvas = makeSimpleCanvas();
    const ctrl = engine.createInkController({ baseCanvas, liveCanvas });
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(liveCanvas.hidden, true, "liveCanvas must hide when DelegatedInkTrailPresenter is active");

    baseCanvas.dispatch("pointerdown", {
      type: "pointerdown",
      pointerId: 1,
      pointerType: "pen",
      button: 0,
      clientX: 10,
      clientY: 10,
      pressure: 0.5,
      timeStamp: 100,
    });
    baseCanvas.dispatch("pointerrawupdate", {
      type: "pointerrawupdate",
      pointerId: 1,
      pointerType: "pen",
      clientX: 20,
      clientY: 20,
      pressure: 0.5,
      timeStamp: 104,
    });
    baseCanvas.dispatch("pointermove", {
      type: "pointermove",
      pointerId: 1,
      pointerType: "pen",
      clientX: 25,
      clientY: 25,
      pressure: 0.5,
      timeStamp: 108,
    });
    baseCanvas.dispatch("pointerup", {
      type: "pointerup",
      pointerId: 1,
      pointerType: "pen",
      clientX: 30,
      clientY: 30,
      pressure: 0.5,
      timeStamp: 112,
    });

    assert.ok(trailCalls.some((c) => c.type === "pointermove"), "updateInkTrailStartPoint must be invoked with pointermove");
    assert.equal(trailCalls.some((c) => c.type === "pointerrawupdate"), false, "Must never pass pointerrawupdate to Ink API");
    ctrl.destroy();
  } finally {
    if (origNav === undefined) {
      delete globalThis.navigator;
    } else {
      Object.defineProperty(globalThis, "navigator", { configurable: true, value: origNav });
    }
  }
});

test("riddles-diary public frontend wires dual-layer ink-engine and latency pill", () => {
  const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
  const appJs = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
  assert.ok(html.includes('id="liveInkCanvas"'), "index.html must include liveInkCanvas overlay");
  assert.ok(html.includes('id="penLatencyPill"'), "index.html must include penLatencyPill HUD");
  assert.ok(html.includes('./ink-engine.js'), "index.html must load ./ink-engine.js");
  assert.ok(appJs.includes("RiddlesInkEngine.createInkController"), "app.js must wire RiddlesInkEngine");
});

test("reconcile recovers orphaned running workloads from saved AGY sessions and is idempotent", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rd-reconcile-"));
  const calls = [];
  let app = null;

  try {
    const { createStore } = require("../lib/store");
    const seedStore = createStore({ dataDir });
    const nb = seedStore.ensureDefaultNotebook();
    const pages = seedStore.listPages(nb.id);
    const pgId = pages[0].id;
    const orphaned = seedStore.createWorkload({
      notebookId: nb.id,
      pageId: pgId,
      title: "Orphaned iPhone 16 Case",
      summary: "Draft an iPhone 16 case in CAD Studio",
      kind: "cad_build",
      prompt: "Create iPhone 16 case",
      status: "running",
    });
    seedStore.updateWorkload(orphaned.id, {
      agyRunId: "run-orphan-1",
      agySessionId: "agy-orphan-1",
    });
    seedStore.close();

    const assistantReplyJson = JSON.stringify({
      summary: "Your iPhone 16 case is finished and verified in CAD Studio.",
      printBlocks: [
        { type: "ink_text", text: "iPhone 16 Case Ready (77.9 x 152.6 x 11.7 mm)" },
        {
          type: "diagram",
          title: "Case Cutouts",
          nodes: [{ id: "n1", label: "Camera" }, { id: "n2", label: "USB-C" }],
          edges: [{ from: "n1", to: "n2", label: "Body" }],
        },
      ],
      memoryOps: [
        { op: "remember", kind: "project", content: "Reconciled iPhone 16 case into Diary" },
      ],
    });

    let releaseSessionFetch;
    const sessionGate = new Promise((resolve) => {
      releaseSessionFetch = resolve;
    });

    app = createRiddlesDiaryApp({
      port: 0,
      basePath: "/riddles-diary",
      nodeId: "test-host",
      agyHost: "test-host",
      dataDir,
      disableMqtt: true,
      enableWarmWorker: false,
      reconcileIntervalMs: 0,
      fetchFn: makeMockFetch(calls, {
        handleGetSession: async (url) => {
          await sessionGate;
          if (url.includes("agy-orphan-1")) {
            return new Response(
              JSON.stringify({
                ok: true,
                session: {
                  id: "agy-orphan-1",
                  activeRunId: "run-followup-2",
                  messages: [
                    { id: "m1", role: "user", text: "Create iPhone 16 case" },
                    { id: "m2", role: "assistant", status: "done", text: assistantReplyJson },
                    { id: "m3", role: "user", text: "follow up message" },
                    { id: "m4", role: "assistant", status: "streaming", text: "" },
                  ],
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }
          return new Response(JSON.stringify({ error: "Not found" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          });
        },
      }),
    });

    const info = await app.start();
    const baseUrl = `http://127.0.0.1:${info.port}/riddles-diary`;
    const ac = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/events`, { signal: ac.signal });
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    const timer = setTimeout(() => ac.abort(), 4000);
    let raw = "";
    let released = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        raw += decoder.decode(value, { stream: true });
        if (!released) {
          released = true;
          releaseSessionFetch();
        }
        if (raw.includes("event: workload_done")) break;
      }
    } finally {
      clearTimeout(timer);
      ac.abort();
    }
    const events = parseSseEvents(raw);
    await app.workloadRunner.waitAll();

    assert.ok(events.some((e) => e.name === "workload_done" && e.data.workload.id === orphaned.id));

    const wlRes = await fetch(`${baseUrl}/api/workloads?notebookId=${encodeURIComponent(nb.id)}`).then((r) => r.json());
    const recovered = wlRes.workloads.find((w) => w.id === orphaned.id);
    assert.equal(recovered.status, "completed");
    assert.match(recovered.resultSummary, /iPhone 16 case is finished/);
    assert.equal(recovered.resultBlocks.length, 2);

    const pageData = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(pgId)}`).then((r) => r.json());
    const wlBlocks = pageData.page.blocks.filter((b) => b.type === "workload_result" && b.workloadId === orphaned.id);
    assert.equal(wlBlocks.length, 1);

    const mems = app.store.listMemories({ notebookId: nb.id });
    assert.ok(mems.some((m) => m.content.includes("Reconciled iPhone 16 case into Diary")));

    // Second reconcile call must be strictly idempotent
    const second = await app.workloadRunner.reconcile();
    assert.equal(second.length, 0);
    const pageData2 = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(pgId)}`).then((r) => r.json());
    assert.equal(
      pageData2.page.blocks.filter((b) => b.type === "workload_result" && b.workloadId === orphaned.id).length,
      1
    );
  } finally {
    if (app) await app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("cad_render resolves id, project_id, fuzzy title, schematic id, emits print_block SSE, and UI supports live print_block", async () => {
  assert.equal(resolveProjectId({ type: "cad_render", id: "iphone-16-protective-case" }), "iphone-16-protective-case");
  assert.equal(resolveProjectId({ type: "cad_render", project_id: "iphone-16-protective-case" }), "iphone-16-protective-case");
  assert.equal(resolveProjectId({ type: "cad_render", projectId: "tricorder" }), "tricorder");

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rd-cad-render-"));
  const calls = [];
  let app = null;

  const customFetch = async (url, init = {}) => {
    const method = init.method || "GET";
    let parsedBody = null;
    if (typeof init.body === "string") {
      try {
        parsedBody = JSON.parse(init.body);
      } catch {}
    }
    calls.push({ url, method, body: parsedBody });

    if (url.endsWith("/cad-studio/api/projects")) {
      return new Response(
        JSON.stringify({
          ok: true,
          projects: [
            {
              id: "iphone-16-protective-case",
              title: "iPhone 16 Protective Case",
              hasBuild: true,
              bbox: { x: 77.92, y: 152.63, z: 11.65 },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (url.endsWith("/cad-studio/api/projects/iphone-16-protective-case")) {
      return new Response(
        JSON.stringify({
          ok: true,
          project: {
            id: "iphone-16-protective-case",
            title: "iPhone 16 Protective Case",
            metrics: {
              bbox: { x: 77.92, y: 152.63, z: 11.65 },
              files: { previewPng: "preview.png", stl: "missing.stl" },
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (url.endsWith("/cad-studio/api/projects/iphone-16-protective-case/files/preview.png")) {
      return new Response(Buffer.from(TINY_PNG_B64, "base64"), {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    }
    if (url.endsWith("/cad-studio/api/projects/iphone-16-protective-case/circuit")) {
      return new Response(
        JSON.stringify({
          ok: true,
          circuit: {
            title: "Case MagSafe Tag",
            components: [
              { id: "c1", label: "NFC Coil" },
              { id: "c2", label: "Controller" },
            ],
            wires: [{ from: "c1", fromPin: "A", to: "c2", toPin: "IN", label: "13.56MHz" }],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (url.includes("/api/agy/chat")) {
      const meta = JSON.stringify({
        transcription: "Show me the iPhone 16 case",
        memoryOps: [],
        printBlocks: [{ type: "cad_render", id: "iphone-16-protective-case", title: "iPhone 16 Protective Case" }],
        proposedWorkload: null,
        approvalAction: null,
      });
      return new Response(
        JSON.stringify({ ok: true, runId: "run-cad-1", sessionId: "sess-cad-1" }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (url.includes("/api/agy/stream/run-cad-1")) {
      const meta = JSON.stringify({
        transcription: "Show me the iPhone 16 case",
        memoryOps: [],
        printBlocks: [{ type: "cad_render", id: "iphone-16-protective-case", title: "iPhone 16 Protective Case" }],
        proposedWorkload: null,
        approvalAction: null,
      });
      return new Response(
        makeSseStream([
          { type: "delta", text: "Here is the protective case render from CAD Studio.\n" },
          { type: "delta", text: `${META_MARKER}${meta}` },
          { type: "done" },
        ]),
        { status: 200, headers: { "Content-Type": "text/event-stream" } }
      );
    }
    return makeMockFetch([], {})(url, init);
  };

  try {
    app = createRiddlesDiaryApp({
      port: 0,
      basePath: "/riddles-diary",
      nodeId: "test-host",
      agyHost: "test-host",
      dataDir,
      disableMqtt: true,
      enableWarmWorker: false,
      reconcileIntervalMs: 0,
      fetchFn: customFetch,
    });
    const info = await app.start();
    const baseUrl = `http://127.0.0.1:${info.port}/riddles-diary`;

    // 1. cad_render with `id` instead of `projectId` in <<<META>>> materializes, emits print_block SSE, persists, and serves /api/prints/*
    const sseResp = await fetch(`${baseUrl}/api/turn-stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        voiceTranscript: "Show me the iPhone 16 case",
        surfaceContext: { kind: "diary" },
      }),
    });
    assert.equal(sseResp.status, 200);
    const events = parseSseEvents(await sseResp.text());
    const printEv = events.find((e) => e.name === "print_block");
    assert.ok(printEv, "Expected print_block SSE event when cad_render uses id");
    assert.equal(printEv.data.block.type, "cad_render");
    assert.equal(printEv.data.block.projectId, "iphone-16-protective-case");
    assert.equal(printEv.data.block.caption, "77.92 x 152.63 x 11.65 mm");
    assert.ok(printEv.data.block.imageFile);

    const doneEv = events.find((e) => e.name === "done");
    assert.ok(doneEv);
    assert.equal(doneEv.data.turn.printBlocks.length, 1);
    assert.equal(doneEv.data.turn.printBlocks[0].imageFile, printEv.data.block.imageFile);

    const printImgRes = await fetch(`${baseUrl}/api/prints/${encodeURIComponent(printEv.data.block.imageFile)}`);
    assert.equal(printImgRes.status, 200);
    assert.equal(printImgRes.headers.get("content-type"), "image/png");

    // 2. Fuzzy title-only cad_render lookup & project_id alias & schematic `id` lookup
    const blocks = await materializePrintBlocks(
      [
        { type: "cad_render", project_id: "iphone-16-protective-case" },
        { type: "cad_render", title: "iPhone 16 Case" },
        { type: "schematic", id: "iphone-16-protective-case" },
      ],
      {
        store: app.store,
        cadStudioUrl: "http://127.0.0.1:3500/cad-studio",
        fetchFn: customFetch,
      }
    );
    assert.equal(blocks.length, 3);
    assert.equal(blocks[0].type, "cad_render");
    assert.equal(blocks[0].projectId, "iphone-16-protective-case");
    assert.equal(blocks[1].type, "cad_render");
    assert.equal(blocks[1].projectId, "iphone-16-protective-case");
    assert.equal(blocks[2].type, "schematic");
    assert.equal(blocks[2].wires.length, 1);

    // 3. Frontend public/app.js handles print_block SSE, imageBase64 fallback, and caption rendering
    const appJs = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
    assert.ok(appJs.includes('evName === "print_block"'), "app.js must handle print_block SSE event");
    assert.ok(appJs.includes("b.imageBase64"), "app.js must fall back to imageBase64 when imageFile is absent");
    assert.ok(appJs.includes("b.caption"), "app.js must render block caption");
  } finally {
    if (app) await app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
