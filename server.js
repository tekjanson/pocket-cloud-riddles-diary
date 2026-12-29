"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const { loadShared } = require("./lib/shared-loader");
const { createStore } = require("./lib/store");
const { normalizeSurfaceContext } = require("./lib/surface-context");
const { createAgyPipeline } = require("./lib/agy-pipeline");
const { createTranscriber } = require("./lib/transcribe");
const { deriveSurfaceKey, deriveSurfaceTitle } = require("./lib/memory");
const { createWorkloadRunner } = require("./lib/workload-runner");

const appKit = loadShared("app-kit");
const eventBus = loadShared("event-bus");

const PUBLIC_DIR = path.join(__dirname, "public");
const PKG_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version || "1.0.0";
  } catch {
    return "1.0.0";
  }
})();

function findLatestApkPath() {
  const candidates = [
    path.resolve(__dirname, "../../android-riddles-diary/build/RiddlesDiary.apk"),
    path.join(os.homedir(), ".cluster", "data", "riddles-diary", "RiddlesDiary.apk"),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch {}
  }
  return "";
}

function servePngFile(filePath, req, res) {
  if (!filePath || !fs.existsSync(filePath)) {
    return appKit.sendJson(res, 404, { ok: false, error: "Capture image not found" }, { req });
  }
  const buf = fs.readFileSync(filePath);
  res.writeHead(200, {
    "Content-Type": "image/png",
    "Content-Length": String(buf.length),
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "X-Content-Type-Options": "nosniff",
  });
  return res.end(req.method === "HEAD" ? undefined : buf);
}

function readRawBody(req, maxBytes = 12 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function createRiddlesDiaryApp(opts = {}) {
  const port = opts.port !== undefined ? opts.port : parseInt(process.env.PORT || "4300", 10) || 4300;
  const basePath = appKit.normalizeBasePath(
    opts.basePath !== undefined ? opts.basePath : process.env.BASE_PATH || "/riddles-diary"
  );
  const nodeId = opts.nodeId || process.env.NODE_ID || os.hostname().replace(/\.local$/i, "");
  const agyHost = opts.agyHost || process.env.AGY_HOST || nodeId;
  const clusterAgentUrl = opts.clusterAgentUrl || process.env.CLUSTER_AGENT_URL || "http://127.0.0.1:8080";
  const workspace = opts.workspace || process.env.POCKET_CLOUD_AGY_WORKSPACE || "android-server-cluster-setup";
  const cadStudioUrl = opts.cadStudioUrl || process.env.CAD_STUDIO_URL || "http://127.0.0.1:3500/cad-studio";
  const kgUrl =
    opts.kgUrl !== undefined
      ? opts.kgUrl
      : process.env.KNOWLEDGE_GRAPH_URL !== undefined
        ? process.env.KNOWLEDGE_GRAPH_URL
        : `${String(clusterAgentUrl).replace(/\/+$/, "")}/knowledge-graph`;

  const store = opts.store || createStore({ dataDir: opts.dataDir || null });
  const pipeline =
    opts.pipeline ||
    createAgyPipeline({
      clusterAgentUrl,
      agyHost,
      workspace,
      cadStudioUrl,
      kgUrl: kgUrl === "none" ? "" : kgUrl,
      store,
      fetchFn: opts.fetchFn || null,
      enableWarmWorker: opts.enableWarmWorker,
    });
  const transcriber =
    opts.transcriber ||
    createTranscriber({
      whisperUrl: opts.whisperUrl || process.env.WHISPER_URL || "http://127.0.0.1:8787/inference",
      clusterAgentUrl,
      fetchFn: opts.fetchFn || null,
    });

  const disableMqtt = Boolean(opts.disableMqtt || process.env.DISABLE_MQTT === "1");
  const bus = disableMqtt
    ? null
    : opts.bus ||
      eventBus.createBusClient({
        app: "riddles-diary",
        instanceId: nodeId,
        nodeId,
        version: PKG_VERSION,
        url: `http://127.0.0.1:${port}${basePath}/`,
        capabilities: ["riddles-diary", "paper-ai", "eink-overlay"],
        primaryHost: process.env.MQTT_HOST || undefined,
        fallbackHost: process.env.MQTT_FALLBACK_HOST || undefined,
        port: parseInt(process.env.MQTT_PORT || "1883", 10) || 1883,
        clusterAgentUrl,
        clusterToken: process.env.CLUSTER_TOKEN || "",
        autoDiscover: opts.autoDiscover !== false,
      });

  const sseClients = new Set();

  function broadcastSse(eventName, data) {
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      if (res.writableEnded || res.destroyed) {
        sseClients.delete(res);
        continue;
      }
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  const workloadRunner = createWorkloadRunner({
    store,
    clusterAgentUrl,
    agyHost,
    workspace,
    cadStudioUrl,
    reconcileIntervalMs: opts.reconcileIntervalMs !== undefined ? opts.reconcileIntervalMs : 30000,
    fetchFn: opts.fetchFn || null,
    broadcastSse,
  });

  function resolveTargetNotebookAndPage({ notebookId, pageId, surfaceContext }) {
    const ctx = normalizeSurfaceContext(surfaceContext);
    const surfaceKey = deriveSurfaceKey(ctx);
    let nb = notebookId && notebookId !== "overlay" && notebookId !== "boox-overlay" && notebookId !== "web-simulator"
      ? store.getNotebook(notebookId)
      : null;

    if (!nb && surfaceKey) {
      nb = store.findNotebookBySurfaceKey(surfaceKey);
      if (!nb) {
        nb = store.createNotebook({
          title: deriveSurfaceTitle(ctx),
          kind: "surface",
          surfaceKey,
          paperTheme: store.getConfig().paperTheme || "parchment",
          surfaceContext: ctx,
        });
      }
    }
    if (!nb) {
      nb = store.ensureDefaultNotebook();
    }

    let pg = pageId ? store.getPage(pageId) : null;
    if (pg && pg.notebookId !== nb.id) pg = null;
    if (!pg && surfaceKey) {
      pg = store.findPageBySurfaceKey(nb.id, surfaceKey);
    }
    if (!pg && nb.lastPageId) {
      pg = store.getPage(nb.lastPageId);
    }
    if (!pg) {
      const pages = store.listPages(nb.id);
      pg = pages[0] || store.createPage(nb.id, { title: "Page 1", surfaceKind: ctx.kind, surfaceKey, surfaceContext: ctx });
    }
    return { notebook: nb, page: pg, surfaceKey, surfaceContext: ctx };
  }

  function recordTurnAndSideEffects({
    turnId,
    body,
    saved,
    surfaceContext,
    notebookId,
    pageId,
    surfaceKey,
    voiceTranscript,
    result,
  }) {
    const turn = store.addTurn({
      id: turnId,
      notebookId,
      pageId,
      role: "exchange",
      modality: voiceTranscript ? "voice" : "ink",
      transcription: result.transcription || "",
      voiceTranscript: voiceTranscript || "",
      replyText: result.replyText || "",
      printBlocks: result.printBlocks || [],
      suggestedActions: result.suggestedActions || [],
      surfaceContext,
      strokeMeta: body.strokeMeta || {},
      capturePng: saved.filename || "",
      model: result.model || "",
      latencyMs: result.latencyMs || 0,
      ttftMs: result.ttftMs || 0,
    });

    pipeline.applyPostTurnMemory({
      notebookId,
      pageId,
      surfaceKey,
      turnId: turn.id,
      result,
    });

    let proposedWorkload = null;
    if (result.proposedWorkload) {
      proposedWorkload = workloadRunner.proposeWorkload({
        notebookId,
        pageId,
        turnId: turn.id,
        proposal: result.proposedWorkload,
      });
    }

    let actedWorkload = null;
    let approvalError = "";
    if (result.approvalAction) {
      try {
        if (result.approvalAction.decision === "approve") {
          const out = workloadRunner.approveWorkload(result.approvalAction.workloadId);
          actedWorkload = out.workload;
        } else if (result.approvalAction.decision === "dismiss") {
          actedWorkload = workloadRunner.dismissWorkload(result.approvalAction.workloadId);
        }
      } catch (err) {
        approvalError = err && err.message ? err.message : String(err);
        if (err && typeof console !== "undefined") {
          console.warn(`[riddles-diary] workload ${result.approvalAction.decision} failed: ${approvalError}`);
        }
      }
    }

    const snapshot = store.getSnapshot(turn.id);
    broadcastSse("snapshot", snapshot);
    if (bus && typeof bus.publishEvent === "function") {
      bus.publishEvent("riddles_diary.reply", {
        snapshotId: turn.id,
        notebookId,
        pageId,
        kind: surfaceContext.kind,
        url: surfaceContext.url || null,
        filePath: surfaceContext.filePath || null,
      });
    }

    return { turn, snapshot, proposedWorkload, actedWorkload, ...(approvalError ? { approvalError } : {}) };
  }

  const handleStatic = appKit.createStaticHandler({
    publicDir: PUBLIC_DIR,
    appDir: __dirname,
    basePath,
    cacheControl: "no-cache",
  });

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      const rawPath = urlObj.pathname;

      if (basePath && (rawPath === "/" || rawPath === basePath)) {
        res.writeHead(302, { Location: `${basePath}/` });
        return res.end();
      }

      const p = appKit.stripBasePath(rawPath, basePath);

      if (req.method === "OPTIONS") {
        res.writeHead(204);
        return res.end();
      }

      const sfs = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
      if (sfs === "cross-site" && req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
        return appKit.sendJson(res, 403, { ok: false, error: "Blocked cross-site request" }, { req });
      }

      if (p === "/api/health" && req.method === "GET") {
        const stats = store.getStats();
        const cfg = store.getConfig();
        return appKit.sendJson(
          res,
          200,
          {
            ok: true,
            app: "riddles-diary",
            version: PKG_VERSION,
            nodeId,
            agyHost,
            dbReady: true,
            whisperConfigured: true,
            fastModel: cfg.fastModel,
            heavyModel: cfg.heavyModel,
            warmWorkers: pipeline.getWorkerStatus ? pipeline.getWorkerStatus() : [],
            snapshotCount: stats.turnCount,
            ...stats,
            mqttConnected: Boolean(bus && bus.getSnapshot && bus.getSnapshot().connected),
          },
          { req }
        );
      }

      if (p === "/api/state" && req.method === "GET") {
        const limit = parseInt(urlObj.searchParams.get("limit") || "40", 10) || 40;
        const notebookId = urlObj.searchParams.get("notebookId") || "diary-main";
        const nb = store.getNotebook(notebookId) || store.ensureDefaultNotebook();
        return appKit.sendJson(
          res,
          200,
          {
            ok: true,
            nodeId,
            agyHost,
            config: store.getConfig(),
            notebooks: store.listNotebooks(),
            activeNotebook: nb,
            pages: store.listPages(nb.id),
            memories: store.listMemories({ notebookId: nb.id, limit: 30 }),
            workloads: store.listWorkloads({ notebookId: nb.id, limit: 30 }),
            snapshots: store.listSnapshots(limit),
          },
          { req }
        );
      }

      if (p === "/api/config" && req.method === "GET") {
        return appKit.sendJson(res, 200, { ok: true, config: store.getConfig() }, { req });
      }

      if (p === "/api/apk/latest" && (req.method === "GET" || req.method === "HEAD")) {
        const apkPath = findLatestApkPath();
        if (!apkPath) {
          return appKit.sendJson(res, 404, { ok: false, available: false, error: "APK not built yet" }, { req });
        }
        const st = fs.statSync(apkPath);
        return appKit.sendJson(
          res,
          200,
          {
            ok: true,
            available: true,
            filename: "RiddlesDiary.apk",
            sizeBytes: st.size,
            updatedAt: new Date(st.mtimeMs).toISOString(),
            downloadPath: "./download/RiddlesDiary.apk",
          },
          { req }
        );
      }

      if (p === "/download/RiddlesDiary.apk" && (req.method === "GET" || req.method === "HEAD")) {
        const apkPath = findLatestApkPath();
        if (!apkPath) {
          return appKit.sendJson(res, 404, { ok: false, error: "RiddlesDiary.apk not found" }, { req });
        }
        const st = fs.statSync(apkPath);
        res.writeHead(200, {
          "Content-Type": "application/vnd.android.package-archive",
          "Content-Length": String(st.size),
          "Content-Disposition": 'attachment; filename="RiddlesDiary.apk"',
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        if (req.method === "HEAD") return res.end();
        fs.createReadStream(apkPath).pipe(res);
        return;
      }

      if (p === "/api/config" && req.method === "PUT") {
        const body = await appKit.readJsonBody(req);
        const config = store.updateConfig(body || {});
        broadcastSse("config", config);
        return appKit.sendJson(res, 200, { ok: true, config }, { req });
      }

      if (p === "/api/events" && req.method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Content-Type-Options": "nosniff",
        });
        res.write(": connected\n\n");
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }

      // --- Notebooks & Pages ---
      if (p === "/api/notebooks" && req.method === "GET") {
        return appKit.sendJson(res, 200, { ok: true, notebooks: store.listNotebooks() }, { req });
      }

      if (p === "/api/notebooks" && req.method === "POST") {
        const body = await appKit.readJsonBody(req);
        const nb = store.createNotebook({
          title: body.title || "New Diary",
          kind: body.kind || "diary",
          surfaceKey: body.surfaceKey || "",
          persona: body.persona || store.getConfig().defaultPersona || "diary",
          paperTheme: body.paperTheme || store.getConfig().paperTheme || "parchment",
        });
        const pages = store.listPages(nb.id);
        return appKit.sendJson(res, 201, { ok: true, notebook: nb, pages }, { req });
      }

      const nbWarmMatch = p.match(/^\/api\/notebooks\/([^/]+)\/warm$/);
      if (nbWarmMatch && req.method === "POST") {
        const nbId = decodeURIComponent(nbWarmMatch[1]);
        if (typeof pipeline.prewarmNotebook === "function") {
          pipeline.prewarmNotebook(nbId).catch(() => {});
        }
        return appKit.sendJson(res, 200, { ok: true, warming: true, notebookId: nbId }, { req });
      }

      const nbPagesMatch = p.match(/^\/api\/notebooks\/([^/]+)\/pages$/);
      if (nbPagesMatch && req.method === "GET") {
        const nbId = decodeURIComponent(nbPagesMatch[1]);
        const nb = store.getNotebook(nbId);
        if (!nb) return appKit.sendJson(res, 404, { ok: false, error: "Notebook not found" }, { req });
        return appKit.sendJson(res, 200, { ok: true, pages: store.listPages(nb.id) }, { req });
      }

      if (nbPagesMatch && req.method === "POST") {
        const nbId = decodeURIComponent(nbPagesMatch[1]);
        const body = await appKit.readJsonBody(req);
        const nb = store.getNotebook(nbId);
        if (!nb) return appKit.sendJson(res, 404, { ok: false, error: "Notebook not found" }, { req });
        const page = store.createPage(nb.id, {
          title: body.title || "",
          surfaceKind: body.surfaceKind || (nb.kind === "surface" ? "app" : "diary"),
          surfaceKey: body.surfaceKey || nb.surfaceKey || "",
          surfaceContext: body.surfaceContext || {},
        });
        return appKit.sendJson(res, 201, { ok: true, page, pages: store.listPages(nb.id) }, { req });
      }

      const nbItemMatch = p.match(/^\/api\/notebooks\/([^/]+)$/);
      if (nbItemMatch && req.method === "GET") {
        const nbId = decodeURIComponent(nbItemMatch[1]);
        const nb = store.getNotebook(nbId);
        if (!nb) return appKit.sendJson(res, 404, { ok: false, error: "Notebook not found" }, { req });
        const pages = store.listPages(nb.id);
        const activePage = nb.lastPageId ? store.getPage(nb.lastPageId) : pages[0] ? store.getPage(pages[0].id) : null;
        return appKit.sendJson(
          res,
          200,
          {
            ok: true,
            notebook: nb,
            pages,
            activePage,
            turns: store.listTurns({ notebookId: nb.id, limit: 40 }),
            memories: store.listMemories({ notebookId: nb.id, limit: 30 }),
            workloads: store.listWorkloads({ notebookId: nb.id, limit: 30 }),
          },
          { req }
        );
      }

      if (nbItemMatch && req.method === "PUT") {
        const nbId = decodeURIComponent(nbItemMatch[1]);
        const body = await appKit.readJsonBody(req);
        const updated = store.updateNotebook(nbId, body || {});
        if (!updated) return appKit.sendJson(res, 404, { ok: false, error: "Notebook not found" }, { req });
        return appKit.sendJson(res, 200, { ok: true, notebook: updated }, { req });
      }

      const pageItemMatch = p.match(/^\/api\/pages\/([^/]+)$/);
      if (pageItemMatch && req.method === "GET") {
        const pageId = decodeURIComponent(pageItemMatch[1]);
        const page = store.getPage(pageId);
        if (!page) return appKit.sendJson(res, 404, { ok: false, error: "Page not found" }, { req });
        return appKit.sendJson(
          res,
          200,
          {
            ok: true,
            page,
            notebook: store.getNotebook(page.notebookId),
            turns: store.listTurns({ pageId: page.id, limit: 40 }),
            workloads: store.listWorkloads({ notebookId: page.notebookId, limit: 20 }),
          },
          { req }
        );
      }

      if (pageItemMatch && req.method === "PUT") {
        const pageId = decodeURIComponent(pageItemMatch[1]);
        const body = await appKit.readJsonBody(req, { maxBytes: 12 * 1024 * 1024 });
        const cur = store.getPage(pageId);
        if (!cur) return appKit.sendJson(res, 404, { ok: false, error: "Page not found" }, { req });

        let previewPng = cur.previewPng;
        if (body.previewPngBase64) {
          const saved = store.saveCapturePng(`page-${cur.id}`, body.previewPngBase64, "preview");
          previewPng = saved.filename;
        }
        const page = store.updatePage(pageId, {
          title: body.title,
          strokes: body.strokes,
          blocks: body.blocks,
          scrollY: body.scrollY,
          surfaceContext: body.surfaceContext,
          closingNote: body.closingNote,
          previewPng,
        });
        broadcastSse("page_updated", { notebookId: page.notebookId, pageId: page.id });
        return appKit.sendJson(res, 200, { ok: true, page }, { req });
      }

      if (pageItemMatch && req.method === "DELETE") {
        const pageId = decodeURIComponent(pageItemMatch[1]);
        const ok = store.deletePage(pageId);
        if (!ok) return appKit.sendJson(res, 404, { ok: false, error: "Page not found" }, { req });
        return appKit.sendJson(res, 200, { ok: true, deleted: true }, { req });
      }

      if (p === "/api/surface/resolve" && req.method === "POST") {
        const body = await appKit.readJsonBody(req);
        const resolved = resolveTargetNotebookAndPage({
          notebookId: body.notebookId || "",
          pageId: body.pageId || "",
          surfaceContext: body.surfaceContext || {},
        });
        return appKit.sendJson(
          res,
          200,
          {
            ok: true,
            notebook: resolved.notebook,
            page: resolved.page,
            pages: store.listPages(resolved.notebook.id),
            surfaceKey: resolved.surfaceKey,
            workloads: store.listWorkloads({ notebookId: resolved.notebook.id, limit: 20 }),
          },
          { req }
        );
      }

      // --- Memories ---
      if (p === "/api/memories" && req.method === "GET") {
        const notebookId = urlObj.searchParams.get("notebookId") || null;
        const query = urlObj.searchParams.get("q") || "";
        const memories = store.listMemories({ notebookId, query, limit: 60 });
        const ftsTurns = query ? store.searchTurns(query, { notebookId, limit: 10 }) : [];
        return appKit.sendJson(res, 200, { ok: true, memories, matches: ftsTurns }, { req });
      }

      if (p === "/api/memories" && req.method === "POST") {
        const body = await appKit.readJsonBody(req);
        const mem = store.addMemory({
          scope: body.scope || "notebook",
          notebookId: body.notebookId || "diary-main",
          surfaceKey: body.surfaceKey || "",
          kind: body.kind || "fact",
          content: body.content || "",
          importance: body.importance || 2,
        });
        if (!mem) return appKit.sendJson(res, 400, { ok: false, error: "Memory content required" }, { req });
        return appKit.sendJson(res, 201, { ok: true, memory: mem }, { req });
      }

      const memItemMatch = p.match(/^\/api\/memories\/([^/]+)$/);
      if (memItemMatch && req.method === "DELETE") {
        const ok = store.archiveMemory(decodeURIComponent(memItemMatch[1]));
        if (!ok) return appKit.sendJson(res, 404, { ok: false, error: "Memory not found" }, { req });
        return appKit.sendJson(res, 200, { ok: true, archived: true }, { req });
      }

      // --- Workloads & Approval Flow ---
      if (p === "/api/workloads" && req.method === "GET") {
        const notebookId = urlObj.searchParams.get("notebookId") || null;
        const status = urlObj.searchParams.get("status") || null;
        return appKit.sendJson(
          res,
          200,
          { ok: true, workloads: store.listWorkloads({ notebookId, status, limit: 50 }) },
          { req }
        );
      }

      const wlApproveMatch = p.match(/^\/api\/workloads\/([^/]+)\/approve$/);
      if (wlApproveMatch && req.method === "POST") {
        const wlId = decodeURIComponent(wlApproveMatch[1]);
        const out = workloadRunner.approveWorkload(wlId);
        return appKit.sendJson(res, 202, { ok: true, workload: out.workload }, { req });
      }

      const wlDismissMatch = p.match(/^\/api\/workloads\/([^/]+)\/dismiss$/);
      if (wlDismissMatch && req.method === "POST") {
        const wlId = decodeURIComponent(wlDismissMatch[1]);
        const workload = workloadRunner.dismissWorkload(wlId);
        return appKit.sendJson(res, 200, { ok: true, workload }, { req });
      }

      // --- Legacy Snapshots ---
      if (p === "/api/snapshots" && req.method === "GET") {
        const limit = parseInt(urlObj.searchParams.get("limit") || "40", 10) || 40;
        return appKit.sendJson(res, 200, { ok: true, snapshots: store.listSnapshots(limit) }, { req });
      }

      const snapImgMatch = p.match(/^\/api\/snapshots\/([^/]+)\/image$/);
      if (snapImgMatch && (req.method === "GET" || req.method === "HEAD")) {
        const imgPath = store.getSnapshotImagePath(decodeURIComponent(snapImgMatch[1]));
        return servePngFile(imgPath, req, res);
      }

      const printImgMatch = p.match(/^\/api\/prints\/([^/]+)$/);
      if (printImgMatch && (req.method === "GET" || req.method === "HEAD")) {
        const safeName = path.basename(decodeURIComponent(printImgMatch[1]));
        if (!/^[a-zA-Z0-9._-]+\.png$/.test(safeName)) {
          return appKit.sendJson(res, 400, { ok: false, error: "Invalid print filename" }, { req });
        }
        const capturesRoot = path.resolve(store.capturesDir);
        const printPath = path.resolve(capturesRoot, safeName);
        if (!printPath.startsWith(capturesRoot + path.sep)) {
          return appKit.sendJson(res, 400, { ok: false, error: "Invalid print path" }, { req });
        }
        return servePngFile(printPath, req, res);
      }

      const snapItemMatch = p.match(/^\/api\/snapshots\/([^/]+)$/);
      if (snapItemMatch && req.method === "GET") {
        const snap = store.getSnapshot(decodeURIComponent(snapItemMatch[1]));
        if (!snap) return appKit.sendJson(res, 404, { ok: false, error: "Snapshot not found" }, { req });
        return appKit.sendJson(res, 200, { ok: true, snapshot: snap }, { req });
      }

      if (snapItemMatch && req.method === "DELETE") {
        const ok = store.deleteSnapshot(decodeURIComponent(snapItemMatch[1]));
        if (!ok) return appKit.sendJson(res, 404, { ok: false, error: "Snapshot not found" }, { req });
        return appKit.sendJson(res, 200, { ok: true, deleted: true }, { req });
      }

      if (p === "/api/transcribe" && req.method === "POST") {
        const contentType = String(req.headers["content-type"] || "").toLowerCase();
        let audioBuffer = null;
        let format = "wav";
        let sampleRate = Number(urlObj.searchParams.get("rate") || req.headers["x-sample-rate"] || 16000) || 16000;

        if (contentType.includes("application/json")) {
          const body = await appKit.readJsonBody(req, { maxBytes: 12 * 1024 * 1024 });
          const rawB64 = String(body.audioBase64 || "").trim().replace(/^data:audio\/[a-zA-Z0-9.+-]+;base64,/, "");
          if (rawB64) audioBuffer = Buffer.from(rawB64, "base64");
          format = String(body.format || "wav").toLowerCase();
          if (body.sampleRate) sampleRate = Number(body.sampleRate) || sampleRate;
        } else {
          audioBuffer = await readRawBody(req, 12 * 1024 * 1024);
          if (contentType.includes("pcm")) format = "pcm16";
        }

        if (!audioBuffer || audioBuffer.length === 0) {
          return appKit.sendJson(res, 400, { ok: false, error: "Missing audio payload" }, { req });
        }
        const stt = await transcriber.transcribe({ audioBuffer, format, sampleRate });
        if (!stt.ok) {
          return appKit.sendJson(
            res,
            stt.statusCode || 422,
            { ok: false, error: stt.error || "Transcription failed", audioStats: stt.audioStats || null },
            { req }
          );
        }
        return appKit.sendJson(res, 200, stt, { req });
      }

      if (p === "/api/gate" && req.method === "POST") {
        const body = await appKit.readJsonBody(req, { maxBytes: 12 * 1024 * 1024 });
        const surfaceContext = normalizeSurfaceContext(body.surfaceContext);
        const gateId = `gate-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
        const saved = store.saveCapturePng(gateId, body.imageBase64, "gate");
        const ac = new AbortController();
        req.on("close", () => {
          if (!res.writableEnded) ac.abort();
        });
        const gate = await pipeline.runGate({
          imagePath: saved.filePath,
          surfaceContext,
          strokeMeta: body.strokeMeta || {},
          priorTranscript: body.priorTranscript || "",
          signal: ac.signal,
        });
        const cfg = store.getConfig();
        const shouldRespond =
          gate.thoughtComplete &&
          gate.intent !== "passive_note" &&
          gate.confidence >= cfg.gateConfidenceThreshold;
        const payload = { ok: true, gate, shouldRespond, surfaceContext };
        broadcastSse("gate", payload);
        return appKit.sendJson(res, 200, payload, { req });
      }

      if (p === "/api/respond" && req.method === "POST") {
        const body = await appKit.readJsonBody(req, { maxBytes: 12 * 1024 * 1024 });
        const voiceTranscript = String(body.voiceTranscript || "").trim();
        const resolved = resolveTargetNotebookAndPage({
          notebookId: body.notebookId,
          pageId: body.pageId,
          surfaceContext: body.surfaceContext,
        });
        const turnId = `turn-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
        const saved = body.imageBase64
          ? store.saveCapturePng(turnId, body.imageBase64, "capture")
          : { filename: "", filePath: "" };
        const cfg = store.getConfig();
        const persona = String(body.persona || resolved.notebook.persona || cfg.defaultPersona || "diary");

        const ac = new AbortController();
        req.on("close", () => {
          if (!res.writableEnded) ac.abort();
        });

        const result = await pipeline.runRespond({
          imagePath: saved.filePath,
          surfaceContext: resolved.surfaceContext,
          persona,
          voiceTranscript,
          notebookId: resolved.notebook.id,
          pageId: resolved.page.id,
          signal: ac.signal,
        });

        const recorded = recordTurnAndSideEffects({
          turnId,
          body,
          saved,
          surfaceContext: resolved.surfaceContext,
          notebookId: resolved.notebook.id,
          pageId: resolved.page.id,
          surfaceKey: resolved.surfaceKey,
          voiceTranscript,
          result,
        });

        return appKit.sendJson(
          res,
          200,
          {
            ok: true,
            snapshot: recorded.snapshot,
            turn: recorded.turn,
            response: result,
            fastPath: Boolean(result.fastPath),
            proposedWorkload: recorded.proposedWorkload,
            actedWorkload: recorded.actedWorkload,
          },
          { req }
        );
      }

      if ((p === "/api/turn-stream" || p === "/api/respond-stream") && req.method === "POST") {
        const body = await appKit.readJsonBody(req, { maxBytes: 12 * 1024 * 1024 });
        const voiceTranscript = String(body.voiceTranscript || "").trim();
        const resolved = resolveTargetNotebookAndPage({
          notebookId: body.notebookId,
          pageId: body.pageId,
          surfaceContext: body.surfaceContext,
        });
        const turnId = `turn-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
        const saved = body.imageBase64
          ? store.saveCapturePng(turnId, body.imageBase64, "capture")
          : { filename: "", filePath: "" };
        const cfg = store.getConfig();
        const persona = String(body.persona || resolved.notebook.persona || cfg.defaultPersona || "diary");

        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Content-Type-Options": "nosniff",
        });
        res.write(": stream-open\n\n");

        const sendEvent = (eventName, data) => {
          if (res.writableEnded || res.destroyed) return;
          try {
            res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
          } catch {}
        };

        const ac = new AbortController();
        req.on("close", () => {
          if (!res.writableEnded) ac.abort();
        });

        try {
          const result = await pipeline.runTurnStream({
            imagePath: saved.filePath,
            surfaceContext: resolved.surfaceContext,
            persona,
            voiceTranscript,
            notebookId: resolved.notebook.id,
            pageId: resolved.page.id,
            allowIncomplete: Boolean(body.allowIncomplete),
            signal: ac.signal,
            onInkDelta: (delta) => sendEvent("ink_delta", { delta }),
            onPrintBlock: (block) => sendEvent("print_block", { block }),
          });

          if (result.incomplete) {
            sendEvent("waiting", {
              incomplete: true,
              notebookId: resolved.notebook.id,
              pageId: resolved.page.id,
            });
            return res.end();
          }

          const recorded = recordTurnAndSideEffects({
            turnId,
            body,
            saved,
            surfaceContext: resolved.surfaceContext,
            notebookId: resolved.notebook.id,
            pageId: resolved.page.id,
            surfaceKey: resolved.surfaceKey,
            voiceTranscript,
            result,
          });

          if (recorded.proposedWorkload) {
            sendEvent("workload_proposed", { workload: recorded.proposedWorkload });
          }
          if (recorded.actedWorkload) {
            sendEvent("workload_update", { workload: recorded.actedWorkload });
          }

          sendEvent("done", {
            ok: true,
            turn: recorded.turn,
            snapshot: recorded.snapshot,
            response: result,
            fastPath: Boolean(result.fastPath),
            notebookId: resolved.notebook.id,
            pageId: resolved.page.id,
            proposedWorkload: recorded.proposedWorkload,
            actedWorkload: recorded.actedWorkload,
            ttftMs: result.ttftMs,
            latencyMs: result.latencyMs,
          });
        } catch (err) {
          if (!ac.signal.aborted) {
            sendEvent("error", { ok: false, error: err && err.message ? err.message : String(err) });
          }
        }
        return res.end();
      }

      if (p === "/api/actions" && req.method === "POST") {
        const body = await appKit.readJsonBody(req);
        const snapshot = body.snapshotId ? store.getSnapshot(String(body.snapshotId)) : null;
        const action = body.action || null;
        if (!action || typeof action !== "object") {
          return appKit.sendJson(res, 400, { ok: false, error: "action object required" }, { req });
        }
        const result = await pipeline.executeAction(action, snapshot);
        return appKit.sendJson(res, 200, { ok: true, result }, { req });
      }

      if (req.method === "GET" || req.method === "HEAD") {
        return handleStatic(rawPath, req, res);
      }

      return appKit.sendJson(res, 404, { ok: false, error: "Not found" }, { req });
    } catch (err) {
      const code = err && err.statusCode ? err.statusCode : 500;
      return appKit.sendJson(
        res,
        code,
        { ok: false, error: err && err.message ? err.message : String(err) },
        { req }
      );
    }
  });

  async function start() {
    if (bus && typeof bus.start === "function") bus.start();
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "0.0.0.0", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    if (typeof pipeline.prewarmNotebook === "function") {
      pipeline.prewarmNotebook("diary-main").catch(() => {});
    }
    if (typeof workloadRunner.reconcile === "function") {
      workloadRunner.reconcile().catch(() => {});
    }
    const addr = server.address();
    return { port: addr ? addr.port : port, basePath };
  }

  async function stop() {
    if (workloadRunner && typeof workloadRunner.close === "function") workloadRunner.close();
    for (const res of sseClients) {
      try {
        res.end();
      } catch {}
    }
    sseClients.clear();
    if (typeof pipeline.shutdown === "function") pipeline.shutdown();
    if (bus && !opts.bus && typeof bus.stop === "function") bus.stop();
    await new Promise((resolve) => server.close(resolve));
    if (typeof store.close === "function") store.close();
  }

  return { server, start, stop, store, workloadRunner };
}

if (require.main === module) {
  const app = createRiddlesDiaryApp();
  app.start().then((info) => {
    console.log(`[riddles-diary] listening on :${info.port} (basePath=${info.basePath || "/"})`);
  });
}

module.exports = { createRiddlesDiaryApp };
