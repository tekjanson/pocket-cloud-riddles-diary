"use strict";

const VALID_KINDS = new Set(["web", "pdf", "boox_note", "diary", "app"]);

function cleanStr(val, maxLen = 512) {
  if (val == null) return "";
  return String(val).replace(/\0/g, "").trim().slice(0, maxLen);
}

function cleanInt(val) {
  if (val == null || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? Math.round(n) : null;
}

function inferKind(raw) {
  const explicit = cleanStr(raw.kind, 32).toLowerCase();
  if (VALID_KINDS.has(explicit)) return explicit;
  if (cleanStr(raw.url, 2048)) return "web";
  if (cleanStr(raw.filePath, 1024)) return "pdf";
  if (cleanStr(raw.ksyncDocId, 128)) return "boox_note";
  if (/kreader|pdf|ebook|adobe\.reader|readera/i.test(cleanStr(raw.packageName, 128))) return "pdf";
  if (/onyx\.android\.note/i.test(cleanStr(raw.packageName, 128))) return "boox_note";
  if (/riddlesdiary/i.test(cleanStr(raw.packageName, 128))) return "diary";
  return "app";
}

function normalizeSurfaceContext(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const kind = inferKind(src);
  return {
    kind,
    packageName: cleanStr(src.packageName, 160),
    appName: cleanStr(src.appName, 160),
    activityName: cleanStr(src.activityName, 200),
    windowTitle: cleanStr(src.windowTitle, 240),
    url: cleanStr(src.url, 2048),
    pageTitle: cleanStr(src.pageTitle, 240),
    filePath: cleanStr(src.filePath, 1024),
    docTitle: cleanStr(src.docTitle, 240),
    pageNumber: cleanInt(src.pageNumber),
    totalPages: cleanInt(src.totalPages),
    ksyncDocId: cleanStr(src.ksyncDocId, 128),
    nearbyText: cleanStr(src.nearbyText || src.visibleText || src.selectedText || src.excerpt, 2400),
    viewportWidth: cleanInt(src.viewportWidth),
    viewportHeight: cleanInt(src.viewportHeight),
  };
}

function formatSurfaceContextForPrompt(raw) {
  const ctx = normalizeSurfaceContext(raw);
  const lines = [`Surface Kind: ${ctx.kind}`];
  if (ctx.appName || ctx.packageName) {
    lines.push(`App: ${[ctx.appName, ctx.packageName].filter(Boolean).join(" ")}`);
  }
  if (ctx.activityName) lines.push(`Activity: ${ctx.activityName}`);
  if (ctx.windowTitle) lines.push(`Window Title: ${ctx.windowTitle}`);
  if (ctx.url) lines.push(`URL: ${ctx.url}`);
  if (ctx.pageTitle) lines.push(`Page Title: ${ctx.pageTitle}`);
  if (ctx.filePath) lines.push(`Document File Path: ${ctx.filePath}`);
  if (ctx.docTitle) lines.push(`Document Title: ${ctx.docTitle}`);
  if (ctx.pageNumber != null) {
    lines.push(
      ctx.totalPages != null
        ? `Page: ${ctx.pageNumber} / ${ctx.totalPages}`
        : `Page: ${ctx.pageNumber}`
    );
  }
  if (ctx.ksyncDocId) lines.push(`Boox ksyncDocId: ${ctx.ksyncDocId}`);
  if (ctx.viewportWidth && ctx.viewportHeight) {
    lines.push(`Viewport: ${ctx.viewportWidth}x${ctx.viewportHeight}`);
  }
  if (ctx.nearbyText) {
    lines.push(`Visible UI Text Near Strokes:\n"""\n${ctx.nearbyText}\n"""`);
  }
  return lines.join("\n");
}

module.exports = {
  VALID_KINDS,
  normalizeSurfaceContext,
  formatSurfaceContextForPrompt,
};
