package cn.household.hub;

import static org.junit.Assert.*;
import static org.robolectric.Shadows.shadowOf;

import android.Manifest;
import android.app.Application;
import android.app.KeyguardManager;
import android.app.Notification;
import android.app.NotificationManager;
import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.Intent;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.cert.Certificate;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class TaskPushTest {
    private static final String ORIGIN = "https://192.168.1.100:8766";
    private static final String TOKEN = "test-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    private static final String ITEMS = "{\"items\":[{\"id\":6,\"title\":\"今日天气\",\"summary\":\"今晚有雨\"}]}";
    private Application app;
    private NotificationManager manager;
    private JobScheduler scheduler;

    private static class Response extends HttpsURLConnection {
        final ByteArrayOutputStream payload = new ByteArrayOutputStream();
        final String response;

        Response(URL url, int code, String response) {
            super(url);
            this.responseCode = code;
            this.response = response;
        }

        @Override public void connect() {}
        @Override public void disconnect() {}
        @Override public boolean usingProxy() { return false; }
        @Override public int getResponseCode() { return responseCode; }
        @Override public OutputStream getOutputStream() { return payload; }
        @Override public InputStream getInputStream() {
            return new ByteArrayInputStream(response.getBytes(StandardCharsets.UTF_8));
        }
        @Override public String getCipherSuite() { return ""; }
        @Override public Certificate[] getLocalCertificates() { return null; }
        @Override public Certificate[] getServerCertificates() { return null; }
    }

    @Before public void setup() {
        app = RuntimeEnvironment.getApplication();
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS);
        manager = app.getSystemService(NotificationManager.class);
        scheduler = app.getSystemService(JobScheduler.class);
        shadowOf(manager).setNotificationsEnabled(true);
    }

    private TaskFeed.Subscription example() {
        return new TaskFeed.Subscription(ORIGIN, TOKEN, 5, System.currentTimeMillis() + 3600_000);
    }

    private void start() {
        assertTrue(TaskPush.enable(app, example(), TaskPush.generation()));
    }

    @Test public void cookieExchangeAndBearerRequestsStaySeparateAndSameOrigin() throws Exception {
        String cookie = "__Host-household_session=" + TOKEN;
        assertEquals(cookie, TaskPushDialog.sessionCookie("ha=private; " + cookie + "; other=unrelated"));
        assertNull(TaskPushDialog.sessionCookie("household_session=" + TOKEN));
        assertNull(TaskPushDialog.sessionCookie(null));
        String expires = Instant.now().plusSeconds(3600).toString();
        List<Response> calls = new ArrayList<>();
        TaskFeed feed = new TaskFeed(url -> {
            String[] replies = {"{\"authenticated\":true,\"sessionStamp\":\"current\"}",
                "{\"token\":\"" + TOKEN + "\",\"after\":5,\"expiresAt\":\"" + expires + "\"}", ITEMS, "{\"ok\":true}"};
            Response connection = new Response(url, 200, replies[calls.size()]);
            calls.add(connection);
            return connection;
        });
        TaskFeed.Subscription result = feed.subscribe(ORIGIN, "login=example");
        assertEquals(5, result.after);
        assertEquals(6, feed.read(result, true).getJSONObject(0).getLong("id"));
        feed.revoke(result);
        assertEquals(4, calls.size());
        for (int i = 0; i < calls.size(); i++) {
            Response request = calls.get(i);
            assertFalse(request.getInstanceFollowRedirects());
            assertEquals(i < 2 ? "login=example" : null, request.getRequestProperty("Cookie"));
            assertEquals(i < 2 ? null : "Bearer " + TOKEN, request.getRequestProperty("Authorization"));
            assertEquals(i == 0 ? "GET" : "POST", request.getRequestMethod());
            if (i > 0) assertEquals(ORIGIN, request.getRequestProperty("Origin"));
            String path = i == 0 ? "/api/session" : i == 1 ? "/api/task-push" : "/api/task-feed";
            assertEquals(ORIGIN + path, request.getURL().toString());
        }
        assertEquals("current", calls.get(1).getRequestProperty("X-Dashboard-Session"));
        assertEquals("subscribe", new JSONObject(calls.get(1).payload.toString()).getString("action"));
        assertTrue(new JSONObject(calls.get(2).payload.toString()).getBoolean("wait"));
        assertEquals(5, new JSONObject(calls.get(2).payload.toString()).getLong("after"));
        assertEquals("revoke", new JSONObject(calls.get(3).payload.toString()).getString("action"));
    }

    @Test public void rejectsForeignOriginsInvalidTokensAndRedirects() {
        TaskFeed feed = new TaskFeed(url -> new Response(url, 302, ITEMS));
        for (String origin : new String[]{"http://192.168.1.100:8765", "https://example.com", ORIGIN + "/path"}) {
            assertThrows(IllegalArgumentException.class, () -> feed.subscribe(origin, "x"));
        }
        assertThrows(IllegalArgumentException.class, () -> new TaskFeed.Subscription(ORIGIN, "x", 0, 1));
        assertThrows(IOException.class, () -> feed.read(example(), false));
    }

    @Test public void renewedLoginMustProveTheSameAccountBeforeResumingTheOldCursor() throws Exception {
        start();
        TaskFeed old = new TaskFeed(url -> {
            TaskPush.pauseForLogin(app);
            return new Response(url, 200, ITEMS);
        });
        assertFalse(TaskPush.receive(app, old, true));
        assertNull(shadowOf(manager).getNotification(TaskPush.RESULTS, 6));
        assertNull(scheduler.getPendingJob(TaskPush.JOB_ID));
        assertFalse(TaskPush.resume(app));
        int pending = TaskPush.generation();
        assertFalse(TaskPush.receive(app, new TaskFeed(url -> { throw new AssertionError(); }), false));
        List<Response> calls = new ArrayList<>();
        TaskFeed verified = new TaskFeed(url -> {
            Response reply = calls.isEmpty()
                ? new Response(url, 200, "{\"authenticated\":true,\"sessionStamp\":\"new\"}")
                : new Response(url, 200, "{\"ok\":true}");
            calls.add(reply);
            return reply;
        });
        verified.check(TaskPush.current(app), "session=renewed");
        Response request = calls.get(1);
        assertEquals(ORIGIN + "/api/task-push", request.getURL().toString());
        assertEquals("session=renewed", request.getRequestProperty("Cookie"));
        assertEquals("Bearer " + TOKEN, request.getRequestProperty("Authorization"));
        assertEquals("new", request.getRequestProperty("X-Dashboard-Session"));
        assertEquals("check", new JSONObject(request.payload.toString()).getString("action"));
        assertTrue(TaskPush.confirmLogin(app, pending));
        assertFalse(TaskPush.paused(app));
        assertNotNull(scheduler.getPendingJob(TaskPush.JOB_ID));
        assertEquals(5, TaskPush.current(app).after);
        assertTrue(TaskPush.receive(app, new TaskFeed(url -> new Response(url, 200, ITEMS)), false));
        assertNotNull(shadowOf(manager).getNotification(TaskPush.RESULTS, 6));
        TaskPush.pauseForLogin(app);
        assertNull(shadowOf(manager).getNotification(TaskPush.RESULTS, 6));
        assertFalse(TaskPush.confirmLogin(app, pending));
        TaskFeed different = new TaskFeed(url -> url.getPath().equals("/api/session")
            ? new Response(url, 200, "{\"authenticated\":true,\"sessionStamp\":\"other\"}")
            : new Response(url, 403, "{}"));
        assertThrows(TaskFeed.Rejected.class, () -> different.check(example(), "session=other"));
        assertTrue(TaskPush.paused(app));
    }

    @Test public void deliverySurvivesRestartAndSkipsRepeatedIdsAndRevokedSubscriptions() throws Exception {
        start();
        JobInfo backup = scheduler.getPendingJob(TaskPush.JOB_ID);
        assertTrue(backup.isPersisted());
        assertTrue(backup.isPeriodic());
        assertEquals(TaskCatchUp.class.getName(), backup.getService().getClassName());
        assertEquals(TaskListener.class.getName(), shadowOf(app).getNextStartedService().getComponent().getClassName());
        TaskFeed feed = new TaskFeed(url -> new Response(url, 200, ITEMS));
        assertTrue(TaskPush.receive(app, feed, false));
        Notification result = shadowOf(manager).getNotification(TaskPush.RESULTS, 6);
        assertEquals("今日天气", result.extras.getCharSequence(Notification.EXTRA_TITLE));
        assertEquals("今晚有雨", result.extras.getCharSequence(Notification.EXTRA_TEXT));
        assertEquals(Notification.VISIBILITY_PRIVATE, result.visibility);
        assertFalse(result.publicVersion.extras.toString().contains("天气"));
        Intent launch = shadowOf(result.contentIntent).getSavedIntent();
        assertEquals(TaskPush.OPEN, launch.getAction());
        assertNull(launch.getExtras());
        assertEquals(6, TaskPush.current(app).after);
        manager.cancel(TaskPush.RESULTS, 6);
        assertTrue(TaskPush.receive(app, feed, true));
        assertNull(shadowOf(manager).getNotification(TaskPush.RESULTS, 6));
        TaskFeed denied = new TaskFeed(url -> new Response(url, 401, ""));
        assertFalse(TaskPush.receive(app, denied, true));
        assertNull(TaskPush.current(app));
        assertNull(scheduler.getPendingJob(TaskPush.JOB_ID));
    }

    @Test public void lockScreenHidesSensitiveContentsAndRevocationClearsTheNotification() throws Exception {
        start();
        shadowOf(app.getSystemService(KeyguardManager.class)).setIsDeviceLocked(true);
        TaskFeed networkDown = new TaskFeed(url -> { throw new IOException(); });
        assertThrows(IOException.class, () -> TaskPush.receive(app, networkDown, true));
        assertEquals(5, TaskPush.current(app).after);
        assertTrue(TaskPush.receive(app, new TaskFeed(url -> new Response(url, 200, ITEMS)), true));
        Notification result = shadowOf(manager).getNotification(TaskPush.RESULTS, 6);
        assertFalse(result.extras.toString().contains("有雨"));
        assertFalse(result.extras.toString().contains("天气"));
        assertFalse(TaskPush.receive(app, new TaskFeed(url -> new Response(url, 410, "")), false));
        assertNull(shadowOf(manager).getNotification(TaskPush.RESULTS, 6));
    }

    @Test public void disabledNotificationsOrAccountChangesInvalidateLateResults() throws Exception {
        int before = TaskPush.generation();
        TaskPush.disable(app);
        assertFalse(TaskPush.enable(app, example(), before));
        shadowOf(manager).setNotificationsEnabled(false);
        assertFalse(TaskPush.enable(app, example(), TaskPush.generation()));
        shadowOf(manager).setNotificationsEnabled(true);
        start();
        TaskFeed late = new TaskFeed(url -> {
            app.getSharedPreferences("task-push", 0).edit().putString("token", TOKEN.replace('a', 'b')).apply();
            return new Response(url, 200, ITEMS);
        });
        assertFalse(TaskPush.receive(app, late, true));
        assertNull(shadowOf(manager).getNotification(TaskPush.RESULTS, 6));
        assertEquals(5, TaskPush.current(app).after);
    }
}
