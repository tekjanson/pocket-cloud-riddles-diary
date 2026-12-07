package com.pocketcloud.riddlesdiary;

import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.graphics.Rect;
import android.os.Environment;
import android.view.accessibility.AccessibilityNodeInfo;
import org.json.JSONObject;

import java.io.File;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public class SurfaceContextExtractor {
    private static final Pattern PAGE_FRAC_RE = Pattern.compile("\\b(\\d{1,5})\\s*/\\s*(\\d{1,5})\\b");
    private static final Pattern URL_RE = Pattern.compile("^(https?://)?([a-zA-Z0-9-]+\\.)+[a-zA-Z]{2,}(:\\d+)?(/.*)?$");

    private static final List<String> BROWSER_URL_IDS = Arrays.asList(
            "url_bar",
            "location_bar_edit_text",
            "mozac_browser_toolbar_url_view",
            "url_field",
            "address_bar",
            "omnibox_text_field",
            "search_box_text"
    );

    public static JSONObject extract(
            Context ctx,
            AccessibilityNodeInfo root,
            String pkg,
            String activityName,
            Rect strokeBounds,
            int viewW,
            int viewH
    ) {
        JSONObject out = new JSONObject();
        try {
            String safePkg = pkg != null ? pkg : "";
            out.put("packageName", safePkg);
            out.put("appName", resolveAppName(ctx, safePkg));
            if (activityName != null && !activityName.isEmpty()) {
                out.put("activityName", activityName);
            }
            if (viewW > 0 && viewH > 0) {
                out.put("viewportWidth", viewW);
                out.put("viewportHeight", viewH);
            }

            List<TextNode> nodes = new ArrayList<>();
            if (root != null) {
                collectTextNodes(root, nodes, 0, 18);
            }

            String detectedUrl = findUrl(root, nodes);
            if (!detectedUrl.isEmpty()) {
                out.put("kind", "web");
                out.put("url", detectedUrl.startsWith("http") ? detectedUrl : "https://" + detectedUrl);
            }

            String title = pickLikelyTitle(nodes, detectedUrl);
            if (!title.isEmpty()) {
                if (!detectedUrl.isEmpty()) out.put("pageTitle", title);
                else out.put("windowTitle", title);
            }

            if (isPdfReaderPkg(safePkg)) {
                out.put("kind", "pdf");
                String docTitle = pickPdfTitle(nodes);
                if (!docTitle.isEmpty()) out.put("docTitle", docTitle);
                int[] pages = findPageFraction(nodes);
                if (pages != null) {
                    out.put("pageNumber", pages[0]);
                    out.put("totalPages", pages[1]);
                }
                String resolvedPath = resolvePdfFilePath(docTitle);
                if (!resolvedPath.isEmpty()) out.put("filePath", resolvedPath);
            } else if ("com.onyx.android.note".equals(safePkg)) {
                out.put("kind", "boox_note");
                String latestDocId = findLatestBooxKsyncDocId();
                if (!latestDocId.isEmpty()) out.put("ksyncDocId", latestDocId);
            } else if (detectedUrl.isEmpty()) {
                out.put("kind", "app");
            }

            String nearby = collectNearbyText(nodes, strokeBounds);
            if (!nearby.isEmpty()) out.put("nearbyText", nearby);
        } catch (Exception ignored) {
        }
        return out;
    }

    private static class TextNode {
        String text;
        String viewId;
        Rect bounds;
    }

    private static void collectTextNodes(AccessibilityNodeInfo node, List<TextNode> out, int depth, int maxDepth) {
        if (node == null || depth > maxDepth || out.size() >= 180) return;
        CharSequence t = node.getText();
        CharSequence d = node.getContentDescription();
        String txt = t != null ? t.toString().trim() : (d != null ? d.toString().trim() : "");
        if (!txt.isEmpty()) {
            TextNode tn = new TextNode();
            tn.text = txt;
            tn.viewId = node.getViewIdResourceName() != null ? node.getViewIdResourceName() : "";
            tn.bounds = new Rect();
            node.getBoundsInScreen(tn.bounds);
            out.add(tn);
        }
        int count = node.getChildCount();
        for (int i = 0; i < count; i++) {
            AccessibilityNodeInfo child = node.getChild(i);
            if (child != null) {
                try {
                    collectTextNodes(child, out, depth + 1, maxDepth);
                } finally {
                    child.recycle();
                }
            }
        }
    }

    private static String findUrl(AccessibilityNodeInfo root, List<TextNode> nodes) {
        for (TextNode tn : nodes) {
            String vid = tn.viewId.toLowerCase(Locale.US);
            for (String known : BROWSER_URL_IDS) {
                if (vid.endsWith(":id/" + known) || vid.equals(known)) {
                    if (URL_RE.matcher(tn.text).matches() || tn.text.contains(".")) {
                        return tn.text;
                    }
                }
            }
        }
        for (TextNode tn : nodes) {
            if (tn.bounds.top < 280 && URL_RE.matcher(tn.text).matches()) {
                return tn.text;
            }
        }
        return "";
    }

    private static String pickLikelyTitle(List<TextNode> nodes, String url) {
        for (TextNode tn : nodes) {
            if (tn.bounds.top < 320 && !tn.text.equals(url) && tn.text.length() >= 3 && tn.text.length() <= 140) {
                if (!tn.text.matches("^\\d+$")) return tn.text;
            }
        }
        return "";
    }

    private static boolean isPdfReaderPkg(String pkg) {
        String p = pkg.toLowerCase(Locale.US);
        return p.contains("kreader") || p.contains("pdf") || p.contains("ebook") || p.contains("readera");
    }

    private static String pickPdfTitle(List<TextNode> nodes) {
        for (TextNode tn : nodes) {
            String vid = tn.viewId.toLowerCase(Locale.US);
            if ((vid.contains("title") || vid.contains("name")) && tn.text.length() >= 2) {
                return tn.text;
            }
        }
        for (TextNode tn : nodes) {
            if (tn.bounds.top < 260 && tn.text.length() >= 3 && !PAGE_FRAC_RE.matcher(tn.text).find()) {
                return tn.text;
            }
        }
        return "";
    }

    private static int[] findPageFraction(List<TextNode> nodes) {
        for (TextNode tn : nodes) {
            Matcher m = PAGE_FRAC_RE.matcher(tn.text);
            if (m.find()) {
                try {
                    int p = Integer.parseInt(m.group(1));
                    int tot = Integer.parseInt(m.group(2));
                    if (tot > 0 && p >= 1 && p <= tot) {
                        return new int[]{p, tot};
                    }
                } catch (Exception ignored) {
                }
            }
        }
        return null;
    }

    private static String resolvePdfFilePath(String title) {
        File ext = Environment.getExternalStorageDirectory();
        if (ext == null) return "";
        String normTitle = title == null ? "" : title.toLowerCase(Locale.US).replaceAll("\\.(pdf|epub|azw3|djvu)$", "").trim();
        List<File> dirs = Arrays.asList(
                new File(ext, "Download"),
                new File(ext, "Books"),
                new File(ext, "Documents"),
                new File(ext, "note")
        );
        File bestRecent = null;
        long bestMtime = 0L;
        for (File d : dirs) {
            if (!d.isDirectory()) continue;
            File match = searchPdfRecursive(d, normTitle, 0);
            if (match != null) return match.getAbsolutePath();
            File rec = findNewestDoc(d, 0);
            if (rec != null && rec.lastModified() > bestMtime) {
                bestMtime = rec.lastModified();
                bestRecent = rec;
            }
        }
        return bestRecent != null ? bestRecent.getAbsolutePath() : "";
    }

    private static File searchPdfRecursive(File dir, String normTitle, int depth) {
        if (depth > 3 || normTitle.isEmpty()) return null;
        File[] files = dir.listFiles();
        if (files == null) return null;
        for (File f : files) {
            if (f.isDirectory()) {
                File sub = searchPdfRecursive(f, normTitle, depth + 1);
                if (sub != null) return sub;
            } else {
                String n = f.getName().toLowerCase(Locale.US);
                if ((n.endsWith(".pdf") || n.endsWith(".epub")) && n.contains(normTitle)) {
                    return f;
                }
            }
        }
        return null;
    }

    private static File findNewestDoc(File dir, int depth) {
        if (depth > 3) return null;
        File[] files = dir.listFiles();
        if (files == null) return null;
        File best = null;
        long bestTime = 0L;
        for (File f : files) {
            if (f.isDirectory()) {
                File sub = findNewestDoc(f, depth + 1);
                if (sub != null && sub.lastModified() > bestTime) {
                    bestTime = sub.lastModified();
                    best = sub;
                }
            } else {
                String n = f.getName().toLowerCase(Locale.US);
                if ((n.endsWith(".pdf") || n.endsWith(".epub")) && f.lastModified() > bestTime) {
                    bestTime = f.lastModified();
                    best = f;
                }
            }
        }
        return best;
    }

    private static String findLatestBooxKsyncDocId() {
        File ext = Environment.getExternalStorageDirectory();
        if (ext == null) return "";
        File docDir = new File(ext, ".ksync/document");
        File[] dirs = docDir.listFiles();
        if (dirs == null) return "";
        File best = null;
        long bestTime = 0L;
        for (File f : dirs) {
            if (f.isDirectory() && f.lastModified() > bestTime) {
                bestTime = f.lastModified();
                best = f;
            }
        }
        return best != null ? best.getName() : "";
    }

    private static String collectNearbyText(List<TextNode> nodes, Rect strokeBounds) {
        StringBuilder sb = new StringBuilder();
        Rect expanded = strokeBounds != null
                ? new Rect(strokeBounds.left - 180, strokeBounds.top - 220, strokeBounds.right + 180, strokeBounds.bottom + 220)
                : null;
        for (TextNode tn : nodes) {
            if (expanded == null || Rect.intersects(expanded, tn.bounds)) {
                if (sb.length() + tn.text.length() + 1 > 1200) break;
                if (sb.length() > 0) sb.append('\n');
                sb.append(tn.text);
            }
        }
        return sb.toString();
    }

    private static String resolveAppName(Context ctx, String pkg) {
        if (pkg.isEmpty()) return "";
        try {
            PackageManager pm = ctx.getPackageManager();
            ApplicationInfo ai = pm.getApplicationInfo(pkg, 0);
            CharSequence label = pm.getApplicationLabel(ai);
            return label != null ? label.toString() : pkg;
        } catch (Exception e) {
            return pkg;
        }
    }
}
