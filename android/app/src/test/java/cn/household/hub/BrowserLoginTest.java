package cn.household.hub;

import static org.junit.Assert.*;
import static org.robolectric.Shadows.shadowOf;

import android.app.AlertDialog;
import android.content.Intent;
import android.net.Uri;
import android.os.Looper;
import android.webkit.WebMessage;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.widget.EditText;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.Base64;
import java.util.Collections;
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
import org.robolectric.annotation.Implementation;
import org.robolectric.annotation.Implements;
import org.robolectric.shadow.api.Shadow;
import org.robolectric.shadows.ShadowAlertDialog;
import org.robolectric.shadows.ShadowWebView;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35, shadows = BrowserLoginTest.Receiver.class)
public class BrowserLoginTest {
    private static final String ORIGIN = "https://home.example.com:8443";
    private static final String START = "household://browser-login";
    private static final String CALLBACK = "cn.household.hub://login/";
    private static final String CODE = "abcdefghijklmnopqrstuvwxyz0123456789abcdefg";
    private ActivityController<MainActivity> task;
    private MainActivity app;
    private WebView page;
    private Receiver receiver;

    @Implements(WebView.class)
    public static class Receiver extends ShadowWebView {
        int count;
        String message;
        Uri origin;

        @Implementation protected void postWebMessage(WebMessage value, Uri target) {
            count++;
            message = value.getData();
            origin = target;
        }
    }

    @Before public void launch() {
        task = Robolectric.buildActivity(MainActivity.class).setup();
        app = task.get();
        app.findViewById(R.id.remote).performClick();
        ((EditText) app.findViewById(R.id.address)).setText(ORIGIN);
        app.findViewById(R.id.connect).performClick();
        page = app.findViewById(android.R.id.content).findViewWithTag("dashboard");
        assertNotNull(page);
        receiver = Shadow.extract(page);
    }

    @After public void close() {
        task.pause().stop().destroy();
    }

    private WebResourceRequest request(String url, String method, boolean gesture, boolean main, boolean redirect) {
        return new WebResourceRequest() {
            @Override public Uri getUrl() { return Uri.parse(url); }
            @Override public boolean isForMainFrame() { return main; }
            @Override public boolean hasGesture() { return gesture; }
            @Override public boolean isRedirect() { return redirect; }
            @Override public String getMethod() { return method; }
            @Override public Map<String, String> getRequestHeaders() { return Collections.emptyMap(); }
        };
    }

    private void click() {
        assertTrue(page.getWebViewClient().shouldOverrideUrlLoading(page, request(START, "GET", true, true, false)));
    }

    private String[] start() {
        click();
        AlertDialog dialog = ShadowAlertDialog.getLatestAlertDialog();
        assertTrue(dialog.isShowing());
        assertNull(shadowOf(app).getNextStartedActivity());
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).performClick();
        shadowOf(Looper.getMainLooper()).idle();
        Intent browser = shadowOf(app).getNextStartedActivity();
        assertEquals(Intent.ACTION_VIEW, browser.getAction());
        assertTrue(browser.hasCategory(Intent.CATEGORY_BROWSABLE));
        assertNull(browser.getExtras());
        String target = browser.getDataString();
        assertTrue(target.startsWith(ORIGIN + "/#app-login="));
        String[] parts = target.substring((ORIGIN + "/#app-login=").length()).split("\\.", -1);
        assertEquals(2, parts.length);
        for (String part : parts) assertTrue(part.matches("[a-zA-Z0-9_-]{43}"));
        assertNotEquals(parts[0], parts[1]);
        String text = shadowOf(dialog).getMessage().toString();
        assertTrue(text.contains(ORIGIN));
        assertTrue(text.contains(parts[1].substring(0, 6)));
        assertFalse(text.contains(parts[0]));
        return parts;
    }

    private void callback(String uri) {
        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(uri));
        app.onNewIntent(intent);
        assertNull(intent.getData());
        assertNull(app.getIntent().getData());
    }

    @Test public void deliversOnceOnResumeWithTheOriginalOriginAndVerifier() throws Exception {
        assertTrue(page.getSettings().getUserAgentString().contains(" HouseholdBrowserLogin/1"));
        String[] parts = start();
        task.pause().stop();
        String uri = CALLBACK + parts[0] + "/" + CODE;
        callback(uri);
        callback(uri.substring(0, uri.length() - 1) + "w");
        assertEquals(0, receiver.count);
        task.restart().start().resume();
        assertEquals(1, receiver.count);
        assertEquals(ORIGIN, receiver.origin.toString());
        JSONObject sent = new JSONObject(receiver.message);
        assertEquals(4, sent.length());
        assertEquals("household-browser-login", sent.getString("type"));
        assertEquals(parts[0], sent.getString("state"));
        assertEquals(CODE, sent.getString("code"));
        String verifier = sent.getString("verifier");
        assertTrue(verifier.matches("[a-zA-Z0-9_-]{43}"));
        assertNotEquals(parts[0], verifier);
        assertEquals(parts[1], Base64.getUrlEncoder().withoutPadding().encodeToString(
                MessageDigest.getInstance("SHA-256").digest(verifier.getBytes(StandardCharsets.US_ASCII))));
        callback(uri);
        assertEquals(1, receiver.count);
        assertEquals(ORIGIN + "/", page.getUrl());
        assertEquals(2, app.getSharedPreferences("dashboard", 0).getAll().size());
        assertEquals(ORIGIN, new Connections(app).last().origin);
    }

    @Test public void requiresAnActiveSavedRemoteRootGestureAndConfirmation() {
        for (WebResourceRequest blocked : new WebResourceRequest[]{
                request(START, "GET", false, true, false),
                request(START, "GET", true, false, false),
                request(START, "GET", true, true, true),
                request(START, "POST", true, true, false),
                request(START + "?origin=https://other.example.com", "GET", true, true, false)}) {
            assertTrue(page.getWebViewClient().shouldOverrideUrlLoading(page, blocked));
        }
        for (String url : new String[]{ORIGIN + "/#pair=abc", ORIGIN + "/?login", ORIGIN + "/devices",
                "https://home.example.com/", "https://other.example.com:8443/"}) {
            page.loadUrl(url);
            click();
        }
        page.loadUrl(ORIGIN + "/");
        task.pause();
        click();
        task.resume();
        app.showSettings();
        click();
        app.closeSettings();
        assertNull(ShadowAlertDialog.getLatestAlertDialog());
        click();
        ShadowAlertDialog.getLatestAlertDialog().getButton(AlertDialog.BUTTON_NEGATIVE).performClick();
        shadowOf(Looper.getMainLooper()).idle();
        assertNull(shadowOf(app).getNextStartedActivity());
        app.open(Endpoint.parse("https://other.example.com:8443", true));
        page = app.findViewById(android.R.id.content).findViewWithTag("dashboard");
        click();
        assertFalse(ShadowAlertDialog.getLatestAlertDialog().isShowing());
    }

    @Test public void rejectsForgedOrRewrittenCallbacksAndOldAttempts() {
        String[] previous = start();
        String[] current = start();
        assertNotEquals(previous[0], current[0]);
        assertNotEquals(previous[1], current[1]);
        String path = current[0] + "/" + CODE;
        for (String invalid : new String[]{CALLBACK + previous[0] + "/" + CODE, CALLBACK + path + "?query",
                CALLBACK + path + "#extra", CALLBACK + path + "/", CALLBACK + path.substring(1),
                CALLBACK + path.replace("/", "%2F"), CALLBACK + path + "a",
                "cn.household.hub://user@login/" + path, "cn.household.hub://login:8443/" + path,
                "cn.household.hub://Login/" + path, "household://login/" + path}) {
            callback(invalid);
        }
        assertEquals(0, receiver.count);
        callback(CALLBACK + path);
        assertEquals(1, receiver.count);
    }

    @Test public void rejectsExpiredNavigatedSignedOutAndSwitchedAttempts() {
        String expired = start()[0];
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMinutes(3));
        callback(CALLBACK + expired + "/" + CODE);
        String reloaded = start()[0];
        page.getWebViewClient().onPageStarted(page, ORIGIN + "/", null);
        callback(CALLBACK + reloaded + "/" + CODE);
        String history = start()[0];
        page.getWebViewClient().doUpdateVisitedHistory(page, ORIGIN + "/#account", false);
        callback(CALLBACK + history + "/" + CODE);
        String logout = start()[0];
        page.getWebViewClient().shouldInterceptRequest(page,
            request(ORIGIN + "/api/logout", "POST", false, false, false));
        shadowOf(Looper.getMainLooper()).idle();
        callback(CALLBACK + logout + "/" + CODE);
        String switched = start()[0];
        app.showSettings();
        app.closeSettings();
        callback(CALLBACK + switched + "/" + CODE);
        String moved = start()[0];
        page.loadUrl("https://other.example.com:8443/");
        callback(CALLBACK + moved + "/" + CODE);
        assertEquals(0, receiver.count);
    }

    @Test public void coldCallbackCannotRecreateTheLoginOrSelectAnEndpoint() {
        Intent cold = new Intent(Intent.ACTION_VIEW, Uri.parse(CALLBACK + CODE + "/" + CODE));
        ActivityController<MainActivity> other = Robolectric.buildActivity(MainActivity.class, cold).create();
        assertNull(other.get().getIntent().getData());
        assertTrue(other.get().isFinishing());
        assertEquals(ORIGIN, new Connections(app).last().origin);
        other.destroy();
    }
}
