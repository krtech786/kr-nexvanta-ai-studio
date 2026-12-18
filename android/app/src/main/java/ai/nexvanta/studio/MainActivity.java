package ai.nexvanta.studio;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.Manifest;
import android.content.ClipData;
import android.content.ContentValues;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Thin native shell for the KR Nexvanta AI Studio workbench.
 *
 * The studio itself is a local Node service; this app renders its web UI and keeps the optional
 * bearer token (needed only when the service is exposed beyond loopback) in Android Keystore.
 * It does not embed a Node runtime: start the studio in Termux (or another local service) first.
 */
public class MainActivity extends Activity {
    private static final String PREFS = "nexvanta";
    private static final String DEFAULT_URL = "http://127.0.0.1:7777/";
    private static final String TOKEN = "bearer-token";
    private static final int REQUEST_TREE = 1001;
    private static final int REQUEST_FILE_CHOOSER = 2001;
    private static final int REQUEST_RECORD_AUDIO = 2002;
    private static final String STATE_WEB = "kk.web.state";

    private SharedPreferences prefs;
    private SecureStore secure;
    private FrameLayout root;
    private WebView web;
    private NotificationManager notifications;
    private String activeWorkspaceId = "";
    private ValueCallback<Uri[]> filePathCallback;
    private Uri pendingCameraUri;
    private PermissionRequest pendingPermissionRequest;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        try {
            prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
            secure = new SecureStore(prefs);
            notifications = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            activeWorkspaceId = prefs == null ? "" : prefs.getString("active-workspace", "");

            root = new FrameLayout(this);
            setContentView(root);
            enterImmersiveMode();

            try {
                web = new WebView(this);
                configure(web);
                root.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            } catch (Throwable webError) {
                showFatalStartupError("WebView could not be initialized on this device.", webError);
                return;
            }

            TextView settings = new TextView(this);
            settings.setText("\u2699");
            settings.setTextSize(20);
            settings.setTextColor(Color.parseColor("#e9f1fb"));
            settings.setGravity(Gravity.CENTER);
            GradientDrawable background = new GradientDrawable();
            background.setColor(Color.parseColor("#cc131d2a"));
            background.setCornerRadius(dp(22));
            background.setStroke(dp(1), Color.parseColor("#33465e"));
            settings.setBackground(background);
            FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(dp(44), dp(44), Gravity.BOTTOM | Gravity.END);
            lp.setMargins(0, 0, dp(16), dp(20));
            settings.setOnClickListener(v -> {
                try { showSettings(); } catch (Throwable e) { Toast.makeText(this, "Settings unavailable: " + e.getMessage(), Toast.LENGTH_LONG).show(); }
            });
            root.addView(settings, lp);

            if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                try { requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 7); } catch (Throwable ignored) {}
            }
            try { RecoveryJobService.schedule(this); } catch (Throwable ignored) { Log.w("MainActivity", "Recovery schedule failed", ignored); }

            if (EngineManager.hasBundledEngine(this)) {
                // Start engine directly as a fallback so standalone mode still boots even if
                // Android blocks foreground-service promotion (common on OEM/Android 14+ cases).
                new Thread(() -> {
                    try { EngineManager.start(getApplicationContext()); }
                    catch (Throwable e) { Log.w("MainActivity", "Direct engine start failed (service may still start it)", e); }
                }, "engine-start-fallback").start();
                try {
                    Intent serviceIntent = new Intent(this, AgentService.class).setAction(AgentService.ACTION_START);
                    if (Build.VERSION.SDK_INT >= 26) startForegroundService(serviceIntent); else startService(serviceIntent);
                } catch (Throwable serviceError) {
                    // Do not crash startup if Android blocks foreground service promotion.
                    Log.w("MainActivity", "AgentService start failed; continuing without background service", serviceError);
                }
            }

            boolean restored = false;
            if (state != null && state.containsKey(STATE_WEB)) {
                try {
                    Bundle webState = state.getBundle(STATE_WEB);
                    if (webState != null) {
                        web.restoreState(webState);
                        restored = true;
                    }
                } catch (Throwable restoreError) {
                    Log.w("MainActivity", "WebView state restore failed, loading fresh", restoreError);
                }
            }
            if (!restored) load();
        } catch (Throwable fatal) {
            Log.e("MainActivity", "Fatal startup error", fatal);
            showFatalStartupError("KK Build could not start.", fatal);
        }
    }

    private void showFatalStartupError(String title, Throwable error) {
        try {
            LinearLayout layout = new LinearLayout(this);
            layout.setOrientation(LinearLayout.VERTICAL);
            int pad = dp(24);
            layout.setPadding(pad, pad, pad, pad);
            layout.setBackgroundColor(Color.parseColor("#0a0d12"));
            TextView heading = new TextView(this);
            heading.setText(title);
            heading.setTextColor(Color.parseColor("#e9f1fb"));
            heading.setTextSize(20);
            layout.addView(heading);
            TextView body = new TextView(this);
            body.setTextColor(Color.parseColor("#8ea3bb"));
            body.setTextSize(14);
            String message = String.valueOf(error == null ? "Unknown error" : error.getClass().getSimpleName() + ": " + error.getMessage());
            body.setText(message + "\n\nOpen Settings from the gear icon after restart, or check the local engine/logs.");
            layout.addView(body);
            if (root == null) { root = new FrameLayout(this); setContentView(root); }
            root.removeAllViews();
            root.addView(layout, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        } catch (Throwable ignored) {
            // Last resort: avoid native crash loop.
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (web == null) return;
        Bundle webState = new Bundle();
        web.saveState(webState);
        outState.putBundle(STATE_WEB, webState);
    }

    @Override
    public void onTrimMemory(int level) {
        super.onTrimMemory(level);
        // Memory pressure while hidden: release what we can without reloading the session.
        if (level >= android.content.ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN && web != null) web.freeMemory();
    }

    private void configure(WebView view) {
        WebSettings settings = view.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setMediaPlaybackRequiresUserGesture(true);
        settings.setSupportZoom(false);
        view.addJavascriptInterface(new Bridge(), "NexvantaApp");
        view.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> filePathCallback, WebChromeClient.FileChooserParams params) {
                return MainActivity.this.handleShowFileChooser(filePathCallback, params);
            }

            @Override
            public void onPermissionRequest(PermissionRequest request) {
                MainActivity.this.handlePermissionRequest(request);
            }

            @Override
            public void onPermissionRequestCanceled(PermissionRequest request) {
                if (pendingPermissionRequest == request) pendingPermissionRequest = null;
            }
        });
        view.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView v, String url) {
                injectAuth();
            }

            @Override
            public void onReceivedError(WebView v, WebResourceRequest request, WebResourceError error) {
                if (!request.isForMainFrame()) return;
                String message = error.getDescription() == null ? "Network error" : error.getDescription().toString();
                v.loadDataWithBaseURL(null, fallbackHtml(message), "text/html", "utf-8", null);
            }

            @Override
            public boolean onRenderProcessGone(WebView v, RenderProcessGoneDetail detail) {
                cancelPendingFileChooser();
                denyPendingPermissionRequest();
                root.removeView(v);
                v.destroy();
                web = new WebView(MainActivity.this);
                configure(web);
                root.addView(web, 0, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                load();
                return true;
            }
        });
    }

    private boolean handleShowFileChooser(ValueCallback<Uri[]> callback, WebChromeClient.FileChooserParams params) {
        if (callback == null) return false;
        cancelPendingFileChooser();
        filePathCallback = callback;
        boolean multiple = params != null && params.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE;
        if (params != null && params.isCaptureEnabled() && tryLaunchCameraCapture()) return true;
        return launchFilePicker(params == null ? null : params.getAcceptTypes(), multiple);
    }

    private boolean tryLaunchCameraCapture() {
        if (Build.VERSION.SDK_INT < 29) return false;
        Uri uri = null;
        try {
            ContentValues values = new ContentValues();
            values.put(MediaStore.Images.Media.DISPLAY_NAME, "kkbuild-capture-" + System.currentTimeMillis() + ".jpg");
            values.put(MediaStore.Images.Media.MIME_TYPE, "image/jpeg");
            values.put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES);
            values.put(MediaStore.Images.Media.IS_PENDING, 1);
            uri = getContentResolver().insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
            if (uri == null) return false;
            Intent intent = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
            intent.putExtra(MediaStore.EXTRA_OUTPUT, uri);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            intent.setClipData(ClipData.newUri(getContentResolver(), "KK Build camera image", uri));
            ResolveInfo resolveInfo = getPackageManager().resolveActivity(intent, 0);
            if (resolveInfo == null || resolveInfo.activityInfo == null) {
                deletePendingCamera(uri);
                return false;
            }
            try {
                grantUriPermission(resolveInfo.activityInfo.packageName, uri,
                        Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            } catch (Exception ignored) { /* EXTRA_OUTPUT plus ClipData still carries the grant */ }
            pendingCameraUri = uri;
            startActivityForResult(intent, REQUEST_FILE_CHOOSER);
            return true;
        } catch (Exception error) {
            if (pendingCameraUri == uri) pendingCameraUri = null;
            if (uri != null) deletePendingCamera(uri);
            return false;
        }
    }

    private boolean launchFilePicker(String[] acceptTypes, boolean multiple) {
        try {
            List<String> types = new ArrayList<>();
            if (acceptTypes != null) {
                for (String acceptType : acceptTypes) {
                    if (acceptType != null && !acceptType.trim().isEmpty()) types.add(acceptType.trim());
                }
            }
            Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            if (types.size() == 1) {
                intent.setType(types.get(0));
            } else {
                intent.setType("*/*");
                if (!types.isEmpty()) intent.putExtra(Intent.EXTRA_MIME_TYPES, types.toArray(new String[0]));
            }
            if (multiple) intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivityForResult(Intent.createChooser(intent, "Choose file"), REQUEST_FILE_CHOOSER);
            return true;
        } catch (Exception error) {
            cancelPendingFileChooser();
            return false;
        }
    }

    private void handleFileChooserResult(int resultCode, Intent data) {
        ValueCallback<Uri[]> callback = filePathCallback;
        filePathCallback = null;
        Uri cameraUri = pendingCameraUri;
        pendingCameraUri = null;
        Uri[] results = null;
        if (resultCode == RESULT_OK) {
            if (cameraUri != null) {
                if (completePendingCamera(cameraUri)) results = new Uri[]{cameraUri};
                else deletePendingCamera(cameraUri);
            } else if (data != null) {
                List<Uri> uris = new ArrayList<>();
                ClipData clip = data.getClipData();
                if (clip != null) {
                    for (int i = 0; i < clip.getItemCount(); i += 1) {
                        Uri itemUri = clip.getItemAt(i).getUri();
                        if (itemUri != null) uris.add(itemUri);
                    }
                } else if (data.getData() != null) {
                    uris.add(data.getData());
                }
                if (!uris.isEmpty()) results = uris.toArray(new Uri[0]);
            }
        } else if (cameraUri != null) {
            deletePendingCamera(cameraUri);
        }
        if (callback != null) {
            try { callback.onReceiveValue(results); } catch (Exception ignored) { /* WebView is gone */ }
        }
    }

    private boolean completePendingCamera(Uri uri) {
        try {
            ContentValues values = new ContentValues();
            values.put(MediaStore.Images.Media.IS_PENDING, 0);
            if (getContentResolver().update(uri, values, null, null) <= 0) return false;
            try (android.content.res.AssetFileDescriptor descriptor = getContentResolver().openAssetFileDescriptor(uri, "r")) {
                return descriptor != null && descriptor.getLength() > 0;
            }
        } catch (Exception error) {
            return false;
        }
    }

    private void deletePendingCamera(Uri uri) {
        if (uri == null) return;
        try { getContentResolver().delete(uri, null, null); } catch (Exception ignored) { /* already removed */ }
    }

    private void cancelPendingFileChooser() {
        Uri cameraUri = pendingCameraUri;
        pendingCameraUri = null;
        if (filePathCallback != null) {
            ValueCallback<Uri[]> callback = filePathCallback;
            filePathCallback = null;
            try { callback.onReceiveValue(null); } catch (Exception ignored) { /* WebView is gone */ }
        }
        if (cameraUri != null) deletePendingCamera(cameraUri);
    }

    private boolean isTrustedPermissionOrigin(Uri origin) {
        if (origin == null || origin.getScheme() == null || origin.getHost() == null) return false;
        try {
            URL server = new URL(serverUrl());
            String scheme = server.getProtocol().toLowerCase(Locale.ROOT);
            String host = server.getHost().toLowerCase(Locale.ROOT);
            int port = server.getPort();
            if (port < 0) port = server.getDefaultPort();
            String originScheme = origin.getScheme().toLowerCase(Locale.ROOT);
            String originHost = origin.getHost().toLowerCase(Locale.ROOT);
            int originPort = origin.getPort();
            if (originPort < 0) originPort = "https".equals(originScheme) ? 443 : 80;
            return scheme.equals(originScheme) && host.equals(originHost) && port == originPort;
        } catch (Exception error) {
            return false;
        }
    }

    private void handlePermissionRequest(PermissionRequest request) {
        if (request == null) return;
        if (!isTrustedPermissionOrigin(request.getOrigin())) {
            request.deny();
            return;
        }
        String[] resources = request.getResources();
        boolean audioOnly = resources != null && resources.length > 0;
        if (resources != null) {
            for (String resource : resources) {
                if (!PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource)) audioOnly = false;
            }
        }
        if (!audioOnly) {
            request.deny();
            return;
        }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
            return;
        }
        if (pendingPermissionRequest != null) {
            try { pendingPermissionRequest.deny(); } catch (Exception ignored) { /* already canceled */ }
        }
        pendingPermissionRequest = request;
        requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQUEST_RECORD_AUDIO);
    }

    private void denyPendingPermissionRequest() {
        if (pendingPermissionRequest == null) return;
        PermissionRequest pending = pendingPermissionRequest;
        pendingPermissionRequest = null;
        try { pending.deny(); } catch (Exception ignored) { /* already canceled */ }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQUEST_RECORD_AUDIO) return;
        PermissionRequest pending = pendingPermissionRequest;
        pendingPermissionRequest = null;
        if (pending == null) return;
        boolean granted = grantResults != null && grantResults.length > 0
                && grantResults[0] == PackageManager.PERMISSION_GRANTED
                && checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
                && isTrustedPermissionOrigin(pending.getOrigin());
        try {
            if (granted) pending.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
            else pending.deny();
        } catch (Exception ignored) { /* WebView request already canceled */ }
    }

    private String serverUrl() {
        String url = prefs.getString("server-url", DEFAULT_URL);
        if (!url.startsWith("http://") && !url.startsWith("https://")) url = "http://" + url;
        if (!url.endsWith("/")) url += "/";
        return url;
    }

    private void load() {
        if (EngineManager.hasBundledEngine(this)) {
            web.loadDataWithBaseURL(null, engineSplashHtml(), "text/html", "utf-8", null);
            new Thread(() -> {
                for (int attempt = 0; attempt < 80; attempt += 1) {
                    if (engineHealthy()) {
                        runOnUiThread(this::loadFromServer);
                        return;
                    }
                    try { Thread.sleep(500); } catch (InterruptedException interrupted) { return; }
                }
                runOnUiThread(() -> web.loadDataWithBaseURL(null,
                        fallbackHtml("The local engine did not become healthy in time. Open the gear menu to see the engine log."),
                        "text/html", "utf-8", null));
            }, "engine-wait").start();
            return;
        }
        loadFromServer();
    }

    private void loadFromServer() {
        Map<String, String> headers = new HashMap<>();
        String token = secure.get(TOKEN);
        if (token != null && !token.isEmpty()) headers.put("Authorization", "Bearer " + token);
        web.loadUrl(serverUrl(), headers);
    }

    private boolean engineHealthy() {
        try {
            HttpURLConnection connection = (HttpURLConnection) new URL(serverUrl() + "api/health").openConnection();
            connection.setConnectTimeout(2000);
            connection.setReadTimeout(3000);
            int code = connection.getResponseCode();
            connection.disconnect();
            return code == 200;
        } catch (Exception error) {
            return false;
        }
    }

    private String engineSplashHtml() {
        return "<!doctype html><meta name='viewport' content='width=device-width,initial-scale=1'>"
                + "<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#070a0f;color:#e9f1fb;font:16px/1.6 system-ui,sans-serif}"
                + ".m{text-align:center;padding:24px}.s{width:34px;height:34px;margin:0 auto 18px;border-radius:50%;"
                + "border:3px solid rgba(255,255,255,.16);border-top-color:#5cf2c6;animation:r 1s linear infinite}"
                + "@keyframes r{to{transform:rotate(360deg)}}p{color:#8ea3bb}</style>"
                + "<div class='m'><div class='s'></div><h1>Starting Nexvanta</h1>" +
                "<p>Local engine is booting on this device…</p></div>";
    }

    /**
     * Authenticated streams use the fetch-based client in src/sse.ts because EventSource cannot
     * set headers. Never append the token to a URL: query-string bearer tokens are rejected by
     * the server and would leak into logs/history.
     */
    private void injectAuth() {
        String token = secure.get(TOKEN);
        if (token == null || token.isEmpty()) return;
        String js = "(function(){var t=" + JSONObject.quote(token) + ";"
                + "if(window.__nexvantaAuth)return;window.__nexvantaAuth=true;"
                + "var f=window.fetch;window.fetch=function(i,o){o=o||{};var h=new Headers(o.headers||(i&&i.headers)||{});h.set('Authorization','Bearer '+t);o.headers=h;return f(i,o)};"
                + "})();";
        web.evaluateJavascript(js, null);
    }

    private String fallbackHtml(String message) {
        return "<!doctype html><meta name='viewport' content='width=device-width,initial-scale=1'>"
                + "<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#070a0f;color:#e9f1fb;font:16px/1.6 system-ui,sans-serif;padding:24px}"
                + ".card{max-width:420px;border:1px solid #223145;border-radius:16px;padding:24px;background:#0f1722}"
                + "h1{font-size:20px;margin:0 0 8px}p{color:#8ea3bb;margin:0 0 12px}code{background:#080d13;padding:2px 6px;border-radius:5px;color:#5cf2c6}"
                + "button{margin-top:14px;width:100%;padding:12px;border-radius:10px;border:0;background:#5cf2c6;color:#04251e;font-weight:700;font-size:15px}</style>"
                + "<div class='card'><h1>Studio not reachable</h1><p>" + htmlEscape(message) + "</p>"
                + "<p>Start the local service first, usually in Termux:</p>"
                + "<p><code>cd kr-nexvanta-ai-studio &amp;&amp; pnpm start</code></p>"
                + "<p>It listens on <code>127.0.0.1:7777</code> by default.</p>"
                + "<button onclick='NexvantaApp.retry()'>Retry</button></div>";
    }

    private static String htmlEscape(String value) {
        return String.valueOf(value == null ? "" : value)
                .replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;");
    }

    private void showSettings() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        int pad = dp(20);
        layout.setPadding(pad, pad, pad, pad);

        TextView urlLabel = new TextView(this);
        urlLabel.setText("Studio server URL");
        EditText url = new EditText(this);
        url.setText(serverUrl());
        url.setInputType(android.text.InputType.TYPE_TEXT_VARIATION_URI);
        layout.addView(urlLabel);
        layout.addView(url);

        TextView tokenLabel = new TextView(this);
        tokenLabel.setText("Bearer token (optional; only for non-loopback)");
        EditText token = new EditText(this);
        token.setHint(secure.has(TOKEN) ? "Stored in Keystore \u2014 leave empty to keep" : "Not set");
        token.setInputType(android.text.InputType.TYPE_CLASS_TEXT | android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD);
        layout.addView(tokenLabel);
        layout.addView(token);

        CheckBox clear = new CheckBox(this);
        clear.setText("Remove stored token");
        clear.setEnabled(secure.has(TOKEN));
        layout.addView(clear);

        TextView status = new TextView(this);
        status.setText("Keystore: " + secure.status());
        status.setTextSize(11);
        status.setTextColor(Color.parseColor("#8ea3bb"));
        layout.addView(status);

        TextView engineStatus = new TextView(this);
        engineStatus.setText("Local engine: " + (EngineManager.hasBundledEngine(this)
                ? (EngineManager.isRunning() ? "running" : "bundled, stopped")
                : "not bundled (external studio)"));
        engineStatus.setTextSize(11);
        engineStatus.setTextColor(Color.parseColor("#8ea3bb"));
        layout.addView(engineStatus);

        if (EngineManager.hasBundledEngine(this)) {
            Button restart = new Button(this);
            restart.setText("Restart local engine");
            restart.setOnClickListener(v -> {
                Toast.makeText(this, "Restarting engine…", Toast.LENGTH_SHORT).show();
                new Thread(() -> {
                    EngineManager.stop();
                    runOnUiThread(() -> {
                        try {
                            Intent serviceIntent = new Intent(MainActivity.this, AgentService.class).setAction(AgentService.ACTION_START);
                            if (Build.VERSION.SDK_INT >= 26) startForegroundService(serviceIntent); else startService(serviceIntent);
                        } catch (Throwable e) {
                            Log.w("MainActivity", "Engine service restart failed", e);
                            Toast.makeText(MainActivity.this, "Engine service could not start: " + e.getMessage(), Toast.LENGTH_LONG).show();
                        }
                    });
                }).start();
            });
            layout.addView(restart);
        }

        Button engineLog = new Button(this);
        engineLog.setText("View engine log");
        engineLog.setOnClickListener(v -> new AlertDialog.Builder(this)
                .setTitle("Engine log")
                .setMessage(EngineManager.tailLog(this, 80))
                .setPositiveButton("Close", null)
                .show());
        layout.addView(engineLog);

        TextView workspaceStatus = new TextView(this);
        workspaceStatus.setText("Active workspace: " + (activeWorkspaceId.isEmpty() ? "(none)" : activeWorkspaceId));
        workspaceStatus.setTextSize(11);
        workspaceStatus.setTextColor(Color.parseColor("#8ea3bb"));
        layout.addView(workspaceStatus);

        Button importFolder = new Button(this);
        importFolder.setText("Import folder via SAF…");
        importFolder.setEnabled(!activeWorkspaceId.isEmpty());
        importFolder.setOnClickListener(v -> pickFolder());
        layout.addView(importFolder);

        if (activeWorkspaceId.isEmpty()) {
            TextView hint = new TextView(this);
            hint.setText("Open a workspace in the studio first, then import a folder into it.");
            hint.setTextSize(10);
            hint.setTextColor(Color.parseColor("#657a92"));
            layout.addView(hint);
        }

        new AlertDialog.Builder(this)
                .setTitle("Studio connection")
                .setView(layout)
                .setPositiveButton("Save & load", (dialog, which) -> {
                    prefs.edit().putString("server-url", url.getText().toString().trim()).apply();
                    String value = token.getText().toString();
                    if (clear.isChecked()) secure.remove(TOKEN);
                    else if (!value.isEmpty() && !secure.put(TOKEN, value)) {
                        Toast.makeText(MainActivity.this, "Keystore could not store the token", Toast.LENGTH_LONG).show();
                    }
                    load();
                })
                .setNegativeButton("Cancel", null)
                .show();
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private void pickFolder() {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        startActivityForResult(intent, REQUEST_TREE);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQUEST_FILE_CHOOSER) {
            handleFileChooserResult(resultCode, data);
            return;
        }
        if (requestCode != REQUEST_TREE || resultCode != RESULT_OK || data == null || data.getData() == null) return;
        Uri tree = data.getData();
        try {
            getContentResolver().takePersistableUriPermission(tree, Intent.FLAG_GRANT_READ_URI_PERMISSION);
        } catch (Exception ignored) { /* the grant still works for this process */ }
        String workspace = activeWorkspaceId.isEmpty() ? prefs.getString("active-workspace", "") : activeWorkspaceId;
        if (workspace.isEmpty()) {
            Toast.makeText(this, "Open a workspace first", Toast.LENGTH_SHORT).show();
            return;
        }
        SafImporter importer = new SafImporter(getApplicationContext(), serverUrl(), secure.get(TOKEN), workspace,
                new SafImporter.Listener() {
                    @Override
                    public void onProgress(int imported, int skipped, String current) {
                        notifyImport("Importing folder…", imported + " imported · " + skipped + " skipped · " + current, false);
                    }

                    @Override
                    public void onFinished(int imported, int skipped, String error) {
                        notifyImport("Folder import finished",
                                imported + " file(s) imported, " + skipped + " skipped" + (error != null ? " · " + error : ""), true);
                        Toast.makeText(MainActivity.this,
                                "SAF import: " + imported + " imported, " + skipped + " skipped" + (error != null ? " (" + error + ")" : ""),
                                Toast.LENGTH_LONG).show();
                    }
                });
        importer.importTree(tree);
        Toast.makeText(this, "Importing folder into workspace…", Toast.LENGTH_SHORT).show();
    }

    private void notifyImport(String title, String text, boolean done) {
        if (notifications == null) return;
        if (Build.VERSION.SDK_INT >= 26 && notifications.getNotificationChannel("saf-import") == null) {
            notifications.createNotificationChannel(new NotificationChannel("saf-import", "Folder import", NotificationManager.IMPORTANCE_LOW));
        }
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, "saf-import") : new Notification.Builder(this);
        builder.setSmallIcon(android.R.drawable.stat_sys_upload)
                .setContentTitle(title)
                .setContentText(text)
                .setOnlyAlertOnce(true)
                .setOngoing(!done)
                .setAutoCancel(done);
        notifications.notify(44, builder.build());
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onPause() {
        if (web != null) web.onPause();
        super.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (web != null) web.onResume();
        enterImmersiveMode();
        ensureEngineAfterResume();
    }

    /**
     * Returning to the app must recover a dead bundled engine (killed in background, crash),
     * not keep showing a timed-out UI. Guarded, off the UI thread, and idempotent because
     * EngineManager.start() is synchronized and reattaches to a healthy engine.
     */
    private void ensureEngineAfterResume() {
        try {
            if (!EngineManager.hasBundledEngine(this)) return;
            if (EngineManager.isRunning() || EngineManager.engineHealthy()) return;
            new Thread(() -> {
                try { EngineManager.start(getApplicationContext()); }
                catch (Throwable error) { Log.w("MainActivity", "Engine resume recovery failed", error); }
            }, "engine-resume").start();
        } catch (Throwable ignored) {
            // Never crash on resume.
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) enterImmersiveMode();
    }

    /**
     * True immersive sticky full-screen: hide status + navigation bars during normal use.
     * Swiping from an edge transiently reveals them (system behaviour), then they hide again.
     * Back-gesture/navigation, keyboard, dialogs and pickers keep working because this only
     * hides system bars; it never consumes touches or changes window focus handling.
     * Guarded so an OEM/runtime refusal can never crash startup.
     */
    private void enterImmersiveMode() {
        try {
            if (Build.VERSION.SDK_INT >= 30) {
                enterImmersiveModeModern();
                return;
            }
            View decor = getWindow() != null ? getWindow().getDecorView() : null;
            if (decor == null) return;
            decor.setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                            | View.SYSTEM_UI_FLAG_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_LAYOUT_STABLE);
        } catch (Throwable immersiveError) {
            Log.w("MainActivity", "Immersive mode could not be applied; continuing with system bars visible", immersiveError);
        }
    }

    // API 30+ path kept separate so older runtimes never resolve WindowInsetsController.
    private void enterImmersiveModeModern() {
        try {
            getWindow().setDecorFitsSystemWindows(false);
            WindowInsetsController controller = getWindow().getInsetsController();
            if (controller == null) return;
            controller.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            controller.hide(WindowInsets.Type.systemBars());
        } catch (Throwable immersiveError) {
            Log.w("MainActivity", "Modern immersive mode could not be applied", immersiveError);
        }
    }

    @Override
    protected void onDestroy() {
        cancelPendingFileChooser();
        denyPendingPermissionRequest();
        if (web != null) web.destroy();
        super.onDestroy();
    }

    public class Bridge {
        @JavascriptInterface
        public String keystoreStatus() {
            return secure.status();
        }

        @JavascriptInterface
        public boolean hasToken() {
            return secure.has(TOKEN);
        }

        @JavascriptInterface
        public void retry() {
            runOnUiThread(MainActivity.this::load);
        }

        @JavascriptInterface
        public void watchSession(String workspaceId, String sessionId) {
            Intent service = new Intent(MainActivity.this, AgentService.class)
                    .setAction(AgentService.ACTION_START)
                    .putExtra(AgentService.EXTRA_WORKSPACE, workspaceId)
                    .putExtra(AgentService.EXTRA_SESSION, sessionId);
            startForegroundService(service);
            RecoveryJobService.schedule(MainActivity.this);
        }

        @JavascriptInterface
        public void stopWatching() {
            startService(new Intent(MainActivity.this, AgentService.class).setAction(AgentService.ACTION_STOP));
        }

        @JavascriptInterface
        public String watchedSession() {
            return prefs.getString("watch-session", "");
        }

        @JavascriptInterface
        public void setActiveWorkspace(String id) {
            activeWorkspaceId = id == null ? "" : id;
            prefs.edit().putString("active-workspace", activeWorkspaceId).apply();
        }
    }
}
