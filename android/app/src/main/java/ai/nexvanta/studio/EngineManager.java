package ai.nexvanta.studio;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.res.AssetManager;
import android.util.Base64;
import android.util.Log;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.security.SecureRandom;
import java.util.Map;

/**
 * Owns the embedded Node.js studio engine.
 *
 * The APK ships the Android node executable as a native library (libnodeexec.so), its shared
 * libraries next to it, and the server bundle under assets/engine. On first launch the bundle is
 * extracted to filesDir, the engine is spawned from the native library directory (the only
 * app-writable location Android allows executing from), and its data lives in filesDir.
 *
 * The server master key is generated once and stored through SecureStore (Android Keystore) and
 * handed to the engine only through its environment, so it never touches plaintext storage.
 *
 * If the APK was built without the engine bundle, hasBundledEngine() is false and the shell talks
 * to an externally started studio instead.
 */
public final class EngineManager {
    public static final int PORT = 7777;
    private static final String PREFS = "nexvanta";
    private static final String ENGINE_ASSET = "engine";
    private static final String MASTER_KEY_REF = "server-master-key";
    private static Process process;

    private EngineManager() {}

    public static File engineDir(Context context) {
        return new File(context.getFilesDir(), "engine");
    }

    public static File dataDir(Context context) {
        return new File(context.getFilesDir(), "studio-data");
    }

    public static boolean hasBundledEngine(Context context) {
        try {
            String[] list = context.getAssets().list(ENGINE_ASSET);
            return list != null && list.length > 0;
        } catch (IOException error) {
            return false;
        }
    }

    public static synchronized boolean isRunning() {
        return process != null && process.isAlive();
    }

    /**
     * The child Node PID is not available on Android: java.lang.Process.pid() is absent from the
     * Android runtime and calling it throws NoSuchMethodError. Return -1 (unknown) instead; the
     * engine's own /api/health and process.isAlive() remain authoritative.
     */
    public static synchronized int pid() {
        return -1;
    }

    /** True when something is already serving the studio on the loopback port. */
    public static boolean engineHealthy() {
        java.net.HttpURLConnection connection = null;
        try {
            connection = (java.net.HttpURLConnection) new java.net.URL("http://127.0.0.1:" + PORT + "/api/health").openConnection();
            connection.setConnectTimeout(700);
            connection.setReadTimeout(1200);
            return connection.getResponseCode() == 200;
        } catch (Exception error) {
            return false;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    public static synchronized void start(Context context) throws IOException {
        if (!hasBundledEngine(context)) throw new IOException("This APK has no bundled engine");
        // Extract FIRST (version-checked): a healthy-but-stale orphan engine from a previous
        // APK must never block the new bundled code from being extracted and started.
        boolean extractedUpdated = ensureExtracted(context);
        String desiredVersion = readAssetText(context.getAssets(), ENGINE_ASSET + "/version.txt");
        desiredVersion = desiredVersion == null ? null : desiredVersion.trim();

        if (isRunning()) {
            if (!extractedUpdated) return;
            stop();
        } else if (engineHealthy()) {
            String servingVersion = servingEngineVersion();
            boolean sameCode = !extractedUpdated && desiredVersion != null && desiredVersion.equals(servingVersion);
            if (sameCode) return;
            // A different (older) engine is serving: stop that listener so the bundled
            // code extracted above actually becomes the running server.
            Log.w("EngineManager", "Serving engine version differs from bundled version; restarting engine");
            if (!killEngineListenerOnPort(PORT)) {
                Log.w("EngineManager", "Could not identify serving engine PID to restart");
            }
            if (!waitForPortFree(5000)) {
                throw new IOException("Previous engine version is still serving on port " + PORT + "; force-stop the app and reopen");
            }
        }

        File node = new File(context.getApplicationInfo().nativeLibraryDir, "libnodeexec.so");
        if (!node.exists()) throw new IOException("Bundled node runtime is missing from the APK");

        ProcessBuilder builder = new ProcessBuilder(node.getAbsolutePath(), "server/index.js");
        builder.directory(engineDir(context));
        Map<String, String> environment = builder.environment();
        environment.clear();
        environment.put("LD_LIBRARY_PATH", context.getApplicationInfo().nativeLibraryDir);
        // Append the bundled roots to Node's default trust store. SSL_CERT_FILE is
        // deliberately NOT set: it would REPLACE the default store, so any root missing
        // from the snapshot breaks otherwise-valid TLS chains (UNABLE_TO_GET_ISSUER_CERT_LOCALLY).
        File caCerts = new File(engineDir(context), "certs/cacert.pem");
        if (caCerts.isFile() && caCerts.canRead()) {
            environment.put("NODE_EXTRA_CA_CERTS", caCerts.getAbsolutePath());
            Log.i("EngineManager", "Bundled CA bundle configured as extra trust roots");
        } else {
            Log.w("EngineManager", "Bundled CA bundle missing or unreadable; Node will use its built-in CA store only");
        }
        environment.put("PATH", "/system/bin");
        environment.put("HOME", context.getFilesDir().getAbsolutePath());
        environment.put("TMPDIR", context.getCacheDir().getAbsolutePath());
        environment.put("NEXVANTA_DATA_DIR", dataDir(context).getAbsolutePath());
        environment.put("NEXVANTA_HOST", "127.0.0.1");
        environment.put("NEXVANTA_PORT", String.valueOf(PORT));
        if (System.getenv("ANDROID_ROOT") != null) environment.put("ANDROID_ROOT", System.getenv("ANDROID_ROOT"));
        if (System.getenv("ANDROID_DATA") != null) environment.put("ANDROID_DATA", System.getenv("ANDROID_DATA"));

        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        SecureStore secure = new SecureStore(prefs);
        String masterKey;
        if (secure.has(MASTER_KEY_REF)) {
            // Never regenerate over an existing key: that would make every stored provider
            // credential permanently undecryptable. A failed decrypt is a hard stop.
            masterKey = secure.get(MASTER_KEY_REF);
            if (masterKey == null) {
                throw new IOException("Android Keystore master key exists but cannot be decrypted. Stored provider credentials were preserved. Open KK Build settings, check the Keystore status, and re-enter the provider key if needed. Startup stopped to avoid replacing the master key.");
            }
        } else {
            // Clean first initialization only.
            byte[] raw = new byte[32];
            new SecureRandom().nextBytes(raw);
            masterKey = Base64.encodeToString(raw, Base64.NO_WRAP);
            if (!secure.put(MASTER_KEY_REF, masterKey)) {
                throw new IOException("Could not persist the master key in Android Keystore. Startup stopped; no key was saved.");
            }
        }
        environment.put("NEXVANTA_MASTER_KEY", masterKey);

        File logs = new File(context.getFilesDir(), "logs");
        if (!logs.exists() && !logs.mkdirs()) throw new IOException("Could not create log directory");
        builder.redirectErrorStream(true);
        builder.redirectOutput(ProcessBuilder.Redirect.appendTo(new File(logs, "engine.log")));
        process = builder.start();
    }

    public static synchronized void stop() {
        if (process == null) return;
        process.destroy();
        try {
            if (!process.waitFor(2, java.util.concurrent.TimeUnit.SECONDS)) process.destroyForcibly();
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            process.destroyForcibly();
        }
        process = null;
    }

    public static String tailLog(Context context, int lines) {
        File log = new File(new File(context.getFilesDir(), "logs"), "engine.log");
        if (!log.exists()) return "(no engine log yet)";
        StringBuilder out = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(new FileInputStream(log)))) {
            String line;
            while ((line = reader.readLine()) != null) {
                out.append(line).append('\n');
                if (out.length() > 60_000) out.delete(0, out.length() - 40_000);
            }
        } catch (IOException error) {
            return "Could not read log: " + error.getMessage();
        }
        String[] all = out.toString().split("\n");
        int start = Math.max(0, all.length - lines);
        StringBuilder tail = new StringBuilder();
        for (int i = start; i < all.length; i++) tail.append(all[i]).append('\n');
        return tail.toString();
    }

    /* ------------------------------- extraction ------------------------------ */

    private static boolean ensureExtracted(Context context) throws IOException {
        File target = engineDir(context);
        File marker = new File(target, ".version");
        String version = readAssetText(context.getAssets(), ENGINE_ASSET + "/version.txt");
        if (marker.exists() && version != null && version.trim().equals(readText(marker))) return false;
        deleteRecursively(target);
        copyAssetDir(context.getAssets(), ENGINE_ASSET, target);
        if (!target.mkdirs() && !target.isDirectory()) throw new IOException("Could not create engine directory");
        try (FileOutputStream out = new FileOutputStream(marker)) {
            out.write(String.valueOf(version).trim().getBytes("UTF-8"));
        }
        return true;
    }

    /** engine_version reported by the serving engine's /api/health, or null when unavailable/legacy. */
    private static String servingEngineVersion() {
        java.net.HttpURLConnection connection = null;
        try {
            connection = (java.net.HttpURLConnection) new java.net.URL("http://127.0.0.1:" + PORT + "/api/health").openConnection();
            connection.setConnectTimeout(700);
            connection.setReadTimeout(1200);
            if (connection.getResponseCode() != 200) return null;
            String body = readAll(connection.getInputStream());
            int idx = body.indexOf("\"engine_version\"");
            if (idx < 0) return null;
            int colon = body.indexOf(':', idx);
            if (colon < 0) return null;
            String rest = body.substring(colon + 1).trim();
            if (rest.startsWith("null")) return null;
            int end = rest.indexOf('"', 1);
            return end > 0 ? rest.substring(1, end) : null;
        } catch (Exception error) {
            return null;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private static boolean waitForPortFree(long timeoutMs) {
        long deadline = System.currentTimeMillis() + timeoutMs;
        while (System.currentTimeMillis() < deadline) {
            if (!engineHealthy()) return true;
            try { Thread.sleep(250); } catch (InterruptedException interrupted) { Thread.currentThread().interrupt(); return false; }
        }
        return !engineHealthy();
    }

    /** SIGTERM the process listening on the given TCP port (found via /proc/net/tcp inode owner). */
    private static boolean killEngineListenerOnPort(int port) {
        try {
            java.util.Set<String> inodes = new java.util.HashSet<>();
            String hexPort = String.format(java.util.Locale.US, "%04X", port);
            for (String procFile : new String[]{"/proc/net/tcp", "/proc/net/tcp6"}) {
                File pf = new File(procFile);
                if (!pf.exists()) continue;
                String table = readAll(new FileInputStream(pf));
                for (String line : table.split("\n")) {
                    String[] parts = line.trim().split("\\s+");
                    if (parts.length > 9 && parts[1].endsWith(":" + hexPort) && "0A".equals(parts[3])) {
                        inodes.add(parts[9]);
                    }
                }
            }
            if (inodes.isEmpty()) return false;
            boolean killed = false;
            File[] dirs = new File("/proc").listFiles();
            if (dirs == null) return false;
            for (File dir : dirs) {
                if (!dir.getName().matches("\\d+")) continue;
                File[] fds = new File(dir, "fd").listFiles();
                if (fds == null) continue;
                boolean hit = false;
                for (File fd : fds) {
                    try {
                        String link = android.system.Os.readlink(fd.getAbsolutePath());
                        if (link.startsWith("socket:[") && inodes.contains(link.substring(8, link.length() - 1))) hit = true;
                    } catch (Throwable ignored) { /* fd vanished */ }
                }
                if (hit) {
                    try {
                        android.system.Os.kill(Integer.parseInt(dir.getName()), 15);
                        killed = true;
                    } catch (Throwable killError) {
                        Log.w("EngineManager", "Could not signal stale engine pid " + dir.getName(), killError);
                    }
                }
            }
            return killed;
        } catch (Throwable error) {
            Log.w("EngineManager", "Listener lookup failed", error);
            return false;
        }
    }

    private static void copyAssetDir(AssetManager assets, String assetPath, File target) throws IOException {
        String[] children = assets.list(assetPath);
        if (children != null && children.length > 0) {
            if (!target.exists() && !target.mkdirs()) throw new IOException("Could not create " + target);
            for (String child : children) copyAssetDir(assets, assetPath + "/" + child, new File(target, child));
        } else {
            File parent = target.getParentFile();
            if (parent != null && !parent.exists() && !parent.mkdirs()) throw new IOException("Could not create " + parent);
            try (InputStream in = assets.open(assetPath); OutputStream out = new FileOutputStream(target)) {
                byte[] buffer = new byte[64 * 1024];
                int read;
                while ((read = in.read(buffer)) != -1) out.write(buffer, 0, read);
            }
        }
    }

    private static void deleteRecursively(File file) {
        if (file == null || !file.exists()) return;
        File[] children = file.listFiles();
        if (children != null) for (File child : children) deleteRecursively(child);
        file.delete();
    }

    private static String readAssetText(AssetManager assets, String path) {
        try (InputStream in = assets.open(path)) {
            return readAll(in);
        } catch (IOException error) {
            return null;
        }
    }

    private static String readText(File file) {
        try (FileInputStream in = new FileInputStream(file)) {
            return readAll(in);
        } catch (IOException error) {
            return null;
        }
    }

    private static String readAll(InputStream in) throws IOException {
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int read;
        while ((read = in.read(buffer)) != -1) out.write(buffer, 0, read);
        return out.toString("UTF-8");
    }
}
