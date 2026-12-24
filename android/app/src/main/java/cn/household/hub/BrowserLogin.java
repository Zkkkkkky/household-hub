package cn.household.hub;

import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.webkit.WebMessage;
import android.webkit.WebView;
import android.widget.Toast;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.HashMap;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.JSONObject;

/** A single, in-memory browser attempt bound to the original WebView document. */
final class BrowserLogin {
    private static final long LIFETIME = 180_000;
    private static final Pattern CALLBACK = Pattern.compile(
        "cn\\.household\\.hub://login/([A-Za-z0-9_-]{43})/([A-Za-z0-9_-]{43})");
    private static final Base64.Encoder ENCODER = Base64.getUrlEncoder().withoutPadding();
    private static final SecureRandom RANDOM = new SecureRandom();

    private final MainActivity activity;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable expire = this::cancel;
    private boolean resumed;
    private Request pending;
    private AlertDialog confirmation;

    private static String nonce() {
        byte[] value = new byte[32];
        RANDOM.nextBytes(value);
        return ENCODER.encodeToString(value);
    }

    private static final class Request {
        final WebView owner;
        final String origin;
        final String state = nonce();
        final String verifier = nonce();
        final String challenge;
        final long expires = SystemClock.elapsedRealtime() + LIFETIME;
        boolean launched;
        String code;

        Request(WebView owner, String origin) {
            this.owner = owner;
            this.origin = origin;
            try {
                challenge = ENCODER.encodeToString(MessageDigest.getInstance("SHA-256")
                    .digest(verifier.getBytes(StandardCharsets.US_ASCII)));
            } catch (NoSuchAlgorithmException unavailable) {
                throw new IllegalStateException("SHA-256 unavailable", unavailable);
            }
        }
    }

    BrowserLogin(MainActivity activity) {
        this.activity = activity;
    }

    private boolean current(WebView view, String origin) {
        if (!resumed || !activity.active(view) || !(origin + "/").equals(view.getUrl())) return false;
        Endpoint saved = new Connections(activity).last();
        return saved != null && saved.remote && saved.secure && origin.equals(saved.origin);
    }

    void start(WebView view, Endpoint site) {
        if (!site.remote || !site.secure || !current(view, site.origin)) return;
        cancel();
        Request attempt = new Request(view, site.origin);
        pending = attempt;
        handler.postDelayed(expire, LIFETIME);
        confirmation = new AlertDialog.Builder(activity)
            .setTitle("用浏览器验证身份")
            .setMessage("即将打开\n" + site.origin + "\n\n核对码  " + attempt.challenge.substring(0, 6)
                + "\n\n请确认浏览器显示的网址和核对码都一致，再使用通行密钥。请勿转发登录链接。")
            .setNegativeButton("取消", (dialog, which) -> cancel(attempt.owner))
            .setOnCancelListener(dialog -> cancel(attempt.owner))
            .setPositiveButton("打开浏览器", (dialog, which) -> launch(attempt))
            .show();
        confirmation.getButton(AlertDialog.BUTTON_POSITIVE).setFilterTouchesWhenObscured(true);
    }

    private void launch(Request attempt) {
        if (pending != attempt) return;
        confirmation = null;
        if (SystemClock.elapsedRealtime() >= attempt.expires || !current(attempt.owner, attempt.origin)) {
            cancel();
            return;
        }
        // The browser sees only the PKCE challenge. Never use a caller-supplied URL.
        Uri link = Uri.parse(attempt.origin + "/#app-login=" + attempt.state + "." + attempt.challenge);
        attempt.launched = true;
        try {
            activity.startActivity(new Intent(Intent.ACTION_VIEW, link)
                .addCategory(Intent.CATEGORY_BROWSABLE).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        } catch (ActivityNotFoundException | SecurityException unavailable) {
            cancel();
            Toast.makeText(activity, "无法启动浏览器，请检查默认浏览器设置。", Toast.LENGTH_LONG).show();
        }
    }

    void receive(String callback) {
        Request attempt = pending;
        if (attempt == null || !attempt.launched || attempt.code != null || callback == null) return;
        if (SystemClock.elapsedRealtime() >= attempt.expires) {
            cancel();
            return;
        }
        // Match the complete raw URI, rejecting escapes, userinfo, query and fragments.
        Matcher match = CALLBACK.matcher(callback);
        if (!match.matches() || !attempt.state.equals(match.group(1))) return;
        attempt.code = match.group(2);
        if (resumed) deliver();
    }

    void pause() {
        resumed = false;
    }

    void resume() {
        resumed = true;
        deliver();
    }

    private void deliver() {
        Request attempt = pending;
        if (attempt == null || attempt.code == null) return;
        cancel();
        if (SystemClock.elapsedRealtime() >= attempt.expires || !current(attempt.owner, attempt.origin)) return;
        Map<String, String> data = new HashMap<>();
        data.put("type", "household-browser-login");
        data.put("state", attempt.state);
        data.put("code", attempt.code);
        data.put("verifier", attempt.verifier);
        attempt.owner.postWebMessage(new WebMessage(new JSONObject(data).toString()), Uri.parse(attempt.origin));
    }

    void cancel(WebView view) {
        if (pending != null && pending.owner == view) cancel();
    }

    void cancel() {
        pending = null;
        handler.removeCallbacks(expire);
        if (confirmation != null) {
            confirmation.dismiss();
            confirmation = null;
        }
    }
}
