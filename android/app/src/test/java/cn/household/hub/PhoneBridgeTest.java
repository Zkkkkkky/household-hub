package cn.household.hub;

import static org.junit.Assert.*;
import static org.robolectric.Shadows.shadowOf;

import android.net.Uri;
import android.os.Looper;
import android.webkit.WebView;
import android.widget.EditText;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebMessageCompat;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.Signature;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.X509EncodedKeySpec;
import java.util.ArrayDeque;
import java.util.Base64;
import java.util.HashMap;
import java.util.Map;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.android.controller.ActivityController;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class PhoneBridgeTest {
    private static final Endpoint REMOTE = Endpoint.parse("home.example.com:8443", true);
    private static final Endpoint HOME = Endpoint.parse("192.168.1.100", false);
    private static final String CHALLENGE = "household-phone-v1." +
        Base64.getUrlEncoder().withoutPadding().encodeToString(new byte[32]);
    private final ArrayDeque<Runnable> queue = new ArrayDeque<>();
    private final MemoryKeys provider = new MemoryKeys();
    private final Reply reply = new Reply();
    private ActivityController<MainActivity> controller;
    private MainActivity activity;
    private PhoneBridge bridge;
    private WebView page;

    // Robolectric has no device Keystore. Use the same curve and wire format
    // with the JVM provider, keeping key lookup and deletion observable.
    private static final class MemoryKeys implements PhoneKeys.Keys {
        final Map<String, KeyPair> keys = new HashMap<>();
        @Override public KeyPair create(String alias) throws GeneralSecurityException {
            KeyPairGenerator generator = KeyPairGenerator.getInstance("EC");
            generator.initialize(new ECGenParameterSpec("secp256r1"));
            KeyPair pair = generator.generateKeyPair();
            keys.put(alias, pair);
            return pair;
        }
        @Override public KeyPair load(String alias) { return keys.get(alias); }
        @Override public void delete(String alias) { keys.remove(alias); }
        @Override public void clear() { keys.clear(); }
    }

    private static final class Reply extends JavaScriptReplyProxy {
        String value;
        @Override public void postMessage(String message) { value = message; }
        @Override public void postMessage(byte[] message) { fail("unexpected binary reply"); }
    }

    @Before public void open() {
        controller = Robolectric.buildActivity(MainActivity.class).setup();
        activity = controller.get();
        activity.findViewById(R.id.remote).performClick();
        ((EditText) activity.findViewById(R.id.address)).setText(REMOTE.origin);
        activity.findViewById(R.id.connect).performClick();
        page = activity.findViewById(android.R.id.content).findViewWithTag("dashboard");
        assertNotNull(page);
        bridge = new PhoneBridge(activity, queue::add, context -> new PhoneKeys(context, provider));
    }

    @After public void close() {
        controller.pause().stop().destroy();
    }

    private static JSONObject input(String operation) throws Exception {
        return new JSONObject().put("op", operation).put("id", "client-1");
    }

    private void send(String message, String source, boolean top) {
        reply.value = null;
        bridge.receive(page, REMOTE, new WebMessageCompat(message), Uri.parse(source), top, reply);
    }

    private void drain() {
        while (!queue.isEmpty()) queue.remove().run();
        shadowOf(Looper.getMainLooper()).idle();
    }

    private JSONObject result(JSONObject request) throws Exception {
        send(request.toString(), REMOTE.origin, true);
        assertEquals(1, queue.size());
        drain();
        JSONObject response = new JSONObject(reply.value);
        assertEquals("client-1", response.getString("id"));
        return response;
    }

    private void rejected(JSONObject request) throws Exception {
        JSONObject response = result(request);
        assertFalse(response.getBoolean("ok"));
        assertEquals(2, response.length());
    }

    @Test public void signsOnlyLoginChallengesAndResumesTheCommittedKey() throws Exception {
        JSONObject status = result(input("status"));
        assertFalse(status.getBoolean("trusted"));
        assertFalse(status.has("publicKey"));
        JSONObject prepared = result(input("prepare"));
        assertTrue(prepared.getBoolean("ok"));
        assertEquals(4, prepared.length());
        assertFalse(prepared.getString("device").isEmpty());
        String key = prepared.getString("publicKey");
        assertTrue(key.matches("[A-Za-z0-9_-]{122}"));
        assertFalse(result(input("status")).getBoolean("trusted"));
        JSONObject sign = input("sign").put("publicKey", key).put("challenge", CHALLENGE);
        String signature = result(sign).getString("signature");
        assertTrue(signature.matches("[A-Za-z0-9_-]{88,96}"));
        Signature verifier = Signature.getInstance("SHA256withECDSA");
        verifier.initVerify(KeyFactory.getInstance("EC").generatePublic(
            new X509EncodedKeySpec(Base64.getUrlDecoder().decode(key))));
        verifier.update(CHALLENGE.getBytes(StandardCharsets.UTF_8));
        assertTrue(verifier.verify(Base64.getUrlDecoder().decode(signature)));
        JSONObject commit = input("commit").put("publicKey", key);
        assertTrue(result(commit).getBoolean("ok"));
        assertTrue(result(commit).getBoolean("ok"));
        page.loadUrl(REMOTE.origin + "/#account");
        assertEquals(key, result(input("status")).getString("publicKey"));
        assertTrue(result(sign).has("signature"));
        assertEquals("Android", PhoneKeys.model("\n\u0000"));
        assertEquals("Pixel 10", PhoneKeys.model("  Pixel 10 \n"));
        for (String other : new String[]{"hello", "other." + CHALLENGE, CHALLENGE + "=", CHALLENGE.substring(1)}) {
            rejected(sign.put("challenge", other));
        }
        rejected(sign.put("challenge", CHALLENGE).put("publicKey", "wrong"));
        rejected(sign.put("publicKey", key).put("alias", "other"));
        rejected(input("forget").put("publicKey", "wrong"));
        rejected(input("status").put("extra", true));
        assertEquals(key, result(input("status")).getString("publicKey"));
    }

    @Test public void interruptedRegistrationKeepsOldKeyAndLateForgetCannotDeleteReplacement() throws Exception {
        String first = result(input("prepare")).getString("publicKey");
        assertTrue(result(input("commit").put("publicKey", first)).getBoolean("ok"));
        String pending = result(input("prepare")).getString("publicKey");
        assertNotEquals(first, pending);
        assertEquals(first, result(input("status")).getString("publicKey"));
        assertTrue(result(input("forget").put("publicKey", pending)).getBoolean("ok"));
        rejected(input("commit").put("publicKey", pending));
        String second = result(input("prepare")).getString("publicKey");
        assertTrue(result(input("commit").put("publicKey", second)).getBoolean("ok"));
        rejected(input("forget").put("publicKey", first));
        rejected(input("sign").put("publicKey", first).put("challenge", CHALLENGE));
        assertEquals(second, result(input("status")).getString("publicKey"));
        assertEquals(1, provider.keys.size());
        assertTrue(result(input("forget")).getBoolean("ok"));
        assertTrue(provider.keys.isEmpty());
        assertFalse(result(input("status")).getBoolean("trusted"));
    }

    @Test public void originsAreIndependentAndClearingLoginDeletesAllSlots() throws Exception {
        String remote = result(input("prepare")).getString("publicKey");
        result(input("commit").put("publicKey", remote));
        PhoneKeys keys = new PhoneKeys(activity, provider);
        for (Endpoint other : new Endpoint[]{HOME, Endpoint.parse("home.example.com", true)}) {
            assertFalse(keys.run(other, input("status")).getBoolean("trusted"));
            String key = keys.run(other, input("prepare")).getString("publicKey");
            assertNotEquals(remote, key);
            keys.run(other, input("commit").put("publicKey", key));
            keys.run(other, input("prepare"));
        }
        assertEquals(5, provider.keys.size());
        assertTrue(result(input("forget").put("publicKey", remote)).getBoolean("ok"));
        assertEquals(4, provider.keys.size());
        assertTrue(keys.run(HOME, input("status")).getBoolean("trusted"));
        bridge.clear();
        drain();
        assertFalse(keys.run(HOME, input("status")).getBoolean("trusted"));
        assertTrue(provider.keys.isEmpty());
    }

    @Test public void staleFramesNonDashboardPagesAndBackgroundCannotUseKeystore() throws Exception {
        String prepare = input("prepare").toString();
        send(prepare, REMOTE.origin, false);
        for (String other : new String[]{HOME.origin, "https://home.example.com", "https://home.example.com:8444",
                "https://outside.example.com:8443", "http://home.example.com:8443", "null"}) send(prepare, other, true);
        for (String invalid : new String[]{"[]", "{}", "invalid", input("prepare").put("id", 5).toString(),
                input("prepare").put("id", "invalid id").toString()}) send(invalid, REMOTE.origin, true);
        for (String bad : new String[]{"/api/session", "/auth/login", "/?auth=trusted", "/#pair=secret"}) {
            page.loadUrl(REMOTE.origin + bad);
            send(prepare, REMOTE.origin, true);
        }
        assertTrue(queue.isEmpty());
        page.loadUrl(REMOTE.origin + "/#devices");
        send(prepare, REMOTE.origin, true);
        bridge.invalidate();
        drain();
        assertNull(reply.value);
        assertTrue(provider.keys.isEmpty());
        send(input("status").toString(), REMOTE.origin, true);
        queue.remove().run();
        activity.showSettings();
        drain();
        assertNull(reply.value);
        send(prepare, REMOTE.origin, true);
        assertTrue(queue.isEmpty());
    }

    @Test public void storageFailureIsRedactedAndPlainHttpNeverInstallsTheBridge() throws Exception {
        String key = result(input("prepare")).getString("publicKey");
        result(input("commit").put("publicKey", key));
        bridge = new PhoneBridge(activity, queue::add, context -> { throw new GeneralSecurityException("secret"); });
        rejected(input("status"));
        assertFalse(reply.value.contains("secret"));
        assertFalse(bridge.install(page, Endpoint.parse("http://192.168.1.100:8765", false)));
        bridge.clear();
        drain();
        PhoneKeys recovered = new PhoneKeys(activity, provider);
        assertFalse(recovered.run(REMOTE, input("status")).getBoolean("trusted"));
        assertThrows(IllegalArgumentException.class, () ->
            recovered.run(REMOTE, input("sign").put("publicKey", key).put("challenge", CHALLENGE)));
    }
}
