(function (root, factory) {
  "use strict";
  const api = factory(root);
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === "object") {
    root.RiddlesInkEngine = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  "use strict";

  const LOGICAL_WIDTH = 760;
  const LOGICAL_HEIGHT = 420;
  const MIN_DIST_SQ = 0.75;
  const DEFAULT_COLOR = "#1e1610";
  const DEFAULT_WIDTH = 2.6;
  const PALM_REJECT_MS = 900;
  const DEFAULT_PREDICT_LOOKAHEAD_MS = 20;
  const MAX_PREDICT_DIST = 28;

  const OPAQUE_THEME_PALETTE = {
    parchment: {
      center: "#f0da9f",
      mid: "#ead094",
      edge: "#ceaa66",
      line: "rgba(154, 114, 58, 0.45)",
      margin: "rgba(148, 66, 46, 0.35)",
    },
    aged_gold: {
      center: "#e9c97f",
      mid: "#e0ba68",
      edge: "#bd9143",
      line: "rgba(140, 100, 44, 0.48)",
      margin: "rgba(138, 56, 38, 0.38)",
    },
    ivory: {
      center: "#faf4e4",
      mid: "#f1e6ca",
      edge: "#dfd0ab",
      line: "rgba(166, 146, 114, 0.4)",
      margin: "rgba(166, 92, 74, 0.3)",
    },
  };

  const DEFAULT_THEME_PALETTE = {
    parchment: { bg: "#ead094", line: "rgba(154, 114, 58, 0.45)", margin: "rgba(148, 66, 46, 0.35)" },
    aged_gold: { bg: "#e0ba68", line: "rgba(140, 100, 44, 0.48)", margin: "rgba(138, 56, 38, 0.38)" },
    ivory: { bg: "#f1e6ca", line: "rgba(166, 146, 114, 0.4)", margin: "rgba(166, 92, 74, 0.3)" },
  };

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function nowMs() {
    if (root && root.performance && typeof root.performance.now === "function") {
      return root.performance.now();
    }
    return Date.now();
  }

  /**
   * Modulates stroke width using stylus pressure or subtle velocity taper.
   */
  function computeStrokeWidth(baseWidth, pressure, velocityPxPerMs, pointerType) {
    const base = Number.isFinite(baseWidth) && baseWidth > 0 ? baseWidth : DEFAULT_WIDTH;
    const isPen = pointerType === "pen";
    const hasRealPressure = Number.isFinite(pressure) && pressure > 0 && Math.abs(pressure - 0.5) > 0.001;
    if (isPen && hasRealPressure) {
      const factor = clamp(0.55 + pressure * 1.1, 0.55, 1.65);
      return Math.round(base * factor * 100) / 100;
    }
    const v = Number.isFinite(velocityPxPerMs) && velocityPxPerMs > 0 ? velocityPxPerMs : 0;
    const taper = clamp(1.08 - v * 0.14, 0.78, 1.12);
    return Math.round(base * taper * 100) / 100;
  }

  /**
   * Computes O(1) quadratic Bezier midpoint curve endpoints for three consecutive points.
   */
  function computeSegmentCurve(p0, p1, p2) {
    if (!p0 || !p1 || !p2) return null;
    const mid01 = [(p0[0] + p1[0]) * 0.5, (p0[1] + p1[1]) * 0.5];
    const mid12 = [(p1[0] + p2[0]) * 0.5, (p1[1] + p2[1]) * 0.5];
    return {
      start: mid01,
      ctrl: [p1[0], p1[1]],
      end: mid12,
    };
  }

  /**
   * Predicts ephemeral lookahead points from native predicted events or damped kinematics.
   */
  function predictNextPoints(recentPoints, opts = {}) {
    const maxW = Number.isFinite(opts.maxWidth) ? opts.maxWidth : LOGICAL_WIDTH;
    const maxH = Number.isFinite(opts.maxHeight) ? opts.maxHeight : LOGICAL_HEIGHT;
    const nativePredicted = Array.isArray(opts.nativePredicted) ? opts.nativePredicted : null;
    if (nativePredicted && nativePredicted.length > 0 && recentPoints && recentPoints.length > 0) {
      const last = recentPoints[recentPoints.length - 1];
      const out = [];
      let prevX = last[0];
      let prevY = last[1];
      let totalDist = 0;
      for (let i = 0; i < nativePredicted.length && i < 3; i++) {
        const np = nativePredicted[i];
        if (!np) continue;
        const nx = clamp(np[0], 0, maxW);
        const ny = clamp(np[1], 0, maxH);
        const seg = Math.hypot(nx - prevX, ny - prevY);
        if (seg < 0.25) continue;
        if (totalDist + seg > MAX_PREDICT_DIST) {
          const rem = Math.max(0, MAX_PREDICT_DIST - totalDist);
          const ratio = rem / seg;
          out.push([
            Math.round((prevX + (nx - prevX) * ratio) * 10) / 10,
            Math.round((prevY + (ny - prevY) * ratio) * 10) / 10,
          ]);
          break;
        }
        totalDist += seg;
        out.push([Math.round(nx * 10) / 10, Math.round(ny * 10) / 10]);
        prevX = nx;
        prevY = ny;
      }
      if (out.length > 0) return out;
    }

    if (!Array.isArray(recentPoints) || recentPoints.length < 2) return [];
    const n = recentPoints.length;
    const pLast = recentPoints[n - 1];
    const pPrev = recentPoints[n - 2];
    const dt1 = Math.max(1, (pLast[2] || 0) - (pPrev[2] || 0));
    const vx1 = (pLast[0] - pPrev[0]) / dt1;
    const vy1 = (pLast[1] - pPrev[1]) / dt1;
    const speed1 = Math.hypot(vx1, vy1);
    if (speed1 < 0.04) return [];

    let damping = 1.0;
    if (n >= 3) {
      const pOld = recentPoints[n - 3];
      const dt0 = Math.max(1, (pPrev[2] || 0) - (pOld[2] || 0));
      const vx0 = (pPrev[0] - pOld[0]) / dt0;
      const vy0 = (pPrev[1] - pOld[1]) / dt0;
      const speed0 = Math.hypot(vx0, vy0);
      if (speed0 > 0.01) {
        const cosTheta = clamp((vx0 * vx1 + vy0 * vy1) / (speed0 * speed1), -1, 1);
        if (cosTheta <= 0.05) {
          return [];
        }
        damping = clamp((cosTheta - 0.05) / 0.95, 0.15, 1.0);
      }
    }

    const lookaheadMs = clamp(
      Number.isFinite(opts.lookaheadMs) ? opts.lookaheadMs : DEFAULT_PREDICT_LOOKAHEAD_MS,
      2,
      24
    );
    let dx = vx1 * lookaheadMs * damping;
    let dy = vy1 * lookaheadMs * damping;
    const dist = Math.hypot(dx, dy);
    if (dist < 0.75) return [];
    if (dist > MAX_PREDICT_DIST) {
      const scale = MAX_PREDICT_DIST / dist;
      dx *= scale;
      dy *= scale;
    }

    const px = clamp(pLast[0] + dx, 0, maxW);
    const py = clamp(pLast[1] + dy, 0, maxH);
    return [[Math.round(px * 10) / 10, Math.round(py * 10) / 10]];
  }

  /**
   * Computes an integer-snapped bounding rect covering points + padding.
   */
  function computeDirtyRect(points, pad, maxW, maxH) {
    if (!Array.isArray(points) || points.length === 0) return null;
    const p = Math.max(2, Math.ceil(Number.isFinite(pad) ? pad : 6));
    const w = Number.isFinite(maxW) ? maxW : LOGICAL_WIDTH;
    const h = Number.isFinite(maxH) ? maxH : LOGICAL_HEIGHT;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < points.length; i++) {
      const pt = points[i];
      if (!pt) continue;
      if (pt[0] < minX) minX = pt[0];
      if (pt[1] < minY) minY = pt[1];
      if (pt[0] > maxX) maxX = pt[0];
      if (pt[1] > maxY) maxY = pt[1];
    }
    if (!Number.isFinite(minX)) return null;
    const x = Math.max(0, Math.floor(minX) - p);
    const y = Math.max(0, Math.floor(minY) - p);
    const r = Math.min(w, Math.ceil(maxX) + p);
    const b = Math.min(h, Math.ceil(maxY) + p);
    if (r <= x || b <= y) return null;
    return { x, y, w: r - x, h: b - y };
  }

  /**
   * Rolling ring-buffer tracker for draw and input-to-draw millisecond latencies.
   */
  class LatencyTracker {
    constructor(capacity = 120) {
      this.capacity = Math.max(8, capacity | 0);
      this.drawSamples = new Float64Array(this.capacity);
      this.inputSamples = new Float64Array(this.capacity);
      this.count = 0;
      this.cursor = 0;
    }

    record(drawMs, inputLagMs) {
      const d = Number.isFinite(drawMs) && drawMs >= 0 ? drawMs : 0;
      const lag = Number.isFinite(inputLagMs) && inputLagMs >= 0 ? inputLagMs : d;
      this.drawSamples[this.cursor] = d;
      this.inputSamples[this.cursor] = lag;
      this.cursor = (this.cursor + 1) % this.capacity;
      if (this.count < this.capacity) this.count += 1;
    }

    reset() {
      this.count = 0;
      this.cursor = 0;
    }

    summary() {
      const n = this.count;
      if (n === 0) {
        return { sampleCount: 0, p50: 0, p95: 0, avg: 0, inputP50: 0, inputP95: 0, inputAvg: 0 };
      }
      const dArr = Array.from(this.drawSamples.subarray(0, n)).sort((a, b) => a - b);
      const iArr = Array.from(this.inputSamples.subarray(0, n)).sort((a, b) => a - b);
      let dSum = 0;
      let iSum = 0;
      for (let i = 0; i < n; i++) {
        dSum += dArr[i];
        iSum += iArr[i];
      }
      const p50Idx = Math.min(n - 1, Math.floor((n - 1) * 0.5));
      const p95Idx = Math.min(n - 1, Math.floor((n - 1) * 0.95));
      const r2 = (x) => Math.round(x * 100) / 100;
      return {
        sampleCount: n,
        p50: r2(dArr[p50Idx]),
        p95: r2(dArr[p95Idx]),
        avg: r2(dSum / n),
        inputP50: r2(iArr[p50Idx]),
        inputP95: r2(iArr[p95Idx]),
        inputAvg: r2(iSum / n),
      };
    }
  }

  function strokePathQuadratic(ctx, pts, color, width) {
    if (!ctx || !Array.isArray(pts) || pts.length === 0) return;
    ctx.strokeStyle = color || DEFAULT_COLOR;
    ctx.fillStyle = color || DEFAULT_COLOR;
    ctx.lineWidth = Number.isFinite(width) && width > 0 ? width : DEFAULT_WIDTH;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    if (pts.length === 1) {
      ctx.beginPath();
      ctx.arc(pts[0][0], pts[0][1], ctx.lineWidth * 0.5, 0, Math.PI * 2);
      ctx.fill();
      return;
    }

    if (pts.length === 2) {
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      ctx.lineTo(pts[1][0], pts[1][1]);
      ctx.stroke();
      return;
    }

    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    const firstMidX = (pts[0][0] + pts[1][0]) * 0.5;
    const firstMidY = (pts[0][1] + pts[1][1]) * 0.5;
    ctx.lineTo(firstMidX, firstMidY);
    for (let i = 1; i < pts.length - 1; i++) {
      const midX = (pts[i][0] + pts[i + 1][0]) * 0.5;
      const midY = (pts[i][1] + pts[i + 1][1]) * 0.5;
      ctx.quadraticCurveTo(pts[i][0], pts[i][1], midX, midY);
    }
    const last = pts[pts.length - 1];
    ctx.lineTo(last[0], last[1]);
    ctx.stroke();
  }

  function drawPaperLinesOnCtx(ctx, logicalW, logicalH, palette, opaqueThemeKey) {
    const op = OPAQUE_THEME_PALETTE[opaqueThemeKey] || OPAQUE_THEME_PALETTE.parchment;
    const pal = palette || DEFAULT_THEME_PALETTE.parchment;
    if (typeof ctx.createRadialGradient === "function") {
      const grad = ctx.createRadialGradient(
        logicalW * 0.5,
        logicalH * 0.42,
        10,
        logicalW * 0.5,
        logicalH * 0.42,
        Math.max(logicalW, logicalH) * 0.72
      );
      grad.addColorStop(0, op.center);
      grad.addColorStop(0.58, op.mid);
      grad.addColorStop(1, op.edge);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, logicalW, logicalH);
    } else {
      ctx.fillStyle = op.mid || pal.bg;
      ctx.fillRect(0, 0, logicalW, logicalH);
    }

    ctx.strokeStyle = op.margin || pal.margin;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(46, 0);
    ctx.lineTo(46, logicalH);
    ctx.stroke();

    ctx.strokeStyle = op.line || pal.line;
    ctx.lineWidth = 1;
    for (let y = 38; y < logicalH; y += 34) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(logicalW, y);
      ctx.stroke();
    }
  }

  /**
   * Creates the dual-layer low-latency ink controller for Riddle's Diary web canvas.
   */
  function createInkController(options = {}) {
    const baseCanvas = options.baseCanvas;
    const liveCanvas = options.liveCanvas || null;
    if (!baseCanvas) throw new Error("baseCanvas is required");

    const logicalW = Number.isFinite(options.logicalWidth) ? options.logicalWidth : LOGICAL_WIDTH;
    const logicalH = Number.isFinite(options.logicalHeight) ? options.logicalHeight : LOGICAL_HEIGHT;
    const getThemePalette =
      typeof options.getThemePalette === "function"
        ? options.getThemePalette
        : (theme) => DEFAULT_THEME_PALETTE[theme] || DEFAULT_THEME_PALETTE.parchment;
    const onStrokeComplete = typeof options.onStrokeComplete === "function" ? options.onStrokeComplete : () => {};
    const onLatencyUpdate = typeof options.onLatencyUpdate === "function" ? options.onLatencyUpdate : () => {};

    let desynchronizedActive = false;
    let baseCtx = baseCanvas.getContext("2d", { alpha: false, desynchronized: true });
    if (baseCtx) {
      desynchronizedActive = true;
    } else {
      baseCtx = baseCanvas.getContext("2d", { alpha: false }) || baseCanvas.getContext("2d");
    }
    let liveCtx = null;
    if (liveCanvas) {
      liveCtx = liveCanvas.getContext("2d", { alpha: true, desynchronized: true });
      if (liveCtx) {
        desynchronizedActive = true;
      } else {
        liveCtx = liveCanvas.getContext("2d", { alpha: true });
      }
    }

    let currentTheme = options.initialTheme || "parchment";
    let dpr = 1;
    let cachedRect = null;
    let strokesRef = Array.isArray(options.initialStrokes) ? options.initialStrokes : [];

    let drawing = false;
    let activePointerId = null;
    let currentStroke = null;
    let recentTimedPoints = [];
    let lastConfirmedMid = null;
    let lastDrawnPt = null;
    let lastDrawnWidth = DEFAULT_WIDTH;
    let lastPredDirtyRect = null;
    let lastPenAt = 0;
    let sawRawUpdate = false;

    const tracker = new LatencyTracker(120);
    let inkPresenter = null;
    let inkPresenterRequested = false;
    let paperBgCanvas = null;
    let paperBgTheme = "";
    let paperBgDpr = 0;

    function getCachedPaperBg() {
      if (
        !root ||
        !root.document ||
        typeof root.document.createElement !== "function" ||
        typeof baseCtx.drawImage !== "function"
      ) {
        return null;
      }
      const themeKey = OPAQUE_THEME_PALETTE[currentTheme] ? currentTheme : "parchment";
      if (paperBgCanvas && paperBgTheme === themeKey && paperBgDpr === dpr) {
        return paperBgCanvas;
      }
      const off = root.document.createElement("canvas");
      off.width = Math.round(logicalW * dpr);
      off.height = Math.round(logicalH * dpr);
      const offCtx = off.getContext("2d", { alpha: false }) || off.getContext("2d");
      if (!offCtx) return null;
      if (typeof offCtx.setTransform === "function") {
        offCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
      drawPaperLinesOnCtx(offCtx, logicalW, logicalH, getThemePalette(themeKey), themeKey);
      paperBgCanvas = off;
      paperBgTheme = themeKey;
      paperBgDpr = dpr;
      return paperBgCanvas;
    }

    function configureCanvasBackingStore() {
      const rawDpr = root && Number.isFinite(root.devicePixelRatio) ? root.devicePixelRatio : 1;
      dpr = Math.min(Math.max(1, rawDpr), 2);
      const targetW = Math.round(logicalW * dpr);
      const targetH = Math.round(logicalH * dpr);
      if (baseCanvas.width !== targetW || baseCanvas.height !== targetH) {
        baseCanvas.width = targetW;
        baseCanvas.height = targetH;
      }
      if (baseCtx && typeof baseCtx.setTransform === "function") {
        baseCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
      if (liveCanvas) {
        if (liveCanvas.width !== targetW || liveCanvas.height !== targetH) {
          liveCanvas.width = targetW;
          liveCanvas.height = targetH;
        }
        if (liveCtx && typeof liveCtx.setTransform === "function") {
          liveCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
        }
      }
    }

    function updateCachedRect() {
      if (typeof baseCanvas.getBoundingClientRect === "function") {
        cachedRect = baseCanvas.getBoundingClientRect();
      }
    }

    function maybeInitInkPresenter() {
      if (inkPresenterRequested) return;
      inkPresenterRequested = true;
      const nav = root && root.navigator;
      if (nav && nav.ink && typeof nav.ink.requestPresenter === "function") {
        Promise.resolve(nav.ink.requestPresenter({ presentationArea: baseCanvas }))
          .then((presenter) => {
            if (presenter && typeof presenter.updateInkTrailStartPoint === "function") {
              inkPresenter = presenter;
              if (liveCanvas) {
                liveCanvas.hidden = true;
                clearLiveLayer();
              }
            }
          })
          .catch(() => {});
      }
    }

    function toLogicalPoint(ev) {
      const r = cachedRect || (typeof baseCanvas.getBoundingClientRect === "function" ? baseCanvas.getBoundingClientRect() : null);
      if (!r || !r.width || !r.height) {
        return { x: ev.clientX || 0, y: ev.clientY || 0 };
      }
      const scaleX = logicalW / r.width;
      const scaleY = logicalH / r.height;
      return {
        x: Math.round((ev.clientX - r.left) * scaleX * 10) / 10,
        y: Math.round((ev.clientY - r.top) * scaleY * 10) / 10,
      };
    }

    function clearLiveLayer() {
      if (liveCtx) {
        liveCtx.clearRect(0, 0, logicalW, logicalH);
      }
      lastPredDirtyRect = null;
    }

    function clearPredDirtyRect() {
      if (!liveCtx || !lastPredDirtyRect) return;
      liveCtx.clearRect(lastPredDirtyRect.x, lastPredDirtyRect.y, lastPredDirtyRect.w, lastPredDirtyRect.h);
      lastPredDirtyRect = null;
    }

    function redrawBase(strokesList) {
      if (Array.isArray(strokesList)) {
        strokesRef = strokesList;
      }
      const themeKey = OPAQUE_THEME_PALETTE[currentTheme] ? currentTheme : "parchment";
      const bgOff = getCachedPaperBg();
      if (bgOff) {
        baseCtx.drawImage(bgOff, 0, 0, logicalW, logicalH);
      } else {
        drawPaperLinesOnCtx(baseCtx, logicalW, logicalH, getThemePalette(themeKey), themeKey);
      }
      for (let i = 0; i < strokesRef.length; i++) {
        const s = strokesRef[i];
        if (!s || !Array.isArray(s.points) || !s.points.length) continue;
        strokePathQuadratic(baseCtx, s.points, s.color || DEFAULT_COLOR, s.width || DEFAULT_WIDTH);
      }
    }

    function drawConfirmedSegment(prevPt, nextPt, hasPrevCurve, color, width) {
      const nextMid = [(prevPt[0] + nextPt[0]) * 0.5, (prevPt[1] + nextPt[1]) * 0.5];
      baseCtx.strokeStyle = color;
      baseCtx.lineWidth = width;
      baseCtx.lineCap = "round";
      baseCtx.lineJoin = "round";
      baseCtx.beginPath();
      baseCtx.moveTo(lastConfirmedMid[0], lastConfirmedMid[1]);
      if (hasPrevCurve) {
        baseCtx.quadraticCurveTo(prevPt[0], prevPt[1], nextMid[0], nextMid[1]);
      } else {
        baseCtx.lineTo(nextMid[0], nextMid[1]);
      }
      baseCtx.stroke();
      lastConfirmedMid = nextMid;
    }

    function drawLiveTipAndPrediction(ev) {
      if (inkPresenter && liveCanvas && liveCanvas.hidden) return;
      if (!liveCtx || !lastConfirmedMid || !lastDrawnPt) return;
      let nativePred = null;
      if (ev && typeof ev.getPredictedEvents === "function") {
        const predEvents = ev.getPredictedEvents();
        if (Array.isArray(predEvents) && predEvents.length > 0) {
          nativePred = [];
          for (let i = 0; i < predEvents.length; i++) {
            const c = toLogicalPoint(predEvents[i]);
            nativePred.push([c.x, c.y]);
          }
        }
      }
      const predPts = predictNextPoints(recentTimedPoints, {
        nativePredicted: nativePred,
        maxWidth: logicalW,
        maxHeight: logicalH,
      });

      const hasTip = Math.hypot(lastDrawnPt[0] - lastConfirmedMid[0], lastDrawnPt[1] - lastConfirmedMid[1]) >= 0.25;
      if (!hasTip && !predPts.length) return;

      liveCtx.save();
      liveCtx.strokeStyle = currentStroke.color;
      liveCtx.lineWidth = lastDrawnWidth;
      liveCtx.lineCap = "round";
      liveCtx.lineJoin = "round";
      liveCtx.beginPath();
      liveCtx.moveTo(lastConfirmedMid[0], lastConfirmedMid[1]);
      if (hasTip) {
        liveCtx.lineTo(lastDrawnPt[0], lastDrawnPt[1]);
      }
      for (let i = 0; i < predPts.length; i++) {
        liveCtx.lineTo(predPts[i][0], predPts[i][1]);
      }
      liveCtx.stroke();
      liveCtx.restore();

      const dirtyPts = [lastConfirmedMid, lastDrawnPt, ...predPts];
      lastPredDirtyRect = computeDirtyRect(dirtyPts, lastDrawnWidth + 4, logicalW, logicalH);
    }

    function shouldIgnorePalm(ev) {
      if (!ev) return false;
      if (ev.pointerType === "pen") {
        lastPenAt = nowMs();
        return false;
      }
      if (ev.pointerType === "touch" && lastPenAt > 0 && nowMs() - lastPenAt < PALM_REJECT_MS) {
        return true;
      }
      return false;
    }

    function handlePointerDown(ev) {
      if (shouldIgnorePalm(ev)) return;
      if (ev.pointerType === "mouse" && ev.button !== undefined && ev.button !== 0) return;

      const tStart = nowMs();
      updateCachedRect();
      maybeInitInkPresenter();

      if (drawing && currentStroke) {
        finishStroke(ev);
      }

      drawing = true;
      activePointerId = ev.pointerId !== undefined ? ev.pointerId : 1;
      if (typeof baseCanvas.setPointerCapture === "function" && ev.pointerId !== undefined) {
        try {
          baseCanvas.setPointerCapture(ev.pointerId);
        } catch {}
      }

      const pt = toLogicalPoint(ev);
      const tEv = Number.isFinite(ev.timeStamp) && ev.timeStamp > 0 ? ev.timeStamp : tStart;
      const w = computeStrokeWidth(DEFAULT_WIDTH, ev.pressure, 0, ev.pointerType);
      currentStroke = { color: DEFAULT_COLOR, width: w, points: [[pt.x, pt.y]] };
      recentTimedPoints = [[pt.x, pt.y, tEv]];
      lastConfirmedMid = [pt.x, pt.y];
      lastDrawnPt = [pt.x, pt.y];
      lastDrawnWidth = w;
      lastPredDirtyRect = null;

      baseCtx.fillStyle = DEFAULT_COLOR;
      baseCtx.beginPath();
      baseCtx.arc(pt.x, pt.y, w * 0.5, 0, Math.PI * 2);
      baseCtx.fill();

      if (inkPresenter) {
        try {
          inkPresenter.updateInkTrailStartPoint(ev, { color: DEFAULT_COLOR, diameter: w });
        } catch {}
      }

      const drawMs = nowMs() - tStart;
      const inputLag = Number.isFinite(ev.timeStamp) && ev.timeStamp > 0 ? Math.max(0, tStart - ev.timeStamp) : drawMs;
      tracker.record(drawMs, inputLag);
    }

    function processMoveEvent(ev, isRaw) {
      if (!drawing || !currentStroke) return;
      if (activePointerId !== null && ev.pointerId !== undefined && ev.pointerId !== activePointerId) return;
      if (!isRaw && sawRawUpdate && ev.pointerType === "pen") return;

      const tStart = nowMs();
      clearPredDirtyRect();

      const samples = typeof ev.getCoalescedEvents === "function" ? ev.getCoalescedEvents() : [ev];
      const list = samples && samples.length > 0 ? samples : [ev];

      for (let i = 0; i < list.length; i++) {
        const sample = list[i];
        const pt = toLogicalPoint(sample);
        const pts = currentStroke.points;
        const prev = pts[pts.length - 1];
        const dx = pt.x - prev[0];
        const dy = pt.y - prev[1];
        const distSq = dx * dx + dy * dy;
        if (distSq < MIN_DIST_SQ) continue;

        const tSample = Number.isFinite(sample.timeStamp) && sample.timeStamp > 0 ? sample.timeStamp : nowMs();
        const prevTimed = recentTimedPoints[recentTimedPoints.length - 1];
        const dt = Math.max(1, tSample - (prevTimed ? prevTimed[2] : tSample));
        const vel = Math.sqrt(distSq) / dt;
        const w = computeStrokeWidth(currentStroke.width, sample.pressure, vel, sample.pointerType || ev.pointerType);
        lastDrawnWidth = w;

        const nextPt = [pt.x, pt.y];
        drawConfirmedSegment(prev, nextPt, pts.length >= 2, currentStroke.color, w);

        pts.push(nextPt);
        recentTimedPoints.push([pt.x, pt.y, tSample]);
        if (recentTimedPoints.length > 5) {
          recentTimedPoints.shift();
        }
        lastDrawnPt = nextPt;
      }

      drawLiveTipAndPrediction(ev);

      const tEnd = nowMs();
      const drawMs = tEnd - tStart;
      const inputLag = Number.isFinite(ev.timeStamp) && ev.timeStamp > 0 ? Math.max(0, tStart - ev.timeStamp) : drawMs;
      tracker.record(drawMs, inputLag);
    }

    function handlePointerRawUpdate(ev) {
      sawRawUpdate = true;
      processMoveEvent(ev, true);
    }

    function handlePointerMove(ev) {
      if (drawing && currentStroke && inkPresenter) {
        try {
          inkPresenter.updateInkTrailStartPoint(ev, { color: currentStroke.color, diameter: lastDrawnWidth });
        } catch {}
      }
      processMoveEvent(ev, false);
    }

    function finishStroke(ev) {
      if (!drawing || !currentStroke) return null;
      if (ev && activePointerId !== null && ev.pointerId !== undefined && ev.pointerId !== activePointerId) {
        return null;
      }

      if (ev && ev.clientX !== undefined && ev.clientY !== undefined) {
        const pt = toLogicalPoint(ev);
        const pts = currentStroke.points;
        const prev = pts[pts.length - 1];
        const dx = pt.x - prev[0];
        const dy = pt.y - prev[1];
        if (dx * dx + dy * dy >= 0.25) {
          const nextPt = [pt.x, pt.y];
          drawConfirmedSegment(prev, nextPt, pts.length >= 2, currentStroke.color, lastDrawnWidth);
          pts.push(nextPt);
        }
      }

      const finished = currentStroke;
      const tailFrom = lastConfirmedMid;
      const tailWidth = lastDrawnWidth;
      drawing = false;
      activePointerId = null;
      currentStroke = null;
      recentTimedPoints = [];
      lastConfirmedMid = null;
      lastDrawnPt = null;

      clearLiveLayer();
      if (finished.points.length >= 2 && tailFrom) {
        const last = finished.points[finished.points.length - 1];
        baseCtx.strokeStyle = finished.color;
        baseCtx.lineWidth = tailWidth;
        baseCtx.lineCap = "round";
        baseCtx.lineJoin = "round";
        baseCtx.beginPath();
        baseCtx.moveTo(tailFrom[0], tailFrom[1]);
        baseCtx.lineTo(last[0], last[1]);
        baseCtx.stroke();
      }

      strokesRef.push(finished);
      onStrokeComplete(finished);
      onLatencyUpdate(getLatencySummary());
      return finished;
    }

    function handlePointerUp(ev) {
      finishStroke(ev);
    }

    function handlePointerCancel(ev) {
      finishStroke(ev);
    }

    configureCanvasBackingStore();
    updateCachedRect();
    maybeInitInkPresenter();

    let resizeObserver = null;
    if (typeof root.ResizeObserver === "function") {
      resizeObserver = new root.ResizeObserver(() => updateCachedRect());
      resizeObserver.observe(baseCanvas);
    }

    const onWindowResize = () => {
      const prevDpr = dpr;
      configureCanvasBackingStore();
      updateCachedRect();
      if (dpr !== prevDpr) {
        redrawBase(strokesRef);
      }
    };
    if (root && typeof root.addEventListener === "function") {
      root.addEventListener("resize", onWindowResize, { passive: true });
      root.addEventListener("scroll", updateCachedRect, { passive: true });
    }

    baseCanvas.addEventListener("pointerdown", handlePointerDown);
    baseCanvas.addEventListener("pointerrawupdate", handlePointerRawUpdate);
    baseCanvas.addEventListener("pointermove", handlePointerMove);
    baseCanvas.addEventListener("pointerup", handlePointerUp);
    baseCanvas.addEventListener("pointercancel", handlePointerCancel);

    function getLatencySummary() {
      const s = tracker.summary();
      s.features = {
        desynchronized: desynchronizedActive,
        rawUpdate: sawRawUpdate,
        inkApi: Boolean(inkPresenter),
        dpr,
      };
      return s;
    }

    return {
      redrawBase(list) {
        clearLiveLayer();
        redrawBase(list);
      },
      setTheme(theme) {
        currentTheme = theme || "parchment";
        redrawBase(strokesRef);
      },
      reset() {
        drawing = false;
        activePointerId = null;
        currentStroke = null;
        recentTimedPoints = [];
        lastConfirmedMid = null;
        lastDrawnPt = null;
        strokesRef = [];
        clearLiveLayer();
        redrawBase(strokesRef);
      },
      flushActiveStroke() {
        return finishStroke(null);
      },
      getStrokes() {
        return strokesRef;
      },
      getLatencySummary,
      destroy() {
        baseCanvas.removeEventListener("pointerdown", handlePointerDown);
        baseCanvas.removeEventListener("pointerrawupdate", handlePointerRawUpdate);
        baseCanvas.removeEventListener("pointermove", handlePointerMove);
        baseCanvas.removeEventListener("pointerup", handlePointerUp);
        baseCanvas.removeEventListener("pointercancel", handlePointerCancel);
        if (resizeObserver) resizeObserver.disconnect();
        if (root && typeof root.removeEventListener === "function") {
          root.removeEventListener("resize", onWindowResize);
          root.removeEventListener("scroll", updateCachedRect);
        }
      },
    };
  }

  return {
    LOGICAL_WIDTH,
    LOGICAL_HEIGHT,
    MIN_DIST_SQ,
    DEFAULT_THEME_PALETTE,
    computeStrokeWidth,
    computeSegmentCurve,
    predictNextPoints,
    computeDirtyRect,
    LatencyTracker,
    strokePathQuadratic,
    drawPaperLinesOnCtx,
    createInkController,
  };
});
