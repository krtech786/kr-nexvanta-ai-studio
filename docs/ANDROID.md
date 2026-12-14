# Android delivery

Two delivery paths exist. Be precise about which one you are using: the PWA is available today; a
native APK is **not** built in this repository because the required toolchain is absent from the
build environment.

## Path A — installable PWA (available now)

1. Run the studio on the device or on a machine the device can reach:
   ```bash
   pnpm build
   pnpm start
   ```
2. Open the URL in Chrome on Android.
3. **⋮ → Add to Home screen**. The manifest declares `standalone` display, theme colours and
   standard + maskable icons; `public/sw.js` caches the app shell for offline loading.

The service worker intentionally does not cache `/api` or `/preview`: workspace data must always
come from the live local service, never from a stale shell.

### Installability caveat

Browsers only offer full PWA installation in a secure context: `https://` or `http://localhost`.
`http://127.0.0.1` is treated as secure by Chrome; a LAN IP over plain HTTP is not. For LAN access,
put the service behind TLS (for example a private mesh with HTTPS) or use a reverse proxy.

## Path B — native shell with Capacitor (scaffolded, blocked)

`capacitor.config.json` is present (`appId: ai.nexvanta.studio`, `webDir: dist`). Capacitor itself is
**not** a dependency yet, so that no unused native package enters the licence/native surface before
it can be tested.

### Prerequisites (all currently missing in this environment)

- JDK 21 with `JAVA_HOME` set
- Android SDK with platform + build-tools, `ANDROID_HOME` set
- Android Gradle plugin (fetched by Gradle) and `gradle`
- `adb` for device install (optional for an unsigned debug build)
- A signed release keystore for distribution (never commit it)

Run `pnpm android:check` to see the exact status. It exits `2` when the environment is blocked,
without pretending an APK exists.

### Steps once the toolchain is present

```bash
pnpm add -D @capacitor/core @capacitor/cli @capacitor/android
pnpm build
npx cap add android
npx cap sync android
npx cap open android        # or: cd android && ./gradlew assembleDebug
```

Serve the built UI from the app bundle (`webDir: dist`). The studio's API must run in the same
process or on a reachable local endpoint; a WebView cannot spawn the Node service by itself. The
intended packaging is a native foreground service running the Node runtime, or a companion Termux
service, with the WebView pointed at `http://127.0.0.1:7777`. That service integration is **not
implemented or verified**.

### Keystore bridge (planned, not verified)

The Node service falls back to `<data>/master.key` with mode `0600`. A native shell should:

1. Generate/import an AES key in Android Keystore (`setUserAuthenticationRequired(false)` unless you
   require biometric unlock).
2. Wrap the 32-byte master key and store only the ciphertext.
3. Pass it to Node as `NEXVANTA_MASTER_KEY` at process start, never via a world-readable file.
4. Zero it from environment/logs as soon as the secret store is initialised.

Until this is implemented and tested on a physical device, do not claim hardware-backed credential
protection. The current boundary is filesystem permissions plus full-disk encryption.

## Current status

| Item | Status |
| --- | --- |
| Responsive Android-sized UI, safe-area viewport | Implemented |
| Manifest, maskable icons, offline shell | Implemented |
| PWA install | Available in a secure context |
| Capacitor configuration scaffold | Present |
| Capacitor packages / `android/` project | Not added |
| APK build / signing / device install | **Blocked — no JDK, Android SDK, Gradle or ADB** |
| Keystore-wrapped master key | **Not implemented or device-verified** |
