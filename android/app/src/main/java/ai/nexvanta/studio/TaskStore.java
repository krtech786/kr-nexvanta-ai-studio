package ai.nexvanta.studio;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Durable mirror of agent sessions for background execution and recovery.
 *
 * The server's SQLite journal is the source of truth for execution; this store keeps the last
 * known state on the Android side so a notification, a JobScheduler recovery pass or a fresh app
 * launch can reconstruct what was running even if the WebView and its JavaScript state are gone.
 * Every field the background feature needs is persisted here, not in memory.
 */
public class TaskStore extends SQLiteOpenHelper {
    private static final String DB = "nexvanta-tasks.db";
    private static final int VERSION = 1;

    public TaskStore(Context context) {
        super(context, DB, null, VERSION);
    }

    @Override
    public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE tasks ("
                + "session_id TEXT PRIMARY KEY,"
                + "workspace_id TEXT NOT NULL,"
                + "command TEXT,"
                + "phase TEXT,"
                + "status TEXT,"
                + "steps_completed INTEGER DEFAULT 0,"
                + "steps_total INTEGER DEFAULT 0,"
                + "pending_steps TEXT,"
                + "checkpoint TEXT,"
                + "output TEXT,"
                + "logs TEXT,"
                + "error TEXT,"
                + "started_at TEXT,"
                + "last_activity TEXT,"
                + "completed_at TEXT,"
                + "approval_state TEXT,"
                + "final_result TEXT)");
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        db.execSQL("DROP TABLE IF EXISTS tasks");
        onCreate(db);
    }

    public void upsert(JSONObject session, String workspaceId) {
        JSONObject approvalState = new JSONObject();
        try {
            JSONArray tasks = session.optJSONArray("tasks");
            JSONArray pending = new JSONArray();
            int completed = 0;
            int total = tasks == null ? 0 : tasks.length();
            String currentPhase = null;
            String lastResult = null;
            if (tasks != null) {
                for (int i = 0; i < tasks.length(); i++) {
                    JSONObject task = tasks.getJSONObject(i);
                    String status = task.optString("status");
                    if ("completed".equals(status)) completed++;
                    if ("running".equals(status) && currentPhase == null) currentPhase = task.optString("phase", "development");
                    if (!"completed".equals(status) && !"skipped".equals(status)) pending.put(task.optString("title"));
                    if (task.optString("result", "").length() > 0) lastResult = task.optString("result");
                }
            }
            JSONArray approvals = session.optJSONArray("approvals");
            int pendingApprovals = 0;
            if (approvals != null) {
                for (int i = 0; i < approvals.length(); i++) {
                    if ("pending".equals(approvals.getJSONObject(i).optString("status"))) pendingApprovals++;
                }
            }
            approvalState.put("pending", pendingApprovals);

            ContentValues values = new ContentValues();
            values.put("session_id", session.optString("id"));
            values.put("workspace_id", workspaceId);
            values.put("command", session.optString("goal"));
            values.put("phase", currentPhase == null ? session.optString("status") : currentPhase);
            values.put("status", session.optString("status"));
            values.put("steps_completed", completed);
            values.put("steps_total", total);
            values.put("pending_steps", pending.toString());
            values.put("checkpoint", checkpointLabel(session));
            values.put("output", lastResult == null ? "" : lastResult.substring(0, Math.min(lastResult.length(), 4000)));
            values.put("logs", recentLogs(session));
            values.put("error", session.optString("error", ""));
            values.put("started_at", session.optString("created_at"));
            values.put("last_activity", session.optString("updated_at"));
            String status = session.optString("status");
            boolean terminal = isTerminal(status);
            values.put("completed_at", terminal ? session.optString("updated_at") : null);
            values.put("approval_state", approvalState.toString());
            String report = session.optString("report", "");
            values.put("final_result", report.substring(0, Math.min(report.length(), 8000)));
            getWritableDatabase().insertWithOnConflict("tasks", null, values, SQLiteDatabase.CONFLICT_REPLACE);
        } catch (Exception ignored) {
            // A malformed server payload must not crash the background service.
        }
    }

    public void markError(String sessionId, String message) {
        ContentValues values = new ContentValues();
        String safeMessage = message == null ? "" : message;
        values.put("error", safeMessage.substring(0, Math.min(2000, safeMessage.length())));
        values.put("last_activity", new java.util.Date().toInstant().toString());
        getWritableDatabase().update("tasks", values, "session_id = ?", new String[]{sessionId});
    }

    public JSONObject get(String sessionId) {
        Cursor cursor = getReadableDatabase().query("tasks", null, "session_id = ?", new String[]{sessionId}, null, null, null);
        try {
            return cursor.moveToFirst() ? row(cursor) : null;
        } finally {
            cursor.close();
        }
    }

    public JSONObject firstActive() {
        Cursor cursor = getReadableDatabase().query("tasks", null,
                "status NOT IN ('completed','failed','cancelled')", null, null, null, "last_activity DESC", "1");
        try {
            return cursor.moveToFirst() ? row(cursor) : null;
        } finally {
            cursor.close();
        }
    }

    private static String checkpointLabel(JSONObject session) {
        JSONObject checkpoint = session.optJSONObject("checkpoint");
        if (checkpoint == null) return "";
        return checkpoint.optString("label", "") + " (" + checkpoint.optString("created_at", "") + ")";
    }

    private static String recentLogs(JSONObject session) {
        JSONArray messages = session.optJSONArray("messages");
        if (messages == null) return "";
        StringBuilder builder = new StringBuilder();
        int start = Math.max(0, messages.length() - 12);
        for (int i = start; i < messages.length(); i++) {
            JSONObject message = messages.optJSONObject(i);
            if (message == null) continue;
            String content = message.optString("content", "");
            builder.append(message.optString("role", "?")).append(": ")
                    .append(content.length() > 500 ? content.substring(0, 500) : content).append('\n');
        }
        String logs = builder.toString();
        return logs.length() > 12000 ? logs.substring(logs.length() - 12000) : logs;
    }

    private JSONObject row(Cursor cursor) {
        JSONObject object = new JSONObject();
        try {
            for (int i = 0; i < cursor.getColumnCount(); i++) {
                String name = cursor.getColumnName(i);
                switch (cursor.getType(i)) {
                    case Cursor.FIELD_TYPE_INTEGER: object.put(name, cursor.getLong(i)); break;
                    case Cursor.FIELD_TYPE_NULL: object.put(name, JSONObject.NULL); break;
                    default: object.put(name, cursor.getString(i));
                }
            }
        } catch (Exception ignored) { /* return what was read */ }
        return object;
    }

    public static boolean isTerminal(String status) {
        return "completed".equals(status) || "failed".equals(status) || "cancelled".equals(status);
    }
}
