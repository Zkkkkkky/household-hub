package cn.household.hub;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.Signature;
import java.security.cert.Certificate;
import java.security.spec.ECGenParameterSpec;
import java.util.Base64;
import java.util.Collections;
import java.util.regex.Pattern;
import org.json.JSONException;
import org.json.JSONObject;

/** Two Keystore slots per HTTPS origin. Only the committed slot survives as a login. */
final class PhoneKeys {
    private static final String PREFIX = "household.phone.v1.";
    private static final Pattern CHALLENGE = Pattern.compile("household-phone-v1\\.[A-Za-z0-9_-]{43}");
    private static final Base64.Encoder ENCODER = Base64.getUrlEncoder().withoutPadding();
    private final SharedPreferences slots;
    private final Keys keys;

    interface Keys {
        KeyPair create(String alias) throws GeneralSecurityException;
        KeyPair load(String alias) throws GeneralSecurityException;
        void delete(String alias) throws GeneralSecurityException;
        void clear() throws GeneralSecurityException;
    }

    private static final class AndroidKeys implements Keys {
        private final KeyStore store;

        AndroidKeys() throws GeneralSecurityException, IOException {
            store = KeyStore.getInstance("AndroidKeyStore");
            store.load(null);
        }

        @Override public KeyPair create(String alias) throws GeneralSecurityException {
            KeyPairGenerator generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore");
            generator.initialize(new KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN | KeyProperties.PURPOSE_VERIFY)
                .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256).build());
            return generator.generateKeyPair();
        }

        @Override public KeyPair load(String alias) throws GeneralSecurityException {
            Certificate cert = store.getCertificate(alias);
            if (cert == null) return null;
            PrivateKey key = (PrivateKey) store.getKey(alias, null);
            return key == null ? null : new KeyPair(cert.getPublicKey(), key);
        }

        @Override public void delete(String alias) throws GeneralSecurityException {
            if (store.containsAlias(alias)) store.deleteEntry(alias);
        }

        @Override public void clear() throws GeneralSecurityException {
            for (String alias : Collections.list(store.aliases())) {
                if (alias.startsWith(PREFIX)) delete(alias);
            }
        }
    }

    static PhoneKeys open(Context context) throws GeneralSecurityException, IOException {
        return new PhoneKeys(context, new AndroidKeys());
    }

    PhoneKeys(Context context, Keys keys) {
        this.slots = preferences(context);
        this.keys = keys;
    }

    private static SharedPreferences preferences(Context context) {
        return context.getSharedPreferences("phone-login", Context.MODE_PRIVATE);
    }

    // Drop all slot references before returning to the connection chooser,
    // even if the system Keystore cannot be opened to delete the keys.
    static void disableAll(Context context) {
        preferences(context).edit().clear().apply();
    }

    private static String publicKey(KeyPair pair) {
        return ENCODER.encodeToString(pair.getPublic().getEncoded());
    }

    static String model(String value) {
        String name = value == null ? "" : value.replaceAll("[^\\p{L}\\p{N} ._()+-]", "").trim();
        return name.isEmpty() || name.length() > 48 ? "Android" : name;
    }

    private static void require(boolean allowed) {
        if (!allowed) throw new IllegalArgumentException();
    }

    void clear() throws GeneralSecurityException {
        require(slots.edit().clear().commit());
        keys.clear();
    }

    // The caller provides the native endpoint. No origin or alias is accepted from the page.
    JSONObject run(Endpoint site, JSONObject request) throws GeneralSecurityException, JSONException {
        require(site.secure);
        String base = PREFIX + ENCODER.encodeToString(MessageDigest.getInstance("SHA-256")
            .digest(site.origin.getBytes(StandardCharsets.UTF_8))) + ".";
        String draft = base + "pending";
        int index = slots.getInt(base, -1);
        String current = index < 0 ? null : base + index;
        int next = slots.getInt(draft, index == 0 ? 1 : 0);
        String pending = base + next;
        JSONObject output = new JSONObject();
        String op = request.getString("op");
        if ("status".equals(op)) {
            require(request.length() == 2);
            KeyPair pair = current == null ? null : keys.load(current);
            output.put("trusted", pair != null);
            if (pair != null) output.put("publicKey", publicKey(pair));
            return output;
        }
        if ("prepare".equals(op)) {
            require(request.length() == 2);
            keys.delete(pending);
            KeyPair generated = keys.create(pending);
            require(slots.edit().putInt(draft, next).commit());
            return output.put("publicKey", publicKey(generated)).put("device", model(Build.MODEL));
        }
        if ("forget".equals(op) && request.length() == 2) {
            require(slots.edit().remove(base).remove(draft).commit());
            keys.delete(base + 0);
            keys.delete(base + 1);
            return output;
        }
        require(request.get("publicKey") instanceof String);
        String expected = request.getString("publicKey");
        KeyPair pair = current == null ? null : keys.load(current);
        boolean committed = pair != null && expected.equals(publicKey(pair));
        if (!committed) {
            require(slots.contains(draft));
            pair = keys.load(pending);
            require(pair != null && expected.equals(publicKey(pair)));
        }
        if ("sign".equals(op)) {
            require(request.length() == 4 && request.get("challenge") instanceof String);
            String challenge = request.getString("challenge");
            require(CHALLENGE.matcher(challenge).matches());
            Signature signer = Signature.getInstance("SHA256withECDSA");
            signer.initSign(pair.getPrivate());
            signer.update(challenge.getBytes(StandardCharsets.UTF_8));
            return output.put("signature", ENCODER.encodeToString(signer.sign()));
        }
        require(request.length() == 3);
        if ("commit".equals(op)) {
            if (!committed) {
                require(slots.edit().putInt(base, next).remove(draft).commit());
                if (current != null) keys.delete(current);
            }
        } else if ("forget".equals(op)) {
            require(slots.edit().remove(committed ? base : draft).commit());
            keys.delete(committed ? current : pending);
        } else {
            throw new IllegalArgumentException();
        }
        return output;
    }
}
