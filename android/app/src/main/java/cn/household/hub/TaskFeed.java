package cn.household.hub;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Only interactive enrollment and account verification use cookies, never the background connection. */
final class TaskFeed {
    static final String APP = "HouseholdAndroid/1 HouseholdTaskPush/1";
    private static final String FEED = "/api/task-feed";

    interface Transport {
        HttpsURLConnection open(URL url) throws IOException;
    }

    static final class Rejected extends IOException {}

    static final class Subscription {
        final String origin;
        final String token;
        final long after;
        final long expires;

        Subscription(String origin, String token, long after, long expires) {
            if (!token.matches("[a-zA-Z0-9_-]{43}") || after < 0 || expires <= 0) {
                throw new IllegalArgumentException();
            }
            this.origin = homeOrigin(origin);
            this.token = token;
            this.after = after;
            this.expires = expires;
        }
    }

    private static String homeOrigin(String origin) {
        Endpoint site = Endpoint.parse(origin, false);
        if (!site.secure || !site.origin.equals(origin)) throw new IllegalArgumentException();
        return origin;
    }

    private final Transport transport;

    TaskFeed() {
        this(url -> (HttpsURLConnection) url.openConnection());
    }

    TaskFeed(Transport transport) {
        this.transport = transport;
    }

    private String sessionStamp(String origin, String cookie) throws IOException, JSONException {
        if (cookie == null || cookie.isEmpty()) throw new Rejected();
        JSONObject session = request(origin, "/api/session", cookie, null, null);
        if (!session.optBoolean("authenticated") || session.optBoolean("remote")) throw new Rejected();
        return session.getString("sessionStamp");
    }

    void check(Subscription subscription, String cookie) throws IOException, JSONException {
        String stamp = sessionStamp(subscription.origin, cookie);
        JSONObject result = request(subscription.origin, "/api/task-push", cookie, subscription.token,
            new JSONObject().put("action", "check").put("sessionStamp", stamp));
        if (!result.optBoolean("ok")) throw new Rejected();
    }

    Subscription subscribe(String origin, String cookie) throws IOException, JSONException {
        String stamp = sessionStamp(origin, cookie);
        JSONObject data = request(origin, "/api/task-push", cookie, null,
            new JSONObject().put("action", "subscribe").put("sessionStamp", stamp));
        return new Subscription(origin, data.getString("token"), data.getLong("after"),
            Instant.parse(data.getString("expiresAt")).toEpochMilli());
    }

    JSONArray read(Subscription subscription, boolean wait) throws IOException, JSONException {
        JSONObject data = new JSONObject().put("after", subscription.after).put("wait", wait);
        return request(subscription.origin, FEED, null, subscription.token, data).getJSONArray("items");
    }

    void revoke(Subscription subscription) {
        try {
            request(subscription.origin, FEED, null, subscription.token, new JSONObject().put("action", "revoke"));
        } catch (IOException | JSONException | RuntimeException ignored) {
            // Local removal is unconditional, including while away from the LAN.
        }
    }

    private JSONObject request(String origin, String path, String cookie, String token, JSONObject body)
            throws IOException, JSONException {
        HttpsURLConnection connection = transport.open(new URL(homeOrigin(origin) + path));
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setConnectTimeout(8000);
            connection.setReadTimeout(body != null && body.optBoolean("wait") ? 35000 : 12000);
            connection.setRequestProperty("User-Agent", APP);
            connection.setRequestProperty("Accept", "application/json");
            if (cookie != null) connection.setRequestProperty("Cookie", cookie);
            if (token != null) connection.setRequestProperty("Authorization", "Bearer " + token);
            if (body != null) {
                byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
                connection.setRequestMethod("POST");
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", "application/json");
                connection.setRequestProperty("Origin", origin);
                if (body.has("sessionStamp")) {
                    connection.setRequestProperty("X-Dashboard-Session", body.getString("sessionStamp"));
                }
                connection.setFixedLengthStreamingMode(bytes.length);
                try (OutputStream out = connection.getOutputStream()) {
                    out.write(bytes);
                }
            }
            int code = connection.getResponseCode();
            if (code == 401 || code == 403 || code == 410) throw new Rejected();
            if (code != 200) throw new IOException();
            try (InputStream input = connection.getInputStream()) {
                ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                byte[] buffer = new byte[4096];
                int count;
                while ((count = input.read(buffer)) != -1) {
                    if (bytes.size() + count > 512 * 1024) throw new IOException();
                    bytes.write(buffer, 0, count);
                }
                return new JSONObject(bytes.toString("UTF-8"));
            }
        } finally {
            connection.disconnect();
        }
    }
}
