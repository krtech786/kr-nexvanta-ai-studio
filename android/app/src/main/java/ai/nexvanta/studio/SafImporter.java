package ai.nexvanta.studio;

import android.content.ContentResolver;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.util.Log;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;

/**
 * Imports a user-selected SAF folder tree into a studio workspace.
 *
 * SAF returns content:// URIs, not filesystem paths, and the studio's Node service runs as a
 * different Android app, so it can never open those URIs directly. The correct bridge is to read
 * the tree here (with the user's persisted grant) and upload each document through the local HTTP
 * API: text into workspace files, binary data as ingested inputs.
 */
public class SafImporter {
    public interface Listener {
        void onProgress(int imported, int skipped, String current);
        void onFinished(int imported, int skipped, String error);
    }

    private static final String TAG = "SafImporter";
    private static final int MAX_FILES = 300;
    private static final long MAX_FILE_BYTES = 20L * 1024 * 1024;
    private static final long MAX_TOTAL_BYTES = 50L * 1024 * 1024;

    private final Context context;
    private final String baseUrl;
    private final String token;
    private final String workspaceId;
    private final Listener listener;

    private int imported = 0;
    private int skipped = 0;
    private long totalBytes = 0;

    public SafImporter(Context context, String baseUrl, String token, String workspaceId, Listener listener) {
        this.context = context;
        this.baseUrl = baseUrl.endsWith("/") ? baseUrl : baseUrl + "/";
        this.token = token;
        this.workspaceId = workspaceId;
        this.listener = listener;
    }

    public void importTree(Uri treeUri) {
        new Thread(() -> {
            try {
                Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, DocumentsContract.getTreeDocumentId(treeUri));
                walk(treeUri, children, "");
                listener.onFinished(imported, skipped, null);
            } catch (Exception error) {
                listener.onFinished(imported, skipped, error.getMessage());
            }
        }, "saf-import").start();
    }

    private void walk(Uri treeUri, Uri childrenUri, String prefix) {
        ContentResolver resolver = context.getContentResolver();
        Cursor cursor = resolver.query(childrenUri, new String[]{
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE,
                DocumentsContract.Document.COLUMN_SIZE,
        }, null, null, null);
        if (cursor == null) return;
        try {
            while (cursor.moveToNext() && imported + skipped < MAX_FILES) {
                String id = cursor.getString(0);
                String name = cursor.getString(1);
                String mime = cursor.getString(2);
                long size = cursor.isNull(3) ? -1 : cursor.getLong(3);
                if (name == null || name.startsWith(".")) { skipped++; continue; }
                Uri document = DocumentsContract.buildDocumentUriUsingTree(treeUri, id);
                if (DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)) {
                    walk(treeUri, DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, id), prefix + sanitize(name) + "/");
                } else {
                    importFile(document, prefix + sanitize(name), mime, size);
                }
            }
        } finally {
            cursor.close();
        }
    }

    private static String sanitize(String name) {
        return name.replace('/', '_').replace('\\', '_').replace("..", "_");
    }

    private void importFile(Uri uri, String relPath, String mime, long size) {
        try {
            if (size > MAX_FILE_BYTES || totalBytes >= MAX_TOTAL_BYTES) { skipped++; listener.onProgress(imported, skipped, relPath); return; }
            byte[] bytes = readCapped(uri);
            if (bytes == null) { skipped++; listener.onProgress(imported, skipped, relPath); return; }
            totalBytes += bytes.length;
            boolean ok;
            if (isText(mime, relPath, bytes)) {
                ok = putWorkspaceFile(relPath, new String(bytes, StandardCharsets.UTF_8));
            } else {
                ok = putInput(relPath, mime == null ? "application/octet-stream" : mime, bytes);
            }
            if (ok) imported++; else skipped++;
            listener.onProgress(imported, skipped, relPath);
        } catch (Exception error) {
            skipped++;
            Log.w(TAG, "skipped " + relPath + ": " + error.getMessage());
            listener.onProgress(imported, skipped, relPath);
        }
    }

    private byte[] readCapped(Uri uri) throws Exception {
        InputStream stream = context.getContentResolver().openInputStream(uri);
        if (stream == null) return null;
        try {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[16 * 1024];
            long total = 0;
            int read;
            while ((read = stream.read(buffer)) != -1) {
                total += read;
                if (total > MAX_FILE_BYTES) return null;
                out.write(buffer, 0, read);
            }
            return out.toByteArray();
        } finally {
            stream.close();
        }
    }

    private static boolean isText(String mime, String name, byte[] bytes) {
        for (byte value : bytes) if (value == 0) return false;
        if (mime != null && (mime.startsWith("text/") || mime.contains("json") || mime.contains("xml") || mime.contains("javascript"))) return true;
        return name.matches(".*\\.(md|txt|js|mjs|cjs|ts|tsx|jsx|json|html|htm|css|py|rs|go|java|kt|sh|yml|yaml|toml|xml|csv|svg|sql|ini|env)$");
    }

    private boolean putWorkspaceFile(String relPath, String content) {
        try {
            HttpURLConnection connection = (HttpURLConnection) new URL(baseUrl + "api/workspaces/" + workspaceId + "/file").openConnection();
            connection.setRequestMethod("PUT");
            connection.setConnectTimeout(8000);
            connection.setReadTimeout(30000);
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", "application/json");
            auth(connection);
            JSONObject body = new JSONObject().put("path", relPath).put("content", content);
            try (OutputStream out = connection.getOutputStream()) {
                out.write(body.toString().getBytes(StandardCharsets.UTF_8));
            }
            return connection.getResponseCode() / 100 == 2;
        } catch (Exception error) {
            Log.w(TAG, "workspace upload failed: " + error.getMessage());
            return false;
        }
    }

    private boolean putInput(String relPath, String mime, byte[] bytes) {
        try {
            String name = relPath.substring(relPath.lastIndexOf('/') + 1);
            String query = "?filename=" + URLEncoder.encode(name, "UTF-8") + "&mime=" + URLEncoder.encode(mime, "UTF-8");
            HttpURLConnection connection = (HttpURLConnection) new URL(baseUrl + "api/workspaces/" + workspaceId + "/inputs/file" + query).openConnection();
            connection.setRequestMethod("PUT");
            connection.setConnectTimeout(8000);
            connection.setReadTimeout(60000);
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", mime);
            auth(connection);
            try (OutputStream out = connection.getOutputStream()) {
                out.write(bytes);
            }
            return connection.getResponseCode() / 100 == 2;
        } catch (Exception error) {
            Log.w(TAG, "input upload failed: " + error.getMessage());
            return false;
        }
    }

    private void auth(HttpURLConnection connection) {
        if (token != null && !token.isEmpty()) connection.setRequestProperty("Authorization", "Bearer " + token);
    }
}
