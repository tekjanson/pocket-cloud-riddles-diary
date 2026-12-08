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
const { materializePrintBlocks } = require("../lib/paper-printer");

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
    if (url.includes("/api/ideas")) {
      return new Response(JSON.stringify({ ok: true, id: "idea-1" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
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
    assert.equal(health.fastModel, "gemini-4-hydrogen-low");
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
