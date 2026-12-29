package com.pocketcloud.riddlesdiary;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;
import org.json.JSONObject;

public class MainActivity extends Activity {
    private TextView statusView;
    private EditText urlInput;
    private ConfigStore.Config config;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        config = ConfigStore.load(this);

        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(Color.rgb(234, 208, 148));

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(44, 72, 44, 160);

        TextView title = new TextView(this);
        title.setText("Riddle's Diary");
        title.setTextSize(28f);
        title.setTypeface(Typeface.SERIF, Typeface.ITALIC | Typeface.BOLD);
        title.setTextColor(Color.rgb(58, 34, 16));
        root.addView(title);

        statusView = new TextView(this);
        statusView.setTextSize(15f);
        statusView.setTextColor(Color.rgb(86, 56, 26));
        statusView.setPadding(0, 14, 0, 26);
        root.addView(statusView);

        root.addView(makeBtn("Open Riddle's Diary (Parchment)", true, v -> launchOverlayAction(OverlayService.ACTION_OPEN_DIARY)));

        root.addView(makeBtn("Open Transparent Screen Overlay", false, v -> launchOverlayAction(OverlayService.ACTION_OPEN_OVERLAY)));

        root.addView(makeBtn("Show Floating Quill (✦)", false, v -> {
            startServiceCompat(new Intent(this, OverlayService.class));
            updateStatus();
        }));

        root.addView(makeBtn("Close / Hide Overlay", false, v -> {
            startServiceCompat(new Intent(this, OverlayService.class).setAction(OverlayService.ACTION_HIDE_OVERLAY));
            Toast.makeText(this, "Overlay closed", Toast.LENGTH_SHORT).show();
            updateStatus();
        }));

        root.addView(makeBtn("Grant Overlay Permission", false, v -> {
            Intent i = new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:" + getPackageName()));
            startActivity(i);
        }));

        root.addView(makeBtn("Accessibility Settings", false, v -> {
            startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
        }));

        root.addView(makeBtn("Grant Microphone Permission", false, v -> {
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, 1001);
        }));

        TextView urlLabel = new TextView(this);
        urlLabel.setText("Backend URL:");
        urlLabel.setTextSize(14f);
        urlLabel.setTextColor(Color.rgb(58, 34, 16));
        urlLabel.setPadding(0, 28, 0, 8);
        root.addView(urlLabel);

        urlInput = new EditText(this);
        urlInput.setText(config.serverUrls.isEmpty() ? "" : config.serverUrls.get(0));
        urlInput.setTextColor(Color.rgb(34, 22, 12));
        root.addView(urlInput);

        root.addView(makeBtn("Save URL & Test Connection", false, v -> {
            String u = urlInput.getText().toString().trim().replaceAll("/+$", "");
            if (!u.isEmpty()) {
                config.serverUrls.clear();
                config.serverUrls.add(u);
                config.serverUrls.add("http://pocket-cloud.local:8080/riddles-diary");
                ConfigStore.save(this, config);
            }
            testBackend();
        }));

        scroll.addView(root);
        setContentView(scroll);
        startServiceCompat(new Intent(this, OverlayService.class));
        updateStatus();
        testBackend();
    }

    @Override
    protected void onResume() {
        super.onResume();
        updateStatus();
    }

    private void launchOverlayAction(String action) {
        try {
            if (!Settings.canDrawOverlays(this)) {
                Toast.makeText(this, "Grant Display over other apps first", Toast.LENGTH_LONG).show();
                startActivity(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:" + getPackageName())));
                return;
            }
            startServiceCompat(new Intent(this, OverlayService.class).setAction(action));
            moveTaskToBack(true);
        } catch (Throwable t) {
            statusView.setText("Launch error: " + t.getMessage());
        }
    }

    private Button makeBtn(String label, boolean primary, android.view.View.OnClickListener click) {
        Button b = new Button(this);
        b.setText(label);
        b.setAllCaps(false);
        b.setTextSize(16f);
        b.setTypeface(Typeface.SERIF, primary ? Typeface.BOLD : Typeface.NORMAL);
        b.setPadding(24, 20, 24, 20);
        GradientDrawable gd = new GradientDrawable();
        gd.setCornerRadius(12f);
        gd.setStroke(2, Color.rgb(92, 60, 28));
        gd.setColor(primary ? Color.rgb(68, 42, 20) : Color.rgb(245, 230, 194));
        b.setBackground(gd);
        b.setTextColor(primary ? Color.rgb(252, 242, 216) : Color.rgb(46, 28, 14));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
        );
        lp.setMargins(0, 0, 0, 14);
        b.setLayoutParams(lp);
        b.setOnClickListener(click);
        return b;
    }

    private void startServiceCompat(Intent i) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(i);
            } else {
                startService(i);
            }
        } catch (Throwable t) {
            if (statusView != null) statusView.setText("Service error: " + t.getMessage());
        }
    }

    private String getAppVersionName() {
        try {
            return getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
        } catch (Throwable ignored) {
            return "1.7.0";
        }
    }

    private void updateStatus() {
        boolean overlayOk = Settings.canDrawOverlays(this);
        boolean accOk = DiaryAccessibilityService.isConnected();
        boolean micOk = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
        boolean remoteOk = config != null && config.remoteToken != null && !config.remoteToken.isEmpty();
        boolean svcOk = OverlayService.isRunning();
        BooxEpdHelper epd = new BooxEpdHelper();
        epd.init(this);
        statusView.setText(
                "App Version: v" + getAppVersionName() + "\n" +
                "Overlay Permission: " + (overlayOk ? "OK" : "MISSING") + "\n" +
                "Accessibility Capture: " + (accOk ? "ACTIVE" : "OFF") + "\n" +
                "Microphone Permission: " + (micOk ? "OK" : "MISSING") + "\n" +
                "Remote Auth: " + (remoteOk ? "OK" : "LAN-only") + "\n" +
                "Overlay Service: " + (svcOk ? "RUNNING" : "STARTING") + "\n" +
                "Pen Pipeline: " + epd.getDiagnosticsSummary()
        );
    }

    private void testBackend() {
        new Thread(() -> {
            try {
                JSONObject h = ApiClient.getHealth(config);
                String msg = "Backend OK v" + h.optString("version", "?") + " · model=" + h.optString("fastModel") + " · pages=" + h.optInt("pageCount", 1);
                runOnUiThread(() -> statusView.setText(statusView.getText() + "\n" + msg));
            } catch (Exception e) {
                runOnUiThread(() -> statusView.setText(statusView.getText() + "\nBackend Error: " + e.getMessage()));
            }
        }).start();
    }
}
