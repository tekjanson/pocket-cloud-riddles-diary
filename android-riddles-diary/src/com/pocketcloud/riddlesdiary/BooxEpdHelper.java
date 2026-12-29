package com.pocketcloud.riddlesdiary;

import android.content.Context;
import android.graphics.Rect;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import android.view.View;

import com.onyx.android.sdk.api.device.epd.EpdController;
import com.onyx.android.sdk.api.device.epd.UpdateMode;
import com.onyx.android.sdk.data.note.TouchPoint;
import com.onyx.android.sdk.pen.RawInputCallback;
import com.onyx.android.sdk.pen.TouchHelper;
import com.onyx.android.sdk.pen.data.TouchPointList;

import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * Onyx Boox hardware-direct stylus & E-Ink EPD acceleration helper.
 * Uses the official Onyx Pen SDK (TouchHelper + libonyx_pen_touch_reader.so) on Onyx hardware
 * for ~18ms nib-to-ink hardware rendering, with automatic reflection & HWUI fallback.
 * Never loads Onyx native libraries on non-Onyx devices.
 */
public class BooxEpdHelper {
    private static final String TAG = "RiddlesDiary";
    private static final long SCRIBBLE_SETTLE_MS = 650L;

    public interface StateListener {
        void onRawScribbleExited();
    }

    public interface RawStrokeListener {
        void onRawStrokeBegin(float x, float y, float pressure, long ts);
        void onRawStrokeMove(float x, float y, float pressure, long ts);
        void onRawStrokeComplete(List<float[]> pts, float avgPressure);
        void onRawErasePoints(List<float[]> pts);
    }

    private final Handler handler = new Handler(Looper.getMainLooper());
    private boolean initialized = false;
    private boolean isOnyx = false;
    private boolean fastRefreshEnabled = true;
    private boolean rawDrawingEnabled = true;

    private Context appContext;
    private View boundView;
    private StateListener stateListener;
    private boolean fastModeActive = false;
    private boolean rawScribbleActive = false;
    private boolean rawPathBlocked = false;

    // Official Onyx Pen SDK bridge (only instantiated on Onyx devices)
    private OnyxSdkBridge sdkBridge;
    private boolean sdkBridgeFailed = false;

    // Reflection fallback hooks for fast-refresh & legacy firmware
    private Class<?> epdControllerClass;
    private Method mApplyAppFastModeStr;
    private Method mApplyAppFastModeCtx;
    private Method mEnterAnimUpdate;
    private Method mLeaveAnimUpdate;
    private Method mEnableA2ForView;
    private Method mDisableA2ForView;
    private Method mViewEnableA2;
    private Method mViewSetDefaultUpdateMode;
    private Method mEpdEnterScribble;
    private Method mEpdLeaveScribble;
    private Method mEpdEnablePost;

    private Method mViewEnterScribble;
    private Method mViewLeaveScribble;
    private Method mViewEnablePost;
    private Method mViewSetStrokeColor;
    private Method mViewSetStrokeWidth;
    private Method mViewSetStrokeStyle;
    private Method mViewMoveTo;
    private Method mViewLineTo;
    private Method mViewStartStroke;
    private Method mViewAddStrokePoint;
    private Method mViewFinishStroke;
    private boolean hasMoveLineApi = false;
    private boolean hasStartFinishApi = false;

    private float lastRawX = 0f;
    private float lastRawY = 0f;
    private int lastRawColor = 0;
    private float lastRawWidth = -1f;

    private final Runnable scribbleSettleRunnable = new ScribbleSettleRunnable(this);

    private static final class ScribbleSettleRunnable implements Runnable {
        private final BooxEpdHelper helper;

        ScribbleSettleRunnable(BooxEpdHelper helper) {
            this.helper = helper;
        }

        @Override
        public void run() {
            boolean wasScribble = helper.rawScribbleActive;
            helper.exitRawScribbleInternal();
            helper.exitFastModeInternal();
            if (wasScribble && helper.stateListener != null) {
                helper.stateListener.onRawScribbleExited();
            }
        }
    }

    private static final class BridgeRawInputCallback extends RawInputCallback {
        private final OnyxSdkBridge bridge;
        private final RawStrokeListener listener;

        BridgeRawInputCallback(OnyxSdkBridge bridge, RawStrokeListener listener) {
            this.bridge = bridge;
            this.listener = listener;
        }

        @Override
        public void onBeginRawDrawing(boolean b, TouchPoint tp) {
            bridge.rawCallbackVerified = true;
            bridge.lastRawEventUptimeMs = SystemClock.uptimeMillis();
            synchronized (bridge.strokePts) {
                bridge.strokePts.clear();
                bridge.strokeInProgress = true;
                if (tp != null) {
                    bridge.strokePts.add(new float[]{tp.x, tp.y, tp.pressure});
                }
            }
            if (tp != null && listener != null) {
                listener.onRawStrokeBegin(tp.x, tp.y, tp.pressure, tp.timestamp);
            }
        }

        @Override
        public void onRawDrawingTouchPointMoveReceived(TouchPoint tp) {
            if (tp == null) return;
            bridge.rawCallbackVerified = true;
            bridge.lastRawEventUptimeMs = SystemClock.uptimeMillis();
            synchronized (bridge.strokePts) {
                if (bridge.strokeInProgress) {
                    bridge.strokePts.add(new float[]{tp.x, tp.y, tp.pressure});
                }
            }
            if (listener != null) {
                listener.onRawStrokeMove(tp.x, tp.y, tp.pressure, tp.timestamp);
            }
        }

        @Override
        public void onRawDrawingTouchPointListReceived(TouchPointList list) {
            if (list == null) return;
            List<TouchPoint> pts = list.getPoints();
            if (pts == null || pts.isEmpty()) return;
            synchronized (bridge.strokePts) {
                if (bridge.strokeInProgress && pts.size() >= bridge.strokePts.size()) {
                    bridge.strokePts.clear();
                    for (TouchPoint p : pts) {
                        if (p != null) bridge.strokePts.add(new float[]{p.x, p.y, p.pressure});
                    }
                }
            }
        }

        @Override
        public void onEndRawDrawing(boolean b, TouchPoint tp) {
            List<float[]> completed;
            float sumP = 0f;
            int cntP = 0;
            synchronized (bridge.strokePts) {
                if (tp != null) {
                    if (bridge.strokePts.isEmpty()) {
                        bridge.strokePts.add(new float[]{tp.x, tp.y, tp.pressure});
                    } else {
                        float[] last = bridge.strokePts.get(bridge.strokePts.size() - 1);
                        if (Math.abs(last[0] - tp.x) > 0.25f || Math.abs(last[1] - tp.y) > 0.25f) {
                            bridge.strokePts.add(new float[]{tp.x, tp.y, tp.pressure});
                        }
                    }
                }
                completed = new ArrayList<>(bridge.strokePts);
                bridge.strokePts.clear();
                bridge.strokeInProgress = false;
            }
            for (float[] pt : completed) {
                if (pt[2] > 0f) {
                    sumP += pt[2];
                    cntP++;
                }
            }
            float avgP = cntP > 0 ? (sumP / cntP) : 1.0f;
            if (listener != null && !completed.isEmpty()) {
                listener.onRawStrokeComplete(completed, avgP);
            }
        }

        @Override
        public void onBeginRawErasing(boolean b, TouchPoint tp) {
            synchronized (bridge.erasePts) {
                bridge.erasePts.clear();
                bridge.eraseInProgress = true;
                if (tp != null) bridge.erasePts.add(new float[]{tp.x, tp.y});
            }
        }

        @Override
        public void onRawErasingTouchPointMoveReceived(TouchPoint tp) {
            if (tp == null) return;
            synchronized (bridge.erasePts) {
                if (bridge.eraseInProgress) bridge.erasePts.add(new float[]{tp.x, tp.y});
            }
        }

        @Override
        public void onRawErasingTouchPointListReceived(TouchPointList list) {
            if (list == null) return;
            List<TouchPoint> pts = list.getPoints();
            if (pts == null || pts.isEmpty()) return;
            synchronized (bridge.erasePts) {
                if (bridge.eraseInProgress && pts.size() >= bridge.erasePts.size()) {
                    bridge.erasePts.clear();
                    for (TouchPoint p : pts) {
                        if (p != null) bridge.erasePts.add(new float[]{p.x, p.y});
                    }
                }
            }
        }

        @Override
        public void onEndRawErasing(boolean b, TouchPoint tp) {
            List<float[]> pts;
            synchronized (bridge.erasePts) {
                if (tp != null) bridge.erasePts.add(new float[]{tp.x, tp.y});
                pts = new ArrayList<>(bridge.erasePts);
                bridge.erasePts.clear();
                bridge.eraseInProgress = false;
            }
            if (listener != null && !pts.isEmpty()) {
                listener.onRawErasePoints(pts);
            }
        }
    }

    /**
     * Isolated wrapper around Onyx Pen SDK TouchHelper so non-Onyx devices never load native .so libs.
     */
    private static final class DeferredRawEnableRunnable implements Runnable {
        private final OnyxSdkBridge bridge;
        private final View view;
        private final int color;
        private final float width;

        DeferredRawEnableRunnable(OnyxSdkBridge bridge, View view, int color, float width) {
            this.bridge = bridge;
            this.view = view;
            this.color = color;
            this.width = width;
        }

        @Override
        public void run() {
            if (!bridge.attached || bridge.touchHelper == null || bridge.hostView != view) {
                return;
            }
            try {
                Rect rect = new Rect();
                if (!view.getLocalVisibleRect(rect) || rect.isEmpty()) {
                    rect.set(0, 0, Math.max(1, view.getWidth()), Math.max(1, view.getHeight()));
                }
                bridge.touchHelper.setLimitRect(rect, Collections.emptyList());
                bridge.touchHelper.setStrokeStyle(TouchHelper.STROKE_STYLE_PENCIL);
                bridge.touchHelper.setStrokeColor(color);
                bridge.touchHelper.setStrokeWidth(width);
                bridge.touchHelper.enableFingerTouch(false);
                bridge.touchHelper.setPenUpRefreshEnabled(false);
                bridge.touchHelper.setRawDrawingEnabled(true);
                bridge.touchHelper.setRawDrawingRenderEnabled(true);
                bridge.active = true;
            } catch (Throwable t) {
                Log.w(TAG, "Onyx TouchHelper deferred enable failed: " + t.getMessage());
            }
        }
    }

    private static final class OnyxSdkBridge {
        TouchHelper touchHelper;
        View hostView;
        boolean attached = false;
        boolean active = false;
        volatile boolean rawCallbackVerified = false;
        volatile long lastRawEventUptimeMs = 0L;
        Runnable deferredEnableRunnable = null;
        final List<float[]> strokePts = new ArrayList<>();
        final List<float[]> erasePts = new ArrayList<>();
        boolean strokeInProgress = false;
        boolean eraseInProgress = false;

        boolean attach(View view, int color, float width, RawStrokeListener listener) {
            if (view == null || view.getWidth() <= 0 || view.getHeight() <= 0) {
                return false;
            }
            if (attached && touchHelper != null && hostView == view) {
                updateLimitRect(view);
                updateBrush(color, width);
                return setActive(true);
            }
            detach();
            hostView = view;
            rawCallbackVerified = false;
            lastRawEventUptimeMs = 0L;
            touchHelper = TouchHelper.create(view, new BridgeRawInputCallback(this, listener));
            // Open raw drawing BEFORE setting stroke style / limitRect / enabling drawing:
            // Onyx openRawDrawing() resets stroke style and posts getViewLocation() + nativeRawReader().
            touchHelper.openRawDrawing();
            touchHelper.enableFingerTouch(false);
            touchHelper.setPenUpRefreshEnabled(false);
            attached = true;
            active = false;
            deferredEnableRunnable = new DeferredRawEnableRunnable(this, view, color, width);
            view.postDelayed(deferredEnableRunnable, 60L);
            return true;
        }

        void updateLimitRect(View view) {
            if (!attached || touchHelper == null || view == null) return;
            int w = view.getWidth();
            int h = view.getHeight();
            if (w > 0 && h > 0) {
                Rect rect = new Rect();
                if (!view.getLocalVisibleRect(rect) || rect.isEmpty()) {
                    rect.set(0, 0, w, h);
                }
                touchHelper.setLimitRect(rect, Collections.emptyList());
            }
        }

        void updateBrush(int color, float width) {
            if (!attached || touchHelper == null) return;
            touchHelper.setStrokeColor(color);
            touchHelper.setStrokeWidth(width);
        }

        boolean setActive(boolean enable) {
            if (!attached || touchHelper == null) return false;
            if (active == enable) return active;
            touchHelper.setRawDrawingEnabled(enable);
            if (enable) {
                touchHelper.setRawDrawingRenderEnabled(true);
            }
            active = enable;
            return active;
        }

        void detach() {
            if (hostView != null && deferredEnableRunnable != null) {
                try {
                    hostView.removeCallbacks(deferredEnableRunnable);
                } catch (Throwable ignored) {
                }
            }
            deferredEnableRunnable = null;
            if (touchHelper != null) {
                try {
                    touchHelper.setRawDrawingEnabled(false);
                    touchHelper.closeRawDrawing();
                } catch (Throwable ignored) {
                }
                touchHelper = null;
            }
            hostView = null;
            attached = false;
            active = false;
            rawCallbackVerified = false;
            lastRawEventUptimeMs = 0L;
        }

        static void enableFastDuFallback(View view) {
            if (view == null) return;
            try {
                EpdController.leaveScribbleMode(view);
            } catch (Throwable ignored) {
            }
            try {
                EpdController.enableScreenUpdate(view, true);
            } catch (Throwable ignored) {
            }
            try {
                EpdController.setViewDefaultUpdateMode(view, UpdateMode.DU);
            } catch (Throwable ignored) {
            }
        }
    }

    public void setStateListener(StateListener listener) {
        this.stateListener = listener;
    }

    public void init(Context ctx) {
        if (initialized) return;
        initialized = true;
        this.appContext = ctx != null ? ctx.getApplicationContext() : null;

        String mfg = Build.MANUFACTURER != null ? Build.MANUFACTURER.toLowerCase() : "";
        String brand = Build.BRAND != null ? Build.BRAND.toLowerCase() : "";
        isOnyx = mfg.contains("onyx") || brand.contains("onyx");
        if (!isOnyx) {
            Log.i(TAG, "BooxEpdHelper: non-Onyx device (" + Build.MANUFACTURER + "), using hardware vector path");
            return;
        }

        String[] epdCandidates = new String[]{
                "com.onyx.android.sdk.api.device.epd.EpdController",
                "android.onyx.ViewUpdateHelper",
                "android.onyx.hardware.DeviceController",
                "android.onyx.EpdController"
        };
        for (String clsName : epdCandidates) {
            try {
                epdControllerClass = Class.forName(clsName);
                break;
            } catch (Throwable ignored) {
            }
        }

        if (epdControllerClass != null) {
            mApplyAppFastModeStr = findMethod(epdControllerClass, "applyApplicationFastMode", String.class, boolean.class, boolean.class);
            mApplyAppFastModeCtx = findMethod(epdControllerClass, "applyApplicationFastMode", Context.class, boolean.class, boolean.class);
            mEnterAnimUpdate = findMethod(epdControllerClass, "enterAnimationUpdate", boolean.class);
            mLeaveAnimUpdate = findMethod(epdControllerClass, "leaveAnimationUpdate", boolean.class);
            mEnableA2ForView = findMethod(epdControllerClass, "enableA2ForSpecificView", View.class);
            mDisableA2ForView = findMethod(epdControllerClass, "disableA2ForSpecificView", View.class);
            mEpdEnterScribble = findMethod(epdControllerClass, "enterScribbleMode", View.class);
            mEpdLeaveScribble = findMethod(epdControllerClass, "leaveScribbleMode", View.class);
            mEpdEnablePost = findMethod(epdControllerClass, "enablePost", View.class, int.class);
        }

        mViewEnableA2 = findMethod(View.class, "enableA2", boolean.class);
        mViewSetDefaultUpdateMode = findMethod(View.class, "setDefaultUpdateMode", int.class);

        mViewEnterScribble = findMethod(View.class, "enterScribbleMode");
        mViewLeaveScribble = findMethod(View.class, "leaveScribbleMode");
        mViewEnablePost = findMethod(View.class, "enablePost", boolean.class);
        mViewSetStrokeColor = findMethod(View.class, "setStrokeColor", int.class);
        mViewSetStrokeWidth = findMethod(View.class, "setStrokeWidth", float.class);
        mViewSetStrokeStyle = findMethod(View.class, "setStrokeStyle", int.class);
        mViewMoveTo = findMethod(View.class, "moveTo", float.class, float.class, float.class);
        mViewLineTo = findMethod(View.class, "lineTo", float.class, float.class, float.class);
        mViewStartStroke = findMethod(View.class, "startStroke", float.class, float.class, float.class, float.class, float.class, long.class);
        mViewAddStrokePoint = findMethod(View.class, "addStrokePoint", float.class, float.class, float.class, float.class, float.class, long.class);
        mViewFinishStroke = findMethod(View.class, "finishStroke", float.class, float.class, float.class, float.class, float.class, long.class);

        boolean hasEnterLeave = (mViewEnterScribble != null && mViewLeaveScribble != null)
                || (mEpdEnterScribble != null && mEpdLeaveScribble != null);
        hasMoveLineApi = hasEnterLeave && mViewMoveTo != null && mViewLineTo != null;
        hasStartFinishApi = hasEnterLeave && mViewStartStroke != null && mViewAddStrokePoint != null && mViewFinishStroke != null;

        Log.i(TAG, "BooxEpdHelper initialized: epdClass="
                + (epdControllerClass != null ? epdControllerClass.getName() : "none")
                + " fastHooks=" + hasFastRefreshSupport()
                + " rawMoveLine=" + hasMoveLineApi
                + " rawStrokeApi=" + hasStartFinishApi);
    }

    public boolean attachTouchHelper(View hostView, int color, float width, RawStrokeListener listener) {
        if (!isOnyx || !rawDrawingEnabled || sdkBridgeFailed || hostView == null) {
            return false;
        }
        this.boundView = hostView;
        try {
            if (sdkBridge == null) {
                sdkBridge = new OnyxSdkBridge();
            }
            boolean ok = sdkBridge.attach(hostView, color, width, listener);
            if (ok) {
                Log.i(TAG, "Onyx TouchHelper attached (" + hostView.getWidth() + "x" + hostView.getHeight() + ")");
            }
            return ok;
        } catch (Throwable t) {
            Log.w(TAG, "Onyx TouchHelper attach failed, falling back: " + t.getMessage());
            sdkBridgeFailed = true;
            if (sdkBridge != null) {
                sdkBridge.detach();
                sdkBridge = null;
            }
            return false;
        }
    }

    public void updateLimitRect(View hostView) {
        if (sdkBridge != null && sdkBridge.attached) {
            try {
                sdkBridge.updateLimitRect(hostView);
            } catch (Throwable ignored) {
            }
        }
    }

    public void updateBrush(int color, float width) {
        if (sdkBridge != null && sdkBridge.attached) {
            try {
                sdkBridge.updateBrush(color, width);
            } catch (Throwable ignored) {
            }
        }
    }

    public void pauseRawDrawing() {
        if (sdkBridge != null && sdkBridge.attached) {
            try {
                sdkBridge.setActive(false);
            } catch (Throwable ignored) {
            }
        }
    }

    public void resumeRawDrawing(View hostView, int color, float width, RawStrokeListener listener) {
        if (!isOnyx || !rawDrawingEnabled || sdkBridgeFailed) return;
        if (hostView != null) this.boundView = hostView;
        if (sdkBridge != null && sdkBridge.attached) {
            try {
                sdkBridge.updateLimitRect(boundView);
                sdkBridge.updateBrush(color, width);
                sdkBridge.setActive(true);
            } catch (Throwable ignored) {
            }
        } else if (boundView != null && listener != null) {
            attachTouchHelper(boundView, color, width, listener);
        }
    }

    public void detachTouchHelper() {
        if (sdkBridge != null) {
            sdkBridge.detach();
            sdkBridge = null;
        }
    }

    public boolean isTouchHelperActive() {
        return sdkBridge != null && sdkBridge.attached && sdkBridge.active;
    }

    public boolean isTouchHelperAttached() {
        return sdkBridge != null && sdkBridge.attached;
    }

    public boolean isRawCallbackVerified() {
        return sdkBridge != null && sdkBridge.attached && sdkBridge.rawCallbackVerified;
    }

    public boolean hasRecentRawEvent(long withinMs) {
        if (sdkBridge == null || !sdkBridge.attached || !sdkBridge.active) return false;
        long last = sdkBridge.lastRawEventUptimeMs;
        return last > 0L && (SystemClock.uptimeMillis() - last) <= withinMs;
    }

    public void abortTouchHelperAndUnfreeze(View view, String reason) {
        Log.w(TAG, "Aborting Onyx TouchHelper (" + reason + "), enabling fast DU HWUI fallback");
        rawDrawingEnabled = false;
        sdkBridgeFailed = true;
        rawPathBlocked = true;
        if (sdkBridge != null) {
            try {
                sdkBridge.detach();
            } catch (Throwable ignored) {
            }
            sdkBridge = null;
        }
        View target = view != null ? view : boundView;
        rawScribbleActive = false;
        if (target != null) {
            try {
                OnyxSdkBridge.enableFastDuFallback(target);
            } catch (Throwable ignored) {
            }
            leaveScribbleSafe(target);
            restorePostSafe(target);
            if (fastRefreshEnabled && !fastModeActive) {
                enterFastModeInternal(target);
            }
            target.invalidate();
        }
        if (stateListener != null) {
            stateListener.onRawScribbleExited();
        }
    }

    public void setFastRefreshEnabled(boolean enabled) {
        this.fastRefreshEnabled = enabled;
        if (!enabled) {
            exitFastModeInternal();
        }
    }

    public void setRawDrawingEnabled(boolean enabled) {
        this.rawDrawingEnabled = enabled;
        if (!enabled) {
            pauseRawDrawing();
            exitRawScribbleInternal();
        }
    }

    public boolean isOnyxDevice() {
        return isOnyx;
    }

    public boolean isFastModeActive() {
        return fastModeActive;
    }

    public boolean isRawScribbleActive() {
        return rawScribbleActive || isTouchHelperActive();
    }

    public boolean hasFastRefreshSupport() {
        return isOnyx && (mApplyAppFastModeStr != null || mApplyAppFastModeCtx != null
                || mEnterAnimUpdate != null || mEnableA2ForView != null
                || mViewEnableA2 != null || mViewSetDefaultUpdateMode != null);
    }

    public boolean hasRawDrawingSupport() {
        return isOnyx && ((sdkBridge != null && sdkBridge.attached) || (!rawPathBlocked && (hasMoveLineApi || hasStartFinishApi)));
    }

    public String getDiagnosticsSummary() {
        if (!isOnyx) {
            return "Standard HWUI (" + Build.MANUFACTURER + ")";
        }
        if (sdkBridge != null && sdkBridge.attached) {
            if (sdkBridge.rawCallbackVerified) {
                return "Onyx TouchHelper (HW raw LIVE)";
            }
            return "Onyx TouchHelper (" + (sdkBridge.active ? "pending verification" : "arming") + ")";
        }
        if (sdkBridgeFailed) {
            return "Boox fast DU HWUI fallback";
        }
        if (rawDrawingEnabled) {
            return "Onyx TouchHelper (armed)";
        }
        return "Boox EPD fast=" + hasFastRefreshSupport()
                + " raw=" + hasRawDrawingSupport()
                + (rawScribbleActive ? " [active]" : "");
    }

    public void beginStylusDraw(View view, float sx, float sy, float pressure, int color, float strokeWidth, long eventTimeMs) {
        if (!isOnyx || view == null) return;
        if (isTouchHelperActive()) return;
        this.boundView = view;
        handler.removeCallbacks(scribbleSettleRunnable);

        if (fastRefreshEnabled && !fastModeActive) {
            enterFastModeInternal(view);
        }

        if (rawDrawingEnabled && !rawPathBlocked && (hasMoveLineApi || hasStartFinishApi)) {
            long ts = eventTimeMs > 0 ? eventTimeMs : System.currentTimeMillis();
            try {
                if (!rawScribbleActive) {
                    if (mViewEnablePost != null) mViewEnablePost.invoke(view, false);
                    else if (mEpdEnablePost != null) mEpdEnablePost.invoke(null, view, 0);

                    if (mViewEnterScribble != null) mViewEnterScribble.invoke(view);
                    else if (mEpdEnterScribble != null) mEpdEnterScribble.invoke(null, view);

                    if (mViewSetStrokeStyle != null) mViewSetStrokeStyle.invoke(view, 0);
                    rawScribbleActive = true;
                    lastRawColor = color - 1;
                    lastRawWidth = -1f;
                }
                if (mViewSetStrokeColor != null && color != lastRawColor) {
                    mViewSetStrokeColor.invoke(view, color);
                    lastRawColor = color;
                }
                if (mViewSetStrokeWidth != null && Math.abs(strokeWidth - lastRawWidth) > 0.05f) {
                    mViewSetStrokeWidth.invoke(view, strokeWidth);
                    lastRawWidth = strokeWidth;
                }
                if (hasStartFinishApi) {
                    mViewStartStroke.invoke(view, strokeWidth, sx, sy, pressure, 1.0f, ts);
                } else if (hasMoveLineApi) {
                    mViewMoveTo.invoke(view, sx, sy, strokeWidth);
                }
                lastRawX = sx;
                lastRawY = sy;
            } catch (Throwable t) {
                Log.w(TAG, "BooxEpdHelper: disabling fallback raw scribble after error: " + t.getMessage());
                rawScribbleActive = false;
                rawPathBlocked = true;
                restorePostSafe(view);
            }
        }
    }

    public void onStylusMove(View view, float sx, float sy, float pressure, float strokeWidth, long eventTimeMs) {
        if (!rawScribbleActive || view == null || isTouchHelperActive()) return;
        long ts = eventTimeMs > 0 ? eventTimeMs : System.currentTimeMillis();
        try {
            if (hasStartFinishApi) {
                mViewAddStrokePoint.invoke(view, strokeWidth, sx, sy, pressure, 1.0f, ts);
            } else if (hasMoveLineApi) {
                mViewLineTo.invoke(view, sx, sy, strokeWidth);
            }
            lastRawX = sx;
            lastRawY = sy;
        } catch (Throwable t) {
            Log.w(TAG, "BooxEpdHelper: raw move error, falling back to HWUI vector: " + t.getMessage());
            rawScribbleActive = false;
            rawPathBlocked = true;
            leaveScribbleSafe(view);
            restorePostSafe(view);
        }
    }

    public void endStylusDraw(View view, float sx, float sy, float pressure, float strokeWidth, long eventTimeMs) {
        if (!isOnyx || isTouchHelperActive()) return;
        if (view != null) this.boundView = view;
        long ts = eventTimeMs > 0 ? eventTimeMs : System.currentTimeMillis();
        if (rawScribbleActive && boundView != null) {
            try {
                if (hasStartFinishApi) {
                    mViewFinishStroke.invoke(boundView, strokeWidth, sx, sy, pressure, 1.0f, ts);
                } else if (hasMoveLineApi && (sx != lastRawX || sy != lastRawY)) {
                    mViewLineTo.invoke(boundView, sx, sy, strokeWidth);
                }
            } catch (Throwable ignored) {
            }
        }
        if (rawScribbleActive || fastModeActive) {
            handler.removeCallbacks(scribbleSettleRunnable);
            handler.postDelayed(scribbleSettleRunnable, SCRIBBLE_SETTLE_MS);
        }
    }

    public void restoreNormalMode(View view) {
        if (view != null) this.boundView = view;
        handler.removeCallbacks(scribbleSettleRunnable);
        pauseRawDrawing();
        boolean wasScribble = rawScribbleActive;
        exitRawScribbleInternal();
        exitFastModeInternal();
        if (wasScribble && stateListener != null) {
            stateListener.onRawScribbleExited();
        }
    }

    private void enterFastModeInternal(View view) {
        try {
            if (mEnableA2ForView != null) {
                mEnableA2ForView.invoke(null, view);
                fastModeActive = true;
            } else if (mEnterAnimUpdate != null) {
                mEnterAnimUpdate.invoke(null, true);
                fastModeActive = true;
            } else if (mApplyAppFastModeStr != null && appContext != null) {
                mApplyAppFastModeStr.invoke(null, appContext.getPackageName(), true, false);
                fastModeActive = true;
            } else if (mApplyAppFastModeCtx != null && appContext != null) {
                mApplyAppFastModeCtx.invoke(null, appContext, true, false);
                fastModeActive = true;
            } else if (mViewEnableA2 != null) {
                mViewEnableA2.invoke(view, true);
                fastModeActive = true;
            }
        } catch (Throwable t) {
            Log.d(TAG, "BooxEpdHelper enterFastMode ignored: " + t.getMessage());
        }
    }

    private void exitFastModeInternal() {
        if (!fastModeActive) return;
        fastModeActive = false;
        try {
            if (mDisableA2ForView != null && boundView != null) {
                mDisableA2ForView.invoke(null, boundView);
            } else if (mLeaveAnimUpdate != null) {
                mLeaveAnimUpdate.invoke(null, true);
            } else if (mApplyAppFastModeStr != null && appContext != null) {
                mApplyAppFastModeStr.invoke(null, appContext.getPackageName(), false, true);
            } else if (mApplyAppFastModeCtx != null && appContext != null) {
                mApplyAppFastModeCtx.invoke(null, appContext, false, true);
            } else if (mViewEnableA2 != null && boundView != null) {
                mViewEnableA2.invoke(boundView, false);
            }
        } catch (Throwable ignored) {
        }
    }

    private void exitRawScribbleInternal() {
        if (!rawScribbleActive) return;
        rawScribbleActive = false;
        if (boundView != null) {
            leaveScribbleSafe(boundView);
            restorePostSafe(boundView);
        }
    }

    private void leaveScribbleSafe(View view) {
        if (mViewLeaveScribble != null) {
            safeInvoke(mViewLeaveScribble, view);
        } else if (mEpdLeaveScribble != null) {
            safeInvoke(mEpdLeaveScribble, null, view);
        }
    }

    private void restorePostSafe(View view) {
        if (mViewEnablePost != null) {
            safeInvoke(mViewEnablePost, view, true);
        } else if (mEpdEnablePost != null) {
            safeInvoke(mEpdEnablePost, null, view, 1);
        }
    }

    private static Method findMethod(Class<?> cls, String name, Class<?>... params) {
        if (cls == null) return null;
        try {
            Method m = cls.getMethod(name, params);
            m.setAccessible(true);
            return m;
        } catch (Throwable ignored) {
        }
        try {
            Method m = cls.getDeclaredMethod(name, params);
            m.setAccessible(true);
            return m;
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static void safeInvoke(Method m, Object target, Object... args) {
        if (m == null) return;
        try {
            m.invoke(target, args);
        } catch (Throwable ignored) {
        }
    }
}
