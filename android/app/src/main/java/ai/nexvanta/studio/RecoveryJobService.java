package ai.nexvanta.studio;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

import org.json.JSONObject;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Deferred recovery work using the platform JobScheduler (the API WorkManager wraps).
 *
 * On reboot or periodically, it reads the durable TaskStore. If a run was left non-terminal, it
 * posts a notification prompting the user to reopen the studio. It deliberately does not resume
 * automatically: re-running an interrupted task could repeat a non-idempotent external action;
 * the server's resume path is explicit and the notification offers "Resume" in-app instead.
 */
public class RecoveryJobService extends JobService {
    public static final int JOB_ID = 42;
    private static final String CHANNEL = "recovery";
    private final ExecutorService worker = Executors.newSingleThreadExecutor();

    public static void schedule(Context context) {
        JobScheduler scheduler = (JobScheduler) context.getSystemService(Context.JOB_SCHEDULER_SERVICE);
        if (scheduler == null) return;
        JobInfo job = new JobInfo.Builder(JOB_ID, new ComponentName(context, RecoveryJobService.class))
                .setPersisted(true)
                .setPeriodic(15 * 60 * 1000L)
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .build();
        scheduler.schedule(job);
    }

    @Override
    public boolean onStartJob(JobParameters params) {
        worker.execute(() -> {
            try {
                TaskStore store = new TaskStore(this);
                JSONObject active = store.firstActive();
                store.close();
                if (active != null) notifyPending(active);
            } finally {
                jobFinished(params, false);
            }
        });
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        return true;
    }

    private void notifyPending(JSONObject task) {
        NotificationManager manager = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (manager == null || !manager.areNotificationsEnabled()) return;
        if (Build.VERSION.SDK_INT >= 26 && manager.getNotificationChannel(CHANNEL) == null) {
            manager.createNotificationChannel(new NotificationChannel(CHANNEL, "Run recovery", NotificationManager.IMPORTANCE_DEFAULT));
        }
        Intent open = new Intent(this, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent pending = PendingIntent.getActivity(this, 10, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL) : new Notification.Builder(this);
        String command = task.optString("command", "Agent run");
        builder.setSmallIcon(android.R.drawable.stat_notify_sync)
                .setContentTitle("Nexvanta run needs attention")
                .setContentText(command.length() > 80 ? command.substring(0, 80) : command)
                .setAutoCancel(true)
                .setContentIntent(pending)
                .setStyle(new Notification.BigTextStyle().bigText(
                        "Last known state: " + task.optString("status") + "\nOpen the studio to resume from the last checkpoint."));
        manager.notify(43, builder.build());
    }
}
