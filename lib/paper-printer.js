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

function resolveProjectId(raw) {
  if (!raw || typeof raw !== "object") return "";
  const cand = raw.projectId || raw.id || raw.project_id || raw.project || raw.slug || "";
  return String(cand || "").trim();
}

function normalizeLookupKey(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

async function findMatchingCadProject(base, query, doFetch) {
  const cleanQuery = String(query || "").trim();
  if (!cleanQuery || typeof doFetch !== "function") return null;
  try {
    const res = await doFetch(`${base}/api/projects`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => ({}));
    const list = Array.isArray(data.projects) ? data.projects : [];
    if (!list.length) return null;

    const lowerQuery = cleanQuery.toLowerCase();
    const normQuery = normalizeLookupKey(cleanQuery);
    const queryTokens = normQuery ? normQuery.split(" ").filter(Boolean) : [];
    const preferBuilt = (a, b) => Number(b.hasBuild !== false) - Number(a.hasBuild !== false);

    const exactId = list.find((p) => p && String(p.id || "").toLowerCase() === lowerQuery);
    if (exactId) return exactId;

    if (normQuery) {
      const exactNorm = list.find(
        (p) => p && (normalizeLookupKey(p.id) === normQuery || normalizeLookupKey(p.title) === normQuery)
      );
      if (exactNorm) return exactNorm;
    }

    if (queryTokens.length) {
      const tokenMatches = list
        .filter((p) => {
          if (!p) return false;
          const haystack = normalizeLookupKey(`${p.id || ""} ${p.title || ""}`);
          return haystack && queryTokens.every((tok) => haystack.includes(tok));
        })
        .sort(preferBuilt);
      if (tokenMatches.length) return tokenMatches[0];
    }
  } catch {}
  return null;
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
      const rawList = Array.isArray(data.projects) ? data.projects : [];
      const list = rawList
        .map((p, idx) => ({ p, idx }))
        .sort((a, b) => {
          const builtDiff = Number(b.p && b.p.hasBuild !== false) - Number(a.p && a.p.hasBuild !== false);
          if (builtDiff !== 0) return builtDiff;
          const ta = a.p && a.p.updatedAt ? Date.parse(a.p.updatedAt) || 0 : 0;
          const tb = b.p && b.p.updatedAt ? Date.parse(b.p.updatedAt) || 0 : 0;
          if (tb !== ta) return tb - ta;
          return a.idx - b.idx;
        })
        .slice(0, 25)
        .map((entry) => entry.p);
      if (list.length) {
        lines.push('Available CAD Studio 3D projects (emit {"type":"cad_render","projectId":"<id>","title":"<title>"} in printBlocks):');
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
  let projectId = resolveProjectId(raw);
  const fallbackQuery = projectId || String((raw && raw.title) || "").trim();
  if (!fallbackQuery || typeof doFetch !== "function") return null;

  const base = cadStudioUrl.replace(/\/+$/, "");
  let projRes = projectId
    ? await doFetch(`${base}/api/projects/${encodeURIComponent(projectId)}`, {
        signal: AbortSignal.timeout(4000),
      }).catch(() => null)
    : null;

  if (!projRes || !projRes.ok) {
    const matched = await findMatchingCadProject(base, fallbackQuery, doFetch);
    if (matched && matched.id) {
      projectId = String(matched.id);
      projRes = await doFetch(`${base}/api/projects/${encodeURIComponent(projectId)}`, {
        signal: AbortSignal.timeout(4000),
      }).catch(() => null);
    }
  }

  if (!projRes || !projRes.ok) {
    console.warn(`[riddles-diary] cad_render project lookup failed for "${fallbackQuery}"`);
    return null;
  }

  const projData = await projRes.json().catch(() => ({}));
  const proj = projData.project || projData;
  const title = String((raw && raw.title) || proj.title || projectId).slice(0, 72);
  const files = (proj && proj.metrics && proj.metrics.files) || {};
  const stlFile = (raw && raw.stlFile) || files.stl || "model.stl";
  const bbox = proj && proj.metrics && proj.metrics.bbox;
  const caption = bbox ? `${bbox.x} x ${bbox.y} x ${bbox.z} mm` : title;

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
          caption,
          imageFile: saved.filename,
          imageBase64: pngBuf.toString("base64"),
          width: 960,
          height: 640,
        };
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  } catch (err) {
    console.warn(
      `[riddles-diary] cad_render STL render failed for "${projectId}": ${err && err.message ? err.message : err}`
    );
  }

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
        caption,
        imageFile: saved.filename,
        imageBase64: pngBuf.toString("base64"),
        width: 960,
        height: 640,
      };
    }
  } catch (err) {
    console.warn(
      `[riddles-diary] cad_render preview fallback failed for "${projectId}": ${err && err.message ? err.message : err}`
    );
  }

  console.warn(`[riddles-diary] cad_render failed to materialize STL or preview for "${projectId}"`);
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
      const schematicProjectId = resolveProjectId(item);
      if (schematicProjectId && (!Array.isArray(item.components) || !item.components.length) && typeof doFetch === "function") {
        try {
          const cRes = await doFetch(
            `${cadStudioUrl.replace(/\/+$/, "")}/api/projects/${encodeURIComponent(schematicProjectId)}/circuit`,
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
  resolveProjectId,
  fetchClusterCatalogContext,
  normalizeDiagramBlock,
  normalizeSchematicBlock,
  materializePrintBlocks,
};
