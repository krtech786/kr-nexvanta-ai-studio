# Native Android shell

A minimal, dependency-free Android app (Java, no Gradle required) that renders the KR Nexvanta AI
Studio workbench in a hardened WebView and stores the optional bearer token with **Android
Keystore**.

It is a companion shell, not a self-contained runtime: the studio's Node service must be running on
the device (for example in Termux: `pnpm start`). Embedding a Node runtime and a foreground service
is a separate, unsolved piece of work.

## What the app does

- Loads the workbench from a configurable server URL (default `http://127.0.0.1:7777/`).
- Requires no token for loopback; for a studio bound beyond loopback, the bearer token is stored in
  Keystore and attached to `fetch()` calls plus `EventSource` URLs after page load.
- Keystore: a non-exportable AES-256-GCM key in `AndroidKeyStore`; only ciphertext and IV are kept in
  `SharedPreferences`. No plaintext fallback. Status (including hardware-backed) is exposed to the
  page as `NexvantaApp.keystoreStatus()`.
- Hardened WebView: JavaScript/DOM storage only, no file/content access, mixed content refused,
  cleartext allowed only for loopback (`res/xml/network_security_config.xml`).
- Lifecycle: pause/resume, back navigation, renderer crash recovery, and an offline page with retry.
- Permissions: `INTERNET` and `ACCESS_NETWORK_STATE` only.

## What it does not do (yet)

- **No Storage Access Framework integration.** The Node service runs as its own process with normal
  filesystem access; the WebView app does not copy folders through SAF.
- **No embedded Node runtime / foreground service.** Start the studio separately.
- **Keystore is local to the app.** It does not wrap the Node service's master key (that needs a
  native bridge inside the service process, which does not exist).
- **No device runtime verification in this environment**: the APK builds and verifies
  cryptographically, but there is no adb/device here to install or launch it.

## Build

```bash
pnpm android:build    # aapt2 → javac → d8 → zip → zipalign → apksigner
pnpm android:check    # exact toolchain/artifact status
```

Requirements (Termux-style): `openjdk-21`, `aapt2`, `d8`, `apksigner`, `zipalign`, `zip`, `unzip`,
`keytool`. The Android platform 35 `android.jar` is downloaded once from the official Google
repository into `android/.cache/` (or set `ANDROID_JAR`).

Output: `android/app/build/outputs/apk/debug/app-debug.apk` (debug-signed with a generated debug
keystore in `android/.keystore/`). A release build needs the owner's own keystore and is not
automated here.

## Device validation (needs a device)

```bash
adb install -r android/app/build/outputs/apk/debug/app-debug.apk
adb shell am start -n ai.nexvanta.studio/.MainActivity
adb logcat -s AndroidRuntime chromium
```

Then: start the studio in Termux, open the app, confirm the workbench loads, create a workspace,
run an agent, and set a bearer token in the gear dialog to confirm Keystore persists it across
restarts (`adb shell am force-stop ai.nexvanta.studio`).
