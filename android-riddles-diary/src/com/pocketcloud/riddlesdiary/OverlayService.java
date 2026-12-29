package com.pocketcloud.riddlesdiary;

import android.Manifest;
import android.app.AlertDialog;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.provider.Settings;
import android.text.TextUtils;
import android.util.Log;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;
import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class OverlayService extends Service {
    private static final String TAG = "RiddlesDiary";
    public static final String ACTION_OPEN_OVERLAY = "com.pocketcloud.riddlesdiary.OPEN_OVERLAY";
    public static final String ACTION_OPEN_DIARY = "com.pocketcloud.riddlesdiary.OPEN_DIARY";
    public static final String ACTION_HIDE_OVERLAY = "com.pocketcloud.riddlesdiary.HIDE_OVERLAY";
    private static final String CHANNEL_ID = "riddles_diary_overlay";

    private static volatile boolean running = false;

    private WindowManager windowManager;
    private ConfigStore.Config config;
    private PageCacheStore.SessionState sessionState;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final ExecutorService executor = Executors.newCachedThreadPool();
    private final VoiceRecorder voiceRecorder = new VoiceRecorder();

    private TextView quillBubble;
    private WindowManager.LayoutParams bubbleParams;

    private LinearLayout overlayRoot;
    private WindowManager.LayoutParams overlayParams;
    private FrameLayout canvasHolder;
    private InkCanvasView inkCanvasView;
    private ScrollView bookshelfDrawer;
    private LinearLayout bookshelfList;

    private TextView contextPill;
    private TextView statusPill;
    private Button micBtn;
    private Button modeBtn;
    private Button paperBtn;
    private Button fingerBtn;
    private Button colorBtn;
    private Button eraserBtn;
    private Button pageIndicatorBtn;
    private LinearLayout actionRow;

    private boolean overlayOpen = false;
    private ApiClient.CancelToken inFlightCall = null;
    private ApiClient.CancelToken eventStreamToken = null;
    private Runnable idleTimerRunnable = null;
    private Runnable debouncedSaveRunnable = null;
    private String lastStatusText = "";
    private JSONObject lastSurfaceContext = new JSONObject();

    private final List<JSONObject> currentPages = new ArrayList<>();
    private final List<JSONObject> activeWorkloads = new ArrayList<>();
    private String activeNotebookTitle = "Riddle's Diary";
    private int currentPageIndex = 0;

    private final int[] inkColors = new int[]{
            Color.rgb(26, 20, 14),
            Color.rgb(122, 24, 24),
            Color.rgb(24, 42, 78),
            Color.rgb(24, 72, 44)
    };
    private final String[] colorLabels = new String[]{"Blk", "Red", "Nav", "Grn"};
    private int colorIdx = 0;

    public static boolean isRunning() {
        return running;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        running = true;
        config = ConfigStore.load(this);
        sessionState = PageCacheStore.loadSessionState(this);
        activeNotebookTitle = sessionState.notebookTitle;
        windowManager = (WindowManager) getSystemService(WINDOW_SERVICE);
        startAsForeground();
        if (Settings.canDrawOverlays(this)) {
            createQuillBubble();
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        config = ConfigStore.load(this);
        applyConfigToCanvas();
        if (Settings.canDrawOverlays(this) && quillBubble == null) {
            createQuillBubble();
        }
        String act = intent != null ? intent.getAction() : null;
        if (ACTION_OPEN_DIARY.equals(act)) {
            openOverlay(true);
        } else if (ACTION_OPEN_OVERLAY.equals(act)) {
            openOverlay(false);
        } else if (ACTION_HIDE_OVERLAY.equals(act)) {
            closeOverlay();
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        saveCurrentPageLocally();
        voiceRecorder.cancel();
        cancelPendingPipeline();
        stopEventStream();
        if (inkCanvasView != null) {
            inkCanvasView.restoreEpdNormalMode();
        }
        removeViews();
        executor.shutdownNow();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private boolean hasRecordAudioPermission() {
        return checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
    }

    private void startAsForeground() {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(
                    CHANNEL_ID,
                    "Riddle's Diary Overlay",
                    NotificationManager.IMPORTANCE_LOW
            );
            nm.createNotificationChannel(ch);
        }
        Intent openIntent = new Intent(this, OverlayService.class).setAction(ACTION_OPEN_DIARY);
        PendingIntent pi = PendingIntent.getService(
                this, 0, openIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        Notification.Builder nb = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
        Notification n = nb
                .setContentTitle("Riddle's Diary Ready")
                .setContentText("Tap floating quill (✦) to open parchment or overlay")
                .setSmallIcon(android.R.drawable.ic_menu_edit)
                .setContentIntent(pi)
                .setOngoing(true)
                .build();
        boolean hasMic = hasRecordAudioPermission();
        if (Build.VERSION.SDK_INT >= 34) {
            int fgsType = ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
                    | (hasMic ? ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE : 0);
            startForeground(101, n, fgsType);
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && hasMic) {
            startForeground(101, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
        } else {
            startForeground(101, n);
        }
    }

    private int overlayWindowType() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                : WindowManager.LayoutParams.TYPE_PHONE;
    }

    private int getNavBarHeight() {
        int resId = getResources().getIdentifier("navigation_bar_height", "dimen", "android");
        int px = resId > 0 ? getResources().getDimensionPixelSize(resId) : 0;
        return Math.max(126, px);
    }

    private void createQuillBubble() {
        if (quillBubble != null || windowManager == null) return;
        quillBubble = new TextView(this);
        quillBubble.setText("✦");
        quillBubble.setTextSize(24f);
        quillBubble.setTextColor(Color.rgb(245, 224, 172));
        quillBubble.setGravity(Gravity.CENTER);
        GradientDrawable bg = new GradientDrawable();
        bg.setShape(GradientDrawable.OVAL);
        bg.setColor(Color.rgb(66, 40, 20));
        bg.setStroke(3, Color.rgb(228, 198, 134));
        quillBubble.setBackground(bg);

        int size = 96;
        int screenH = Math.max(1200, getResources().getDisplayMetrics().heightPixels);
        bubbleParams = new WindowManager.LayoutParams(
                size,
                size,
                overlayWindowType(),
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
                PixelFormat.TRANSLUCENT
        );
        bubbleParams.gravity = Gravity.TOP | Gravity.END;
        bubbleParams.x = 24;
        bubbleParams.y = Math.max(400, (int) (screenH * 0.44f));
        quillBubble.setOnTouchListener(new BubbleTouchListener(this));
        try {
            windowManager.addView(quillBubble, bubbleParams);
        } catch (Throwable t) {
            Log.e(TAG, "createQuillBubble failed", t);
            quillBubble = null;
        }
    }

    private void applyConfigToCanvas() {
        if (inkCanvasView == null || config == null) return;
        inkCanvasView.setAllowFingerDraw(config.allowFingerDraw);
        inkCanvasView.setRevealWordDelayMs(config.revealWordDelayMs);
        inkCanvasView.setBooxEpdConfig(config.booxFastRefresh, config.booxRawDrawing);
        String theme = (sessionState != null && sessionState.paperTheme != null && !sessionState.paperTheme.isEmpty())
                ? sessionState.paperTheme
                : config.paperTheme;
        inkCanvasView.setPaperTheme(theme);
    }

    private void openOverlay(boolean diaryMode) {
        if (!Settings.canDrawOverlays(this)) {
            Toast.makeText(this, "Enable Display over other apps first", Toast.LENGTH_LONG).show();
            return;
        }
        if (overlayRoot == null) {
            buildOverlayView();
        }
        applyConfigToCanvas();
        inkCanvasView.setDiaryMode(diaryMode);
        styleBtn(paperBtn, diaryMode);
        paperBtn.setText(diaryMode ? "Diary*" : "Overlay");
        refreshSurfaceContextPill();
        overlayParams.flags = buildOverlayWindowFlags(diaryMode);

        if (!overlayOpen && overlayRoot.getParent() == null) {
            try {
                windowManager.addView(overlayRoot, overlayParams);
                overlayOpen = true;
                if (diaryMode) overlayRoot.requestFocus();
            } catch (Throwable t) {
                Log.e(TAG, "openOverlay addView failed", t);
            }
        } else {
            overlayOpen = true;
            applyOverlayWindowFlags(diaryMode);
        }
        if (quillBubble != null) {
            quillBubble.setVisibility(View.GONE);
        }

        // Instant local restore + warm backend worker + SSE listener
        restoreCachedActivePage();
        inkCanvasView.resumeRawDrawing();
        syncNotebookOrSurfaceWithBackend(diaryMode);
        startEventStream();
    }

    private void closeOverlay() {
        saveCurrentPageLocally();
        syncCurrentPageToServerAsync();
        voiceRecorder.cancel();
        resetMicButton();
        cancelPendingPipeline();
        stopEventStream();
        hideBookshelf();
        if (inkCanvasView != null) {
            inkCanvasView.pauseRawDrawing();
            inkCanvasView.restoreEpdNormalMode();
        }
        if (overlayRoot != null && overlayRoot.getParent() != null) {
            try {
                windowManager.removeView(overlayRoot);
            } catch (Throwable t) {
                Log.e(TAG, "closeOverlay removeView failed", t);
            }
        }
        overlayOpen = false;
        if (quillBubble != null) {
            quillBubble.setVisibility(View.VISIBLE);
        }
    }

    private static final class OverlayBackKeyListener implements View.OnKeyListener {
        private final OverlayService service;

        OverlayBackKeyListener(OverlayService service) {
            this.service = service;
        }

        @Override
        public boolean onKey(View v, int keyCode, KeyEvent event) {
            if (keyCode == KeyEvent.KEYCODE_BACK && event != null && event.getAction() == KeyEvent.ACTION_UP) {
                if (service.bookshelfDrawer != null && service.bookshelfDrawer.getVisibility() == View.VISIBLE) {
                    service.hideBookshelf();
                } else {
                    service.closeOverlay();
                }
                return true;
            }
            return false;
        }
    }

    private int buildOverlayWindowFlags(boolean diaryMode) {
        int flags = WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
                | WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED;
        if (!diaryMode) {
            flags |= WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE;
        }
        return flags;
    }

    private void applyOverlayWindowFlags(boolean diaryMode) {
        if (overlayParams == null) return;
        int targetFlags = buildOverlayWindowFlags(diaryMode);
        if (overlayParams.flags == targetFlags) return;
        overlayParams.flags = targetFlags;
        if (overlayRoot != null && overlayRoot.getParent() != null) {
            try {
                windowManager.updateViewLayout(overlayRoot, overlayParams);
                if (diaryMode) overlayRoot.requestFocus();
            } catch (Throwable ignored) {
            }
        }
    }

    private void buildOverlayView() {
        overlayRoot = new LinearLayout(this);
        overlayRoot.setOrientation(LinearLayout.VERTICAL);
        overlayRoot.setBackgroundColor(Color.TRANSPARENT);
        overlayRoot.setFocusableInTouchMode(true);
        overlayRoot.setOnKeyListener(new OverlayBackKeyListener(this));

        canvasHolder = new FrameLayout(this);
        inkCanvasView = new InkCanvasView(this);
        applyConfigToCanvas();
        inkCanvasView.setListener(new CanvasPenListener(this));
        canvasHolder.addView(inkCanvasView, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
        ));

        bookshelfDrawer = new ScrollView(this);
        bookshelfDrawer.setBackgroundColor(Color.argb(248, 232, 206, 148));
        bookshelfDrawer.setVisibility(View.GONE);
        bookshelfList = new LinearLayout(this);
        bookshelfList.setOrientation(LinearLayout.VERTICAL);
        bookshelfList.setPadding(36, 48, 36, 48);
        bookshelfDrawer.addView(bookshelfList);
        canvasHolder.addView(bookshelfDrawer, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
        ));

        overlayRoot.addView(canvasHolder, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                0,
                1f
        ));

        View divider = new View(this);
        divider.setBackgroundColor(Color.rgb(122, 82, 36));
        overlayRoot.addView(divider, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                3
        ));

        // Warm parchment & antique leather dock positioned safely above Boox's NavigationBar0
        LinearLayout bottomDock = new LinearLayout(this);
        bottomDock.setOrientation(LinearLayout.VERTICAL);
        bottomDock.setBackgroundColor(Color.rgb(228, 202, 146));
        bottomDock.setPadding(18, 10, 18, getNavBarHeight() + 16);

        actionRow = new LinearLayout(this);
        actionRow.setOrientation(LinearLayout.HORIZONTAL);
        actionRow.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams arLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
        );
        arLp.setMargins(0, 0, 0, 8);
        bottomDock.addView(actionRow, arLp);
        renderWaxSealBar();

        // Row 1: Context + Status on left, Mic + Ask + Exit on right
        LinearLayout row1 = new LinearLayout(this);
        row1.setOrientation(LinearLayout.HORIZONTAL);
        row1.setGravity(Gravity.CENTER_VERTICAL);

        LinearLayout infoCol = new LinearLayout(this);
        infoCol.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams icLp = new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
        icLp.setMargins(4, 0, 12, 0);

        contextPill = new TextView(this);
        contextPill.setTextColor(Color.rgb(58, 34, 16));
        contextPill.setTextSize(14f);
        contextPill.setSingleLine(true);
        contextPill.setEllipsize(TextUtils.TruncateAt.MIDDLE);
        contextPill.setTypeface(Typeface.SERIF, Typeface.BOLD);
        infoCol.addView(contextPill);

        statusPill = new TextView(this);
        statusPill.setText("Ready · two-finger drag to scroll");
        statusPill.setTextColor(Color.rgb(92, 62, 32));
        statusPill.setTextSize(12f);
        statusPill.setSingleLine(true);
        statusPill.setEllipsize(TextUtils.TruncateAt.END);
        infoCol.addView(statusPill);
        row1.addView(infoCol, icLp);

        micBtn = makePrimaryButton("🎙 Mic", Color.rgb(74, 46, 22), v -> onMicButtonClick());
        row1.addView(micBtn);

        Button askBtn = makePrimaryButton("✦ Ask", Color.rgb(56, 32, 16), v -> triggerPipeline(false));
        row1.addView(askBtn);

        Button exitBtn = makePrimaryButton("✕ Exit", Color.rgb(126, 26, 26), v -> closeOverlay());
        row1.addView(exitBtn);
        bottomDock.addView(row1);

        // Row 2: Book & Page Navigation
        LinearLayout rowBooks = new LinearLayout(this);
        rowBooks.setOrientation(LinearLayout.HORIZONTAL);
        rowBooks.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams rbLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
        );
        rbLp.setMargins(0, 8, 0, 0);

        rowBooks.addView(makeDockButton("Books", false, 1f, false, v -> toggleBookshelf()));
        rowBooks.addView(makeDockButton("◀", false, 0.55f, true, v -> switchPageByOffset(-1)));
        pageIndicatorBtn = makeDockButton("Pg 1/1", false, 1.1f, true, v -> toggleBookshelf());
        rowBooks.addView(pageIndicatorBtn);
        rowBooks.addView(makeDockButton("▶", false, 0.55f, true, v -> switchPageByOffset(1)));
        rowBooks.addView(makeDockButton("+Page", false, 0.9f, true, v -> createAndOpenNextPage()));
        rowBooks.addView(makeDockButton("▲", false, 0.55f, true, v -> inkCanvasView.scrollByDelta(-380f)));
        rowBooks.addView(makeDockButton("▼", false, 0.55f, true, v -> inkCanvasView.scrollByDelta(380f)));
        bottomDock.addView(rowBooks, rbLp);

        // Row 3: Mode & Ink Tools
        LinearLayout row2 = new LinearLayout(this);
        row2.setOrientation(LinearLayout.HORIZONTAL);
        row2.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams r2Lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
        );
        r2Lp.setMargins(0, 8, 0, 0);

        paperBtn = makeDockButton("Diary*", true, 1f, false, v -> {
            saveCurrentPageLocally();
            syncCurrentPageToServerAsync();
            boolean next = !inkCanvasView.isDiaryMode();
            inkCanvasView.setDiaryMode(next);
            styleBtn(paperBtn, next);
            paperBtn.setText(next ? "Diary*" : "Overlay");
            refreshSurfaceContextPill();
            applyOverlayWindowFlags(next);
            syncNotebookOrSurfaceWithBackend(next);
            setStatus(next ? "Diary parchment" : "Screen overlay");
        });
        row2.addView(paperBtn);

        modeBtn = makeDockButton(config.autoTrigger ? "Auto*" : "Manual", config.autoTrigger, 1f, true, v -> {
            config.autoTrigger = !config.autoTrigger;
            ConfigStore.save(this, config);
            styleBtn(modeBtn, config.autoTrigger);
            modeBtn.setText(config.autoTrigger ? "Auto*" : "Manual");
            setStatus(config.autoTrigger ? "Auto-reply ON" : "Manual mode");
        });
        row2.addView(modeBtn);

        colorBtn = makeDockButton(colorLabels[colorIdx], false, 0.8f, true, v -> {
            colorIdx = (colorIdx + 1) % inkColors.length;
            inkCanvasView.setInkColor(inkColors[colorIdx]);
            colorBtn.setText(colorLabels[colorIdx]);
            styleBtn(eraserBtn, false);
            eraserBtn.setText("Erase");
            setStatus("Ink: " + colorLabels[colorIdx]);
        });
        row2.addView(colorBtn);

        eraserBtn = makeDockButton("Erase", false, 0.9f, true, v -> {
            boolean next = !inkCanvasView.isEraserMode();
            inkCanvasView.setEraserMode(next);
            styleBtn(eraserBtn, next);
            eraserBtn.setText(next ? "Erase*" : "Erase");
            setStatus(next ? "Eraser active" : "Pen active");
        });
        row2.addView(eraserBtn);

        fingerBtn = makeDockButton(config.allowFingerDraw ? "Touch*" : "PenOnly", config.allowFingerDraw, 1f, true, v -> {
            config.allowFingerDraw = !config.allowFingerDraw;
            inkCanvasView.setAllowFingerDraw(config.allowFingerDraw);
            ConfigStore.save(this, config);
            styleBtn(fingerBtn, config.allowFingerDraw);
            fingerBtn.setText(config.allowFingerDraw ? "Touch*" : "PenOnly");
            setStatus(config.allowFingerDraw ? "Finger + Stylus" : "Stylus Only");
        });
        row2.addView(fingerBtn);

        row2.addView(makeDockButton("Clear", false, 0.85f, true, v -> {
            voiceRecorder.cancel();
            resetMicButton();
            cancelPendingPipeline();
            inkCanvasView.clearAll();
            saveCurrentPageLocally();
            syncCurrentPageToServerAsync();
            setStatus("Page cleared");
        }));

        bottomDock.addView(row2, r2Lp);
        overlayRoot.addView(bottomDock, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
        ));

        overlayParams = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.MATCH_PARENT,
                WindowManager.LayoutParams.MATCH_PARENT,
                overlayWindowType(),
                buildOverlayWindowFlags(true),
                PixelFormat.TRANSLUCENT
        );
    }

    private void restoreCachedActivePage() {
        if (inkCanvasView == null || sessionState == null) return;
        if (sessionState.pageId != null && !sessionState.pageId.isEmpty()) {
            JSONObject cached = PageCacheStore.loadPageJson(this, sessionState.pageId);
            if (cached != null) {
                inkCanvasView.importPageStateJson(cached);
            }
        }
        updateHeaderAndPagePill();
    }

    private void saveCurrentPageLocally() {
        if (debouncedSaveRunnable != null) {
            handler.removeCallbacks(debouncedSaveRunnable);
            debouncedSaveRunnable = null;
        }
        if (inkCanvasView == null || sessionState == null) return;
        if (sessionState.pageId != null && !sessionState.pageId.isEmpty()) {
            PageCacheStore.savePageJson(this, sessionState.pageId, inkCanvasView.exportPageStateJson());
        }
        PageCacheStore.saveSessionState(this, sessionState);
    }

    private void cancelDebouncedLocalSave() {
        if (debouncedSaveRunnable != null) {
            handler.removeCallbacks(debouncedSaveRunnable);
            debouncedSaveRunnable = null;
        }
    }

    private void scheduleDebouncedLocalSave(long delayMs) {
        cancelDebouncedLocalSave();
        debouncedSaveRunnable = () -> {
            debouncedSaveRunnable = null;
            if (inkCanvasView == null || sessionState == null) return;
            final String pageId = sessionState.pageId;
            if (pageId == null || pageId.isEmpty()) return;
            final JSONObject pageJson = inkCanvasView.exportPageStateJson();
            final PageCacheStore.SessionState stateSnap = sessionState;
            executor.execute(() -> {
                try {
                    PageCacheStore.savePageJson(OverlayService.this, pageId, pageJson);
                    PageCacheStore.saveSessionState(OverlayService.this, stateSnap);
                } catch (Throwable ignored) {
                }
            });
        };
        handler.postDelayed(debouncedSaveRunnable, delayMs);
    }

    private void syncCurrentPageToServerAsync() {
        if (inkCanvasView == null || sessionState == null || sessionState.pageId == null || sessionState.pageId.isEmpty()) {
            return;
        }
        final String pageId = sessionState.pageId;
        final JSONObject payload = inkCanvasView.exportPageStateJson();
        try {
            payload.put("surfaceContext", lastSurfaceContext);
        } catch (Exception ignored) {
        }
        executor.execute(() -> {
            try {
                ApiClient.putPage(config, pageId, payload);
            } catch (Exception ignored) {
            }
        });
    }

    private void syncNotebookOrSurfaceWithBackend(boolean diaryMode) {
        final JSONObject ctxSnapshot = lastSurfaceContext;
        executor.execute(() -> {
            try {
                JSONObject res;
                if (diaryMode) {
                    String nbId = (sessionState.notebookId != null && !sessionState.notebookId.isEmpty())
                            ? sessionState.notebookId
                            : "diary-main";
                    res = ApiClient.getNotebook(config, nbId);
                } else {
                    res = ApiClient.resolveSurface(config, "", "", ctxSnapshot);
                }
                applyServerNotebookPayload(res);
                ApiClient.postWarmNotebook(config, sessionState.notebookId);
            } catch (Exception e) {
                Log.w(TAG, "Backend sync skipped: " + e.getMessage());
            }
        });
    }

    private void applyServerNotebookPayload(JSONObject res) {
        if (res == null) return;
        JSONObject nb = res.optJSONObject("notebook");
        JSONArray pagesArr = res.optJSONArray("pages");
        JSONObject rawPg = res.optJSONObject("activePage");
        if (rawPg == null) rawPg = res.optJSONObject("page");
        final JSONObject activePg = rawPg;
        JSONArray wlArr = res.optJSONArray("workloads");

        handler.post(() -> {
            if (nb != null) {
                sessionState.notebookId = nb.optString("id", "diary-main");
                activeNotebookTitle = nb.optString("title", "Riddle's Diary");
                sessionState.notebookTitle = activeNotebookTitle;
                String theme = nb.optString("paperTheme", "parchment");
                sessionState.paperTheme = theme;
                if (inkCanvasView != null) inkCanvasView.setPaperTheme(theme);
            }
            currentPages.clear();
            if (pagesArr != null) {
                for (int i = 0; i < pagesArr.length(); i++) {
                    JSONObject p = pagesArr.optJSONObject(i);
                    if (p != null) currentPages.add(p);
                }
            }
            if (activePg != null) {
                String pgId = activePg.optString("id", "");
                boolean switching = !pgId.isEmpty() && !pgId.equals(sessionState.pageId);
                sessionState.pageId = pgId;
                updateCurrentPageIndex();
                JSONObject local = PageCacheStore.loadPageJson(this, pgId);
                JSONArray srvStrokes = activePg.optJSONArray("strokes");
                JSONArray srvBlocks = activePg.optJSONArray("blocks");
                boolean srvHasContent = (srvStrokes != null && srvStrokes.length() > 0)
                        || (srvBlocks != null && srvBlocks.length() > 0);
                if (switching || local == null) {
                    if (srvHasContent && inkCanvasView != null) {
                        inkCanvasView.importPageStateJson(activePg);
                    } else if (local != null && inkCanvasView != null) {
                        inkCanvasView.importPageStateJson(local);
                    } else if (inkCanvasView != null && switching) {
                        inkCanvasView.clearAll();
                    }
                }
            }
            activeWorkloads.clear();
            if (wlArr != null) {
                for (int i = 0; i < wlArr.length(); i++) {
                    JSONObject w = wlArr.optJSONObject(i);
                    if (w != null) activeWorkloads.add(w);
                }
            }
            PageCacheStore.saveSessionState(this, sessionState);
            updateHeaderAndPagePill();
            renderWaxSealBar();
        });
    }

    private void updateCurrentPageIndex() {
        currentPageIndex = 0;
        for (int i = 0; i < currentPages.size(); i++) {
            if (currentPages.get(i).optString("id", "").equals(sessionState.pageId)) {
                currentPageIndex = i;
                break;
            }
        }
    }

    private void updateHeaderAndPagePill() {
        int total = Math.max(1, currentPages.size());
        int disp = Math.min(total, currentPageIndex + 1);
        if (pageIndicatorBtn != null) {
            pageIndicatorBtn.setText("Pg " + disp + "/" + total);
        }
        if (inkCanvasView != null) {
            inkCanvasView.setPageHeaderTitle(activeNotebookTitle + " · Page " + toRoman(disp));
        }
        if (inkCanvasView != null && inkCanvasView.isDiaryMode() && contextPill != null) {
            contextPill.setText("📖 " + activeNotebookTitle + " · Pg " + disp + "/" + total);
        }
    }

    private static String toRoman(int n) {
        String[] romans = {"I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI", "XII"};
        return (n >= 1 && n <= romans.length) ? romans[n - 1] : String.valueOf(n);
    }

    private void switchPageByOffset(int delta) {
        if (currentPages.isEmpty()) return;
        int nextIdx = currentPageIndex + delta;
        if (nextIdx < 0 || nextIdx >= currentPages.size()) {
            setStatus(delta < 0 ? "First page" : "Last page · tap +Page");
            return;
        }
        JSONObject target = currentPages.get(nextIdx);
        openSpecificPage(target.optString("id", ""));
    }

    private void openSpecificPage(String targetPageId) {
        if (targetPageId == null || targetPageId.isEmpty()) return;
        saveCurrentPageLocally();
        syncCurrentPageToServerAsync();

        sessionState.pageId = targetPageId;
        updateCurrentPageIndex();
        PageCacheStore.saveSessionState(this, sessionState);

        JSONObject local = PageCacheStore.loadPageJson(this, targetPageId);
        if (local != null) {
            inkCanvasView.importPageStateJson(local);
        } else {
            inkCanvasView.clearAll();
        }
        updateHeaderAndPagePill();
        hideBookshelf();

        executor.execute(() -> {
            try {
                JSONObject res = ApiClient.getPage(config, targetPageId);
                JSONObject pg = res.optJSONObject("page");
                if (pg != null && targetPageId.equals(sessionState.pageId)) {
                    JSONArray s = pg.optJSONArray("strokes");
                    JSONArray b = pg.optJSONArray("blocks");
                    if (local == null && ((s != null && s.length() > 0) || (b != null && b.length() > 0))) {
                        handler.post(() -> inkCanvasView.importPageStateJson(pg));
                    }
                }
            } catch (Exception ignored) {
            }
        });
    }

    private void createAndOpenNextPage() {
        saveCurrentPageLocally();
        syncCurrentPageToServerAsync();
        setStatus("Turning page…");
        executor.execute(() -> {
            try {
                JSONObject res = ApiClient.createPage(config, sessionState.notebookId);
                JSONObject pg = res.optJSONObject("page");
                JSONArray pagesArr = res.optJSONArray("pages");
                handler.post(() -> {
                    currentPages.clear();
                    if (pagesArr != null) {
                        for (int i = 0; i < pagesArr.length(); i++) {
                            JSONObject p = pagesArr.optJSONObject(i);
                            if (p != null) currentPages.add(p);
                        }
                    }
                    if (pg != null) {
                        sessionState.pageId = pg.optString("id", "");
                        updateCurrentPageIndex();
                        inkCanvasView.clearAll();
                        saveCurrentPageLocally();
                        updateHeaderAndPagePill();
                        setStatus("New page ready");
                    }
                    hideBookshelf();
                });
            } catch (Exception e) {
                setStatus("Page error: " + e.getMessage());
            }
        });
    }

    private void toggleBookshelf() {
        if (bookshelfDrawer == null) return;
        if (bookshelfDrawer.getVisibility() == View.VISIBLE) {
            hideBookshelf();
            return;
        }
        if (inkCanvasView != null) {
            inkCanvasView.pauseRawDrawing();
        }
        bookshelfDrawer.setVisibility(View.VISIBLE);
        renderBookshelfLoading();
        executor.execute(() -> {
            try {
                JSONObject nbs = ApiClient.getNotebooks(config);
                handler.post(() -> populateBookshelf(nbs.optJSONArray("notebooks")));
            } catch (Exception e) {
                handler.post(() -> populateBookshelf(null));
            }
        });
    }

    private void hideBookshelf() {
        if (bookshelfDrawer != null) {
            bookshelfDrawer.setVisibility(View.GONE);
        }
        if (inkCanvasView != null && overlayOpen) {
            inkCanvasView.resumeRawDrawing();
        }
    }

    private void renderBookshelfLoading() {
        bookshelfList.removeAllViews();
        TextView hdr = new TextView(this);
        hdr.setText("Bookshelf & Parchment Themes");
        hdr.setTextSize(20f);
        hdr.setTypeface(Typeface.SERIF, Typeface.BOLD);
        hdr.setTextColor(Color.rgb(58, 34, 16));
        bookshelfList.addView(hdr);
    }

    private void populateBookshelf(JSONArray notebooksArr) {
        bookshelfList.removeAllViews();

        LinearLayout topRow = new LinearLayout(this);
        topRow.setOrientation(LinearLayout.HORIZONTAL);
        topRow.setGravity(Gravity.CENTER_VERTICAL);
        TextView hdr = new TextView(this);
        hdr.setText("Diary Books & Pages");
        hdr.setTextSize(20f);
        hdr.setTypeface(Typeface.SERIF, Typeface.BOLD);
        hdr.setTextColor(Color.rgb(58, 34, 16));
        topRow.addView(hdr, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
        topRow.addView(makeBarButton("+ New Book", false, v -> promptNewBook()));
        topRow.addView(makeBarButton("Close", false, v -> hideBookshelf()));
        bookshelfList.addView(topRow);

        // Theme row
        TextView tLbl = new TextView(this);
        tLbl.setText("Parchment Paper:");
        tLbl.setTextColor(Color.rgb(88, 56, 26));
        tLbl.setPadding(0, 22, 0, 8);
        bookshelfList.addView(tLbl);

        LinearLayout themeRow = new LinearLayout(this);
        themeRow.setOrientation(LinearLayout.HORIZONTAL);
        themeRow.addView(makeBarButton("Aged Parchment", "parchment".equals(sessionState.paperTheme), v -> changePaperTheme("parchment")));
        themeRow.addView(makeBarButton("Deep Gold", "aged_gold".equals(sessionState.paperTheme), v -> changePaperTheme("aged_gold")));
        themeRow.addView(makeBarButton("Classic Ivory", "ivory".equals(sessionState.paperTheme), v -> changePaperTheme("ivory")));
        bookshelfList.addView(themeRow);

        // Current Book Pages
        TextView pLbl = new TextView(this);
        pLbl.setText("Pages in " + activeNotebookTitle + ":");
        pLbl.setTextColor(Color.rgb(88, 56, 26));
        pLbl.setPadding(0, 24, 0, 8);
        bookshelfList.addView(pLbl);

        LinearLayout pagesFlow = new LinearLayout(this);
        pagesFlow.setOrientation(LinearLayout.HORIZONTAL);
        for (int i = 0; i < currentPages.size(); i++) {
            JSONObject pg = currentPages.get(i);
            String pid = pg.optString("id", "");
            boolean cur = pid.equals(sessionState.pageId);
            pagesFlow.addView(makeBarButton("Pg " + (i + 1), cur, v -> openSpecificPage(pid)));
        }
        pagesFlow.addView(makeBarButton("+ New Page", false, v -> createAndOpenNextPage()));
        bookshelfList.addView(pagesFlow);

        // All Notebooks
        if (notebooksArr != null && notebooksArr.length() > 0) {
            TextView bLbl = new TextView(this);
            bLbl.setText("All Books:");
            bLbl.setTextColor(Color.rgb(88, 56, 26));
            bLbl.setPadding(0, 26, 0, 10);
            bookshelfList.addView(bLbl);

            for (int i = 0; i < notebooksArr.length(); i++) {
                JSONObject nb = notebooksArr.optJSONObject(i);
                if (nb == null) continue;
                String id = nb.optString("id", "");
                String title = nb.optString("title", id);
                int pc = nb.optInt("pageCount", 1);
                boolean isCur = id.equals(sessionState.notebookId);
                Button btn = makeBarButton((isCur ? "📖 " : "") + title + " (" + pc + "p)", isCur, v -> switchNotebook(id));
                LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.MATCH_PARENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT
                );
                lp.setMargins(0, 0, 0, 10);
                btn.setLayoutParams(lp);
                bookshelfList.addView(btn);
            }
        }
    }

    private void changePaperTheme(String theme) {
        sessionState.paperTheme = theme;
        if (inkCanvasView != null) inkCanvasView.setPaperTheme(theme);
        PageCacheStore.saveSessionState(this, sessionState);
        hideBookshelf();
        executor.execute(() -> {
            try {
                JSONObject patch = new JSONObject();
                patch.put("paperTheme", theme);
                ApiClient.updateNotebook(config, sessionState.notebookId, patch);
            } catch (Exception ignored) {
            }
        });
    }

    private void switchNotebook(String nbId) {
        saveCurrentPageLocally();
        syncCurrentPageToServerAsync();
        hideBookshelf();
        setStatus("Opening book…");
        executor.execute(() -> {
            try {
                JSONObject res = ApiClient.getNotebook(config, nbId);
                applyServerNotebookPayload(res);
                ApiClient.postWarmNotebook(config, nbId);
                setStatus("Ready");
            } catch (Exception e) {
                setStatus("Book error: " + e.getMessage());
            }
        });
    }

    private void promptNewBook() {
        EditText input = new EditText(this);
        input.setHint("e.g. Hardware Ideas");
        AlertDialog dlg = new AlertDialog.Builder(this)
                .setTitle("New Diary Book")
                .setView(input)
                .setPositiveButton("Create", (d, w) -> {
                    String title = input.getText().toString().trim();
                    if (title.isEmpty()) return;
                    hideBookshelf();
                    executor.execute(() -> {
                        try {
                            JSONObject res = ApiClient.createNotebook(config, title, sessionState.paperTheme, config.persona);
                            applyServerNotebookPayload(res);
                            ApiClient.postWarmNotebook(config, sessionState.notebookId);
                        } catch (Exception e) {
                            setStatus("Create error: " + e.getMessage());
                        }
                    });
                })
                .setNegativeButton("Cancel", null)
                .create();
        if (dlg.getWindow() != null) {
            dlg.getWindow().setType(overlayWindowType());
        }
        dlg.show();
    }

    private static class GlobalSseListener implements ApiClient.EventListener {
        private final OverlayService svc;

        GlobalSseListener(OverlayService svc) {
            this.svc = svc;
        }

        @Override
        public void onWorkloadProposed(JSONObject workload) {
            svc.handler.post(() -> svc.upsertWorkload(workload));
        }

        @Override
        public void onWorkloadUpdate(JSONObject workload) {
            svc.handler.post(() -> svc.upsertWorkload(workload));
        }

        @Override
        public void onWorkloadDone(JSONObject payload) {
            JSONObject wl = payload.optJSONObject("workload");
            String pageId = payload.optString("pageId", "");
            svc.handler.post(() -> {
                if (wl != null) svc.upsertWorkload(wl);
                if (wl != null && svc.inkCanvasView != null && pageId.equals(svc.sessionState.pageId)) {
                    String title = wl.optString("title", "");
                    String summary = wl.optString("resultSummary", "");
                    JSONArray blocks = wl.optJSONArray("resultBlocks");
                    svc.inkCanvasView.appendWorkloadResultBlock(title, summary, blocks);
                    svc.saveCurrentPageLocally();
                    svc.syncCurrentPageToServerAsync();
                }
                if (wl != null) {
                    svc.setStatus("Finished: " + wl.optString("title", "Task"));
                }
            });
        }
    }

    private void startEventStream() {
        stopEventStream();
        final ApiClient.CancelToken tok = new ApiClient.CancelToken();
        eventStreamToken = tok;
        executor.execute(() -> ApiClient.openEventStream(config, tok, new GlobalSseListener(this)));
    }

    private void stopEventStream() {
        if (eventStreamToken != null) {
            eventStreamToken.cancel();
            eventStreamToken = null;
        }
    }

    private void upsertWorkload(JSONObject wl) {
        if (wl == null) return;
        String id = wl.optString("id", "");
        if (id.isEmpty()) return;
        for (int i = 0; i < activeWorkloads.size(); i++) {
            if (activeWorkloads.get(i).optString("id", "").equals(id)) {
                activeWorkloads.set(i, wl);
                renderWaxSealBar();
                return;
            }
        }
        activeWorkloads.add(0, wl);
        renderWaxSealBar();
    }

    private void renderWaxSealBar() {
        if (actionRow == null) return;
        actionRow.removeAllViews();
        JSONObject active = null;
        for (JSONObject w : activeWorkloads) {
            String st = w.optString("status", "");
            if ("pending_approval".equals(st) || "running".equals(st)) {
                active = w;
                break;
            }
        }
        if (active == null) {
            actionRow.setVisibility(View.GONE);
            return;
        }

        final String wlId = active.optString("id", "");
        final String title = active.optString("title", "Workload");
        final String status = active.optString("status", "");
        actionRow.setVisibility(View.VISIBLE);

        GradientDrawable cardBg = new GradientDrawable();
        cardBg.setCornerRadius(12f);
        cardBg.setColor("running".equals(status) ? Color.rgb(218, 192, 136) : Color.rgb(244, 224, 196));
        cardBg.setStroke(2, Color.rgb(126, 28, 28));
        actionRow.setBackground(cardBg);
        actionRow.setPadding(16, 10, 14, 10);

        TextView tv = new TextView(this);
        tv.setText("running".equals(status) ? "⚙ Working: " + title : "🕯 Approve: " + title);
        tv.setTextColor(Color.rgb(92, 22, 22));
        tv.setTypeface(Typeface.SERIF, Typeface.BOLD);
        tv.setTextSize(13.5f);
        tv.setSingleLine(true);
        tv.setEllipsize(TextUtils.TruncateAt.END);
        actionRow.addView(tv, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        if ("pending_approval".equals(status)) {
            actionRow.addView(makePrimaryButton("Approve", Color.rgb(126, 26, 26), v -> approveWorkload(wlId)));
            actionRow.addView(makeBarButton("Dismiss", false, v -> dismissWorkload(wlId)));
        }
    }

    private void approveWorkload(String wlId) {
        setStatus("Dispatching task…");
        executor.execute(() -> {
            try {
                JSONObject res = ApiClient.approveWorkload(config, wlId);
                JSONObject wl = res.optJSONObject("workload");
                handler.post(() -> {
                    if (wl != null) upsertWorkload(wl);
                    setStatus("Running in background…");
                });
            } catch (Exception e) {
                setStatus("Approve error: " + e.getMessage());
            }
        });
    }

    private void dismissWorkload(String wlId) {
        executor.execute(() -> {
            try {
                JSONObject res = ApiClient.dismissWorkload(config, wlId);
                JSONObject wl = res.optJSONObject("workload");
                handler.post(() -> {
                    if (wl != null) upsertWorkload(wl);
                    setStatus("Shelved");
                });
            } catch (Exception e) {
                setStatus("Dismiss error: " + e.getMessage());
            }
        });
    }

    private void stylePrimaryBtn(Button b, String label, int fillColor, boolean enabled) {
        if (b == null) return;
        b.setText(label);
        b.setEnabled(enabled);
        GradientDrawable gd = new GradientDrawable();
        gd.setCornerRadius(10f);
        gd.setStroke(2, Color.rgb(42, 24, 12));
        gd.setColor(fillColor);
        b.setBackground(gd);
        b.setTextColor(Color.rgb(252, 242, 218));
    }

    private void resetMicButton() {
        handler.post(() -> stylePrimaryBtn(micBtn, "🎙 Mic", Color.rgb(74, 46, 22), true));
    }

    private void onMicButtonClick() {
        if (voiceRecorder.isRecording()) {
            byte[] wav = voiceRecorder.stopAndBuildWav();
            stopVoiceAndTranscribe(wav);
            return;
        }
        if (!hasRecordAudioPermission()) {
            Toast.makeText(this, "Grant Microphone permission in Riddle's Diary", Toast.LENGTH_LONG).show();
            setStatus("Mic permission needed");
            return;
        }
        cancelPendingPipeline();
        if (inkCanvasView != null) {
            inkCanvasView.pauseRawDrawing();
            inkCanvasView.restoreEpdNormalMode();
        }
        stylePrimaryBtn(micBtn, "⏹ Send", Color.rgb(156, 28, 28), true);
        setStatus("🎙 Listening… tap ⏹ to send");
        voiceRecorder.start(new MicVoiceListener(this));
    }

    private static class MicVoiceListener implements VoiceRecorder.Listener {
        private final OverlayService svc;

        MicVoiceListener(OverlayService svc) {
            this.svc = svc;
        }

        @Override
        public void onProgress(long elapsedMs, int peakAmp) {
            if (!svc.voiceRecorder.isRecording()) return;
            svc.setStatus(String.format(Locale.US, "🎙 Listening %.1fs… tap ⏹ to send", elapsedMs / 1000.0));
        }

        @Override
        public void onAutoStopped(byte[] wavBytes) {
            svc.stopVoiceAndTranscribe(wavBytes);
        }

        @Override
        public void onError(String message) {
            svc.resetMicButton();
            svc.setStatus("Mic error: " + message);
        }
    }

    private void stopVoiceAndTranscribe(byte[] wavBytes) {
        if (wavBytes == null || wavBytes.length <= 44) {
            resetMicButton();
            setStatus("No voice audio captured");
            return;
        }
        cancelPendingPipeline();
        stylePrimaryBtn(micBtn, "⏳ …", Color.rgb(104, 78, 48), false);
        setStatus("Transcribing…");

        final ApiClient.CancelToken token = new ApiClient.CancelToken();
        inFlightCall = token;

        executor.execute(() -> {
            try {
                JSONObject res = ApiClient.postTranscribe(config, wavBytes, token);
                if (token.cancelled.get()) return;
                String transcript = res.optString("transcript", "").trim();
                handler.post(() -> {
                    stylePrimaryBtn(micBtn, "🎙 Mic", Color.rgb(74, 46, 22), true);
                    if (token.cancelled.get() || inkCanvasView == null) return;
                    if (transcript.isEmpty()) {
                        setStatus("No speech detected");
                        return;
                    }
                    inkCanvasView.appendUserVoiceMessage(transcript);
                    triggerVoicePipeline(transcript);
                });
            } catch (Exception e) {
                if (!token.cancelled.get()) {
                    Log.w(TAG, "Transcribe error: " + e.getMessage());
                    handler.post(() -> {
                        stylePrimaryBtn(micBtn, "🎙 Mic", Color.rgb(74, 46, 22), true);
                        setStatus("Voice: " + e.getMessage());
                    });
                }
            }
        });
    }

    private void styleBtn(Button b, boolean active) {
        if (b == null) return;
        GradientDrawable gd = new GradientDrawable();
        gd.setCornerRadius(10f);
        gd.setStroke(2, Color.rgb(92, 60, 28));
        gd.setColor(active ? Color.rgb(68, 42, 20) : Color.rgb(245, 230, 194));
        b.setBackground(gd);
        b.setTextColor(active ? Color.rgb(252, 242, 216) : Color.rgb(46, 28, 14));
    }

    private Button makePrimaryButton(String label, int fillColor, View.OnClickListener click) {
        Button b = new Button(this);
        b.setAllCaps(false);
        b.setTextSize(13.5f);
        b.setTypeface(Typeface.DEFAULT_BOLD);
        b.setMinWidth(0);
        b.setMinimumWidth(0);
        b.setMinHeight(0);
        b.setMinimumHeight(0);
        b.setPadding(20, 14, 20, 14);
        stylePrimaryBtn(b, label, fillColor, true);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
        );
        lp.setMargins(8, 0, 0, 0);
        b.setLayoutParams(lp);
        b.setOnClickListener(click);
        return b;
    }

    private Button makeDockButton(String label, boolean active, float weight, boolean leftMargin, View.OnClickListener click) {
        Button b = new Button(this);
        b.setText(label);
        b.setAllCaps(false);
        b.setSingleLine(true);
        b.setTextSize(13f);
        b.setTypeface(Typeface.DEFAULT_BOLD);
        b.setMinWidth(0);
        b.setMinimumWidth(0);
        b.setMinHeight(0);
        b.setMinimumHeight(0);
        b.setPadding(8, 14, 8, 14);
        styleBtn(b, active);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                0,
                LinearLayout.LayoutParams.WRAP_CONTENT,
                weight
        );
        lp.setMargins(leftMargin ? 6 : 0, 0, 0, 0);
        b.setLayoutParams(lp);
        b.setOnClickListener(click);
        return b;
    }

    private Button makeBarButton(String label, boolean active, View.OnClickListener click) {
        Button b = new Button(this);
        b.setText(label);
        b.setAllCaps(false);
        b.setTextSize(13f);
        b.setTypeface(Typeface.DEFAULT_BOLD);
        b.setMinWidth(0);
        b.setMinimumWidth(0);
        b.setMinHeight(0);
        b.setMinimumHeight(0);
        b.setPadding(18, 12, 18, 12);
        styleBtn(b, active);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
        );
        lp.setMargins(8, 0, 0, 0);
        b.setLayoutParams(lp);
        b.setOnClickListener(click);
        return b;
    }

    private void setStatus(String msg) {
        final String safeMsg = msg != null ? msg : "";
        if (safeMsg.equals(lastStatusText)) {
            return;
        }
        lastStatusText = safeMsg;
        if (Looper.myLooper() == Looper.getMainLooper()) {
            if (statusPill != null) statusPill.setText(safeMsg);
            return;
        }
        handler.post(() -> {
            if (statusPill != null) statusPill.setText(safeMsg);
        });
    }

    private void refreshSurfaceContextPill() {
        if (inkCanvasView != null && inkCanvasView.isDiaryMode()) {
            lastSurfaceContext = new JSONObject();
            try {
                lastSurfaceContext.put("kind", "diary");
                lastSurfaceContext.put("appName", activeNotebookTitle);
                lastSurfaceContext.put("packageName", getPackageName());
            } catch (Exception ignored) {
            }
            updateHeaderAndPagePill();
            return;
        }
        DiaryAccessibilityService acc = DiaryAccessibilityService.getInstance();
        if (acc == null) {
            if (contextPill != null) contextPill.setText("⚠ Accessibility off");
            return;
        }
        Rect bounds = inkCanvasView != null ? inkCanvasView.getStrokeBoundsRect() : null;
        int w = inkCanvasView != null ? inkCanvasView.getWidth() : 0;
        int h = inkCanvasView != null ? inkCanvasView.getHeight() : 0;
        lastSurfaceContext = acc.captureSurfaceContext(bounds, w, h);
        String url = lastSurfaceContext.optString("url", "");
        String fp = lastSurfaceContext.optString("filePath", "");
        String app = lastSurfaceContext.optString("appName", "");
        int page = lastSurfaceContext.optInt("pageNumber", 0);
        String label;
        if (!url.isEmpty()) label = "🌐 " + url;
        else if (!fp.isEmpty()) {
            String base = fp.substring(fp.lastIndexOf('/') + 1);
            label = page > 0 ? ("📄 " + base + " p." + page) : ("📄 " + base);
        } else if (!app.isEmpty()) label = "📱 " + app;
        else label = "📱 Screen";
        if (contextPill != null) contextPill.setText(label);
    }

    private void scheduleAutoCheck() {
        cancelPendingPipeline();
        setStatus("Reading ink…");
        idleTimerRunnable = () -> triggerPipeline(true);
        handler.postDelayed(idleTimerRunnable, config.idleDelayMs);
    }

    private void cancelPendingPipeline() {
        if (idleTimerRunnable != null) {
            handler.removeCallbacks(idleTimerRunnable);
            idleTimerRunnable = null;
        }
        if (inFlightCall != null) {
            inFlightCall.cancel();
            inFlightCall = null;
        }
        if (inkCanvasView != null && inkCanvasView.isStreamActive()) {
            inkCanvasView.finishLiveStream();
        }
    }

    private void triggerPipeline(boolean allowIncomplete) {
        triggerPipelineInternal(allowIncomplete, "");
    }

    private void triggerVoicePipeline(String voiceTranscript) {
        triggerPipelineInternal(false, voiceTranscript != null ? voiceTranscript.trim() : "");
    }

    private void triggerPipelineInternal(boolean allowIncomplete, String voiceTranscript) {
        if (inkCanvasView == null || overlayRoot == null) return;
        cancelPendingPipeline();
        inkCanvasView.restoreEpdNormalMode();
        inkCanvasView.measureHandwritingTextSize();
        refreshSurfaceContextPill();
        final JSONObject surfaceContext = lastSurfaceContext;
        final JSONObject strokeMeta = new JSONObject();
        try {
            strokeMeta.put("strokeCount", inkCanvasView.getStrokeCountSinceCheck());
            strokeMeta.put("idleMs", config.idleDelayMs);
            strokeMeta.put("measuredStrokeHeightPx", Math.round(inkCanvasView.getMeasuredStrokeHeightPx()));
            strokeMeta.put("matchedTextSizePx", Math.round(inkCanvasView.getMatchedCursiveTextSizePx()));
        } catch (Exception ignored) {
        }

        final ApiClient.CancelToken token = new ApiClient.CancelToken();
        inFlightCall = token;

        if (inkCanvasView.isDiaryMode()) {
            Bitmap bmp = (voiceTranscript != null && !voiceTranscript.isEmpty())
                    ? null
                    : inkCanvasView.exportRecentInkBitmap(640, true);
            runNetworkPipeline(bmp, surfaceContext, strokeMeta, allowIncomplete, voiceTranscript, token);
            return;
        }

        final Bitmap inkBmp = inkCanvasView.exportViewportBitmap(false);
        final int[] canvasLoc = new int[2];
        inkCanvasView.getLocationOnScreen(canvasLoc);
        DiaryAccessibilityService acc = DiaryAccessibilityService.getInstance();
        if (acc == null) {
            runNetworkPipeline(inkBmp, surfaceContext, strokeMeta, allowIncomplete, voiceTranscript, token);
            return;
        }

        overlayRoot.setVisibility(View.INVISIBLE);
        handler.postDelayed(() -> captureUnderlyingScreenWithRetry(
                acc, inkBmp, canvasLoc, surfaceContext, strokeMeta, allowIncomplete, voiceTranscript, token, true
        ), 130);
    }

    private void captureUnderlyingScreenWithRetry(
            DiaryAccessibilityService acc,
            Bitmap inkBmp,
            int[] canvasLoc,
            JSONObject surfaceContext,
            JSONObject strokeMeta,
            boolean allowIncomplete,
            String voiceTranscript,
            ApiClient.CancelToken token,
            boolean allowRetry
    ) {
        acc.captureScreenshot((screenBmp, err) -> {
            if (token.cancelled.get()) {
                handler.post(() -> {
                    if (overlayRoot != null) overlayRoot.setVisibility(View.VISIBLE);
                });
                if (screenBmp != null) screenBmp.recycle();
                if (inkBmp != null) inkBmp.recycle();
                return;
            }
            if (screenBmp == null && allowRetry && err != null && err.contains("errorCode=3")) {
                handler.postDelayed(() -> captureUnderlyingScreenWithRetry(
                        acc, inkBmp, canvasLoc, surfaceContext, strokeMeta, allowIncomplete, voiceTranscript, token, false
                ), 900);
                return;
            }
            handler.post(() -> {
                if (overlayRoot != null) overlayRoot.setVisibility(View.VISIBLE);
            });
            Bitmap combined = screenBmp != null ? screenBmp : Bitmap.createBitmap(
                    Math.max(1, inkCanvasView.getWidth()),
                    Math.max(1, inkCanvasView.getHeight()),
                    Bitmap.Config.ARGB_8888
            );
            if (screenBmp == null) combined.eraseColor(Color.WHITE);
            if (inkBmp != null) {
                Canvas c = new Canvas(combined);
                Rect dst = screenBmp != null
                        ? new Rect(canvasLoc[0], canvasLoc[1], canvasLoc[0] + inkBmp.getWidth(), canvasLoc[1] + inkBmp.getHeight())
                        : new Rect(0, 0, combined.getWidth(), combined.getHeight());
                c.drawBitmap(inkBmp, null, dst, null);
                inkBmp.recycle();
            }
            runNetworkPipeline(combined, surfaceContext, strokeMeta, allowIncomplete, voiceTranscript, token);
        });
    }

    private static class DiaryStreamListener implements ApiClient.StreamListener {
        private final OverlayService svc;
        private final ApiClient.CancelToken token;
        private boolean sawFirstInk = false;

        DiaryStreamListener(OverlayService svc, ApiClient.CancelToken token) {
            this.svc = svc;
            this.token = token;
        }

        @Override
        public void onInkDelta(String delta) {
            if (token.cancelled.get() || delta == null || delta.isEmpty()) return;
            svc.handler.post(() -> {
                if (token.cancelled.get() || svc.inkCanvasView == null) return;
                if (!sawFirstInk) {
                    sawFirstInk = true;
                    svc.setStatus("Writing…");
                }
                svc.inkCanvasView.appendStreamingInkDelta(delta);
            });
        }

        @Override
        public void onWaiting() {
            if (token.cancelled.get()) return;
            svc.handler.post(() -> {
                if (svc.inkCanvasView != null) svc.inkCanvasView.finishLiveStream();
                svc.setStatus("Listening…");
            });
        }

        @Override
        public void onPrintBlock(JSONObject block) {
            if (token.cancelled.get()) return;
            svc.handler.post(() -> {
                if (token.cancelled.get() || svc.inkCanvasView == null) return;
                svc.inkCanvasView.appendPrintBlock(block);
            });
        }

        @Override
        public void onWorkloadProposed(JSONObject workload) {
            if (token.cancelled.get()) return;
            svc.handler.post(() -> svc.upsertWorkload(workload));
        }

        @Override
        public void onWorkloadUpdate(JSONObject workload) {
            if (token.cancelled.get()) return;
            svc.handler.post(() -> svc.upsertWorkload(workload));
        }

        @Override
        public void onDone(JSONObject payload) {
            if (token.cancelled.get()) return;
            final long ttftMs = payload.optLong("ttftMs", 0L);
            final boolean fastPath = payload.optBoolean("fastPath", false);
            final String nbId = payload.optString("notebookId", "");
            final String pgId = payload.optString("pageId", "");
            svc.handler.post(() -> {
                if (token.cancelled.get() || svc.inkCanvasView == null) return;
                if (!nbId.isEmpty()) svc.sessionState.notebookId = nbId;
                if (!pgId.isEmpty()) svc.sessionState.pageId = pgId;
                svc.inkCanvasView.finishLiveStream();
                svc.inkCanvasView.resetPendingCheckCounters();
                svc.saveCurrentPageLocally();
                svc.syncCurrentPageToServerAsync();
                if (fastPath) {
                    svc.setStatus(String.format(Locale.US, "Fast · %dms", Math.max(1L, ttftMs)));
                } else {
                    svc.setStatus(ttftMs > 0
                            ? String.format(Locale.US, "Ready · %.1fs", ttftMs / 1000.0)
                            : "Ready");
                }
            });
        }

        @Override
        public void onError(String message) {
            if (token.cancelled.get()) return;
            svc.handler.post(() -> {
                if (svc.inkCanvasView != null) svc.inkCanvasView.finishLiveStream();
                svc.setStatus("Error: " + message);
            });
        }
    }

    private void runNetworkPipeline(
            Bitmap captureBmp,
            JSONObject surfaceContext,
            JSONObject strokeMeta,
            boolean allowIncomplete,
            String voiceTranscript,
            ApiClient.CancelToken token
    ) {
        executor.execute(() -> {
            try {
                String b64 = captureBmp != null ? ApiClient.encodeBitmapBase64(captureBmp, 768) : "";
                if (captureBmp != null) captureBmp.recycle();
                if (token.cancelled.get()) return;

                setStatus("Listening…");
                handler.post(() -> {
                    if (!token.cancelled.get() && inkCanvasView != null) {
                        inkCanvasView.beginInkReplyStream();
                    }
                });
                ApiClient.postTurnStream(
                        config,
                        sessionState.notebookId,
                        sessionState.pageId,
                        b64,
                        surfaceContext,
                        strokeMeta,
                        voiceTranscript,
                        config.persona,
                        inkCanvasView.isDiaryMode() ? "diary" : "overlay",
                        allowIncomplete,
                        token,
                        new DiaryStreamListener(this, token)
                );
            } catch (Exception e) {
                if (!token.cancelled.get()) {
                    Log.e(TAG, "Pipeline error", e);
                    handler.post(() -> {
                        if (inkCanvasView != null) inkCanvasView.finishLiveStream();
                    });
                    setStatus("Error: " + e.getMessage());
                }
            }
        });
    }

    private void removeViews() {
        if (windowManager == null) return;
        if (overlayRoot != null && overlayRoot.getParent() != null) {
            try { windowManager.removeView(overlayRoot); } catch (Throwable ignored) {}
        }
        overlayOpen = false;
        if (quillBubble != null && quillBubble.getParent() != null) {
            try { windowManager.removeView(quillBubble); } catch (Throwable ignored) {}
        }
        quillBubble = null;
    }

    private static class BubbleTouchListener implements View.OnTouchListener {
        private final OverlayService svc;
        int initX, initY;
        float touchX, touchY;
        boolean moved;

        BubbleTouchListener(OverlayService svc) {
            this.svc = svc;
        }

        @Override
        public boolean onTouch(View v, MotionEvent event) {
            switch (event.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    initX = svc.bubbleParams.x;
                    initY = svc.bubbleParams.y;
                    touchX = event.getRawX();
                    touchY = event.getRawY();
                    moved = false;
                    return true;
                case MotionEvent.ACTION_MOVE:
                    float dx = touchX - event.getRawX();
                    float dy = event.getRawY() - touchY;
                    if (Math.hypot(dx, dy) > 12) moved = true;
                    int maxBubbleY = Math.max(400, svc.getResources().getDisplayMetrics().heightPixels - svc.getNavBarHeight() - 140);
                    svc.bubbleParams.x = Math.max(0, initX + (int) dx);
                    svc.bubbleParams.y = Math.max(220, Math.min(maxBubbleY, initY + (int) dy));
                    try {
                        svc.windowManager.updateViewLayout(svc.quillBubble, svc.bubbleParams);
                    } catch (Throwable ignored) {
                    }
                    return true;
                case MotionEvent.ACTION_UP:
                    if (!moved) {
                        svc.openOverlay(true);
                    }
                    return true;
                default:
                    return false;
            }
        }
    }

    private static class CanvasPenListener implements InkCanvasView.Listener {
        private final OverlayService svc;

        CanvasPenListener(OverlayService svc) {
            this.svc = svc;
        }

        @Override
        public void onPenDown() {
            svc.cancelDebouncedLocalSave();
            if (svc.voiceRecorder.isRecording()) {
                return;
            }
            if (svc.idleTimerRunnable != null || svc.inFlightCall != null
                    || (svc.inkCanvasView != null && svc.inkCanvasView.isStreamActive())) {
                svc.cancelPendingPipeline();
            }
            svc.setStatus("Writing…");
        }

        @Override
        public void onPenUp(int strokeCountSinceCheck, float pathLenSinceCheck, Rect strokeBounds) {
            svc.scheduleDebouncedLocalSave(1200L);
            if (svc.voiceRecorder.isRecording()) {
                return;
            }
            if (!svc.config.autoTrigger) {
                svc.setStatus("Manual · tap ✦ Ask");
                return;
            }
            if (strokeCountSinceCheck < 2 && pathLenSinceCheck < 90f) {
                svc.setStatus("Ready · two-finger drag to scroll");
                return;
            }
            svc.scheduleAutoCheck();
        }
    }
}
