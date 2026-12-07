package com.pocketcloud.riddlesdiary;

import android.content.Context;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.View;

import java.lang.reflect.Method;

/**
 * Reflection-safe Onyx Boox E-Ink EPD & low-latency stylus acceleration helper.
 * Safely degrades to no-op on non-Onyx hardware or when firmware signatures differ.
 */
public class BooxEpdHelper {
    private static final String TAG = "RiddlesDiary";
    private static final long SETTLE_RESTORE_MS = 350L;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private boolean initialized = false;
    private boolean isOnyx = false;
    private boolean fastRefreshEnabled = true;
    private boolean rawDrawingEnabled = true;

    private Context appContext;
    private View boundView;
    private boolean fastModeActive = false;
    private boolean rawScribbleActive = false;
    private boolean rawPathBlocked = false;

    // Fast-refresh reflection hooks
    private Class<?> epdControllerClass;
    private Method mApplyAppFastModeStr;
    private Method mApplyAppFastModeCtx;
    private Method mEnterAnimUpdate;
    private Method mLeaveAnimUpdate;
    private Method mEnableA2ForView;
    private Method mDisableA2ForView;
    private Method mViewEnableA2;
    private Method mViewSetDefaultUpdateMode;

    // Raw scribble reflection hooks on android.view.View
    private Method mViewEnterScribble;
    private Method mViewLeaveScribble;
    private Method mViewEnablePost;
    private Method mViewSetStrokeColor;
    private Method mViewSetStrokeWidth;
    private Method mViewMoveTo;
    private Method mViewLineTo;
    private Method mViewStartStroke;
    private Method mViewAddStrokePoint;
    private Method mViewFinishStroke;
    private boolean hasMoveLineApi = false;
    private boolean hasStartFinishApi = false;

    private float lastRawX = 0f;
    private float lastRawY = 0f;

    private final Runnable settleRunnable = new SettleRunnable(this);

    private static final class SettleRunnable implements Runnable {
        private final BooxEpdHelper helper;

        SettleRunnable(BooxEpdHelper helper) {
            this.helper = helper;
        }

        @Override
        public void run() {
            helper.exitFastModeInternal();
        }
    }

    public void init(Context ctx) {
        if (initialized) return;
        initialized = true;
        this.appContext = ctx != null ? ctx.getApplicationContext() : null;

        String mfg = Build.MANUFACTURER != null ? Build.MANUFACTURER.toLowerCase() : "";
        String brand = Build.BRAND != null ? Build.BRAND.toLowerCase() : "";
        isOnyx = mfg.contains("onyx") || brand.contains("onyx");
        if (!isOnyx) {
            Log.i(TAG, "BooxEpdHelper: non-Onyx device (" + Build.MANUFACTURER + "), using standard canvas cache");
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
        }

        mViewEnableA2 = findMethod(View.class, "enableA2", boolean.class);
        mViewSetDefaultUpdateMode = findMethod(View.class, "setDefaultUpdateMode", int.class);

        mViewEnterScribble = findMethod(View.class, "enterScribbleMode");
        mViewLeaveScribble = findMethod(View.class, "leaveScribbleMode");
        mViewEnablePost = findMethod(View.class, "enablePost", boolean.class);
        mViewSetStrokeColor = findMethod(View.class, "setStrokeColor", int.class);
        mViewSetStrokeWidth = findMethod(View.class, "setStrokeWidth", float.class);
        mViewMoveTo = findMethod(View.class, "moveTo", float.class, float.class, float.class);
        mViewLineTo = findMethod(View.class, "lineTo", float.class, float.class, float.class);
        mViewStartStroke = findMethod(View.class, "startStroke", float.class, float.class, float.class, float.class, float.class, long.class);
        mViewAddStrokePoint = findMethod(View.class, "addStrokePoint", float.class, float.class, float.class, float.class, float.class, long.class);
        mViewFinishStroke = findMethod(View.class, "finishStroke", float.class, float.class, float.class, float.class, float.class, long.class);

        boolean hasEnterLeave = mViewEnterScribble != null && mViewLeaveScribble != null;
        hasMoveLineApi = hasEnterLeave && mViewMoveTo != null && mViewLineTo != null;
        hasStartFinishApi = hasEnterLeave && mViewStartStroke != null && mViewAddStrokePoint != null && mViewFinishStroke != null;

        Log.i(TAG, "BooxEpdHelper initialized: epdClass="
                + (epdControllerClass != null ? epdControllerClass.getName() : "none")
                + " fastHooks=" + hasFastRefreshSupport()
                + " rawMoveLine=" + hasMoveLineApi
                + " rawStrokeApi=" + hasStartFinishApi);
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
            exitRawScribbleInternal();
        }
    }

    public boolean hasFastRefreshSupport() {
        return isOnyx && (mApplyAppFastModeStr != null || mApplyAppFastModeCtx != null
                || mEnterAnimUpdate != null || mEnableA2ForView != null
                || mViewEnableA2 != null || mViewSetDefaultUpdateMode != null);
    }

    public boolean hasRawDrawingSupport() {
        return isOnyx && !rawPathBlocked && (hasMoveLineApi || hasStartFinishApi);
    }

    public void beginStylusDraw(View view, float sx, float sy, float pressure, int color, float strokeWidth) {
        if (!isOnyx || view == null) return;
        this.boundView = view;
        handler.removeCallbacks(settleRunnable);

        if (fastRefreshEnabled && !fastModeActive) {
            enterFastModeInternal(view);
        }

        if (rawDrawingEnabled && hasRawDrawingSupport() && !rawScribbleActive) {
            try {
                if (mViewEnablePost != null) mViewEnablePost.invoke(view, false);
                mViewEnterScribble.invoke(view);
                if (mViewSetStrokeColor != null) mViewSetStrokeColor.invoke(view, color);
                if (mViewSetStrokeWidth != null) mViewSetStrokeWidth.invoke(view, strokeWidth);
                if (hasStartFinishApi) {
                    mViewStartStroke.invoke(view, strokeWidth, sx, sy, pressure, 1.0f, System.currentTimeMillis());
                } else if (hasMoveLineApi) {
                    mViewMoveTo.invoke(view, sx, sy, strokeWidth);
                }
                lastRawX = sx;
                lastRawY = sy;
                rawScribbleActive = true;
            } catch (Throwable t) {
                Log.w(TAG, "BooxEpdHelper: disabling raw scribble after error: " + t.getMessage());
                rawScribbleActive = false;
                rawPathBlocked = true;
                safeInvoke(mViewEnablePost, view, true);
            }
        }
    }

    public void onStylusMove(View view, float sx, float sy, float pressure, float strokeWidth) {
        if (!rawScribbleActive || view == null) return;
        try {
            if (hasStartFinishApi) {
                mViewAddStrokePoint.invoke(view, strokeWidth, sx, sy, pressure, 1.0f, System.currentTimeMillis());
            } else if (hasMoveLineApi) {
                mViewLineTo.invoke(view, sx, sy, strokeWidth);
            }
            lastRawX = sx;
            lastRawY = sy;
        } catch (Throwable t) {
            Log.w(TAG, "BooxEpdHelper: raw move error, falling back to cache: " + t.getMessage());
            rawScribbleActive = false;
            rawPathBlocked = true;
            safeInvoke(mViewLeaveScribble, view);
            safeInvoke(mViewEnablePost, view, true);
        }
    }

    public void endStylusDraw(View view, float sx, float sy, float pressure, float strokeWidth) {
        if (!isOnyx) return;
        if (view != null) this.boundView = view;
        if (rawScribbleActive && boundView != null) {
            try {
                if (hasStartFinishApi) {
                    mViewFinishStroke.invoke(boundView, strokeWidth, sx, sy, pressure, 1.0f, System.currentTimeMillis());
                } else if (hasMoveLineApi && (sx != lastRawX || sy != lastRawY)) {
                    mViewLineTo.invoke(boundView, sx, sy, strokeWidth);
                }
            } catch (Throwable ignored) {
            }
            exitRawScribbleInternal();
        }
        if (fastModeActive) {
            handler.removeCallbacks(settleRunnable);
            handler.postDelayed(settleRunnable, SETTLE_RESTORE_MS);
        }
    }

    public void restoreNormalMode(View view) {
        if (view != null) this.boundView = view;
        handler.removeCallbacks(settleRunnable);
        exitRawScribbleInternal();
        exitFastModeInternal();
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
            safeInvoke(mViewLeaveScribble, boundView);
            safeInvoke(mViewEnablePost, boundView, true);
        }
    }

    private static Method findMethod(Class<?> cls, String name, Class<?>... params) {
        try {
            Method m = cls.getMethod(name, params);
            m.setAccessible(true);
            return m;
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static void safeInvoke(Method m, Object target, Object... args) {
        if (m == null || target == null) return;
        try {
            m.invoke(target, args);
        } catch (Throwable ignored) {
        }
    }
}
