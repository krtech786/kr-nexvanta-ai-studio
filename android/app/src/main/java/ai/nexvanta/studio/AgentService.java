package ai.nexvanta.studio;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Foreground service that owns background monitoring of a running agent session.
 *
 * It is deliberately independent of the Activity and WebView: all state comes from the studio API
 * and is mirrored into TaskStore (SQLite), and the notification is rebuilt from that state. The
 * agent itself runs in the studio's Node process; this service provides the Android-side
 * foreground anchor, progress, durable recovery state and user controls (pause/resume/cancel/open).
 *
 * Android limits: a foreground service survives backgrounding, screen lock and opening another app,
 * but not a Force Stop, and the OS may kill it under memory pressure. It restarts with
 * START_STICKY and the JobScheduler recovery job restores the last known state after a reboot.
 */
public class AgentService extends Service {
    public static final String ACTION_START = "ai.nexvanta.studio.action.START";
    public static final String ACTION_STOP = "ai.nexvanta.studio.action.STOP";
    public static final String ACTION_PAUSE = "ai.nexvanta.studio.action.PAUSE";
    public static final String ACTION_RESUME = "ai.nexvanta.studio.action.RESUME";
    public static final String ACTION_CANCEL = "ai.nexvanta.studio.action.CANCEL";
    public static final String ACTION_OPEN = "ai.nexvanta.studio.action.OPEN";
    public static final String ACTION_ENGINE_STOP = "ai.nexvanta.studio.action.ENGINE_STOP";
    public static final String EXTRA_WORKSPACE = "workspace_id";
    public static final String EXTRA_SESSION = "session_id";

    private static final String CHANNEL = "agent-execution";
    private static final int NOTIFICATION_ID = 41;
    private static final long TICK_MS = 5000;
    private static final String PREFS = "nexvanta";

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private TaskStore store;
    private NotificationManager notifications;
    private SharedPreferences prefs;
    private SecureStore secure;
    private String workspaceId;
    private String sessionId;
    private long watchStartedAt = System.currentTimeMillis();
    private boolean ticking = false;
    private int engineRestartFailures = 0;
    private long lastEngineRestartAttempt = 0;

    private final Runnable tick = new Runnable() {
        @Override
        public void run() {
            worker.execute(AgentService.this::refreshOnce);
            handler.postDelayed(this, TICK_MS);
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        store = new TaskStore(this);
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        secure = new SecureStore(prefs);
        notifications = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        createChannel();
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= 26 && notifications.getNotificationChannel(CHANNEL) == null) {
            NotificationChannel channel = new NotificationChannel(CHANNEL, "Agent execution", NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("Running studio agent tasks and their controls");
            channel.setShowBadge(true);
            notifications.createNotificationChannel(channel);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        // A sticky restart delivers a null Intent; fall back to the persisted session/workspace.
        String action = intent == null ? null : intent.getAction();
        if (intent != null && intent.hasExtra(EXTRA_SESSION)) {
            sessionId = intent.getStringExtra(EXTRA_SESSION);
            workspaceId = intent.getStringExtra(EXTRA_WORKSPACE);
            prefs.edit().putString("watch-session", sessionId).putString("watch-workspace", workspaceId).apply();
        } else if (sessionId == null) {
            sessionId = prefs.getString("watch-session", null);
            workspaceId = prefs.getString("watch-workspace", null);
        }

        if (ACTION_STOP.equals(action)) {
            stopWatching();
            return START_NOT_STICKY;
        }
        if (ACTION_ENGINE_STOP.equals(action)) {
            worker.execute(EngineManager::stop);
            stopWatching();
            return START_NOT_STICKY;
        }

        if (EngineManager.hasBundledEngine(this)) {
            worker.execute(() -> {
                try {
                    EngineManager.start(getApplicationContext());
                } catch (Exception error) {
                    android.util.Log.e("AgentService", "embedded engine failed to start", error);
                }
            });
        }

        if ((ACTION_PAUSE.equals(action) || ACTION_RESUME.equals(action) || ACTION_CANCEL.equals(action))
                && sessionId != null && workspaceId != null) {
            final String verb = ACTION_PAUSE.equals(action) ? "pause" : ACTION_RESUME.equals(action) ? "resume" : "cancel";
            worker.execute(() -> {
                try {
                    request("POST", "api/sessions/" + sessionId + "/" + verb);
                } catch (Exception ignored) { /* reflected in the next refresh */ }
                refreshOnce();
            });
        }

        Notification connecting = buildNotification(null, "Connecting…");
        final boolean foreground = startForegroundCompat(connecting);
        if (!foreground) {
            // Android refused foreground promotion. Keep the agent working without claiming a
            // foreground service, and surface the degraded state through a normal notification.
            android.util.Log.w("AgentService", "foreground start refused; running without foreground promotion");
            try {
                if (notifications != null) notifications.notify(NOTIFICATION_ID,
                        buildNotification(null, "Foreground start denied — running in background"));
            } catch (Throwable ignored) { /* notification must not crash the service */ }
        }

        if (sessionId == null || workspaceId == null) {
            // Sticky restart after process death: re-adopt whatever the studio still considers active.
            worker.execute(() -> {
                adoptActiveSession();
                handler.post(() -> {
                    if (sessionId == null) stopWatching();
                    else if (!ticking) { ticking = true; watchStartedAt = System.currentTimeMillis(); handler.post(tick); }
                });
            });
            // No foreground promotion means the system may stop us; do not request a sticky
            // restart that would immediately re-enter the denied foreground path.
            return foreground ? START_STICKY : START_NOT_STICKY;
        }

        if (!ticking) {
            ticking = true;
            watchStartedAt = System.currentTimeMillis();
            handler.post(tick);
        }
        return foreground ? START_STICKY : START_NOT_STICKY;
    }

    private void adoptActiveSession() {
        try {
            JSONArray active = requestArray("api/agent/active");
            if (active.length() == 0) return;
            JSONObject first = active.getJSONObject(0);
            String adoptedSession = first.optString("id", null);
            String adoptedWorkspace = first.optString("workspace_id", null);
            if (adoptedSession != null && adoptedWorkspace != null) {
                sessionId = adoptedSession;
                workspaceId = adoptedWorkspace;
                prefs.edit().putString("watch-session", sessionId).putString("watch-workspace", workspaceId).apply();
            }
        } catch (Exception ignored) { /* offline: keep the previous state */ }
    }

    /**
     * Promote the service to foreground. Returns false when Android refuses the promotion (a
     * sticky restart while the app is in background, for example); the caller must not claim a
     * foreground service in that case and must avoid a restart loop.
     */
    private boolean startForegroundCompat(Notification notification) {
        // Keep the API 31+ exception type in a separate method so older runtimes never resolve it.
        if (Build.VERSION.SDK_INT >= 31) return startForegroundCompat31(notification);
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
            return true;
        } catch (SecurityException denied) {
            android.util.Log.w("AgentService", "foreground start denied", denied);
            return false;
        }
    }

    private boolean startForegroundCompat31(Notification notification) {
        try {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            return true;
        } catch (android.app.ForegroundServiceStartNotAllowedException denied) {
            android.util.Log.w("AgentService", "foreground start denied by Android", denied);
            return false;
        } catch (SecurityException denied) {
            android.util.Log.w("AgentService", "foreground start denied", denied);
            return false;
        }
    }

    /**
     * Keep the bundled Node engine alive while the service runs. Android or a native crash can
     * kill the child process; without this, the UI keeps timing out until the app is relaunched.
     * Bounded exponential backoff prevents restart storms when startup itself keeps failing.
     */
    private void ensureEngineAlive() {
        try {
            if (!EngineManager.hasBundledEngine(this)) return;
            if (EngineManager.isRunning() || EngineManager.engineHealthy()) { engineRestartFailures = 0; return; }
            long backoff = Math.min(60_000L, 5_000L * (1L << Math.min(engineRestartFailures, 4)));
            long since = System.currentTimeMillis() - lastEngineRestartAttempt;
            if (since < backoff) return;
            lastEngineRestartAttempt = System.currentTimeMillis();
            EngineManager.start(getApplicationContext());
            engineRestartFailures = 0;
        } catch (Throwable error) {
            engineRestartFailures += 1;
            android.util.Log.w("AgentService", "Engine watchdog could not restart the engine (attempt " + engineRestartFailures + ")", error);
        }
    }

    private synchronized void refreshOnce() {
        ensureEngineAlive();
        if (workspaceId == null || sessionId == null) return;
        try {
            JSONObject session = request("GET", "api/sessions/" + sessionId);
            JSONObject workspace = request("GET", "api/workspaces/" + workspaceId);
            store.upsert(session, workspaceId);
            notifications.notify(NOTIFICATION_ID, buildNotification(session, workspace.optString("name", "workspace")));
            if (TaskStore.isTerminal(session.optString("status"))) {
                handler.post(() -> {
                    ticking = false;
                    handler.removeCallbacks(tick);
                    // Keep the final notification visible, but no longer as a foreground service.
                    stopForeground(false);
                    stopSelf();
                });
            }
        } catch (Exception error) {
            store.markError(sessionId, error.getMessage());
            notifications.notify(NOTIFICATION_ID, buildOfflineNotification(error.getMessage()));
        }
    }

    private Notification buildNotification(JSONObject session, String workspaceName) {
        String title = session == null ? "Nexvanta agent" : session.optString("title", "Agent run");
        String status = session == null ? "starting" : session.optString("status", "unknown");
        int total = 0;
        int done = 0;
        String activity = null;
        String lastResult = null;
        if (session != null) {
            JSONArray tasks = session.optJSONArray("tasks");
            if (tasks != null) {
                total = tasks.length();
                for (int i = 0; i < tasks.length(); i++) {
                    JSONObject task = tasks.optJSONObject(i);
                    if (task == null) continue;
                    String taskStatus = task.optString("status");
                    if ("completed".equals(taskStatus)) done++;
                    if ("running".equals(taskStatus) && activity == null) activity = task.optString("title");
                    if (task.optString("result").length() > 0) lastResult = task.optString("result");
                }
            }
        }
        String progress = session == null ? "Connecting to the studio…"
                : status.replace('_', ' ') + " · " + done + "/" + total + " tasks" + (activity != null ? " · " + activity : "");
        String elapsed = session == null ? "" : " · " + formatDuration(elapsedMillis(session));

        Notification.Builder builder = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL) : new Notification.Builder(this);
        builder.setSmallIcon(android.R.drawable.stat_notify_sync)
                .setContentTitle(title)
                .setContentText(progress)
                .setSubText("Nexvanta" + elapsed)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setOngoing(session != null && !TaskStore.isTerminal(status))
                .setContentIntent(openIntent())
                .setStyle(new Notification.BigTextStyle().bigText(workspaceName + "\n" + progress + elapsed
                        + (lastResult != null ? "\n" + lastResult : "")));

        if (session != null) {
            if ("running".equals(status) || "planning".equals(status)) builder.addAction(action(ACTION_PAUSE, "Pause", android.R.drawable.ic_media_pause, 1));
            if ("paused".equals(status) || "interrupted".equals(status) || "awaiting_approval".equals(status)) {
                builder.addAction(action(ACTION_RESUME, "Resume", android.R.drawable.ic_media_play, 2));
            }
            if (!TaskStore.isTerminal(status)) builder.addAction(action(ACTION_CANCEL, "Cancel", android.R.drawable.ic_menu_close_clear_cancel, 3));
        }
        builder.addAction(action(ACTION_OPEN, "Open", android.R.drawable.ic_menu_view, 4));
        return builder.build();
    }

    private Notification buildOfflineNotification(String message) {
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL) : new Notification.Builder(this);
        return builder.setSmallIcon(android.R.drawable.stat_notify_sync)
                .setContentTitle("Nexvanta: studio unreachable")
                .setContentText(message == null ? "Retrying…" : message)
                .setOnlyAlertOnce(true)
                .setContentIntent(openIntent())
                .addAction(action(ACTION_OPEN, "Open", android.R.drawable.ic_menu_view, 4))
                .build();
    }

    private Notification.Action action(String action, String label, int icon, int requestCode) {
        Intent intent = new Intent(this, AgentService.class)
                .setAction(action)
                .putExtra(EXTRA_WORKSPACE, workspaceId)
                .putExtra(EXTRA_SESSION, sessionId);
        PendingIntent pending = PendingIntent.getService(this, requestCode, intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Action.Builder(icon, label, pending).build();
    }

    private PendingIntent openIntent() {
        Intent intent = new Intent(this, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(this, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private long elapsedMillis(JSONObject session) {
        try {
            return Math.max(0, System.currentTimeMillis() - Instant.parse(session.optString("created_at")).toEpochMilli());
        } catch (Exception ignored) {
            return System.currentTimeMillis() - watchStartedAt;
        }
    }

    private static String formatDuration(long millis) {
        long seconds = millis / 1000;
        long hours = seconds / 3600;
        long minutes = (seconds % 3600) / 60;
        long rest = seconds % 60;
        return hours > 0 ? String.format("%d:%02d:%02d", hours, minutes, rest)
                : String.format("%02d:%02d", minutes, rest);
    }

    private String baseUrl() {
        String url = prefs.getString("server-url", "http://127.0.0.1:7777/");
        if (!url.endsWith("/")) url += "/";
        return url;
    }

    private JSONObject request(String method, String path) throws Exception {
        String body = rawRequest(method, path);
        return body.isEmpty() ? new JSONObject() : new JSONObject(body);
    }

    private JSONArray requestArray(String path) throws Exception {
        String body = rawRequest("GET", path);
        return body.isEmpty() ? new JSONArray() : new JSONArray(body);
    }

    private String rawRequest(String method, String path) throws Exception {
        HttpURLConnection connection = (HttpURLConnection) new URL(baseUrl() + path).openConnection();
        connection.setRequestMethod(method);
        connection.setConnectTimeout(5000);
        connection.setReadTimeout(8000);
        String token = secure.get("bearer-token");
        if (token != null && !token.isEmpty()) connection.setRequestProperty("Authorization", "Bearer " + token);
        if ("POST".equals(method)) {
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", "application/json");
            connection.getOutputStream().write("{}".getBytes(StandardCharsets.UTF_8));
        }
        int code = connection.getResponseCode();
        InputStream stream = code >= 400 ? connection.getErrorStream() : connection.getInputStream();
        StringBuilder body = new StringBuilder();
        if (stream != null) {
            try (BufferedReader reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) body.append(line);
            }
        }
        connection.disconnect();
        if (code >= 400) throw new IllegalStateException("HTTP " + code + ": " + body.substring(0, Math.min(body.length(), 200)));
        return body.toString();
    }

    private void stopWatching() {
        ticking = false;
        handler.removeCallbacks(tick);
        prefs.edit().remove("watch-session").remove("watch-workspace").apply();
        stopForeground(true);
        stopSelf();
    }

    @Override
    public void onDestroy() {
        ticking = false;
        handler.removeCallbacksAndMessages(null);
        worker.shutdownNow();
        if (store != null) store.close();
        // The embedded engine deliberately outlives the service: Android may recreate the
        // service (START_STICKY), and killing Node here would abort a running task.
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
