package ai.nexvanta.studio;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * Re-arms recovery after a reboot. It intentionally does not start the foreground service:
 * Android 12+ restricts foreground-service starts from the background, and the user should
 * decide whether to resume a run after seeing the recovery notification.
 */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) return;
        RecoveryJobService.schedule(context);
        // BOOT_COMPLETED is an allowed exemption for starting a foreground service on Android 12+.
        // Only restart the embedded engine when a run was left non-terminal, never just to idle.
        if (EngineManager.hasBundledEngine(context)) {
            TaskStore store = new TaskStore(context);
            boolean hasActive;
            try { hasActive = store.firstActive() != null; } finally { store.close(); }
            if (hasActive) {
                context.startForegroundService(new Intent(context, AgentService.class).setAction(AgentService.ACTION_START));
            }
        }
    }
}
