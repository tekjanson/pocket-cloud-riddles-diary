package com.pocketcloud.riddlesdiary;

import android.content.Context;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;

public class PageCacheStore {
    private static final String STATE_FILE = "session_state.json";
    private static final String PAGES_DIR = "pages";

    public static class SessionState {
        public String notebookId = "diary-main";
        public String pageId = "";
        public String notebookTitle = "Riddle's Diary";
        public String paperTheme = "parchment";
    }

    public static SessionState loadSessionState(Context ctx) {
        SessionState st = new SessionState();
        File f = new File(ctx.getFilesDir(), STATE_FILE);
        if (!f.exists()) return st;
        try {
            JSONObject obj = new JSONObject(readText(f));
            st.notebookId = obj.optString("notebookId", "diary-main");
            st.pageId = obj.optString("pageId", "");
            st.notebookTitle = obj.optString("notebookTitle", "Riddle's Diary");
            st.paperTheme = obj.optString("paperTheme", "parchment");
        } catch (Exception ignored) {
        }
        return st;
    }

    public static void saveSessionState(Context ctx, SessionState st) {
        if (ctx == null || st == null) return;
        try {
            JSONObject obj = new JSONObject();
            obj.put("notebookId", st.notebookId);
            obj.put("pageId", st.pageId);
            obj.put("notebookTitle", st.notebookTitle);
            obj.put("paperTheme", st.paperTheme);
            writeText(new File(ctx.getFilesDir(), STATE_FILE), obj.toString(2) + "\n");
        } catch (Exception ignored) {
        }
    }

    public static void savePageJson(Context ctx, String pageId, JSONObject pageState) {
        if (ctx == null || pageId == null || pageId.isEmpty() || pageState == null) return;
        try {
            File dir = new File(ctx.getFilesDir(), PAGES_DIR);
            if (!dir.exists()) dir.mkdirs();
            String safeId = pageId.replaceAll("[^a-zA-Z0-9._-]", "_");
            writeText(new File(dir, safeId + ".json"), pageState.toString() + "\n");
        } catch (Exception ignored) {
        }
    }

    public static JSONObject loadPageJson(Context ctx, String pageId) {
        if (ctx == null || pageId == null || pageId.isEmpty()) return null;
        try {
            File dir = new File(ctx.getFilesDir(), PAGES_DIR);
            String safeId = pageId.replaceAll("[^a-zA-Z0-9._-]", "_");
            File f = new File(dir, safeId + ".json");
            if (!f.exists()) return null;
            return new JSONObject(readText(f));
        } catch (Exception ignored) {
            return null;
        }
    }

    private static String readText(File f) throws Exception {
        try (FileInputStream fis = new FileInputStream(f)) {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = fis.read(buf)) > 0) bos.write(buf, 0, n);
            return bos.toString(StandardCharsets.UTF_8.name());
        }
    }

    private static void writeText(File f, String content) throws Exception {
        try (FileOutputStream fos = new FileOutputStream(f)) {
            fos.write(content.getBytes(StandardCharsets.UTF_8));
        }
    }
}
