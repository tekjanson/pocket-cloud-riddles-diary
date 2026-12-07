package com.pocketcloud.riddlesdiary;

import android.graphics.Bitmap;
import android.util.Base64;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;

public class ApiClient {
    public interface StreamListener {
        void onInkDelta(String delta);
        void onWaiting();
        void onPrintBlock(JSONObject block);
        void onWorkloadProposed(JSONObject workload);
        void onWorkloadUpdate(JSONObject workload);
        void onDone(JSONObject payload);
        void onError(String message);
    }

    public interface EventListener {
        void onWorkloadProposed(JSONObject workload);
        void onWorkloadUpdate(JSONObject workload);
        void onWorkloadDone(JSONObject payload);
    }

    private static final class HttpStatusException extends RuntimeException {
        final int statusCode;

        HttpStatusException(int statusCode, String message) {
            super(message);
            this.statusCode = statusCode;
        }
    }

    public static class CancelToken {
        public final AtomicBoolean cancelled = new AtomicBoolean(false);
        private volatile HttpURLConnection activeConn = null;

        public void bind(HttpURLConnection conn) {
            this.activeConn = conn;
            if (cancelled.get() && conn != null) {
                disconnectAsync(conn);
            }
        }

        public void unbind(HttpURLConnection conn) {
            if (this.activeConn == conn) {
                this.activeConn = null;
            }
        }

        public void cancel() {
            cancelled.set(true);
            HttpURLConnection c = activeConn;
            activeConn = null;
            if (c != null) {
                disconnectAsync(c);
            }
        }

        private static void disconnectAsync(HttpURLConnection c) {
            Thread t = new Thread(() -> {
                try {
                    c.disconnect();
                } catch (Throwable ignored) {
                }
            }, "RiddlesCancelConn");
            t.setDaemon(true);
            t.start();
        }
    }

    public static String encodeBitmapBase64(Bitmap src, int maxWidth) {
        if (src == null) return "";
        Bitmap scaled = src;
        if (src.getWidth() > maxWidth) {
            int newH = Math.max(1, (int) ((long) src.getHeight() * maxWidth / src.getWidth()));
            scaled = Bitmap.createScaledBitmap(src, maxWidth, newH, true);
        }
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        scaled.compress(Bitmap.CompressFormat.PNG, 88, bos);
        if (scaled != src) scaled.recycle();
        return Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP);
    }

    private static void applyAuthHeaders(HttpURLConnection conn, String fullUrl, ConfigStore.Config cfg) {
        if (cfg == null) return;
        boolean isHttps = fullUrl != null && fullUrl.toLowerCase().startsWith("https://");
        if (isHttps && cfg.remoteToken != null && !cfg.remoteToken.isEmpty()) {
            conn.setRequestProperty("Authorization", "Bearer " + cfg.remoteToken);
        } else if (!isHttps && cfg.clusterToken != null && !cfg.clusterToken.isEmpty()) {
            conn.setRequestProperty("X-Cluster-Token", cfg.clusterToken);
        }
    }

    public static JSONObject getHealth(ConfigStore.Config cfg) throws Exception {
        return requestWithFailover(cfg, "GET", "/api/health", null, 5000, null);
    }

    public static JSONObject postWarmNotebook(ConfigStore.Config cfg, String notebookId) throws Exception {
        String id = (notebookId == null || notebookId.isEmpty()) ? "diary-main" : notebookId;
        return requestWithFailover(cfg, "POST", "/api/notebooks/" + id + "/warm", new JSONObject(), 4000, null);
    }

    public static JSONObject getNotebooks(ConfigStore.Config cfg) throws Exception {
        return requestWithFailover(cfg, "GET", "/api/notebooks", null, 6000, null);
    }

    public static JSONObject createNotebook(ConfigStore.Config cfg, String title, String theme, String persona) throws Exception {
        JSONObject body = new JSONObject();
        body.put("title", title);
        body.put("paperTheme", theme != null ? theme : "parchment");
        body.put("persona", persona != null ? persona : "diary");
        return requestWithFailover(cfg, "POST", "/api/notebooks", body, 8000, null);
    }

    public static JSONObject getNotebook(ConfigStore.Config cfg, String notebookId) throws Exception {
        return requestWithFailover(cfg, "GET", "/api/notebooks/" + notebookId, null, 6000, null);
    }

    public static JSONObject updateNotebook(ConfigStore.Config cfg, String notebookId, JSONObject patch) throws Exception {
        return requestWithFailover(cfg, "PUT", "/api/notebooks/" + notebookId, patch, 6000, null);
    }

    public static JSONObject createPage(ConfigStore.Config cfg, String notebookId) throws Exception {
        return requestWithFailover(cfg, "POST", "/api/notebooks/" + notebookId + "/pages", new JSONObject(), 6000, null);
    }

    public static JSONObject getPage(ConfigStore.Config cfg, String pageId) throws Exception {
        return requestWithFailover(cfg, "GET", "/api/pages/" + pageId, null, 8000, null);
    }

    public static JSONObject putPage(ConfigStore.Config cfg, String pageId, JSONObject pageState) throws Exception {
        return requestWithFailover(cfg, "PUT", "/api/pages/" + pageId, pageState, 8000, null);
    }

    public static JSONObject resolveSurface(ConfigStore.Config cfg, String notebookId, String pageId, JSONObject surfaceContext) throws Exception {
        JSONObject body = new JSONObject();
        if (notebookId != null && !notebookId.isEmpty()) body.put("notebookId", notebookId);
        if (pageId != null && !pageId.isEmpty()) body.put("pageId", pageId);
        body.put("surfaceContext", surfaceContext != null ? surfaceContext : new JSONObject());
        return requestWithFailover(cfg, "POST", "/api/surface/resolve", body, 6000, null);
    }

    public static JSONObject approveWorkload(ConfigStore.Config cfg, String workloadId) throws Exception {
        return requestWithFailover(cfg, "POST", "/api/workloads/" + workloadId + "/approve", new JSONObject(), 8000, null);
    }

    public static JSONObject dismissWorkload(ConfigStore.Config cfg, String workloadId) throws Exception {
        return requestWithFailover(cfg, "POST", "/api/workloads/" + workloadId + "/dismiss", new JSONObject(), 6000, null);
    }

    public static JSONObject postTranscribe(
            ConfigStore.Config cfg,
            byte[] wavBytes,
            CancelToken cancelToken
    ) throws Exception {
        JSONObject body = new JSONObject();
        body.put("audioBase64", Base64.encodeToString(wavBytes != null ? wavBytes : new byte[0], Base64.NO_WRAP));
        body.put("format", "wav");
        body.put("sampleRate", VoiceRecorder.SAMPLE_RATE);
        return requestWithFailover(cfg, "POST", "/api/transcribe", body, 35000, cancelToken);
    }

    public static JSONObject postAction(
            ConfigStore.Config cfg,
            String snapshotId,
            JSONObject action
    ) throws Exception {
        JSONObject body = new JSONObject();
        body.put("snapshotId", snapshotId);
        body.put("action", action);
        return requestWithFailover(cfg, "POST", "/api/actions", body, 15000, null);
    }

    public static void postTurnStream(
            ConfigStore.Config cfg,
            String notebookId,
            String pageId,
            String imageB64,
            JSONObject surfaceContext,
            JSONObject strokeMeta,
            String voiceTranscript,
            String persona,
            String mode,
            boolean allowIncomplete,
            CancelToken cancelToken,
            StreamListener listener
    ) throws Exception {
        JSONObject body = new JSONObject();
        body.put("notebookId", (notebookId != null && !notebookId.isEmpty()) ? notebookId : "diary-main");
        if (pageId != null && !pageId.isEmpty()) body.put("pageId", pageId);
        if (imageB64 != null && !imageB64.isEmpty()) {
            body.put("imageBase64", imageB64);
        }
        body.put("surfaceContext", surfaceContext != null ? surfaceContext : new JSONObject());
        if (strokeMeta != null) body.put("strokeMeta", strokeMeta);
        if (voiceTranscript != null && !voiceTranscript.trim().isEmpty()) {
            body.put("voiceTranscript", voiceTranscript.trim());
        }
        body.put("persona", persona != null ? persona : cfg.persona);
        body.put("mode", mode != null ? mode : "diary");
        body.put("allowIncomplete", allowIncomplete);

        List<String> urls = cfg.serverUrls;
        Exception lastErr = null;
        for (String base : urls) {
            if (cancelToken != null && cancelToken.cancelled.get()) {
                throw new RuntimeException("Cancelled");
            }
            boolean[] receivedAnyEvent = new boolean[]{false};
            try {
                doStreamHttp(base + "/api/turn-stream", cfg, body, 60000, cancelToken, listener, receivedAnyEvent);
                return;
            } catch (HttpStatusException he) {
                if (he.statusCode >= 400 && he.statusCode < 500 && he.statusCode != 404) {
                    throw he;
                }
                lastErr = he;
            } catch (Exception e) {
                if (receivedAnyEvent[0] || (cancelToken != null && cancelToken.cancelled.get())) {
                    throw e;
                }
                lastErr = e;
            }
        }
        throw lastErr != null ? lastErr : new RuntimeException("No serverUrls configured");
    }

    public static void openEventStream(ConfigStore.Config cfg, CancelToken token, EventListener listener) {
        if (cfg == null || cfg.serverUrls.isEmpty() || listener == null) return;
        for (String base : cfg.serverUrls) {
            if (token != null && token.cancelled.get()) return;
            HttpURLConnection conn = null;
            try {
                String fullUrl = base + "/api/events";
                conn = (HttpURLConnection) new URL(fullUrl).openConnection();
                if (token != null) token.bind(conn);
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(4500);
                conn.setReadTimeout(0);
                conn.setRequestProperty("Accept", "text/event-stream");
                applyAuthHeaders(conn, fullUrl, cfg);
                int code = conn.getResponseCode();
                if (code != 200) {
                    if (token != null) token.unbind(conn);
                    conn.disconnect();
                    continue;
                }
                try (BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                    String eventName = "message";
                    StringBuilder dataBuf = new StringBuilder();
                    String line;
                    while ((line = br.readLine()) != null) {
                        if (token != null && token.cancelled.get()) return;
                        if (line.isEmpty()) {
                            if (dataBuf.length() > 0) {
                                dispatchGlobalSse(eventName, dataBuf.toString(), listener);
                            }
                            eventName = "message";
                            dataBuf.setLength(0);
                        } else if (line.startsWith("event:")) {
                            eventName = line.substring(6).trim();
                        } else if (line.startsWith("data:")) {
                            if (dataBuf.length() > 0) dataBuf.append('\n');
                            dataBuf.append(line.substring(5).trim());
                        }
                    }
                }
                return;
            } catch (Exception ignored) {
            } finally {
                if (conn != null) {
                    if (token != null) token.unbind(conn);
                    conn.disconnect();
                }
            }
        }
    }

    private static void dispatchGlobalSse(String eventName, String jsonStr, EventListener listener) {
        try {
            JSONObject obj = new JSONObject(jsonStr);
            if ("workload_proposed".equals(eventName)) {
                JSONObject wl = obj.optJSONObject("workload");
                listener.onWorkloadProposed(wl != null ? wl : obj);
            } else if ("workload_update".equals(eventName)) {
                JSONObject wl = obj.optJSONObject("workload");
                listener.onWorkloadUpdate(wl != null ? wl : obj);
            } else if ("workload_done".equals(eventName)) {
                listener.onWorkloadDone(obj);
            }
        } catch (Exception ignored) {
        }
    }

    private static void doStreamHttp(
            String fullUrl,
            ConfigStore.Config cfg,
            JSONObject body,
            int readTimeoutMs,
            CancelToken cancelToken,
            StreamListener listener,
            boolean[] receivedAnyEvent
    ) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(fullUrl).openConnection();
        if (cancelToken != null) cancelToken.bind(conn);
        conn.setRequestMethod("POST");
        conn.setConnectTimeout(4000);
        conn.setReadTimeout(readTimeoutMs);
        conn.setRequestProperty("Accept", "text/event-stream");
        conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        applyAuthHeaders(conn, fullUrl, cfg);
        conn.setDoOutput(true);
        byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);
        try (OutputStream os = conn.getOutputStream()) {
            os.write(payload);
        }

        int code = conn.getResponseCode();
        if (code >= 400) {
            InputStream es = conn.getErrorStream();
            String errMsg = "HTTP " + code;
            if (es != null) {
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                byte[] buf = new byte[2048];
                int n;
                while ((n = es.read(buf)) > 0) bos.write(buf, 0, n);
                es.close();
                try {
                    errMsg = new JSONObject(bos.toString(StandardCharsets.UTF_8.name())).optString("error", errMsg);
                } catch (Exception ignored) {
                }
            }
            if (cancelToken != null) cancelToken.unbind(conn);
            conn.disconnect();
            throw new HttpStatusException(code, errMsg);
        }

        try (BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
            String eventName = "message";
            StringBuilder dataBuf = new StringBuilder();
            String line;
            while ((line = br.readLine()) != null) {
                if (cancelToken != null && cancelToken.cancelled.get()) {
                    throw new RuntimeException("Cancelled");
                }
                if (line.isEmpty()) {
                    if (dataBuf.length() > 0) {
                        receivedAnyEvent[0] = true;
                        dispatchSseEvent(eventName, dataBuf.toString(), listener);
                    }
                    eventName = "message";
                    dataBuf.setLength(0);
                } else if (line.startsWith("event:")) {
                    eventName = line.substring(6).trim();
                } else if (line.startsWith("data:")) {
                    if (dataBuf.length() > 0) dataBuf.append('\n');
                    dataBuf.append(line.substring(5).trim());
                }
            }
            if (dataBuf.length() > 0) {
                receivedAnyEvent[0] = true;
                dispatchSseEvent(eventName, dataBuf.toString(), listener);
            }
        } finally {
            if (cancelToken != null) cancelToken.unbind(conn);
            conn.disconnect();
        }
    }

    private static void dispatchSseEvent(String eventName, String jsonStr, StreamListener listener) {
        if (listener == null) return;
        try {
            JSONObject obj = new JSONObject(jsonStr);
            if ("ink_delta".equals(eventName)) {
                listener.onInkDelta(obj.optString("delta", ""));
            } else if ("waiting".equals(eventName)) {
                listener.onWaiting();
            } else if ("print_block".equals(eventName)) {
                JSONObject blk = obj.optJSONObject("block");
                listener.onPrintBlock(blk != null ? blk : obj);
            } else if ("workload_proposed".equals(eventName)) {
                JSONObject wl = obj.optJSONObject("workload");
                listener.onWorkloadProposed(wl != null ? wl : obj);
            } else if ("workload_update".equals(eventName)) {
                JSONObject wl = obj.optJSONObject("workload");
                listener.onWorkloadUpdate(wl != null ? wl : obj);
            } else if ("done".equals(eventName)) {
                listener.onDone(obj);
            } else if ("error".equals(eventName)) {
                listener.onError(obj.optString("error", "Stream error"));
            }
        } catch (Exception e) {
            if ("error".equals(eventName)) {
                listener.onError(jsonStr);
            }
        }
    }

    private static JSONObject requestWithFailover(
            ConfigStore.Config cfg,
            String method,
            String path,
            JSONObject body,
            int readTimeoutMs,
            CancelToken cancelToken
    ) throws Exception {
        List<String> urls = cfg.serverUrls;
        Exception lastErr = null;
        for (String base : urls) {
            if (cancelToken != null && cancelToken.cancelled.get()) {
                throw new RuntimeException("Cancelled");
            }
            try {
                return doHttp(base + path, cfg, method, body, readTimeoutMs, cancelToken);
            } catch (HttpStatusException he) {
                if (he.statusCode >= 400 && he.statusCode < 500 && he.statusCode != 404) {
                    throw he;
                }
                lastErr = he;
            } catch (Exception e) {
                if (cancelToken != null && cancelToken.cancelled.get()) {
                    throw e;
                }
                lastErr = e;
            }
        }
        throw lastErr != null ? lastErr : new RuntimeException("No serverUrls configured");
    }

    private static JSONObject doHttp(
            String fullUrl,
            ConfigStore.Config cfg,
            String method,
            JSONObject body,
            int readTimeoutMs,
            CancelToken cancelToken
    ) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(fullUrl).openConnection();
        if (cancelToken != null) cancelToken.bind(conn);
        try {
            conn.setRequestMethod(method);
            conn.setConnectTimeout(4000);
            conn.setReadTimeout(readTimeoutMs);
            applyAuthHeaders(conn, fullUrl, cfg);
            if (body != null) {
                byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(payload);
                }
            }
            int code = conn.getResponseCode();
            if (cancelToken != null && cancelToken.cancelled.get()) {
                throw new RuntimeException("Cancelled");
            }
            InputStream is = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
            String respText = "";
            if (is != null) {
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                byte[] buf = new byte[4096];
                int n;
                while ((n = is.read(buf)) > 0) bos.write(buf, 0, n);
                respText = bos.toString(StandardCharsets.UTF_8.name());
                is.close();
            }
            JSONObject parsed = respText.isEmpty() ? new JSONObject() : new JSONObject(respText);
            if (code >= 400) {
                throw new HttpStatusException(code, parsed.optString("error", "HTTP " + code));
            }
            return parsed;
        } finally {
            if (cancelToken != null) cancelToken.unbind(conn);
            conn.disconnect();
        }
    }
}
