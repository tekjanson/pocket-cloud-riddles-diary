"use strict";

const { execFile } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const STL_RENDERER_SCRIPT = path.join(__dirname, "render-stl-blueprint.py");

function runPythonRender(stlPath, outPngPath, title) {
  return new Promise((resolve, reject) => {
    execFile(
      "python3",
      [STL_RENDERER_SCRIPT, stlPath, outPngPath, title || "CAD Model"],
      { timeout: 15000 },
      (err) => {
        if (err) reject(err);
        else resolve();
      }
    );
  });
}

function isAllowedLocalImageUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ""));
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    return /^(127\.0\.0\.1|localhost|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+|.*\.local)$/i.test(
      u.hostname
    );
  } catch {
    return false;
  }
}

async function fetchClusterCatalogContext({
  cadStudioUrl = process.env.CAD_STUDIO_URL || "http://127.0.0.1:3500/cad-studio",
  espFlasherUrl = process.env.ESP_FLASHER_URL || "http://127.0.0.1:3800/esp-flasher",
  fetchFn = null,
} = {}) {
  const doFetch = fetchFn || global.fetch;
  if (typeof doFetch !== "function") return "";
  const lines = [];

  try {
    const res = await doFetch(`${cadStudioUrl.replace(/\/+$/, "")}/api/projects`, {
      signal: AbortSignal.timeout(1500),
    });
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      const list = Array.isArray(data.projects) ? data.projects.slice(0, 10) : [];
      if (list.length) {
        lines.push("Available CAD Studio 3D projects (use id in cad_render / schematic):");
        for (const p of list) {
          const bbox = p.bbox ? `${p.bbox.x}x${p.bbox.y}x${p.bbox.z}mm` : "";
          lines.push(`- ${p.id}: ${p.title || p.id}${bbox ? ` (${bbox})` : ""}`);
        }
      }
    }
  } catch {}

  try {
    const res = await doFetch(`${espFlasherUrl.replace(/\/+$/, "")}/api/overview`, {
      signal: AbortSignal.timeout(1500),
    });
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      const nodes = data && data.scan && Array.isArray(data.scan.nodes) ? data.scan.nodes : [];
      const active = nodes.filter((n) => n && (n.portCount > 0 || (n.esptool && n.esptool.available))).slice(0, 5);
      if (active.length) {
        lines.push(
          `ESP Flasher ready nodes: ${active.map((n) => `${n.nodeId}(ports=${n.portCount || 0})`).join(", ")}`
        );
      }
    }
  } catch {}

  return lines.join("\n");
}

function normalizeDiagramBlock(raw) {
  if (!raw || typeof raw !== "object") return null;
  const nodes = Array.isArray(raw.nodes)
    ? raw.nodes
        .filter((n) => n && typeof n === "object" && n.label)
        .slice(0, 12)
        .map((n, i) => ({
          id: String(n.id || `n${i + 1}`),
          label: String(n.label).slice(0, 48),
          x: Number.isFinite(Number(n.x)) ? Number(n.x) : (i % 3) * 0.32 + 0.16,
          y: Number.isFinite(Number(n.y)) ? Number(n.y) : Math.floor(i / 3) * 0.35 + 0.22,
        }))
    : [];
  if (!nodes.length) return null;
  const ids = new Set(nodes.map((n) => n.id));
  const edges = Array.isArray(raw.edges)
    ? raw.edges
        .filter((e) => e && ids.has(String(e.from)) && ids.has(String(e.to)))
        .slice(0, 16)
        .map((e) => ({
          from: String(e.from),
          to: String(e.to),
          label: e.label ? String(e.label).slice(0, 28) : "",
        }))
    : [];
  return {
    type: "diagram",
    title: raw.title ? String(raw.title).slice(0, 64) : "Diagram",
    nodes,
    edges,
  };
}

function normalizeSchematicBlock(raw) {
  if (!raw || typeof raw !== "object") return null;
  const components = Array.isArray(raw.components)
    ? raw.components
        .filter((c) => c && typeof c === "object" && (c.label || c.name || c.id))
        .slice(0, 10)
        .map((c, i) => ({
          id: String(c.id || `c${i + 1}`),
          label: String(c.label || c.name || c.id).slice(0, 40),
          pins: Array.isArray(c.pins) ? c.pins.slice(0, 8).map((p) => String(p).slice(0, 20)) : [],
          x: Number.isFinite(Number(c.x)) ? Number(c.x) : i % 2 === 0 ? 0.22 : 0.78,
          y: Number.isFinite(Number(c.y)) ? Number(c.y) : Math.floor(i / 2) * 0.34 + 0.22,
        }))
    : [];
  if (!components.length) return null;
  const ids = new Set(components.map((c) => c.id));
  const wires = Array.isArray(raw.wires)
    ? raw.wires
        .filter((w) => w && ids.has(String(w.from)) && ids.has(String(w.to)))
        .slice(0, 20)
        .map((w) => ({
          from: String(w.from),
          fromPin: w.fromPin ? String(w.fromPin).slice(0, 20) : "",
          to: String(w.to),
          toPin: w.toPin ? String(w.toPin).slice(0, 20) : "",
          label: w.label ? String(w.label).slice(0, 28) : "",
        }))
    : [];
  return {
    type: "schematic",
    title: raw.title ? String(raw.title).slice(0, 64) : "Wiring Schematic",
    components,
    wires,
  };
}

async function materializeCadRender(raw, { store, cadStudioUrl, fetchFn }) {
  const doFetch = fetchFn || global.fetch;
  const projectId = String(raw.projectId || "").trim();
  if (!projectId || typeof doFetch !== "function") return null;

  const base = cadStudioUrl.replace(/\/+$/, "");
  const projRes = await doFetch(`${base}/api/projects/${encodeURIComponent(projectId)}`, {
    signal: AbortSignal.timeout(4000),
  });
  if (!projRes.ok) return null;
  const projData = await projRes.json().catch(() => ({}));
  const proj = projData.project || projData;
  const title = String(raw.title || proj.title || projectId).slice(0, 72);
  const files = (proj && proj.metrics && proj.metrics.files) || {};
  const stlFile = raw.stlFile || files.stl || "model.stl";

  try {
    const stlUrl = `${base}/api/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(stlFile)}`;
    const stlRes = await doFetch(stlUrl, { signal: AbortSignal.timeout(8000) });
    if (stlRes.ok) {
      const stlBuf = Buffer.from(await stlRes.arrayBuffer());
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rd-cad-"));
      const stlPath = path.join(tmpDir, "model.stl");
      const outPng = path.join(tmpDir, "blueprint.png");
      try {
        fs.writeFileSync(stlPath, stlBuf);
        await runPythonRender(stlPath, outPng, title);
        const pngBuf = fs.readFileSync(outPng);
        const id = `print-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
        const saved = store.saveCapturePng(id, pngBuf, "print");
        return {
          type: "cad_render",
          projectId,
          title,
          caption: proj.metrics && proj.metrics.bbox
            ? `${proj.metrics.bbox.x} x ${proj.metrics.bbox.y} x ${proj.metrics.bbox.z} mm`
            : title,
          imageFile: saved.filename,
          imageBase64: pngBuf.toString("base64"),
          width: 960,
          height: 640,
        };
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  } catch {}

  const previewFile = files.previewPng || "preview.png";
  try {
    const pUrl = `${base}/api/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(previewFile)}`;
    const pRes = await doFetch(pUrl, { signal: AbortSignal.timeout(5000) });
    if (pRes.ok) {
      const pngBuf = Buffer.from(await pRes.arrayBuffer());
      const id = `print-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
      const saved = store.saveCapturePng(id, pngBuf, "print");
      return {
        type: "cad_render",
        projectId,
        title,
        caption: title,
        imageFile: saved.filename,
        imageBase64: pngBuf.toString("base64"),
        width: 960,
        height: 640,
      };
    }
  } catch {}

  return null;
}

async function materializePrintBlocks(
  rawBlocks,
  {
    store,
    cadStudioUrl = process.env.CAD_STUDIO_URL || "http://127.0.0.1:3500/cad-studio",
    fetchFn = null,
  } = {}
) {
  if (!Array.isArray(rawBlocks) || !rawBlocks.length) return [];
  const doFetch = fetchFn || global.fetch;
  const out = [];

  for (const item of rawBlocks.slice(0, 6)) {
    if (!item || typeof item !== "object") continue;
    const type = String(item.type || "").trim();

    if (type === "ink_text" && item.text) {
      out.push({ type: "ink_text", text: String(item.text).trim() });
    } else if (type === "diagram") {
      const diag = normalizeDiagramBlock(item);
      if (diag) out.push(diag);
    } else if (type === "schematic") {
      let src = item;
      if (item.projectId && (!Array.isArray(item.components) || !item.components.length) && typeof doFetch === "function") {
        try {
          const cRes = await doFetch(
            `${cadStudioUrl.replace(/\/+$/, "")}/api/projects/${encodeURIComponent(String(item.projectId))}/circuit`,
            { signal: AbortSignal.timeout(3000) }
          );
          if (cRes.ok) {
            const cData = await cRes.json().catch(() => ({}));
            if (cData.circuit) {
              src = {
                title: item.title || cData.circuit.title || "Circuit Schematic",
                components: cData.circuit.components || cData.circuit.nodes || [],
                wires: cData.circuit.wires || cData.circuit.connections || [],
              };
            }
          }
        } catch {}
      }
      const sch = normalizeSchematicBlock(src);
      if (sch) out.push(sch);
    } else if (type === "cad_render") {
      const rendered = await materializeCadRender(item, { store, cadStudioUrl, fetchFn });
      if (rendered) out.push(rendered);
    } else if (type === "image_print" && isAllowedLocalImageUrl(item.url) && typeof doFetch === "function") {
      try {
        const res = await doFetch(String(item.url), { signal: AbortSignal.timeout(5000) });
        if (res.ok) {
          const ct = String(
            res.headers && typeof res.headers.get === "function" ? res.headers.get("content-type") || "" : ""
          ).toLowerCase();
          if (ct && !/^image\/(?:png|jpeg|webp)\b/.test(ct)) {
            continue;
          }
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length === 0 || buf.length > 5 * 1024 * 1024) {
            continue;
          }
          const id = `print-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
          const saved = store.saveCapturePng(id, buf, "print");
          out.push({
            type: "image_print",
            title: String(item.title || "Printed Graphic").slice(0, 72),
            imageFile: saved.filename,
            imageBase64: buf.toString("base64"),
          });
        }
      } catch {}
    }
  }

  return out;
}

module.exports = {
  fetchClusterCatalogContext,
  normalizeDiagramBlock,
  normalizeSchematicBlock,
  materializePrintBlocks,
};
