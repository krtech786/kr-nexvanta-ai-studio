package ai.nexvanta.studio;

import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyInfo;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import java.security.Key;
import java.security.KeyStore;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Android Keystore-backed secure storage.
 *
 * A non-exportable AES-256 key lives in AndroidKeyStore; values are encrypted with AES/GCM and only
 * the ciphertext + IV are persisted in SharedPreferences. On devices with a hardware-backed
 * keystore the key material never leaves secure hardware. There is no plaintext fallback: if the
 * keystore fails, the value is simply unavailable.
 */
public final class SecureStore {
    private static final String KEYSTORE = "AndroidKeyStore";
    private static final String ALIAS = "nexvanta-studio-key";
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";

    private final SharedPreferences prefs;

    public SecureStore(SharedPreferences prefs) {
        this.prefs = prefs;
    }

    private SecretKey key() throws Exception {
        KeyStore store = KeyStore.getInstance(KEYSTORE);
        store.load(null);
        if (!store.containsAlias(ALIAS)) {
            KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE);
            generator.init(new KeyGenParameterSpec.Builder(ALIAS,
                    KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    .setUserAuthenticationRequired(false)
                    .build());
            generator.generateKey();
        }
        return (SecretKey) store.getKey(ALIAS, null);
    }

    public synchronized boolean put(String name, String value) {
        try {
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.ENCRYPT_MODE, key());
            byte[] ciphertext = cipher.doFinal(value.getBytes("UTF-8"));
            prefs.edit()
                    .putString(name + ".iv", Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP))
                    .putString(name + ".ct", Base64.encodeToString(ciphertext, Base64.NO_WRAP))
                    .apply();
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    public synchronized String get(String name) {
        String iv = prefs.getString(name + ".iv", null);
        String ciphertext = prefs.getString(name + ".ct", null);
        if (iv == null || ciphertext == null) return null;
        try {
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, Base64.decode(iv, Base64.NO_WRAP)));
            return new String(cipher.doFinal(Base64.decode(ciphertext, Base64.NO_WRAP)), "UTF-8");
        } catch (Exception e) {
            return null;
        }
    }

    public synchronized void remove(String name) {
        prefs.edit().remove(name + ".iv").remove(name + ".ct").apply();
    }

    public synchronized boolean has(String name) {
        return prefs.contains(name + ".ct");
    }

    /**
     * JSON string: {available, hardwareBacked[, error|diagnosticError]} without ever exposing
     * key material. AES keys are inspected with SecretKeyFactory (the AndroidKeyStore
     * KeyFactory does not support symmetric AES and would throw NoSuchAlgorithmException);
     * a KeyInfo diagnostic failure is reported separately from an unusable key.
     */
    public synchronized String status() {
        SecretKey secret;
        try {
            secret = key();
        } catch (Exception e) {
            return "{\"available\":false,\"hardwareBacked\":false,\"error\":\"" + e.getClass().getSimpleName() + "\"}";
        }
        boolean hardwareBacked = false;
        String diagnosticError = null;
        try {
            SecretKeyFactory factory = SecretKeyFactory.getInstance(secret.getAlgorithm(), KEYSTORE);
            KeyInfo info = (KeyInfo) factory.getKeySpec(secret, KeyInfo.class);
            hardwareBacked = info.isInsideSecureHardware();
        } catch (Exception e) {
            // The key itself was obtained and remains usable for AES/GCM; only KeyInfo failed.
            diagnosticError = e.getClass().getSimpleName();
        }
        if (diagnosticError == null) {
            return "{\"available\":true,\"hardwareBacked\":" + hardwareBacked + "}";
        }
        return "{\"available\":true,\"hardwareBacked\":false,\"diagnosticError\":\"" + diagnosticError + "\"}";
    }
}
