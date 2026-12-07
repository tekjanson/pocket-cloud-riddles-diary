package com.pocketcloud.riddlesdiary;

import android.accessibilityservice.AccessibilityService;
import android.graphics.Bitmap;
import android.graphics.ColorSpace;
import android.graphics.Rect;
import android.hardware.HardwareBuffer;
import android.os.Build;
import android.view.Display;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;
import org.json.JSONObject;

import java.util.List;

public class DiaryAccessibilityService extends AccessibilityService {
    public interface ScreenshotCallback {
        void onResult(Bitmap bitmap, String error);
    }

    private static volatile DiaryAccessibilityService instance;
    private volatile String lastForegroundPkg = "";
    private volatile String lastActivityName = "";
    private volatile JSONObject cachedSurfaceContext = new JSONObject();

    public static DiaryAccessibilityService getInstance() {
        return instance;
    }

    public static boolean isConnected() {
        return instance != null;
    }

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        instance = this;
    }

    @Override
    public boolean onUnbind(android.content.Intent intent) {
        instance = null;
        return super.onUnbind(intent);
    }

    @Override
    public void onDestroy() {
        instance = null;
        super.onDestroy();
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        if (event == null) return;
        CharSequence pkgCs = event.getPackageName();
        if (pkgCs == null) return;
        String pkg = pkgCs.toString();
        if (pkg.isEmpty() || getPackageName().equals(pkg) || "com.android.systemui".equals(pkg)) {
            return;
        }
        lastForegroundPkg = pkg;
        if (event.getEventType() == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED && event.getClassName() != null) {
            lastActivityName = event.getClassName().toString();
        }
        AccessibilityNodeInfo root = findTargetRoot();
        if (root != null) {
            try {
                cachedSurfaceContext = SurfaceContextExtractor.extract(
                        this,
                        root,
                        lastForegroundPkg,
                        lastActivityName,
                        null,
                        0,
                        0
                );
            } finally {
                root.recycle();
            }
        }
    }

    @Override
    public void onInterrupt() {
    }

    public JSONObject captureSurfaceContext(Rect strokeBounds, int viewW, int viewH) {
        AccessibilityNodeInfo root = findTargetRoot();
        if (root != null) {
            try {
                String pkg = root.getPackageName() != null ? root.getPackageName().toString() : lastForegroundPkg;
                if (!getPackageName().equals(pkg)) {
                    cachedSurfaceContext = SurfaceContextExtractor.extract(
                            this,
                            root,
                            pkg,
                            lastActivityName,
                            strokeBounds,
                            viewW,
                            viewH
                    );
                }
            } finally {
                root.recycle();
            }
        }
        return cachedSurfaceContext != null ? cachedSurfaceContext : new JSONObject();
    }

    private AccessibilityNodeInfo findTargetRoot() {
        try {
            List<AccessibilityWindowInfo> windows = getWindows();
            if (windows != null) {
                for (AccessibilityWindowInfo w : windows) {
                    if (w == null) continue;
                    if (w.getType() != AccessibilityWindowInfo.TYPE_APPLICATION) continue;
                    AccessibilityNodeInfo r = w.getRoot();
                    if (r == null) continue;
                    CharSequence pkg = r.getPackageName();
                    if (pkg != null && !getPackageName().equals(pkg.toString())) {
                        return r;
                    }
                    r.recycle();
                }
            }
        } catch (Exception ignored) {
        }
        AccessibilityNodeInfo active = getRootInActiveWindow();
        if (active != null) {
            CharSequence pkg = active.getPackageName();
            if (pkg != null && !getPackageName().equals(pkg.toString())) {
                return active;
            }
            active.recycle();
        }
        return null;
    }

    private static class ScreenshotReceiver implements TakeScreenshotCallback {
        private final ScreenshotCallback callback;

        ScreenshotReceiver(ScreenshotCallback callback) {
            this.callback = callback;
        }

        @Override
        public void onSuccess(ScreenshotResult result) {
            HardwareBuffer hb = result.getHardwareBuffer();
            try {
                ColorSpace cs = result.getColorSpace();
                Bitmap hwBmp = Bitmap.wrapHardwareBuffer(hb, cs);
                if (hwBmp == null) {
                    callback.onResult(null, "HardwareBuffer wrap returned null");
                    return;
                }
                Bitmap swBmp = hwBmp.copy(Bitmap.Config.ARGB_8888, true);
                hwBmp.recycle();
                callback.onResult(swBmp, null);
            } catch (Throwable t) {
                callback.onResult(null, t.getMessage());
            } finally {
                if (hb != null) hb.close();
            }
        }

        @Override
        public void onFailure(int errorCode) {
            callback.onResult(null, "Screenshot errorCode=" + errorCode);
        }
    }

    public void captureScreenshot(ScreenshotCallback callback) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            callback.onResult(null, "Requires Android 11+");
            return;
        }
        try {
            takeScreenshot(Display.DEFAULT_DISPLAY, getMainExecutor(), new ScreenshotReceiver(callback));
        } catch (Throwable t) {
            callback.onResult(null, t.getMessage());
        }
    }
}
