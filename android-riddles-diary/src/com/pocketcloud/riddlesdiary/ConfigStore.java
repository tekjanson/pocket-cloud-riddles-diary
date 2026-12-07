package com.pocketcloud.riddlesdiary;

import android.content.Context;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

public class ConfigStore {
    private static final String FILE_NAME = "config.json";

    public static class Config {
        public final List<String> serverUrls = new ArrayList<>();
        public String clusterToken = "";
        public String remoteToken = "";
        public boolean autoTrigger = true;
        public int idleDelayMs = 850;
        public int revealWordDelayMs = 110;
        public String persona = "diary";
        public String paperTheme = "parchment";
        public boolean allowFingerDraw = false;
        public boolean booxFastRefresh = true;
        public boolean booxRawDrawing = true;
    }

    public static Config load(Context ctx) {
        Config cfg = new Config();
        cfg.serverUrls.add("http://pocket-cloud.local:8080/riddles-diary");

        File file = new File(ctx.getFilesDir(), FILE_NAME);
        if (!file.exists()) {
            return cfg;
        }
        try (FileInputStream fis = new FileInputStream(file)) {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = fis.read(buf)) > 0) {
                bos.write(buf, 0, n);
            }
            JSONObject obj = new JSONObject(bos.toString(StandardCharsets.UTF_8.name()));
            JSONArray urls = obj.optJSONArray("serverUrls");
            if (urls != null && urls.length() > 0) {
                cfg.serverUrls.clear();
                for (int i = 0; i < urls.length(); i++) {
                    String u = urls.optString(i, "").trim();
                    if (!u.isEmpty()) cfg.serverUrls.add(u.replaceAll("/+$", ""));
                }
            }
            cfg.clusterToken = obj.optString("clusterToken", "");
            cfg.remoteToken = obj.optString("remoteToken", "");
            cfg.autoTrigger = obj.optBoolean("autoTrigger", true);
            cfg.idleDelayMs = Math.max(400, Math.min(15000, obj.optInt("idleDelayMs", 850)));
            cfg.revealWordDelayMs = Math.max(50, Math.min(800, obj.optInt("revealWordDelayMs", 110)));
            cfg.persona = obj.optString("persona", "diary");
            cfg.paperTheme = obj.optString("paperTheme", "parchment");
            cfg.allowFingerDraw = obj.optBoolean("allowFingerDraw", false);
            cfg.booxFastRefresh = obj.optBoolean("booxFastRefresh", true);
            cfg.booxRawDrawing = obj.optBoolean("booxRawDrawing", true);
        } catch (Exception ignored) {
        }
        return cfg;
    }

    public static void save(Context ctx, Config cfg) {
        try {
            JSONObject obj = new JSONObject();
            JSONArray arr = new JSONArray();
            for (String u : cfg.serverUrls) arr.put(u);
            obj.put("serverUrls", arr);
            obj.put("clusterToken", cfg.clusterToken);
            obj.put("remoteToken", cfg.remoteToken);
            obj.put("autoTrigger", cfg.autoTrigger);
            obj.put("idleDelayMs", cfg.idleDelayMs);
            obj.put("revealWordDelayMs", cfg.revealWordDelayMs);
            obj.put("persona", cfg.persona);
            obj.put("paperTheme", cfg.paperTheme);
            obj.put("allowFingerDraw", cfg.allowFingerDraw);
            obj.put("booxFastRefresh", cfg.booxFastRefresh);
            obj.put("booxRawDrawing", cfg.booxRawDrawing);
            File file = new File(ctx.getFilesDir(), FILE_NAME);
            try (FileOutputStream fos = new FileOutputStream(file)) {
                fos.write((obj.toString(2) + "\n").getBytes(StandardCharsets.UTF_8));
            }
        } catch (Exception ignored) {
        }
    }
}
