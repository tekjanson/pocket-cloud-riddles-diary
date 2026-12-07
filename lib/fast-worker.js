"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

function isRemoteAgyShim(filePath) {
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(256);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.slice(0, n).toString("utf8").includes("POCKET_CLOUD_AGY_REMOTE_SHIM");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function resolveAgyBinary() {
  if (process.env.AGY_BIN && fs.existsSync(process.env.AGY_BIN)) {
    return process.env.AGY_BIN;
  }
  const home = os.homedir();
  const pathDirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const candidates = [
    path.join(home, ".local", "bin"),
    "/usr/local/bin",
    "/opt/homebrew/bin",
    ...pathDirs,
  ];
  for (const dir of candidates) {
    const full = path.join(dir, "agy");
    try {
      fs.accessSync(full, fs.constants.X_OK);
      if (isRemoteAgyShim(full)) continue;
      return full;
    } catch {}
  }
  return null;
}

function buildWorkerEnv() {
  const home = os.homedir();
  const env = { ...process.env };
  const localBin = path.join(home, ".local", "bin");
  if (!String(env.PATH || "").includes(localBin)) {
    env.PATH = env.PATH ? `${localBin}${path.delimiter}${env.PATH}` : localBin;
  }
  return env;
}

function createFastWorkerPool({
  capturesDir,
  cwd = process.cwd(),
  idleTtlMs = 15 * 60 * 1000,
  enabled = true,
} = {}) {
  const agyBin = enabled ? resolveAgyBinary() : null;
  const workers = new Map();
  let closed = false;

  const reaper = setInterval(() => {
    const now = Date.now();
    for (const [key, w] of workers.entries()) {
      if (!w.busy && now - w.lastUsedAt > idleTtlMs) {
        killWorker(key);
      }
    }
  }, 60000);
  if (typeof reaper.unref === "function") reaper.unref();

  function isAvailable() {
    return Boolean(!closed && enabled && agyBin);
  }

  function killWorker(key) {
    const w = workers.get(key);
    if (!w) return;
    workers.delete(key);
    w.dead = true;
    if (w.activeTurn) {
      w.activeTurn.reject(new Error("Worker terminated"));
      w.activeTurn = null;
    }
    if (w.initReject) {
      w.initReject(new Error("Worker terminated"));
      w.initReject = null;
    }
    try {
      w.child.kill("SIGKILL");
    } catch {}
  }

  function spawnWorker({ key, model, conversationId = "" }) {
    const args = [
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--model",
      model,
      "--effort",
      "low",
      "--disable-slash-commands",
      "--dangerously-skip-permissions",
    ];
    if (capturesDir && fs.existsSync(capturesDir)) {
      args.push("--add-dir", capturesDir);
    }
    if (conversationId) {
      args.push("--conversation", conversationId);
    }

    const child = spawn(agyBin, args, {
      cwd: cwd && fs.existsSync(cwd) ? cwd : os.homedir(),
      env: buildWorkerEnv(),
      stdio: ["pipe", "pipe", "pipe"],
    });

    const worker = {
      key,
      model,
      conversationId: conversationId || "",
      child,
      ready: false,
      busy: false,
      dead: false,
      buf: "",
      stderr: "",
      lastUsedAt: Date.now(),
      initResolve: null,
      initReject: null,
      activeTurn: null,
      isFreshSpawn: true,
    };

    worker.readyPromise = new Promise((resolve, reject) => {
      worker.initResolve = resolve;
      worker.initReject = reject;
      const t = setTimeout(() => {
        if (!worker.ready && !worker.dead) {
          killWorker(key);
          reject(new Error("Fast worker init timeout"));
        }
      }, 10000);
      if (typeof t.unref === "function") t.unref();
      worker._initTimer = t;
    });

    function handleLine(rawLine) {
      const line = rawLine.trim();
      if (!line) return;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }

      if (ev.event === "init") {
        if (ev.conversation_id) worker.conversationId = String(ev.conversation_id);
        worker.ready = true;
        if (worker._initTimer) {
          clearTimeout(worker._initTimer);
          worker._initTimer = null;
        }
        if (worker.initResolve) {
          const r = worker.initResolve;
          worker.initResolve = null;
          worker.initReject = null;
          r(worker);
        }
        return;
      }

      const turn = worker.activeTurn;
      if (!turn) return;

      if (ev.event === "step_update") {
        const su = ev.step_update || {};
        const cid = ev.conversation_id || su.conversation_id;
        if (cid) worker.conversationId = String(cid);
        if (su.step_type === "tool" && su.tool_name && typeof turn.onTool === "function") {
          try {
            turn.onTool({ name: su.tool_name, state: su.state || "ACTIVE" });
          } catch {}
        }
        if (typeof su.text_delta === "string" && su.text_delta.length > 0) {
          turn.text += su.text_delta;
          if (typeof turn.onDelta === "function") {
            try {
              turn.onDelta(su.text_delta);
            } catch {}
          }
        }
        return;
      }

      if (ev.event === "result") {
        const r = ev.result || {};
        if (r.conversation_id) worker.conversationId = String(r.conversation_id);
        const finalText =
          typeof r.response === "string" && r.response.length > turn.text.length ? r.response : turn.text;
        worker.activeTurn = null;
        worker.busy = false;
        worker.lastUsedAt = Date.now();
        worker.isFreshSpawn = false;
        if (r.status === "ERROR" || r.error) {
          turn.reject(new Error(r.error || "Fast worker error"));
        } else {
          turn.resolve({
            text: String(finalText || "").trim(),
            conversationId: worker.conversationId,
            durationSec: typeof r.duration_seconds === "number" ? r.duration_seconds : null,
            model: worker.model,
          });
        }
      }
    }

    child.stdout.on("data", (chunk) => {
      worker.buf += chunk.toString("utf8");
      let nl;
      while ((nl = worker.buf.indexOf("\n")) !== -1) {
        const line = worker.buf.slice(0, nl);
        worker.buf = worker.buf.slice(nl + 1);
        handleLine(line);
      }
    });

    child.stderr.on("data", (chunk) => {
      worker.stderr = (worker.stderr + chunk.toString("utf8")).slice(-1200);
    });

    child.on("close", (code) => {
      worker.dead = true;
      if (workers.get(key) === worker) workers.delete(key);
      if (worker._initTimer) {
        clearTimeout(worker._initTimer);
        worker._initTimer = null;
      }
      if (worker.initReject) {
        const rej = worker.initReject;
        worker.initResolve = null;
        worker.initReject = null;
        rej(new Error(`Fast worker exited (${code}): ${worker.stderr.trim() || "closed"}`));
      }
      if (worker.activeTurn) {
        const t = worker.activeTurn;
        worker.activeTurn = null;
        worker.busy = false;
        t.reject(new Error(`Fast worker exited (${code}): ${worker.stderr.trim() || "closed"}`));
      }
    });

    workers.set(key, worker);
    return worker;
  }

  async function acquireWorker({ notebookId = "diary-main", model, conversationId = "" }) {
    const key = `${notebookId}::${model}`;
    const existing = workers.get(key);
    if (existing && !existing.dead) {
      if (existing.busy) {
        // Pre-empt any stalled turn from a cancelled pen pause
        killWorker(key);
      } else {
        await existing.readyPromise;
        return existing;
      }
    }
    const w = spawnWorker({ key, model, conversationId });
    await w.readyPromise;
    return w;
  }

  async function prewarm({ notebookId = "diary-main", model, conversationId = "" } = {}) {
    if (!isAvailable() || !model) return { ok: false, warm: false };
    const key = `${notebookId}::${model}`;
    const existing = workers.get(key);
    if (existing && !existing.dead) {
      await existing.readyPromise.catch(() => null);
      return { ok: !existing.dead, warm: !existing.dead, conversationId: existing.conversationId };
    }
    try {
      const w = await acquireWorker({ notebookId, model, conversationId });
      return { ok: true, warm: true, conversationId: w.conversationId };
    } catch {
      return { ok: false, warm: false };
    }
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
    if (!isAvailable()) {
      throw new Error("Local agy binary unavailable for warm worker");
    }

    async function executeOnce(convIdToUse) {
      const worker = await acquireWorker({ notebookId, model, conversationId: convIdToUse });
      const wasFresh = worker.isFreshSpawn;
      if (worker.conversationId && typeof onConversationId === "function") {
        try {
          onConversationId(worker.conversationId);
        } catch {}
      }
      worker.busy = true;
      worker.lastUsedAt = Date.now();

      return await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (fn, val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (signal) signal.removeEventListener("abort", onAbort);
          fn(val);
        };

        const onAbort = () => {
          killWorker(worker.key);
          finish(reject, Object.assign(new Error("Turn aborted"), { aborted: true }));
        };

        const timer = setTimeout(() => {
          killWorker(worker.key);
          finish(reject, new Error("Fast worker turn timed out"));
        }, timeoutMs);
        if (typeof timer.unref === "function") timer.unref();

        if (signal) {
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
        }

        worker.activeTurn = {
          text: "",
          onDelta,
          onTool,
          resolve: (res) => {
            if (res.conversationId && typeof onConversationId === "function") {
              try {
                onConversationId(res.conversationId);
              } catch {}
            }
            finish(resolve, { ...res, wasFresh });
          },
          reject: (err) => finish(reject, err),
        };

        try {
          const line = JSON.stringify({
            event: "user",
            message: { role: "user", content: prompt },
          });
          worker.child.stdin.write(line + "\n");
        } catch (err) {
          killWorker(worker.key);
          finish(reject, err);
        }
      });
    }

    try {
      return await executeOnce(conversationId);
    } catch (err) {
      if (err && err.aborted) throw err;
      if (conversationId) {
        // Stale or invalid conversationId — retry fresh once
        killWorker(`${notebookId}::${model}`);
        return await executeOnce("");
      }
      throw err;
    }
  }

  function status() {
    const out = [];
    for (const w of workers.values()) {
      out.push({
        key: w.key,
        model: w.model,
        ready: w.ready,
        busy: w.busy,
        conversationId: w.conversationId || "",
      });
    }
    return out;
  }

  function shutdownAll() {
    closed = true;
    clearInterval(reaper);
    for (const key of [...workers.keys()]) {
      killWorker(key);
    }
  }

  return {
    isAvailable,
    prewarm,
    runTurn,
    status,
    shutdownAll,
  };
}

module.exports = {
  resolveAgyBinary,
  createFastWorkerPool,
};
