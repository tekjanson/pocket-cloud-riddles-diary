"use strict";

const crypto = require("crypto");
const { loadShared } = require("./shared-loader");

const appKit = loadShared("app-kit");

const BLANK_TRANSCRIPT_RE = /^(?:\[|\()(?:BLANK_AUDIO|MUSIC|NOISE|SILENCE|INAUDIBLE|APPLAUSE)(?:\]|\))$/i;

function isRiffWav(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length >= 12 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WAVE"
  );
}

function findWavDataSlice(buf) {
  if (!isRiffWav(buf)) {
    return { isWav: false, pcm: Buffer.isBuffer(buf) ? buf : Buffer.alloc(0) };
  }
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString("ascii", offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    if (chunkId === "data") {
      const end = Math.min(buf.length, dataStart + chunkSize);
      return { isWav: true, pcm: buf.subarray(dataStart, end) };
    }
    const advance = chunkSize + (chunkSize % 2);
    if (advance <= 0 && chunkSize === 0) {
      offset = dataStart;
    } else {
      offset = dataStart + advance;
    }
  }
  return { isWav: true, pcm: buf.subarray(Math.min(44, buf.length)) };
}

function pcm16ToWavBuffer(pcmBuf, sampleRate = 16000) {
  const pcm = Buffer.isBuffer(pcmBuf) ? pcmBuf : Buffer.from(pcmBuf || "");
  const rate = Math.max(8000, Math.min(48000, Math.round(Number(sampleRate) || 16000)));
  const channels = 1;
  const bitsPerSample = 16;
  const byteRate = rate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function extractPcm16Stats(wavOrPcmBuf, sampleRate = 16000) {
  const { pcm } = findWavDataSlice(wavOrPcmBuf);
  const samples = Math.floor(pcm.length / 2);
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < samples; i++) {
    const s = pcm.readInt16LE(i * 2);
    const abs = s < 0 ? -s : s;
    if (abs > peak) peak = abs;
    sumSq += s * s;
  }
  const rms = samples > 0 ? Math.round(Math.sqrt(sumSq / samples)) : 0;
  const rate = Math.max(8000, Number(sampleRate) || 16000);
  const durationSec = Math.round((samples / rate) * 100) / 100;
  return { samples, durationSec, rms, peak };
}

function createTranscriber({
  whisperUrl = process.env.WHISPER_URL || "http://127.0.0.1:8787/inference",
  clusterAgentUrl = process.env.CLUSTER_AGENT_URL || "http://127.0.0.1:8080",
  fetchFn = null,
} = {}) {
  const cleanWhisperUrl = String(whisperUrl || "").trim();
  const cleanAgentUrl = String(clusterAgentUrl || "http://127.0.0.1:8080").replace(/\/+$/, "");
  const doFetch = fetchFn || global.fetch;

  async function transcribeDirectWhisper(wavBuf) {
    const boundary = `----RiddlesDiaryWhisper${crypto.randomBytes(6).toString("hex")}`;
    const head = Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="audio.wav"\r\n` +
        `Content-Type: audio/wav\r\n\r\n`,
      "utf8"
    );
    const tail = Buffer.from(
      `\r\n--${boundary}\r\n` +
        `Content-Disposition: form-data; name="response_format"\r\n\r\njson\r\n` +
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="temperature"\r\n\r\n0.0\r\n` +
        `--${boundary}--\r\n`,
      "utf8"
    );
    const body = Buffer.concat([head, wavBuf, tail]);
    const t0 = Date.now();
    const res = await doFetch(cleanWhisperUrl, {
      method: "POST",
      headers: {
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
        "Content-Length": String(body.length),
      },
      body,
      signal: AbortSignal.timeout(60000),
    });
    const textRaw = typeof res.text === "function" ? await res.text().catch(() => "") : "";
    if (!res.ok) {
      throw Object.assign(new Error(`Whisper HTTP ${res.status}: ${textRaw.slice(0, 140)}`), {
        statusCode: res.status === 404 ? 404 : 502,
      });
    }
    let parsed = {};
    try {
      parsed = JSON.parse(textRaw);
    } catch {
      parsed = { text: textRaw };
    }
    return {
      transcript: String(parsed.text || parsed.transcript || "").trim(),
      whisperMs: Date.now() - t0,
      provider: "whisper",
    };
  }

  async function transcribeViaAgentWhisper(pcmBuf, sampleRate) {
    const tok = appKit.resolveClusterToken();
    const headers = {
      "Content-Type": "application/octet-stream",
      "X-Sample-Rate": String(sampleRate || 16000),
    };
    if (tok) headers["X-Cluster-Token"] = tok;
    const t0 = Date.now();
    const res = await doFetch(
      `${cleanAgentUrl}/api/agy/whisper?device=riddles-diary&rate=${encodeURIComponent(String(sampleRate || 16000))}&fastPath=0`,
      {
        method: "POST",
        headers,
        body: pcmBuf,
        signal: AbortSignal.timeout(60000),
      }
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        statusCode: res.status === 422 ? 422 : 502,
        error: data.error || `Agent Whisper HTTP ${res.status}`,
      };
    }
    return {
      ok: true,
      transcript: String(data.transcript || data.text || "").trim(),
      whisperMs: data.whisperMs || Date.now() - t0,
      provider: "cluster-agent",
    };
  }

  async function transcribe({ audioBuffer, format = "wav", sampleRate = 16000 } = {}) {
    if (!Buffer.isBuffer(audioBuffer) || audioBuffer.length === 0) {
      return { ok: false, statusCode: 400, error: "Missing audio payload" };
    }
    if (typeof doFetch !== "function") {
      return { ok: false, statusCode: 500, error: "fetch unavailable" };
    }
    const rate = Math.max(8000, Math.min(48000, Math.round(Number(sampleRate) || 16000)));
    const wavBuf = format === "pcm16" || !isRiffWav(audioBuffer)
      ? pcm16ToWavBuffer(audioBuffer, rate)
      : audioBuffer;
    const { pcm } = findWavDataSlice(wavBuf);
    const audioStats = extractPcm16Stats(wavBuf, rate);

    if (audioStats.samples < 1600 || audioStats.peak < 120) {
      return {
        ok: false,
        statusCode: 422,
        error: "No speech detected (audio too quiet)",
        audioStats,
      };
    }

    let result = null;
    let directErr = null;
    if (cleanWhisperUrl) {
      try {
        const direct = await transcribeDirectWhisper(wavBuf);
        result = { ok: true, ...direct };
      } catch (err) {
        directErr = err;
      }
    }

    if (!result && cleanAgentUrl) {
      try {
        const fallback = await transcribeViaAgentWhisper(pcm, rate);
        if (!fallback.ok) {
          return {
            ok: false,
            statusCode: fallback.statusCode || 422,
            error: fallback.error || "No speech detected",
            audioStats,
          };
        }
        result = fallback;
      } catch (err) {
        const msg = directErr ? `${directErr.message}; fallback: ${err.message}` : err.message;
        return { ok: false, statusCode: 502, error: `Transcription failed: ${msg}`, audioStats };
      }
    }

    if (!result) {
      return {
        ok: false,
        statusCode: 502,
        error: `Transcription failed: ${directErr ? directErr.message : "no STT backend configured"}`,
        audioStats,
      };
    }

    const transcript = String(result.transcript || "").replace(/\s+/g, " ").trim();
    if (!transcript || BLANK_TRANSCRIPT_RE.test(transcript)) {
      return {
        ok: false,
        statusCode: 422,
        error: "No speech detected",
        whisperMs: result.whisperMs || null,
        audioStats,
      };
    }

    return {
      ok: true,
      transcript,
      whisperMs: result.whisperMs || null,
      audioStats,
      provider: result.provider,
    };
  }

  return {
    transcribe,
  };
}

module.exports = {
  pcm16ToWavBuffer,
  extractPcm16Stats,
  createTranscriber,
};
