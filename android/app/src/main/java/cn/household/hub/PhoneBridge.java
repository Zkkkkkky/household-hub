package cn.household.hub;

import android.content.Context;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.webkit.WebView;
import android.widget.Toast;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import java.security.Security;
import java.util.Collections;
import java.util.concurrent.Executor;
import java.util.concurrent.Executors;
import java.util.regex.Pattern;
import org.json.JSONException;
import org.json.JSONObject;

/** The web page owns HTTPS. The native listener can only sign a phone-login challenge. */
final class PhoneBridge {
    private static final Pattern ID = Pattern.compile("[A-Za-z0-9_-]{1,40}");
    // Serialize across WebView replacements, including clearing keys from the settings screen.
    private static final Executor WORKER = Executors.newSingleThreadExecutor();
    private final MainActivity activity;
    private final Executor worker;
    private final KeySource keys;
    private final Handler main = new Handler(Looper.getMainLooper());
    private volatile int document;
    private int queued;

    interface KeySource {
        PhoneKeys open(Context context) throws Exception;
    }

    PhoneBridge(MainActivity activity) {
        this(activity, WORKER, PhoneKeys::open);
    }

    PhoneBridge(MainActivity activity, Executor worker, KeySource keys) {
        this.activity = activity;
        this.worker = worker;
        this.keys = keys;
    }

    boolean install(WebView view, Endpoint site) {
        if (!site.secure || Security.getProvider("AndroidKeyStore") == null
                || !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return false;
        try {
            WebViewCompat.addWebMessageListener(view, "HouseholdPhone", Collections.singleton(site.origin),
                (page, message, source, top, reply) -> receive(page, site, message, source, top, reply));
            return true;
        } catch (IllegalArgumentException | UnsupportedOperationException unavailable) {
            return false;
        }
    }

    void invalidate() {
        document++;
    }

    private boolean allowed(WebView page, Endpoint site, Uri source, boolean top) {
        if (!top || !site.secure || !activity.active(page) || source == null
                || source.getQuery() != null || source.getFragment() != null || !site.isHome(source.toString())) return false;
        String url = page.getUrl();
        return site.isHome(url) || (site.origin + "/#account").equals(url);
    }

    void receive(WebView page, Endpoint site, WebMessageCompat message, Uri source, boolean top, JavaScriptReplyProxy reply) {
        if (!allowed(page, site, source, top) || message.getType() != WebMessageCompat.TYPE_STRING
                || queued >= 6) return;
        String input = message.getData();
        if (input == null || input.length() > 1024) return;
        final JSONObject request;
        final String id;
        try {
            request = new JSONObject(input);
            if (!(request.get("id") instanceof String)) return;
            id = request.getString("id");
            if (!ID.matcher(id).matches()) return;
        } catch (JSONException invalid) {
            return;
        }
        int expected = document;
        queued++;
        worker.execute(() -> {
            String result = null;
            if (document == expected) {
                try {
                    result = keys.open(activity.getApplicationContext()).run(site, request)
                        .put("id", id).put("ok", true).toString();
                } catch (Exception unavailable) {
                    // Do not return Keystore diagnostics, aliases or input data.
                    result = "{\"id\":\"" + id + "\",\"ok\":false}";
                }
            }
            String response = result;
            main.post(() -> {
                queued--;
                if (response != null && document == expected && allowed(page, site, source, top)) {
                    reply.postMessage(response);
                }
            });
        });
    }

    void clear() {
        invalidate();
        Context context = activity.getApplicationContext();
        PhoneKeys.disableAll(context);
        worker.execute(() -> {
            try {
                keys.open(context).clear();
            } catch (Exception unavailable) {
                main.post(() -> Toast.makeText(context, "未能确认手机密钥已清除，请在电脑账号中心撤销手机授权。",
                    Toast.LENGTH_LONG).show());
            }
        });
    }
}
