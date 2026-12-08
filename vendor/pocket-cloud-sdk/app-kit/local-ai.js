"use strict";

const http = require("http");
const https = require("https");
const { getEndpoint } = require("./site-config");

function requestJson(urlStr, { method = "GET", headers = {}, body = null, timeoutMs = 4000 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (err) {
      return reject(err);
    }
    const mod = parsed.protocol === "https:" ? https : http;
    const reqHeaders = { Accept: "application/json", ...headers };
    let payload = null;
    if (body !== null && body !== undefined) {
      payload = typeof body === "string" ? body : JSON.stringify(body);
      if (!reqHeaders["Content-Type"]) reqHeaders["Content-Type"] = "application/json";
      reqHeaders["Content-Length"] = String(Buffer.byteLength(payload));
    }
    const req = mod.request(parsed, { method, headers: reqHeaders, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let data = null;
        try {
          data = text ? JSON.parse(text) : {};
        } catch {
          data = text;
        }
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          data,
        });
      });
    });
    req.on("timeout", () => req.destroy(new Error(`Timeout after ${timeoutMs}ms (${urlStr})`)));
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function parseJsonLoose(raw) {
  if (raw && typeof raw === "object") return raw;
  const text = String(raw || "").trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {}
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenced) {
    try {
      return JSON.parse(fenced[1]);
    } catch {}
  }
  const objMatch = text.match(/\{[\s\S]*\}/);
  if (objMatch) {
    try {
      return JSON.parse(objMatch[0]);
    } catch {}
  }
  return null;
}

/**
 * Create a fail-open HTTP client for Pocket Cloud's local GPU AI services (Ollama, CUDA Whisper, Kokoro TTS).
 */
function createLocalAiClient(opts = {}) {
  const ollamaUrl = String(
    opts.ollamaUrl || process.env.LOCAL_AI_URL || process.env.OLLAMA_URL || getEndpoint("ollamaUrl", "http://127.0.0.1:11434")
  )
    .trim()
    .replace(/\/+$/, "");
  const whisperUrl = String(
    opts.whisperUrl || process.env.LOCAL_WHISPER_URL || process.env.WHISPER_URL || getEndpoint("whisperUrl", "http://127.0.0.1:8787/inference")
  ).trim();
  const ttsUrl = String(opts.ttsUrl || process.env.LOCAL_TTS_URL || getEndpoint("ttsUrl", "http://127.0.0.1:8880"))
    .trim()
    .replace(/\/+$/, "");

  async function health({ timeoutMs = 2500 } = {}) {
    const check = async (name, url, extract) => {
      const t0 = Date.now();
      try {
        const res = await requestJson(url, { method: "GET", timeoutMs });
        const latencyMs = Date.now() - t0;
        if (!res.ok) {
          return { ok: false, status: res.status, latencyMs, error: `HTTP ${res.status}` };
        }
        return { ok: true, status: res.status, latencyMs, ...(extract ? extract(res.data) : {}) };
      } catch (err) {
        return {
          ok: false,
          status: 0,
          latencyMs: Date.now() - t0,
          error: err && err.message ? err.message : `${name} unreachable`,
        };
      }
    };

    const whisperHealthUrl = whisperUrl.replace(/\/inference(?:\?.*)?$/, "/health");
    const [ollama, whisper, tts] = await Promise.all([
      check("ollama", `${ollamaUrl}/api/tags`, (d) => ({
        models: Array.isArray(d && d.models) ? d.models.map((m) => m.name) : [],
      })),
      check("whisper", whisperHealthUrl, (d) => ({
        statusText: (d && d.status) || "ok",
      })),
      check("tts", `${ttsUrl}/v1/audio/voices`, (d) => ({
        voices: Array.isArray(d && d.voices) ? d.voices.length : 0,
      })),
    ]);

    return {
      ok: Boolean(ollama.ok || whisper.ok || tts.ok),
      ollamaUrl,
      whisperUrl,
      ttsUrl,
      ollama,
      whisper,
      tts,
    };
  }

  async function embed(text, { model = "nomic-embed-text", timeoutMs = 5000 } = {}) {
    const input = String(text || "").trim();
    if (!input) return { ok: false, vector: null, dims: 0, latencyMs: 0, model, error: "Empty text" };
    const t0 = Date.now();
    try {
      const res = await requestJson(`${ollamaUrl}/api/embeddings`, {
        method: "POST",
        body: { model, prompt: input },
        timeoutMs,
      });
      const latencyMs = Date.now() - t0;
      const vector = res.data && Array.isArray(res.data.embedding) ? res.data.embedding : null;
      if (!res.ok || !vector || vector.length === 0) {
        return {
          ok: false,
          vector: null,
          dims: 0,
          latencyMs,
          model,
          error: (res.data && res.data.error) || `HTTP ${res.status}`,
        };
      }
      return { ok: true, vector, dims: vector.length, latencyMs, model };
    } catch (err) {
      return {
        ok: false,
        vector: null,
        dims: 0,
        latencyMs: Date.now() - t0,
        model,
        error: err && err.message ? err.message : "Embedding failed",
      };
    }
  }

  async function extractJson({ system = "", prompt = "", model = "qwen2.5:3b", timeoutMs = 8000 } = {}) {
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) return { ok: false, data: null, latencyMs: 0, tokPerSec: null, model, error: "Empty prompt" };
    const messages = [];
    if (system) messages.push({ role: "system", content: String(system) });
    messages.push({ role: "user", content: cleanPrompt });

    const t0 = Date.now();
    try {
      const res = await requestJson(`${ollamaUrl}/api/chat`, {
        method: "POST",
        body: {
          model,
          stream: false,
          format: "json",
          messages,
        },
        timeoutMs,
      });
      const latencyMs = Date.now() - t0;
      const content = res.data && res.data.message ? res.data.message.content : "";
      const parsed = parseJsonLoose(content);
      const evalCount = Number(res.data && res.data.eval_count) || 0;
      const evalDurationNs = Number(res.data && res.data.eval_duration) || 0;
      const tokPerSec =
        evalCount > 0 && evalDurationNs > 0 ? Number((evalCount / (evalDurationNs / 1e9)).toFixed(1)) : null;

      if (!res.ok || !parsed) {
        return {
          ok: false,
          data: null,
          latencyMs,
          tokPerSec,
          model,
          error: (res.data && res.data.error) || `Invalid JSON response (HTTP ${res.status})`,
        };
      }
      return { ok: true, data: parsed, latencyMs, tokPerSec, model };
    } catch (err) {
      return {
        ok: false,
        data: null,
        latencyMs: Date.now() - t0,
        tokPerSec: null,
        model,
        error: err && err.message ? err.message : "Local JSON extraction failed",
      };
    }
  }

  return {
    ollamaUrl,
    whisperUrl,
    ttsUrl,
    health,
    embed,
    extractJson,
  };
}

module.exports = {
  createLocalAiClient,
};
