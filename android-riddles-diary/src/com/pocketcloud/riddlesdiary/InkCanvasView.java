package com.pocketcloud.riddlesdiary;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PorterDuff;
import android.graphics.RadialGradient;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.Shader;
import android.graphics.Typeface;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.Layout;
import android.text.StaticLayout;
import android.text.TextPaint;
import android.util.Base64;
import android.util.Log;
import android.view.MotionEvent;
import android.view.View;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Random;

public class InkCanvasView extends View {
    private static final String TAG = "RiddlesDiary";
    private static final float MIN_POINT_DIST_SQ = 1.0f;
    private static final float MAX_PREDICT_DIST = 22f;
    private static final long PREDICT_LOOKAHEAD_MS = 12L;
    private static final float DEFAULT_CURSIVE_TEXT_SIZE = 50f;
    private static final float MIN_CURSIVE_TEXT_SIZE = 32f;
    private static final float MAX_CURSIVE_TEXT_SIZE = 132f;
    private static final float LINE_SPACING = 56f;
    private static final float FIRST_LINE_Y = 96f;
    private static final float MARGIN_X = 88f;
    private static final float MARGIN_LINE_X = 70f;

    public interface Listener {
        void onPenDown();
        void onPenUp(int strokeCountSinceCheck, float pathLenSinceCheck, Rect strokeBounds);
    }

    private static class Stroke {
        float[] xs = new float[32];
        float[] ys = new float[32];
        int pointCount = 0;
        final Path worldPath = new Path();
        final int color;
        final float width;
        float minX = Float.MAX_VALUE;
        float minY = Float.MAX_VALUE;
        float maxX = -Float.MAX_VALUE;
        float maxY = -Float.MAX_VALUE;

        Stroke(int color, float width) {
            this.color = color;
            this.width = width;
        }

        boolean addPoint(float wx, float wy, boolean force) {
            if (pointCount > 0 && !force) {
                float dx = wx - xs[pointCount - 1];
                float dy = wy - ys[pointCount - 1];
                if (dx * dx + dy * dy < MIN_POINT_DIST_SQ) {
                    return false;
                }
            }
            if (pointCount == xs.length) {
                int nextCap = xs.length * 2;
                xs = Arrays.copyOf(xs, nextCap);
                ys = Arrays.copyOf(ys, nextCap);
            }
            xs[pointCount] = wx;
            ys[pointCount] = wy;
            if (pointCount == 0) {
                worldPath.moveTo(wx, wy);
            } else if (pointCount == 1) {
                float mx = (xs[0] + wx) * 0.5f;
                float my = (ys[0] + wy) * 0.5f;
                worldPath.lineTo(mx, my);
            } else {
                float px = xs[pointCount - 1];
                float py = ys[pointCount - 1];
                float mx = (px + wx) * 0.5f;
                float my = (py + wy) * 0.5f;
                worldPath.quadTo(px, py, mx, my);
            }
            pointCount++;
            if (wx < minX) minX = wx;
            if (wy < minY) minY = wy;
            if (wx > maxX) maxX = wx;
            if (wy > maxY) maxY = wy;
            return true;
        }

        void finishPath() {
            if (pointCount >= 2) {
                worldPath.lineTo(xs[pointCount - 1], ys[pointCount - 1]);
            }
        }

        float lastX() {
            return pointCount > 0 ? xs[pointCount - 1] : 0f;
        }

        float lastY() {
            return pointCount > 0 ? ys[pointCount - 1] : 0f;
        }

        boolean hitsPoint(float wx, float wy, float radius) {
            if (pointCount == 0) return false;
            if (wx < minX - radius || wx > maxX + radius || wy < minY - radius || wy > maxY + radius) {
                return false;
            }
            float r2 = radius * radius;
            for (int i = 0; i < pointCount; i++) {
                float dx = xs[i] - wx;
                float dy = ys[i] - wy;
                if (dx * dx + dy * dy <= r2) return true;
            }
            return false;
        }

        JSONObject toJson() {
            JSONObject obj = new JSONObject();
            try {
                obj.put("color", color);
                obj.put("width", Math.round(width * 100f) / 100f);
                JSONArray pts = new JSONArray();
                for (int i = 0; i < pointCount; i++) {
                    JSONArray p = new JSONArray();
                    p.put(Math.round(xs[i] * 10f) / 10f);
                    p.put(Math.round(ys[i] * 10f) / 10f);
                    pts.put(p);
                }
                obj.put("points", pts);
            } catch (Exception ignored) {
            }
            return obj;
        }

        static Stroke fromJson(JSONObject obj) {
            if (obj == null) return null;
            int col = obj.optInt("color", Color.rgb(26, 20, 14));
            float w = (float) obj.optDouble("width", 4.6);
            Stroke s = new Stroke(col, w);
            JSONArray pts = obj.optJSONArray("points");
            if (pts != null) {
                for (int i = 0; i < pts.length(); i++) {
                    JSONArray p = pts.optJSONArray(i);
                    if (p != null && p.length() >= 2) {
                        s.addPoint((float) p.optDouble(0), (float) p.optDouble(1), i == 0);
                    }
                }
            }
            s.finishPath();
            return s.pointCount > 0 ? s : null;
        }
    }

    private static class PrintedBlock {
        final String type;
        final float worldTop;
        float height;
        float textSize = DEFAULT_CURSIVE_TEXT_SIZE;
        int textColor = Color.rgb(28, 38, 64);
        String text = "";
        String[] words = new String[0];
        int revealedWords = 0;
        JSONObject json = null;
        Bitmap image = null;
        String cachedImageBase64 = null;
        String caption = "";

        StaticLayout cachedLayout = null;
        int cachedWordCount = -1;
        int cachedAvailW = -1;

        PrintedBlock(String type, float worldTop) {
            this.type = type;
            this.worldTop = worldTop;
        }

        void setWordsFromText(String fullText, boolean revealImmediately) {
            this.text = fullText != null ? fullText : "";
            String trimmed = this.text.trim();
            if (trimmed.isEmpty()) {
                this.words = new String[0];
            } else {
                this.words = trimmed.split("\\s+");
            }
            if (revealImmediately) {
                this.revealedWords = this.words.length;
            } else if (this.revealedWords > this.words.length) {
                this.revealedWords = this.words.length;
            }
            this.cachedLayout = null;
            this.cachedWordCount = -1;
        }
    }

    private static class RevealRunnable implements Runnable {
        private final InkCanvasView view;

        RevealRunnable(InkCanvasView view) {
            this.view = view;
        }

        @Override
        public void run() {
            PrintedBlock target = null;
            for (PrintedBlock b : view.printedBlocks) {
                if (b.revealedWords < b.words.length) {
                    target = b;
                    break;
                }
            }
            if (target == null) {
                view.revealTask = null;
                return;
            }

            String revealedWord = target.words[target.revealedWords];
            target.revealedWords += 1;
            view.invalidateBlockRect(target);

            boolean more = false;
            for (PrintedBlock b : view.printedBlocks) {
                if (b.revealedWords < b.words.length) {
                    more = true;
                    break;
                }
            }

            if (more) {
                int baseDelay = "voice_prompt".equals(target.type)
                        ? Math.max(40, Math.round(view.revealWordDelayMs * 0.45f))
                        : view.revealWordDelayMs;
                int pause = punctuationPauseMs(revealedWord);
                view.handler.postDelayed(this, baseDelay + pause);
            } else {
                view.revealTask = null;
                view.scheduleResumeRawDrawing(180L);
            }
        }

        private static int punctuationPauseMs(String word) {
            if (word == null || word.isEmpty()) return 0;
            char last = word.charAt(word.length() - 1);
            if (last == '.' || last == '?' || last == '!' || last == '…' || last == '—') {
                return 85;
            }
            if (last == ',' || last == ';' || last == ':') {
                return 40;
            }
            return 0;
        }
    }

    private final Paint inkPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint paperBgPaint = new Paint();
    private final Paint paperLinePaint = new Paint();
    private final Paint paperMarginPaint = new Paint();
    private final Paint overlayWashPaint = new Paint();
    private final Paint overlayBorderPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final TextPaint cursivePaint = new TextPaint(Paint.ANTI_ALIAS_FLAG);
    private final TextPaint voicePromptPaint = new TextPaint(Paint.ANTI_ALIAS_FLAG);
    private final TextPaint headerPaint = new TextPaint(Paint.ANTI_ALIAS_FLAG);
    private final Paint headerRulePaint = new Paint();
    private final Paint diagramBoxPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint diagramEdgePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final TextPaint diagramTextPaint = new TextPaint(Paint.ANTI_ALIAS_FLAG);
    private final TextPaint captionPaint = new TextPaint(Paint.ANTI_ALIAS_FLAG);

    private final List<Stroke> strokes = new ArrayList<>();
    private final List<PrintedBlock> printedBlocks = new ArrayList<>();
    private final BooxEpdHelper epdHelper = new BooxEpdHelper();

    private Bitmap parchmentBgBitmap = null;
    private String parchmentTheme = "parchment";
    private String pageHeaderTitle = "Riddle's Diary · Page I";
    private Bitmap inkCacheBitmap = null;
    private Canvas inkCacheCanvas = null;
    private boolean inkCacheDirty = true;

    private final Rect clipRect = new Rect();
    private final Rect dirtyRect = new Rect();
    private final RectF tmpRectF = new RectF();

    private float scrollY = 0f;
    private float streamCursorY = -1f;
    private boolean streamActive = false;
    private PrintedBlock activeStreamBlock = null;
    private final StringBuilder streamRawBuffer = new StringBuilder();

    private boolean diaryMode = true;
    private boolean eraserMode = false;
    private boolean allowFingerDraw = false;
    private int currentColor = Color.rgb(26, 20, 14);
    private float baseWidth = 4.6f;
    private int revealWordDelayMs = 110;

    private int strokeCountAtLastReply = 0;
    private float lastMeasuredStrokeHeightPx = 0f;
    private float matchedCursiveTextSizePx = DEFAULT_CURSIVE_TEXT_SIZE;

    private Stroke activeStroke = null;
    private float lastTouchX = 0f;
    private float lastTouchY = 0f;
    private boolean twoFingerScrolling = false;
    private float twoFingerLastY = 0f;
    private boolean stylusSeenRecently = false;
    private long lastStylusTimeMs = 0L;

    private int strokesSinceCheck = 0;
    private float pathLenSinceCheck = 0f;
    private final RectF strokeBoundsScreenF = new RectF();
    private boolean hasBounds = false;

    private final float[] predHistX = new float[3];
    private final float[] predHistY = new float[3];
    private final long[] predHistT = new long[3];
    private int predHistCount = 0;
    private boolean predActive = false;
    private float predWorldX = 0f;
    private float predWorldY = 0f;

    private static final int LATENCY_CAP = 120;
    private final long[] inputLagSamples = new long[LATENCY_CAP];
    private final long[] drawMicrosSamples = new long[LATENCY_CAP];
    private int latencyCursor = 0;
    private int latencyCount = 0;

    private Listener listener;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private RevealRunnable revealTask;
    private Runnable resumeRawDrawRunnable = null;
    private float rawPrevTouchX = 0f;
    private float rawPrevTouchY = 0f;
    private boolean rawTrackingActive = false;
    private boolean pendingRawVerify = false;
    private long pendingRawVerifyDownMs = 0L;

    private boolean shouldSuppressHwuiInvalidate() {
        if (pendingRawVerify) return true;
        if (epdHelper.isTouchHelperActive()) {
            return epdHelper.hasRecentRawEvent(400L);
        }
        return epdHelper.isRawScribbleActive();
    }

    private static final class CanvasRawStrokeListener implements BooxEpdHelper.RawStrokeListener {
        private final InkCanvasView view;

        CanvasRawStrokeListener(InkCanvasView view) {
            this.view = view;
        }

        @Override
        public void onRawStrokeBegin(float x, float y, float pressure, long ts) {
            view.handler.post(() -> {
                view.cancelScheduledRawResume();
                view.pendingRawVerify = false;
                view.pendingRawVerifyDownMs = 0L;
                view.activeStroke = null;
                view.resetPrediction();
                view.rawPrevTouchX = x;
                view.rawPrevTouchY = y;
                view.rawTrackingActive = true;
                view.expandScreenBounds(x, y);
                if (view.listener != null) view.listener.onPenDown();
            });
        }

        @Override
        public void onRawStrokeMove(float x, float y, float pressure, long ts) {
            view.handler.post(() -> {
                if (view.rawTrackingActive) {
                    float dx = x - view.rawPrevTouchX;
                    float dy = y - view.rawPrevTouchY;
                    view.pathLenSinceCheck += (float) Math.sqrt(dx * dx + dy * dy);
                }
                view.rawPrevTouchX = x;
                view.rawPrevTouchY = y;
                view.rawTrackingActive = true;
                view.expandScreenBounds(x, y);
            });
        }

        @Override
        public void onRawStrokeComplete(List<float[]> pts, float avgPressure) {
            view.handler.post(() -> {
                view.rawTrackingActive = false;
                if (pts == null || pts.isEmpty()) return;
                float clampedP = avgPressure > 0 ? Math.max(0.35f, Math.min(1.8f, avgPressure * 1.4f)) : 1.0f;
                float w = view.baseWidth * clampedP;
                Stroke s = new Stroke(view.currentColor, w);
                for (int i = 0; i < pts.size(); i++) {
                    float[] pt = pts.get(i);
                    float wx = pt[0];
                    float wy = pt[1] + view.scrollY;
                    s.addPoint(wx, wy, i == 0 || i == pts.size() - 1);
                    view.expandScreenBounds(pt[0], pt[1]);
                }
                s.finishPath();
                if (s.pointCount > 0) {
                    view.ensureInkCache(view.getWidth(), view.getHeight());
                    view.strokes.add(s);
                    view.strokesSinceCheck += 1;
                    view.commitStrokeToInkCache(s);
                }
                if (view.listener != null) {
                    view.listener.onPenUp(view.strokesSinceCheck, view.pathLenSinceCheck, view.getStrokeBoundsRect());
                }
            });
        }

        @Override
        public void onRawErasePoints(List<float[]> pts) {
            view.handler.post(() -> {
                view.rawTrackingActive = false;
                if (pts == null || pts.isEmpty()) return;
                view.epdHelper.pauseRawDrawing();
                boolean changed = false;
                for (float[] pt : pts) {
                    Iterator<Stroke> it = view.strokes.iterator();
                    while (it.hasNext()) {
                        if (it.next().hitsPoint(pt[0], pt[1] + view.scrollY, 26f)) {
                            it.remove();
                            changed = true;
                        }
                    }
                }
                if (changed) {
                    view.inkCacheDirty = true;
                    view.invalidate();
                }
                view.scheduleResumeRawDrawing(350L);
            });
        }
    }

    private final BooxEpdHelper.RawStrokeListener rawStrokeListener = new CanvasRawStrokeListener(this);

    public InkCanvasView(Context context) {
        super(context);
        epdHelper.init(context);
        epdHelper.setStateListener(() -> {
            if (!epdHelper.isRawScribbleActive()) {
                invalidate();
            }
        });

        inkPaint.setStyle(Paint.Style.STROKE);
        inkPaint.setStrokeCap(Paint.Cap.ROUND);
        inkPaint.setStrokeJoin(Paint.Join.ROUND);

        Typeface cursiveTf = loadCursiveTypeface();
        cursivePaint.setColor(Color.rgb(28, 38, 64));
        cursivePaint.setTextSize(DEFAULT_CURSIVE_TEXT_SIZE);
        cursivePaint.setTypeface(cursiveTf);

        voicePromptPaint.setColor(Color.rgb(52, 34, 20));
        voicePromptPaint.setTextSize(46f);
        voicePromptPaint.setTypeface(cursiveTf);

        headerPaint.setColor(Color.rgb(74, 46, 22));
        headerPaint.setTextSize(36f);
        headerPaint.setTypeface(Typeface.create(Typeface.SERIF, Typeface.ITALIC | Typeface.BOLD));

        headerRulePaint.setColor(Color.argb(110, 130, 88, 42));
        headerRulePaint.setStrokeWidth(2f);

        overlayWashPaint.setColor(Color.argb(236, 238, 214, 158));
        overlayWashPaint.setStyle(Paint.Style.FILL);
        overlayBorderPaint.setColor(Color.rgb(142, 102, 52));
        overlayBorderPaint.setStyle(Paint.Style.STROKE);
        overlayBorderPaint.setStrokeWidth(2f);

        diagramBoxPaint.setColor(Color.rgb(245, 228, 186));
        diagramBoxPaint.setStyle(Paint.Style.FILL);
        diagramEdgePaint.setColor(Color.rgb(58, 36, 20));
        diagramEdgePaint.setStyle(Paint.Style.STROKE);
        diagramEdgePaint.setStrokeWidth(2.6f);
        diagramTextPaint.setColor(Color.rgb(34, 22, 14));
        diagramTextPaint.setTextSize(24f);
        diagramTextPaint.setTypeface(Typeface.create(Typeface.SERIF, Typeface.NORMAL));

        captionPaint.setColor(Color.rgb(74, 48, 26));
        captionPaint.setTextSize(22f);
        captionPaint.setTypeface(Typeface.create(Typeface.SERIF, Typeface.ITALIC));

        applyThemePaints("parchment");
    }

    private void applyThemePaints(String theme) {
        this.parchmentTheme = ("aged_gold".equals(theme) || "ivory".equals(theme)) ? theme : "parchment";
        if ("aged_gold".equals(parchmentTheme)) {
            paperBgPaint.setColor(Color.rgb(224, 186, 104));
            paperLinePaint.setColor(Color.rgb(154, 114, 54));
            paperMarginPaint.setColor(Color.argb(105, 138, 56, 38));
        } else if ("ivory".equals(parchmentTheme)) {
            paperBgPaint.setColor(Color.rgb(244, 236, 214));
            paperLinePaint.setColor(Color.rgb(194, 182, 158));
            paperMarginPaint.setColor(Color.argb(80, 166, 92, 74));
        } else {
            paperBgPaint.setColor(Color.rgb(234, 208, 148));
            paperLinePaint.setColor(Color.rgb(172, 134, 78));
            paperMarginPaint.setColor(Color.argb(95, 148, 64, 46));
        }
        paperLinePaint.setStrokeWidth(1.5f);
        paperMarginPaint.setStrokeWidth(2f);
        releaseParchmentBg();
    }

    private Typeface loadCursiveTypeface() {
        try {
            File f = new File("/system/fonts/DancingScript-Regular.ttf");
            if (f.exists()) {
                return Typeface.createFromFile(f);
            }
        } catch (Throwable ignored) {
        }
        return Typeface.create(Typeface.SERIF, Typeface.ITALIC);
    }

    public void setListener(Listener l) {
        this.listener = l;
    }

    public void setPaperTheme(String theme) {
        applyThemePaints(theme);
        invalidate();
    }

    public String getPaperTheme() {
        return parchmentTheme;
    }

    public void setPageHeaderTitle(String title) {
        this.pageHeaderTitle = title != null && !title.trim().isEmpty() ? title.trim() : "Riddle's Diary";
        invalidate();
    }

    public void setDiaryMode(boolean diary) {
        this.diaryMode = diary;
        invalidate();
    }

    public boolean isDiaryMode() {
        return diaryMode;
    }

    public void setEraserMode(boolean eraser) {
        this.eraserMode = eraser;
        if (eraser) {
            cancelScheduledRawResume();
            epdHelper.pauseRawDrawing();
        } else {
            scheduleResumeRawDrawing(80L);
        }
    }

    public boolean isEraserMode() {
        return eraserMode;
    }

    public void setInkColor(int color) {
        this.currentColor = color;
        this.eraserMode = false;
        epdHelper.updateBrush(color, baseWidth);
        scheduleResumeRawDrawing(80L);
    }

    public void setAllowFingerDraw(boolean allow) {
        this.allowFingerDraw = allow;
    }

    public void setRevealWordDelayMs(int ms) {
        this.revealWordDelayMs = Math.max(40, Math.min(800, ms));
    }

    public void setBooxEpdConfig(boolean fastRefresh, boolean rawDrawing) {
        epdHelper.setFastRefreshEnabled(fastRefresh);
        epdHelper.setRawDrawingEnabled(rawDrawing);
        if (rawDrawing && getWidth() > 0 && getHeight() > 0) {
            scheduleResumeRawDrawing(80L);
        }
    }

    public void restoreEpdNormalMode() {
        cancelScheduledRawResume();
        epdHelper.restoreNormalMode(this);
    }

    public void pauseRawDrawing() {
        cancelScheduledRawResume();
        epdHelper.pauseRawDrawing();
    }

    public void resumeRawDrawing() {
        scheduleResumeRawDrawing(40L);
    }

    private void cancelScheduledRawResume() {
        if (resumeRawDrawRunnable != null) {
            handler.removeCallbacks(resumeRawDrawRunnable);
            resumeRawDrawRunnable = null;
        }
    }

    private void scheduleResumeRawDrawing(long delayMs) {
        if (!epdHelper.isOnyxDevice() || eraserMode) return;
        cancelScheduledRawResume();
        resumeRawDrawRunnable = () -> {
            resumeRawDrawRunnable = null;
            if (!eraserMode && !twoFingerScrolling && getWidth() > 0 && getHeight() > 0 && isAttachedToWindow()) {
                epdHelper.resumeRawDrawing(InkCanvasView.this, currentColor, baseWidth, rawStrokeListener);
            }
        };
        handler.postDelayed(resumeRawDrawRunnable, delayMs);
    }

    public float getMeasuredStrokeHeightPx() {
        return lastMeasuredStrokeHeightPx;
    }

    public float getMatchedCursiveTextSizePx() {
        return matchedCursiveTextSizePx;
    }

    public void scrollByDelta(float dy) {
        epdHelper.pauseRawDrawing();
        scrollY = Math.max(0f, scrollY + dy);
        inkCacheDirty = true;
        invalidate();
        scheduleResumeRawDrawing(280L);
    }

    public void resetPendingCheckCounters() {
        strokesSinceCheck = 0;
        pathLenSinceCheck = 0f;
        hasBounds = false;
    }

    public int getStrokeCountSinceCheck() {
        return strokesSinceCheck;
    }

    public boolean isStreamActive() {
        return streamActive;
    }

    public String getEpdDiagnostics() {
        return epdHelper.getDiagnosticsSummary();
    }

    public String getPenLatencySummary() {
        if (latencyCount == 0) {
            return "no samples yet";
        }
        long[] lagCopy = Arrays.copyOf(inputLagSamples, latencyCount);
        long[] drawCopy = Arrays.copyOf(drawMicrosSamples, latencyCount);
        Arrays.sort(lagCopy);
        Arrays.sort(drawCopy);
        int p50Idx = Math.min(latencyCount - 1, (latencyCount - 1) / 2);
        return String.format(
                Locale.US,
                "in=%dms draw=%.2fms (n=%d)",
                lagCopy[p50Idx],
                drawCopy[p50Idx] / 1000.0,
                latencyCount
        );
    }

    public Rect getStrokeBoundsRect() {
        if (!hasBounds) return new Rect(0, 0, Math.max(1, getWidth()), Math.max(1, getHeight()));
        return new Rect(
                Math.max(0, (int) strokeBoundsScreenF.left),
                Math.max(0, (int) strokeBoundsScreenF.top),
                Math.min(Math.max(1, getWidth()), (int) strokeBoundsScreenF.right),
                Math.min(Math.max(1, getHeight()), (int) strokeBoundsScreenF.bottom)
        );
    }

    public void clearAll() {
        stopReveal();
        epdHelper.restoreNormalMode(this);
        streamActive = false;
        streamCursorY = -1f;
        activeStreamBlock = null;
        streamRawBuffer.setLength(0);
        activeStroke = null;
        resetPrediction();
        strokes.clear();
        strokeCountAtLastReply = 0;
        lastMeasuredStrokeHeightPx = 0f;
        matchedCursiveTextSizePx = DEFAULT_CURSIVE_TEXT_SIZE;
        for (PrintedBlock b : printedBlocks) {
            if (b.image != null && !b.image.isRecycled()) b.image.recycle();
        }
        printedBlocks.clear();
        scrollY = 0f;
        inkCacheDirty = true;
        resetPendingCheckCounters();
        invalidate();
        scheduleResumeRawDrawing(180L);
    }

    private float getContentBottomWorldY() {
        float maxY = Math.max(scrollY + 120f, FIRST_LINE_Y + 40f);
        for (Stroke s : strokes) {
            if (s.maxY > maxY) maxY = s.maxY;
        }
        for (PrintedBlock b : printedBlocks) {
            float bottom = b.worldTop + b.height;
            if (bottom > maxY) maxY = bottom;
        }
        return maxY;
    }

    private float snapToRuledLine(float y) {
        if (y < FIRST_LINE_Y) return FIRST_LINE_Y;
        float rem = (y - FIRST_LINE_Y) % LINE_SPACING;
        if (rem > 4f) return y + (LINE_SPACING - rem);
        return y;
    }

    public float measureHandwritingTextSize() {
        int total = strokes.size();
        if (total == 0) {
            lastMeasuredStrokeHeightPx = 0f;
            matchedCursiveTextSizePx = DEFAULT_CURSIVE_TEXT_SIZE;
            return matchedCursiveTextSizePx;
        }
        float density = Math.max(1f, getResources().getDisplayMetrics().density);
        float minH = Math.max(12f, 6f * density);
        float maxH = Math.min(260f, Math.max(400, getHeight()) * 0.16f);

        int startIdx = Math.max(0, Math.min(strokeCountAtLastReply, total));
        float[] heights = collectLetterHeights(startIdx, total, minH, maxH);
        if (heights.length < 3 && startIdx > 0) {
            heights = collectLetterHeights(Math.max(0, total - 32), total, minH, maxH);
        }

        if (heights.length == 0) {
            lastMeasuredStrokeHeightPx = 0f;
            matchedCursiveTextSizePx = DEFAULT_CURSIVE_TEXT_SIZE;
            return matchedCursiveTextSizePx;
        }

        Arrays.sort(heights);
        int idx70 = Math.min(heights.length - 1, Math.max(0, (int) Math.floor((heights.length - 1) * 0.70f)));
        float p70 = heights[idx70];
        float target = Math.max(MIN_CURSIVE_TEXT_SIZE, Math.min(MAX_CURSIVE_TEXT_SIZE, p70 * 1.25f));
        lastMeasuredStrokeHeightPx = p70;
        matchedCursiveTextSizePx = target;
        return target;
    }

    private float[] collectLetterHeights(int fromIdx, int toIdx, float minH, float maxH) {
        float[] tmp = new float[Math.max(1, toIdx - fromIdx)];
        int n = 0;
        for (int i = fromIdx; i < toIdx; i++) {
            Stroke s = strokes.get(i);
            if (s.pointCount == 0) continue;
            float h = s.maxY - s.minY;
            float w = s.maxX - s.minX;
            if (h < minH || h > maxH) continue;
            if (w > 3.2f * h && h < 28f) continue;
            tmp[n++] = h;
        }
        return Arrays.copyOf(tmp, n);
    }

    private void ensureRevealRunning() {
        if (revealTask == null) {
            revealTask = new RevealRunnable(this);
            handler.post(revealTask);
        }
    }

    private void scrollToKeepCursorVisible(float bottomWorldY) {
        int viewH = Math.max(400, getHeight());
        float targetScroll = Math.max(scrollY, bottomWorldY - viewH * 0.72f);
        if (targetScroll > scrollY) {
            scrollY = Math.max(0f, targetScroll);
            inkCacheDirty = true;
            invalidate();
        }
    }

    private void invalidateBlockRect(PrintedBlock b) {
        if (b == null) {
            invalidate();
            return;
        }
        int w = Math.max(1, getWidth());
        int h = Math.max(1, getHeight());
        int top = Math.max(0, (int) Math.floor(b.worldTop - scrollY - 20f));
        int bottom = Math.min(h, (int) Math.ceil(b.worldTop + b.height - scrollY + 24f));
        if (bottom <= top) return;
        int left = Math.max(0, (int) Math.floor(MARGIN_X - 28f));
        int right = Math.min(w, (int) Math.ceil(w - 24f));
        invalidate(left, top, right, bottom);
    }

    public void beginInkReplyStream() {
        epdHelper.restoreNormalMode(this);
        measureHandwritingTextSize();
        streamActive = true;
        activeStreamBlock = null;
        streamRawBuffer.setLength(0);
        float gap = Math.max(24f, matchedCursiveTextSizePx * 0.42f);
        streamCursorY = snapToRuledLine(getContentBottomWorldY() + gap);
    }

    public void appendUserVoiceMessage(String transcript) {
        String raw = transcript != null ? transcript.trim() : "";
        if (raw.isEmpty()) return;
        epdHelper.restoreNormalMode(this);
        float matched = measureHandwritingTextSize();
        float blockTextSize = Math.max(MIN_CURSIVE_TEXT_SIZE, Math.min(MAX_CURSIVE_TEXT_SIZE, matched * 0.94f));
        int viewW = Math.max(400, getWidth());
        int availW = Math.max(200, (int) (viewW - MARGIN_X - 36f));

        voicePromptPaint.setTextSize(blockTextSize);
        float startY = snapToRuledLine(getContentBottomWorldY() + 26f);

        PrintedBlock vb = new PrintedBlock("voice_prompt", startY);
        vb.textSize = blockTextSize;
        vb.textColor = Color.rgb(52, 34, 20);
        vb.setWordsFromText(raw, false);

        StaticLayout sl = StaticLayout.Builder
                .obtain(raw, 0, raw.length(), voicePromptPaint, availW)
                .setAlignment(Layout.Alignment.ALIGN_NORMAL)
                .setLineSpacing(5f, 1.12f)
                .build();
        vb.height = sl.getHeight() + Math.max(16f, blockTextSize * 0.35f);
        printedBlocks.add(vb);
        streamCursorY = vb.worldTop + vb.height + Math.max(14f, blockTextSize * 0.30f);

        scrollToKeepCursorVisible(streamCursorY);
        ensureRevealRunning();
        invalidateBlockRect(vb);
    }

    public void appendStreamingInkDelta(String delta) {
        if (delta == null || delta.isEmpty()) return;
        if (!streamActive || streamCursorY < 0f) {
            beginInkReplyStream();
        }
        streamRawBuffer.append(delta);
        String soFar = streamRawBuffer.toString().replaceFirst("^\\s+", "");
        if (soFar.isEmpty()) return;

        int viewW = Math.max(400, getWidth());
        int availW = Math.max(200, (int) (viewW - MARGIN_X - 36f));

        if (activeStreamBlock == null) {
            activeStreamBlock = new PrintedBlock("ink_text", streamCursorY);
            activeStreamBlock.textSize = matchedCursiveTextSizePx;
            activeStreamBlock.textColor = Color.rgb(28, 38, 64);
            printedBlocks.add(activeStreamBlock);
        }

        // Only expose completed words while streaming so half-words don't jump lines
        int lastWs = -1;
        for (int i = soFar.length() - 1; i >= 0; i--) {
            if (Character.isWhitespace(soFar.charAt(i))) {
                lastWs = i;
                break;
            }
        }
        String completeSlice = lastWs > 0 ? soFar.substring(0, lastWs).trim() : "";
        if (completeSlice.isEmpty()) return;

        activeStreamBlock.setWordsFromText(completeSlice, false);
        cursivePaint.setTextSize(activeStreamBlock.textSize);
        StaticLayout sl = StaticLayout.Builder
                .obtain(completeSlice, 0, completeSlice.length(), cursivePaint, availW)
                .setAlignment(Layout.Alignment.ALIGN_NORMAL)
                .setLineSpacing(Math.max(5f, activeStreamBlock.textSize * 0.12f), 1.15f)
                .build();
        activeStreamBlock.height = sl.getHeight() + Math.max(20f, activeStreamBlock.textSize * 0.40f);
        streamCursorY = activeStreamBlock.worldTop + activeStreamBlock.height + Math.max(18f, activeStreamBlock.textSize * 0.36f);

        scrollToKeepCursorVisible(streamCursorY);
        ensureRevealRunning();
        invalidateBlockRect(activeStreamBlock);
    }

    public void appendPrintBlock(JSONObject obj) {
        if (obj == null) return;
        if (!streamActive || streamCursorY < 0f) {
            beginInkReplyStream();
        }
        int viewW = Math.max(400, getWidth());
        float availW = Math.max(200f, viewW - MARGIN_X - 36f);
        String bType = obj.optString("type", "");
        if ("cad_render".equals(bType) || "image_print".equals(bType)) {
            String b64 = obj.optString("imageBase64", "");
            if (!b64.isEmpty()) {
                try {
                    byte[] raw = Base64.decode(b64, Base64.DEFAULT);
                    Bitmap bmp = BitmapFactory.decodeByteArray(raw, 0, raw.length);
                    if (bmp != null) {
                        PrintedBlock ib = new PrintedBlock(bType, streamCursorY);
                        ib.image = bmp;
                        ib.cachedImageBase64 = b64;
                        ib.caption = obj.optString("caption", obj.optString("title", ""));
                        float scale = Math.min(1f, availW / Math.max(1, bmp.getWidth()));
                        ib.height = bmp.getHeight() * scale + (ib.caption.isEmpty() ? 20f : 52f);
                        ib.revealedWords = 1;
                        printedBlocks.add(ib);
                        streamCursorY += ib.height + 28f;
                        scrollToKeepCursorVisible(streamCursorY);
                        invalidateBlockRect(ib);
                    }
                } catch (Throwable ignored) {
                }
            }
        } else if ("diagram".equals(bType) || "schematic".equals(bType)) {
            PrintedBlock gb = new PrintedBlock(bType, streamCursorY);
            gb.json = obj;
            gb.height = 420f;
            gb.revealedWords = 1;
            printedBlocks.add(gb);
            streamCursorY += gb.height + 28f;
            scrollToKeepCursorVisible(streamCursorY);
            invalidateBlockRect(gb);
        }
    }

    public void appendWorkloadResultBlock(String title, String summary, JSONArray printBlocks) {
        beginInkReplyStream();
        String text = (title != null && !title.isEmpty() ? title + " — " : "") + (summary != null ? summary : "");
        appendStreamingInkDelta(text.trim() + " ");
        finishLiveStream();
        if (printBlocks != null) {
            streamActive = true;
            streamCursorY = getContentBottomWorldY() + 18f;
            for (int i = 0; i < printBlocks.length(); i++) {
                appendPrintBlock(printBlocks.optJSONObject(i));
            }
            finishLiveStream();
        }
    }

    public void finishLiveStream() {
        String full = streamRawBuffer.toString().trim();
        if (!full.isEmpty()) {
            int viewW = Math.max(400, getWidth());
            int availW = Math.max(200, (int) (viewW - MARGIN_X - 36f));
            if (activeStreamBlock == null) {
                if (streamCursorY < 0f) {
                    float gap = Math.max(24f, matchedCursiveTextSizePx * 0.42f);
                    streamCursorY = snapToRuledLine(getContentBottomWorldY() + gap);
                }
                activeStreamBlock = new PrintedBlock("ink_text", streamCursorY);
                activeStreamBlock.textSize = matchedCursiveTextSizePx;
                activeStreamBlock.textColor = Color.rgb(28, 38, 64);
                printedBlocks.add(activeStreamBlock);
            }
            activeStreamBlock.setWordsFromText(full, false);
            cursivePaint.setTextSize(activeStreamBlock.textSize);
            StaticLayout sl = StaticLayout.Builder
                    .obtain(full, 0, full.length(), cursivePaint, availW)
                    .setAlignment(Layout.Alignment.ALIGN_NORMAL)
                    .setLineSpacing(Math.max(5f, activeStreamBlock.textSize * 0.12f), 1.15f)
                    .build();
            activeStreamBlock.height = sl.getHeight() + Math.max(20f, activeStreamBlock.textSize * 0.40f);
            streamCursorY = activeStreamBlock.worldTop + activeStreamBlock.height + 24f;
            scrollToKeepCursorVisible(streamCursorY);
            ensureRevealRunning();
            invalidateBlockRect(activeStreamBlock);
        }
        streamActive = false;
        streamCursorY = -1f;
        activeStreamBlock = null;
        streamRawBuffer.setLength(0);
        strokeCountAtLastReply = strokes.size();
    }

    private void stopReveal() {
        if (revealTask != null) {
            handler.removeCallbacks(revealTask);
            revealTask = null;
        }
    }

    /**
     * Fast tightly-cropped export covering recent handwritten strokes + nearby ink context,
     * scaled down to maxWidth (e.g. 640px) for sub-4s vision inference.
     */
    public Bitmap exportRecentInkBitmap(int maxWidth, boolean includePaper) {
        int w = Math.max(1, getWidth());
        int h = Math.max(1, getHeight());
        if (strokes.isEmpty()) {
            return exportViewportBitmap(includePaper);
        }

        int fromIdx = Math.max(0, Math.min(strokeCountAtLastReply, strokes.size() - 1));
        if (strokeCountAtLastReply >= strokes.size()) {
            fromIdx = Math.max(0, strokes.size() - 16);
        }

        float minX = Float.MAX_VALUE;
        float minY = Float.MAX_VALUE;
        float maxX = -Float.MAX_VALUE;
        float maxY = -Float.MAX_VALUE;
        for (int i = fromIdx; i < strokes.size(); i++) {
            Stroke s = strokes.get(i);
            if (s.pointCount == 0) continue;
            if (s.minX < minX) minX = s.minX;
            if (s.minY < minY) minY = s.minY;
            if (s.maxX > maxX) maxX = s.maxX;
            if (s.maxY > maxY) maxY = s.maxY;
        }

        if (minX > maxX) {
            return exportViewportBitmap(includePaper);
        }

        float cropLeft = Math.max(0f, minX - 100f);
        float cropRight = Math.min((float) w, maxX + 100f);
        if (cropRight - cropLeft < Math.min(w, 480f)) {
            float midX = (cropLeft + cropRight) * 0.5f;
            cropLeft = Math.max(0f, midX - 240f);
            cropRight = Math.min((float) w, cropLeft + 480f);
        }
        float cropTop = Math.max(scrollY, minY - 220f);
        float cropBottom = Math.min(scrollY + h, maxY + 90f);
        if (cropBottom - cropTop < 220f) {
            cropTop = Math.max(scrollY, cropBottom - 220f);
        }

        int cw = Math.max(64, (int) Math.ceil(cropRight - cropLeft));
        int ch = Math.max(64, (int) Math.ceil(cropBottom - cropTop));
        Bitmap bmp = Bitmap.createBitmap(cw, ch, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(bmp);
        if (includePaper) {
            c.drawRect(0, 0, cw, ch, paperBgPaint);
        }
        c.save();
        c.translate(-cropLeft, -(cropTop - scrollY));
        Rect full = new Rect(0, 0, w, h);
        drawPrintedAndInk(c, w, h, full, true);
        c.restore();

        if (bmp.getWidth() > maxWidth) {
            int scaledH = Math.max(1, (int) ((long) bmp.getHeight() * maxWidth / bmp.getWidth()));
            Bitmap scaled = Bitmap.createScaledBitmap(bmp, maxWidth, scaledH, true);
            bmp.recycle();
            return scaled;
        }
        return bmp;
    }

    public Bitmap exportViewportBitmap(boolean includePaper) {
        int w = Math.max(1, getWidth());
        int h = Math.max(1, getHeight());
        Bitmap bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(bmp);
        Rect full = new Rect(0, 0, w, h);
        if (includePaper) {
            drawPaperBackground(c, w, h, full);
        }
        drawPrintedAndInk(c, w, h, full, true);
        return bmp;
    }

    public JSONObject exportPageStateJson() {
        JSONObject out = new JSONObject();
        try {
            out.put("scrollY", scrollY);
            out.put("strokeCountAtLastReply", strokeCountAtLastReply);
            out.put("paperTheme", parchmentTheme);
            JSONArray sArr = new JSONArray();
            for (Stroke s : strokes) {
                if (s.pointCount > 0) sArr.put(s.toJson());
            }
            out.put("strokes", sArr);

            JSONArray bArr = new JSONArray();
            for (PrintedBlock b : printedBlocks) {
                JSONObject bo = new JSONObject();
                bo.put("type", b.type);
                bo.put("worldTop", b.worldTop);
                bo.put("height", b.height);
                bo.put("textSize", b.textSize);
                bo.put("textColor", b.textColor);
                bo.put("text", b.text);
                bo.put("caption", b.caption);
                if (b.json != null) bo.put("json", b.json);
                if (b.image != null && !b.image.isRecycled()) {
                    if (b.cachedImageBase64 != null && !b.cachedImageBase64.isEmpty()) {
                        if (b.cachedImageBase64.length() < 360000) {
                            bo.put("imageBase64", b.cachedImageBase64);
                        }
                    } else {
                        ByteArrayOutputStream bos = new ByteArrayOutputStream();
                        b.image.compress(Bitmap.CompressFormat.PNG, 85, bos);
                        if (bos.size() < 260000) {
                            b.cachedImageBase64 = Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP);
                            bo.put("imageBase64", b.cachedImageBase64);
                        }
                    }
                }
                bArr.put(bo);
            }
            out.put("blocks", bArr);
        } catch (Exception ignored) {
        }
        return out;
    }

    public void importPageStateJson(JSONObject state) {
        clearAll();
        if (state == null) return;
        scrollY = Math.max(0f, (float) state.optDouble("scrollY", 0.0));
        strokeCountAtLastReply = state.optInt("strokeCountAtLastReply", 0);

        JSONArray sArr = state.optJSONArray("strokes");
        if (sArr != null) {
            for (int i = 0; i < sArr.length(); i++) {
                Stroke s = Stroke.fromJson(sArr.optJSONObject(i));
                if (s != null) strokes.add(s);
            }
        }

        JSONArray bArr = state.optJSONArray("blocks");
        if (bArr != null) {
            for (int i = 0; i < bArr.length(); i++) {
                JSONObject bo = bArr.optJSONObject(i);
                if (bo == null) continue;
                String bType = bo.optString("type", "ink_text");
                float top = (float) bo.optDouble("worldTop", FIRST_LINE_Y);
                if ("workload_result".equals(bType)) {
                    String summary = bo.optString("text", "");
                    String title = bo.optString("title", "");
                    String combined = (!title.isEmpty() ? title + " — " : "") + summary;
                    PrintedBlock pb = new PrintedBlock("ink_text", top);
                    pb.textSize = (float) bo.optDouble("textSize", DEFAULT_CURSIVE_TEXT_SIZE);
                    pb.textColor = bo.optInt("textColor", Color.rgb(28, 38, 64));
                    pb.setWordsFromText(combined, true);
                    int viewW = Math.max(400, getWidth());
                    int availW = Math.max(200, (int) (viewW - MARGIN_X - 36f));
                    cursivePaint.setTextSize(pb.textSize);
                    StaticLayout sl = StaticLayout.Builder
                            .obtain(pb.text, 0, pb.text.length(), cursivePaint, availW)
                            .setAlignment(Layout.Alignment.ALIGN_NORMAL)
                            .setLineSpacing(Math.max(5f, pb.textSize * 0.12f), 1.15f)
                            .build();
                    pb.height = Math.max((float) bo.optDouble("height", 60.0), sl.getHeight() + 20f);
                    printedBlocks.add(pb);
                    continue;
                }
                PrintedBlock pb = new PrintedBlock(bType, top);
                pb.height = (float) bo.optDouble("height", 60.0);
                pb.textSize = (float) bo.optDouble("textSize", DEFAULT_CURSIVE_TEXT_SIZE);
                pb.textColor = bo.optInt("textColor", Color.rgb(28, 38, 64));
                pb.caption = bo.optString("caption", "");
                pb.json = bo.optJSONObject("json");
                String txt = bo.optString("text", "");
                if (!txt.isEmpty()) {
                    pb.setWordsFromText(txt, true);
                } else {
                    pb.revealedWords = 1;
                }
                String b64 = bo.optString("imageBase64", "");
                if (!b64.isEmpty()) {
                    try {
                        byte[] raw = Base64.decode(b64, Base64.DEFAULT);
                        pb.image = BitmapFactory.decodeByteArray(raw, 0, raw.length);
                        pb.cachedImageBase64 = b64;
                    } catch (Throwable ignored) {
                    }
                }
                printedBlocks.add(pb);
            }
        }
        if (strokeCountAtLastReply <= 0 && !strokes.isEmpty()) {
            strokeCountAtLastReply = strokes.size();
        }
        inkCacheDirty = true;
        invalidate();
        scheduleResumeRawDrawing(180L);
    }

    @Override
    protected void onLayout(boolean changed, int left, int top, int right, int bottom) {
        super.onLayout(changed, left, top, right, bottom);
        if (epdHelper.isOnyxDevice() && getWidth() > 0 && getHeight() > 0 && isAttachedToWindow()) {
            if (!epdHelper.isTouchHelperAttached()) {
                post(() -> epdHelper.attachTouchHelper(InkCanvasView.this, currentColor, baseWidth, rawStrokeListener));
            } else if (changed) {
                epdHelper.updateLimitRect(this);
            }
        }
    }

    @Override
    protected void onSizeChanged(int w, int h, int oldw, int oldh) {
        super.onSizeChanged(w, h, oldw, oldh);
        if (w != oldw || h != oldh) {
            releaseInkCache();
            releaseParchmentBg();
            inkCacheDirty = true;
            if (w > 0 && h > 0 && epdHelper.isTouchHelperAttached()) {
                epdHelper.updateLimitRect(this);
            }
        }
    }

    @Override
    protected void onDetachedFromWindow() {
        cancelScheduledRawResume();
        stopReveal();
        epdHelper.restoreNormalMode(this);
        epdHelper.detachTouchHelper();
        releaseInkCache();
        releaseParchmentBg();
        super.onDetachedFromWindow();
    }

    private void releaseParchmentBg() {
        if (parchmentBgBitmap != null) {
            if (!parchmentBgBitmap.isRecycled()) parchmentBgBitmap.recycle();
            parchmentBgBitmap = null;
        }
    }

    private void releaseInkCache() {
        if (inkCacheBitmap != null) {
            if (!inkCacheBitmap.isRecycled()) inkCacheBitmap.recycle();
            inkCacheBitmap = null;
            inkCacheCanvas = null;
        }
    }

    private void ensureParchmentBg(int w, int h) {
        if (w <= 0 || h <= 0) return;
        if (parchmentBgBitmap != null && !parchmentBgBitmap.isRecycled()
                && parchmentBgBitmap.getWidth() == w && parchmentBgBitmap.getHeight() == h) {
            return;
        }
        releaseParchmentBg();
        parchmentBgBitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(parchmentBgBitmap);

        int centerCol;
        int midCol;
        int edgeCol;
        if ("aged_gold".equals(parchmentTheme)) {
            centerCol = Color.rgb(233, 201, 127);
            midCol = Color.rgb(224, 186, 104);
            edgeCol = Color.rgb(189, 145, 67);
        } else if ("ivory".equals(parchmentTheme)) {
            centerCol = Color.rgb(250, 244, 228);
            midCol = Color.rgb(241, 230, 202);
            edgeCol = Color.rgb(218, 202, 168);
        } else {
            centerCol = Color.rgb(240, 218, 159);
            midCol = Color.rgb(234, 208, 148);
            edgeCol = Color.rgb(204, 166, 98);
        }

        Paint gradPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        float radius = Math.max(w, h) * 0.72f;
        gradPaint.setShader(new RadialGradient(
                w * 0.5f,
                h * 0.44f,
                radius,
                new int[]{centerCol, midCol, edgeCol},
                new float[]{0f, 0.62f, 1f},
                Shader.TileMode.CLAMP
        ));
        c.drawRect(0, 0, w, h, gradPaint);

        // Subtle deterministic parchment fiber grain
        Paint grainPaint = new Paint();
        Random rng = new Random(43001993L);
        int count = Math.min(2400, (w * h) / 650);
        for (int i = 0; i < count; i++) {
            float gx = rng.nextFloat() * w;
            float gy = rng.nextFloat() * h;
            boolean dark = rng.nextBoolean();
            grainPaint.setColor(dark ? Color.argb(14, 110, 72, 24) : Color.argb(16, 255, 248, 220));
            c.drawRect(gx, gy, gx + 2f, gy + 1.5f, grainPaint);
        }
    }

    private void ensureInkCache(int w, int h) {
        if (w <= 0 || h <= 0) return;
        if (inkCacheBitmap == null || inkCacheBitmap.isRecycled()
                || inkCacheBitmap.getWidth() != w || inkCacheBitmap.getHeight() != h) {
            releaseInkCache();
            inkCacheBitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
            inkCacheCanvas = new Canvas(inkCacheBitmap);
            inkCacheDirty = true;
        }
        if (inkCacheDirty && inkCacheCanvas != null) {
            inkCacheCanvas.drawColor(Color.TRANSPARENT, PorterDuff.Mode.CLEAR);
            inkCacheCanvas.save();
            inkCacheCanvas.translate(0f, -scrollY);
            float visTop = scrollY - 80f;
            float visBottom = scrollY + h + 80f;
            for (Stroke s : strokes) {
                if (s.maxY < visTop || s.minY > visBottom) continue;
                inkPaint.setColor(s.color);
                inkPaint.setStrokeWidth(s.width);
                inkCacheCanvas.drawPath(s.worldPath, inkPaint);
            }
            inkCacheCanvas.restore();
            inkCacheDirty = false;
        }
    }

    private void commitStrokeToInkCache(Stroke s) {
        if (s == null || s.pointCount == 0) return;
        if (inkCacheBitmap == null || inkCacheBitmap.isRecycled() || inkCacheCanvas == null || inkCacheDirty) {
            return;
        }
        inkCacheCanvas.save();
        inkCacheCanvas.translate(0f, -scrollY);
        inkPaint.setColor(s.color);
        inkPaint.setStrokeWidth(s.width);
        if (s.pointCount == 1) {
            inkCacheCanvas.drawPoint(s.xs[0], s.ys[0], inkPaint);
        } else {
            inkCacheCanvas.drawPath(s.worldPath, inkPaint);
        }
        inkCacheCanvas.restore();
    }

    private void resetPrediction() {
        predHistCount = 0;
        predActive = false;
    }

    private void pushPredictionSample(float wx, float wy, long tMs) {
        if (predHistCount < 3) {
            predHistX[predHistCount] = wx;
            predHistY[predHistCount] = wy;
            predHistT[predHistCount] = tMs;
            predHistCount++;
        } else {
            predHistX[0] = predHistX[1];
            predHistY[0] = predHistY[1];
            predHistT[0] = predHistT[1];
            predHistX[1] = predHistX[2];
            predHistY[1] = predHistY[2];
            predHistT[1] = predHistT[2];
            predHistX[2] = wx;
            predHistY[2] = wy;
            predHistT[2] = tMs;
        }
        predActive = false;
        if (predHistCount < 2) return;
        int iLast = predHistCount - 1;
        int iPrev = predHistCount - 2;
        long dt1 = Math.max(1L, predHistT[iLast] - predHistT[iPrev]);
        float vx1 = (predHistX[iLast] - predHistX[iPrev]) / dt1;
        float vy1 = (predHistY[iLast] - predHistY[iPrev]) / dt1;
        float speed1 = (float) Math.hypot(vx1, vy1);
        if (speed1 < 0.04f) return;

        float damping = 1.0f;
        if (predHistCount >= 3) {
            long dt0 = Math.max(1L, predHistT[1] - predHistT[0]);
            float vx0 = (predHistX[1] - predHistX[0]) / dt0;
            float vy0 = (predHistY[1] - predHistY[0]) / dt0;
            float speed0 = (float) Math.hypot(vx0, vy0);
            if (speed0 > 0.01f) {
                float cosTheta = Math.max(-1f, Math.min(1f, (vx0 * vx1 + vy0 * vy1) / (speed0 * speed1)));
                if (cosTheta <= 0.35f) return;
                damping = Math.max(0.15f, Math.min(1.0f, (cosTheta - 0.35f) / 0.65f));
            }
        }

        float dx = vx1 * PREDICT_LOOKAHEAD_MS * damping;
        float dy = vy1 * PREDICT_LOOKAHEAD_MS * damping;
        float dist = (float) Math.hypot(dx, dy);
        if (dist < 0.75f) return;
        if (dist > MAX_PREDICT_DIST) {
            float scale = MAX_PREDICT_DIST / dist;
            dx *= scale;
            dy *= scale;
        }
        predWorldX = Math.max(0f, Math.min(Math.max(1, getWidth()), wx + dx));
        predWorldY = Math.max(scrollY, wy + dy);
        predActive = true;
    }

    private void recordLatencySample(long inputLagMs, long drawMicros) {
        inputLagSamples[latencyCursor] = Math.max(0L, inputLagMs);
        drawMicrosSamples[latencyCursor] = Math.max(0L, drawMicros);
        latencyCursor = (latencyCursor + 1) % LATENCY_CAP;
        if (latencyCount < LATENCY_CAP) latencyCount++;
    }

    @Override
    protected void onDraw(Canvas canvas) {
        super.onDraw(canvas);
        long t0 = System.nanoTime();
        int w = getWidth();
        int h = getHeight();
        if (w <= 0 || h <= 0) return;
        if (!canvas.getClipBounds(clipRect) || clipRect.isEmpty()) {
            clipRect.set(0, 0, w, h);
        }
        if (diaryMode) {
            drawPaperBackground(canvas, w, h, clipRect);
        }
        drawPrintedAndInk(canvas, w, h, clipRect, false);
        if (activeStroke != null) {
            long drawMicros = (System.nanoTime() - t0) / 1000L;
            drawMicrosSamples[(latencyCursor + LATENCY_CAP - 1) % LATENCY_CAP] = Math.max(0L, drawMicros);
        }
    }

    private void drawPaperBackground(Canvas canvas, int w, int h, Rect clip) {
        ensureParchmentBg(w, h);
        if (parchmentBgBitmap != null && !parchmentBgBitmap.isRecycled()) {
            canvas.drawBitmap(parchmentBgBitmap, clip, clip, null);
        } else {
            canvas.drawRect(clip, paperBgPaint);
        }

        // Antique vertical margin line
        if (clip.left <= MARGIN_LINE_X + 2f && clip.right >= MARGIN_LINE_X - 2f) {
            canvas.drawLine(MARGIN_LINE_X, clip.top, MARGIN_LINE_X, clip.bottom, paperMarginPaint);
        }

        // Classic script header at top of page (scrolls cleanly with scrollY)
        float headerScreenY = 54f - scrollY;
        if (headerScreenY >= clip.top - 40f && headerScreenY <= clip.bottom + 40f) {
            canvas.drawText(pageHeaderTitle, MARGIN_X, headerScreenY, headerPaint);
            canvas.drawLine(MARGIN_X, headerScreenY + 14f, w - 36f, headerScreenY + 14f, headerRulePaint);
        }

        float offset = scrollY % LINE_SPACING;
        float first = FIRST_LINE_Y - offset;
        float minY = Math.max(0f, clip.top - 2f);
        float maxY = Math.min(h, clip.bottom + 2f);
        if (first < minY) {
            int steps = (int) Math.floor((minY - first) / LINE_SPACING);
            first += steps * LINE_SPACING;
        }
        for (float sy = first; sy <= maxY; sy += LINE_SPACING) {
            if (sy >= 0f && sy + scrollY >= FIRST_LINE_Y - 2f) {
                canvas.drawLine(clip.left, sy, clip.right, sy, paperLinePaint);
            }
        }
    }

    private TextPaint getPaintForBlock(PrintedBlock b) {
        TextPaint tp = "voice_prompt".equals(b.type) ? voicePromptPaint : cursivePaint;
        tp.setTextSize(b.textSize);
        tp.setColor(b.textColor);
        return tp;
    }

    private StaticLayout getOrBuildBlockLayout(PrintedBlock b, int count, int availW) {
        if (b.cachedLayout != null && b.cachedWordCount == count && b.cachedAvailW == availW) {
            return b.cachedLayout;
        }
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < count; i++) {
            if (i > 0) sb.append(' ');
            sb.append(b.words[i]);
        }
        String shown = sb.toString();
        TextPaint tp = getPaintForBlock(b);
        float lineAdd = Math.max(5f, b.textSize * 0.12f);
        b.cachedLayout = StaticLayout.Builder
                .obtain(shown, 0, shown.length(), tp, availW)
                .setAlignment(Layout.Alignment.ALIGN_NORMAL)
                .setLineSpacing(lineAdd, 1.15f)
                .build();
        b.cachedWordCount = count;
        b.cachedAvailW = availW;
        return b.cachedLayout;
    }

    private void drawPrintedAndInk(Canvas canvas, int w, int h, Rect clip, boolean exportMode) {
        canvas.save();
        canvas.translate(0f, -scrollY);
        float visTop = scrollY + clip.top - 24f;
        float visBottom = scrollY + clip.bottom + 24f;
        int availW = Math.max(200, (int) (w - MARGIN_X - 36f));

        for (PrintedBlock b : printedBlocks) {
            if (b.worldTop + b.height < visTop || b.worldTop > visBottom) continue;
            if (!diaryMode) {
                tmpRectF.set(MARGIN_X - 18f, b.worldTop - 10f, w - 24f, b.worldTop + b.height + 6f);
                canvas.drawRoundRect(tmpRectF, 10f, 10f, overlayWashPaint);
                canvas.drawRoundRect(tmpRectF, 10f, 10f, overlayBorderPaint);
            }
            if ("ink_text".equals(b.type) || "voice_prompt".equals(b.type)) {
                int count = exportMode ? b.words.length : Math.min(b.revealedWords, b.words.length);
                if (count > 0) {
                    StaticLayout sl = getOrBuildBlockLayout(b, count, availW);
                    canvas.save();
                    canvas.translate(MARGIN_X, b.worldTop);
                    sl.draw(canvas);
                    canvas.restore();
                }
            } else if (("cad_render".equals(b.type) || "image_print".equals(b.type)) && b.image != null && !b.image.isRecycled()) {
                float scale = Math.min(1f, (float) availW / Math.max(1, b.image.getWidth()));
                float dw = b.image.getWidth() * scale;
                float dh = b.image.getHeight() * scale;
                tmpRectF.set(MARGIN_X, b.worldTop, MARGIN_X + dw, b.worldTop + dh);
                canvas.drawBitmap(b.image, null, tmpRectF, null);
                if (!b.caption.isEmpty()) {
                    canvas.drawText(b.caption, MARGIN_X + 6f, tmpRectF.bottom + 28f, captionPaint);
                }
            } else if ("diagram".equals(b.type) && b.json != null) {
                tmpRectF.set(MARGIN_X, b.worldTop, w - 36f, b.worldTop + b.height);
                drawDiagram(canvas, b.json, tmpRectF);
            } else if ("schematic".equals(b.type) && b.json != null) {
                tmpRectF.set(MARGIN_X, b.worldTop, w - 36f, b.worldTop + b.height);
                drawSchematic(canvas, b.json, tmpRectF);
            }
        }

        if (exportMode) {
            float expTop = scrollY - 80f;
            float expBottom = scrollY + h + 80f;
            for (Stroke s : strokes) {
                if (s.maxY < expTop || s.minY > expBottom) continue;
                inkPaint.setColor(s.color);
                inkPaint.setStrokeWidth(s.width);
                canvas.drawPath(s.worldPath, inkPaint);
            }
            if (activeStroke != null) {
                inkPaint.setColor(activeStroke.color);
                inkPaint.setStrokeWidth(activeStroke.width);
                canvas.drawPath(activeStroke.worldPath, inkPaint);
            }
            canvas.restore();
        } else {
            canvas.restore();
            ensureInkCache(w, h);
            if (inkCacheBitmap != null && !inkCacheBitmap.isRecycled()) {
                canvas.drawBitmap(inkCacheBitmap, clip, clip, null);
            }
            if (activeStroke != null && activeStroke.pointCount > 0) {
                canvas.save();
                canvas.translate(0f, -scrollY);
                inkPaint.setColor(activeStroke.color);
                inkPaint.setStrokeWidth(activeStroke.width);
                if (activeStroke.pointCount == 1) {
                    canvas.drawPoint(activeStroke.xs[0], activeStroke.ys[0], inkPaint);
                } else {
                    canvas.drawPath(activeStroke.worldPath, inkPaint);
                }
                if (predActive) {
                    canvas.drawLine(activeStroke.lastX(), activeStroke.lastY(), predWorldX, predWorldY, inkPaint);
                }
                canvas.restore();
            }
        }
    }

    private void drawDiagram(Canvas canvas, JSONObject diagram, RectF box) {
        String title = diagram.optString("title", "Diagram");
        canvas.drawText(title, box.left, box.top + 24f, captionPaint);
        RectF inner = new RectF(box.left, box.top + 36f, box.right, box.bottom);
        JSONArray nodes = diagram.optJSONArray("nodes");
        if (nodes == null || nodes.length() == 0) return;

        Map<String, float[]> centers = new HashMap<>();
        float nodeW = Math.min(220f, inner.width() * 0.28f);
        float nodeH = 56f;

        for (int i = 0; i < nodes.length(); i++) {
            JSONObject n = nodes.optJSONObject(i);
            if (n == null) continue;
            String id = n.optString("id", "n" + i);
            float nx = (float) n.optDouble("x", 0.2 + (i % 3) * 0.3);
            float ny = (float) n.optDouble("y", 0.25 + (i / 3) * 0.42);
            float cx = inner.left + Math.max(0.14f, Math.min(0.86f, nx)) * inner.width();
            float cy = inner.top + Math.max(0.18f, Math.min(0.82f, ny)) * inner.height();
            centers.put(id, new float[]{cx, cy});
        }

        JSONArray edges = diagram.optJSONArray("edges");
        if (edges != null) {
            for (int i = 0; i < edges.length(); i++) {
                JSONObject e = edges.optJSONObject(i);
                if (e == null) continue;
                float[] a = centers.get(e.optString("from", ""));
                float[] b = centers.get(e.optString("to", ""));
                if (a == null || b == null) continue;
                canvas.drawLine(a[0], a[1], b[0], b[1], diagramEdgePaint);
                String lbl = e.optString("label", "");
                if (!lbl.isEmpty()) {
                    canvas.drawText(lbl, (a[0] + b[0]) * 0.5f, (a[1] + b[1]) * 0.5f - 8f, diagramTextPaint);
                }
            }
        }

        for (int i = 0; i < nodes.length(); i++) {
            JSONObject n = nodes.optJSONObject(i);
            if (n == null) continue;
            String id = n.optString("id", "n" + i);
            String label = n.optString("label", id);
            float[] c = centers.get(id);
            if (c == null) continue;
            RectF r = new RectF(c[0] - nodeW * 0.5f, c[1] - nodeH * 0.5f, c[0] + nodeW * 0.5f, c[1] + nodeH * 0.5f);
            canvas.drawRoundRect(r, 10f, 10f, diagramBoxPaint);
            canvas.drawRoundRect(r, 10f, 10f, diagramEdgePaint);
            canvas.drawText(label, r.left + 12f, r.centerY() + 8f, diagramTextPaint);
        }
    }

    private void drawSchematic(Canvas canvas, JSONObject schematic, RectF box) {
        String title = schematic.optString("title", "Wiring Schematic");
        canvas.drawText("WIRING: " + title, box.left, box.top + 24f, captionPaint);
        RectF inner = new RectF(box.left, box.top + 38f, box.right, box.bottom);
        JSONArray comps = schematic.optJSONArray("components");
        if (comps == null || comps.length() == 0) return;

        Map<String, RectF> compRects = new HashMap<>();
        Map<String, float[]> pinAnchors = new HashMap<>();
        float compW = Math.min(260f, inner.width() * 0.34f);

        for (int i = 0; i < comps.length(); i++) {
            JSONObject c = comps.optJSONObject(i);
            if (c == null) continue;
            String id = c.optString("id", "c" + i);
            JSONArray pins = c.optJSONArray("pins");
            int pinCount = pins != null ? pins.length() : 0;
            float compH = Math.max(76f, 44f + pinCount * 28f);
            float cx = inner.left + Math.max(0.18f, Math.min(0.82f, (float) c.optDouble("x", i % 2 == 0 ? 0.22 : 0.78))) * inner.width();
            float cy = inner.top + Math.max(0.20f, Math.min(0.80f, (float) c.optDouble("y", 0.35 + (i / 2) * 0.4))) * inner.height();
            RectF r = new RectF(cx - compW * 0.5f, cy - compH * 0.5f, cx + compW * 0.5f, cy + compH * 0.5f);
            compRects.put(id, r);
            if (pins != null) {
                for (int p = 0; p < pinCount; p++) {
                    String pname = pins.optString(p, "");
                    float py = r.top + 48f + p * 28f;
                    float px = cx < inner.centerX() ? r.right : r.left;
                    pinAnchors.put(id + ":" + pname, new float[]{px, py});
                }
            }
        }

        JSONArray wires = schematic.optJSONArray("wires");
        if (wires != null) {
            for (int i = 0; i < wires.length(); i++) {
                JSONObject w = wires.optJSONObject(i);
                if (w == null) continue;
                String from = w.optString("from", "");
                String to = w.optString("to", "");
                float[] a = pinAnchors.get(from + ":" + w.optString("fromPin", ""));
                float[] b = pinAnchors.get(to + ":" + w.optString("toPin", ""));
                if (a == null && compRects.containsKey(from)) {
                    RectF rf = compRects.get(from);
                    a = new float[]{rf.centerX(), rf.centerY()};
                }
                if (b == null && compRects.containsKey(to)) {
                    RectF rt = compRects.get(to);
                    b = new float[]{rt.centerX(), rt.centerY()};
                }
                if (a == null || b == null) continue;
                float midX = (a[0] + b[0]) * 0.5f;
                Path wp = new Path();
                wp.moveTo(a[0], a[1]);
                wp.lineTo(midX, a[1]);
                wp.lineTo(midX, b[1]);
                wp.lineTo(b[0], b[1]);
                canvas.drawPath(wp, diagramEdgePaint);
                String lbl = w.optString("label", "");
                if (!lbl.isEmpty()) {
                    canvas.drawText(lbl, midX + 6f, (a[1] + b[1]) * 0.5f - 6f, captionPaint);
                }
            }
        }

        for (int i = 0; i < comps.length(); i++) {
            JSONObject c = comps.optJSONObject(i);
            if (c == null) continue;
            String id = c.optString("id", "c" + i);
            String label = c.optString("label", id);
            RectF r = compRects.get(id);
            if (r == null) continue;
            canvas.drawRoundRect(r, 8f, 8f, diagramBoxPaint);
            canvas.drawRoundRect(r, 8f, 8f, diagramEdgePaint);
            canvas.drawText(label, r.left + 12f, r.top + 28f, diagramTextPaint);
            JSONArray pins = c.optJSONArray("pins");
            if (pins != null) {
                for (int p = 0; p < pins.length(); p++) {
                    canvas.drawText("• " + pins.optString(p, ""), r.left + 14f, r.top + 54f + p * 28f, captionPaint);
                }
            }
        }
    }

    @Override
    public boolean onTouchEvent(MotionEvent ev) {
        if (ev.getPointerCount() >= 2) {
            int action = ev.getActionMasked();
            float avgY = (ev.getY(0) + ev.getY(1)) * 0.5f;
            if (action == MotionEvent.ACTION_POINTER_DOWN) {
                epdHelper.pauseRawDrawing();
                if (activeStroke != null) {
                    activeStroke = null;
                    resetPrediction();
                    epdHelper.restoreNormalMode(this);
                    invalidate();
                }
                twoFingerScrolling = true;
                twoFingerLastY = avgY;
                return true;
            } else if (action == MotionEvent.ACTION_MOVE && twoFingerScrolling) {
                float dy = twoFingerLastY - avgY;
                twoFingerLastY = avgY;
                scrollByDelta(dy);
                return true;
            } else if (action == MotionEvent.ACTION_POINTER_UP || action == MotionEvent.ACTION_UP) {
                twoFingerScrolling = false;
                scheduleResumeRawDrawing(260L);
                return true;
            }
        }
        if (twoFingerScrolling) {
            if (ev.getActionMasked() == MotionEvent.ACTION_UP || ev.getActionMasked() == MotionEvent.ACTION_CANCEL) {
                twoFingerScrolling = false;
                scheduleResumeRawDrawing(260L);
            }
            return true;
        }

        int toolType = ev.getToolType(0);
        boolean isStylus = toolType == MotionEvent.TOOL_TYPE_STYLUS || toolType == MotionEvent.TOOL_TYPE_ERASER;
        if (isStylus) {
            stylusSeenRecently = true;
            lastStylusTimeMs = System.currentTimeMillis();
        } else {
            if (!allowFingerDraw) {
                return true;
            }
            if (stylusSeenRecently && (System.currentTimeMillis() - lastStylusTimeMs) < 1500) {
                return true;
            }
        }

        boolean useEraser = eraserMode || toolType == MotionEvent.TOOL_TYPE_ERASER;
        if (isStylus && !useEraser && epdHelper.hasRecentRawEvent(400L)) {
            // Onyx TouchHelper is verified live and already rendering/capturing raw stylus points
            pendingRawVerify = false;
            pendingRawVerifyDownMs = 0L;
            return true;
        }
        float sx = ev.getX();
        float sy = ev.getY();
        float wx = sx;
        float wy = sy + scrollY;

        if (useEraser) {
            pendingRawVerify = false;
            if (ev.getActionMasked() == MotionEvent.ACTION_DOWN && listener != null) {
                listener.onPenDown();
            }
            eraseNear(wx, wy, 26f);
            return true;
        }

        float pressure = ev.getPressure() > 0 ? Math.max(0.35f, Math.min(1.8f, ev.getPressure() * 1.4f)) : 1.0f;
        long evTime = ev.getEventTime();

        switch (ev.getActionMasked()) {
            case MotionEvent.ACTION_DOWN: {
                requestUnbufferedDispatch(ev);
                if (revealTask != null) stopReveal();
                if (listener != null) listener.onPenDown();
                if (isStylus && epdHelper.isTouchHelperActive()) {
                    pendingRawVerify = true;
                    pendingRawVerifyDownMs = SystemClock.uptimeMillis();
                } else {
                    pendingRawVerify = false;
                    pendingRawVerifyDownMs = 0L;
                }
                float w = baseWidth * pressure;
                ensureInkCache(getWidth(), getHeight());
                resetPrediction();
                activeStroke = new Stroke(currentColor, w);
                activeStroke.addPoint(wx, wy, true);
                pushPredictionSample(wx, wy, evTime);
                epdHelper.beginStylusDraw(this, sx, sy, pressure, currentColor, w, evTime);
                recordLatencySample(SystemClock.uptimeMillis() - evTime, 0L);
                lastTouchX = sx;
                lastTouchY = sy;
                expandScreenBounds(sx, sy);
                if (!shouldSuppressHwuiInvalidate()) {
                    int pad = (int) Math.ceil(w + 8f);
                    invalidate(
                            Math.max(0, (int) sx - pad),
                            Math.max(0, (int) sy - pad),
                            Math.min(Math.max(1, getWidth()), (int) sx + pad),
                            Math.min(Math.max(1, getHeight()), (int) sy + pad)
                    );
                }
                return true;
            }

            case MotionEvent.ACTION_MOVE: {
                if (pendingRawVerify) {
                    if (epdHelper.hasRecentRawEvent(400L)) {
                        pendingRawVerify = false;
                        pendingRawVerifyDownMs = 0L;
                        activeStroke = null;
                        resetPrediction();
                        return true;
                    }
                    if ((SystemClock.uptimeMillis() - pendingRawVerifyDownMs) >= 25L) {
                        pendingRawVerify = false;
                        pendingRawVerifyDownMs = 0L;
                        epdHelper.abortTouchHelperAndUnfreeze(this, "no raw callback within 25ms");
                    }
                }
                if (activeStroke == null) return true;
                int pad = (int) Math.ceil(activeStroke.width + MAX_PREDICT_DIST + 8f);
                dirtyRect.set(Integer.MAX_VALUE, Integer.MAX_VALUE, Integer.MIN_VALUE, Integer.MIN_VALUE);
                boolean drewAny = false;
                int hist = ev.getHistorySize();
                for (int i = 0; i < hist; i++) {
                    float hx = ev.getHistoricalX(i);
                    float hy = ev.getHistoricalY(i);
                    long ht = ev.getHistoricalEventTime(i);
                    float rawHp = ev.getHistoricalPressure(i);
                    float hp = rawHp > 0 ? Math.max(0.35f, Math.min(1.8f, rawHp * 1.4f)) : pressure;
                    float hwx = hx;
                    float hwy = hy + scrollY;
                    float prevWx = activeStroke.lastX();
                    float prevWy = activeStroke.lastY();
                    if (activeStroke.addPoint(hwx, hwy, false)) {
                        pushPredictionSample(hwx, hwy, ht);
                        expandDirty(prevWx, prevWy - scrollY, hx, hy, pad);
                        drewAny = true;
                    }
                    epdHelper.onStylusMove(this, hx, hy, hp, activeStroke.width, ht);
                    float dx = hx - lastTouchX;
                    float dy = hy - lastTouchY;
                    pathLenSinceCheck += (float) Math.sqrt(dx * dx + dy * dy);
                    expandScreenBounds(hx, hy);
                    lastTouchX = hx;
                    lastTouchY = hy;
                }
                float prevWx = activeStroke.lastX();
                float prevWy = activeStroke.lastY();
                if (activeStroke.addPoint(wx, wy, false)) {
                    pushPredictionSample(wx, wy, evTime);
                    expandDirty(prevWx, prevWy - scrollY, sx, sy, pad);
                    if (predActive) {
                        expandDirty(sx, sy, predWorldX, predWorldY - scrollY, pad);
                    }
                    drewAny = true;
                }
                epdHelper.onStylusMove(this, sx, sy, pressure, activeStroke.width, evTime);
                recordLatencySample(SystemClock.uptimeMillis() - evTime, 0L);
                float dx = sx - lastTouchX;
                float dy = sy - lastTouchY;
                pathLenSinceCheck += (float) Math.sqrt(dx * dx + dy * dy);
                expandScreenBounds(sx, sy);
                lastTouchX = sx;
                lastTouchY = sy;
                if (drewAny && dirtyRect.left <= dirtyRect.right && !shouldSuppressHwuiInvalidate()) {
                    invalidate(dirtyRect);
                }
                return true;
            }

            case MotionEvent.ACTION_UP:
            case MotionEvent.ACTION_CANCEL: {
                if (pendingRawVerify) {
                    pendingRawVerify = false;
                    pendingRawVerifyDownMs = 0L;
                    if (epdHelper.hasRecentRawEvent(400L)) {
                        activeStroke = null;
                        resetPrediction();
                        return true;
                    }
                    epdHelper.abortTouchHelperAndUnfreeze(this, "no raw callback before ACTION_UP");
                }
                if (activeStroke != null) {
                    float prevWx = activeStroke.lastX();
                    float prevWy = activeStroke.lastY();
                    float w = activeStroke.width;
                    int pad = (int) Math.ceil(w + MAX_PREDICT_DIST + 8f);
                    activeStroke.addPoint(wx, wy, true);
                    activeStroke.finishPath();
                    resetPrediction();
                    epdHelper.endStylusDraw(this, sx, sy, pressure, w, evTime);
                    Stroke finished = activeStroke;
                    strokes.add(finished);
                    strokesSinceCheck += 1;
                    activeStroke = null;
                    commitStrokeToInkCache(finished);
                    if (!shouldSuppressHwuiInvalidate()) {
                        invalidate(
                                Math.max(0, (int) Math.min(prevWx, sx) - pad),
                                Math.max(0, (int) Math.min(prevWy - scrollY, sy) - pad),
                                Math.min(Math.max(1, getWidth()), (int) Math.max(prevWx, sx) + pad),
                                Math.min(Math.max(1, getHeight()), (int) Math.max(prevWy - scrollY, sy) + pad)
                        );
                    }
                } else {
                    resetPrediction();
                    epdHelper.endStylusDraw(this, sx, sy, pressure, baseWidth, evTime);
                }
                if (listener != null) {
                    listener.onPenUp(strokesSinceCheck, pathLenSinceCheck, getStrokeBoundsRect());
                }
                if (isStylus && !useEraser && epdHelper.isOnyxDevice() && !epdHelper.isTouchHelperActive()) {
                    scheduleResumeRawDrawing(120L);
                }
                return true;
            }

            default:
                return super.onTouchEvent(ev);
        }
    }

    private void expandDirty(float x0, float y0, float x1, float y1, int pad) {
        int l = Math.max(0, (int) Math.floor(Math.min(x0, x1)) - pad);
        int t = Math.max(0, (int) Math.floor(Math.min(y0, y1)) - pad);
        int r = Math.min(Math.max(1, getWidth()), (int) Math.ceil(Math.max(x0, x1)) + pad);
        int b = Math.min(Math.max(1, getHeight()), (int) Math.ceil(Math.max(y0, y1)) + pad);
        if (dirtyRect.left > dirtyRect.right) {
            dirtyRect.set(l, t, r, b);
        } else {
            dirtyRect.union(l, t, r, b);
        }
    }

    private void eraseNear(float wx, float wy, float radius) {
        boolean changed = false;
        Iterator<Stroke> it = strokes.iterator();
        while (it.hasNext()) {
            if (it.next().hitsPoint(wx, wy, radius)) {
                it.remove();
                changed = true;
            }
        }
        if (changed) {
            inkCacheDirty = true;
            invalidate();
        }
    }

    private void expandScreenBounds(float sx, float sy) {
        if (!hasBounds) {
            strokeBoundsScreenF.set(sx, sy, sx + 1f, sy + 1f);
            hasBounds = true;
        } else {
            strokeBoundsScreenF.union(sx, sy);
        }
    }
}
