package cn.household.hub;

import static android.Manifest.permission.MODIFY_AUDIO_SETTINGS;
import static android.Manifest.permission.RECORD_AUDIO;
import static android.content.pm.PackageManager.PERMISSION_DENIED;
import static android.content.pm.PackageManager.PERMISSION_GRANTED;
import static android.webkit.PermissionRequest.RESOURCE_AUDIO_CAPTURE;
import static org.junit.Assert.*;
import static org.robolectric.Shadows.shadowOf;

import android.app.AlertDialog;
import android.content.ClipData;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Looper;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient.FileChooserParams;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.widget.EditText;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.android.controller.ActivityController;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowActivity.PermissionsRequest;
import org.robolectric.shadows.ShadowActivity.IntentForResult;
import org.robolectric.shadows.ShadowAlertDialog;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class ConnectionsTest {
    private ActivityController<MainActivity> task;
    private MainActivity app;
    private EditText address;

    @Before public void launch() {
        task = Robolectric.buildActivity(MainActivity.class).setup();
        app = task.get();
        address = app.findViewById(R.id.address);
        assertNotNull(address);
    }

    @After public void close() {
        task.pause().stop().destroy();
    }

    @Test public void differentNetworksHaveIndependentDraftsAndRejectMalformedAddresses() {
        address.setText("192.168.1.100");
        app.findViewById(R.id.remote).performClick();
        assertEquals("", address.getText().toString());
        address.setText("http://hub.example.com");
        app.findViewById(R.id.connect).performClick();
        assertNotNull(address.getError());
        assertNull(new Connections(app).last());
        app.findViewById(R.id.lan).performClick();
        assertEquals("192.168.1.100", address.getText().toString());
        assertNull(address.getError());
    }

    @Test public void insecureAccessRequiresAnExplicitConfirmation() {
        address.setText("http://10.10.0.2:8765");
        app.findViewById(R.id.connect).performClick();
        assertNull(new Connections(app).last());
        AlertDialog dialog = ShadowAlertDialog.getLatestAlertDialog();
        assertTrue(dialog.isShowing());
        dialog.getButton(AlertDialog.BUTTON_NEGATIVE).performClick();
        shadowOf(Looper.getMainLooper()).idle();
        assertNull(new Connections(app).last());
    }

    private WebView connect() {
        address.setText("192.168.1.100");
        app.findViewById(R.id.connect).performClick();
        assertEquals("https://192.168.1.100:8766", new Connections(app).last().origin);
        WebView web = app.findViewById(android.R.id.content).findViewWithTag("dashboard");
        assertNotNull(web);
        return web;
    }

    @Test public void notificationShortcutAlwaysReopensTheSavedTasksPage() {
        connect();
        app.onNewIntent(new Intent(TaskPush.OPEN).setData(Uri.parse("https://other.example/#tasks")));
        WebView page = app.findViewById(android.R.id.content).findViewWithTag("dashboard");
        assertEquals("https://192.168.1.100:8766/#tasks", shadowOf(page).getLastLoadedUrl());
    }

    private WebResourceRequest taskLink(boolean gesture, boolean topLevel) {
        return request("household://task-push", "GET", gesture, topLevel, java.util.Collections.emptyMap());
    }

    private static final String TRANSFERS = "https://192.168.1.100:8766/#transfers";
    private static final String SAVE = "household://transfer/25d920f4-2f0d-40c4-8081-ee5136d9974f?name=";
    private static final String SESSION = "__Host-household_session=test-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    private void transferLogin(WebView web) {
        web.loadUrl(TRANSFERS);
        CookieManager.getInstance().setCookie(TRANSFERS, SESSION + "; Secure; Path=/");
        assertTrue(web.getSettings().getUserAgentString().contains("HouseholdTransfer/1"));
    }

    private static final FileChooserParams MULTIPLE = new FileChooserParams() {
        @Override public int getMode() { return MODE_OPEN_MULTIPLE; }
        @Override public String[] getAcceptTypes() { return new String[0]; }
        @Override public boolean isCaptureEnabled() { return false; }
        @Override public CharSequence getTitle() { return null; }
        @Override public String getFilenameHint() { return null; }
        @Override public Intent createIntent() { throw new AssertionError("Use the system document picker"); }
    };

    @Test public void evenWithACookieThePickerRejectsHttpAndRemotePages() {
        WebView web = connect();
        for (Endpoint blocked : new Endpoint[]{Endpoint.parse("192.168.1.100:8765", false),
                Endpoint.parse("home.example.com", true)}) {
            String page = blocked.origin + "/#transfers";
            web.loadUrl(page);
            CookieManager.getInstance().setCookie(page, SESSION + "; Path=/");
            assertFalse(app.transfers.choose(web, blocked, ignored -> {}, MULTIPLE.getMode()));
            app.transfers.save(web, blocked, SAVE + "file");
            assertNull(shadowOf(app).getNextStartedActivityForResult());
        }
    }

    @Test public void onlyTheSignedInTransferPageCanOpenDocumentsAndLogoutCancelsSelection() {
        WebView web = connect();
        Endpoint home = new Connections(app).last();
        List<Uri[]> results = new ArrayList<>();
        web.loadUrl(TRANSFERS);
        assertFalse(web.getWebChromeClient().onShowFileChooser(web, results::add, MULTIPLE));
        transferLogin(web);
        web.loadUrl(home.origin + "/#tasks");
        assertFalse(web.getWebChromeClient().onShowFileChooser(web, results::add, MULTIPLE));
        web.loadUrl(TRANSFERS);
        assertFalse(app.transfers.choose(web, home, results::add, FileChooserParams.MODE_SAVE));
        assertTrue(web.getWebChromeClient().onShowFileChooser(web, results::add, MULTIPLE));
        IntentForResult picker = shadowOf(app).getNextStartedActivityForResult();
        assertEquals(Intent.ACTION_OPEN_DOCUMENT, picker.intent.getAction());
        assertTrue(picker.intent.hasCategory(Intent.CATEGORY_OPENABLE));
        assertTrue(picker.intent.getBooleanExtra(Intent.EXTRA_ALLOW_MULTIPLE, false));
        web.getWebViewClient().shouldInterceptRequest(web, request(home.origin + "/api/logout", "POST", false, false,
                java.util.Collections.emptyMap()));
        app.onActivityResult(picker.requestCode, MainActivity.RESULT_OK,
            new Intent().setData(Uri.parse("content://example/document/stale")));
        assertEquals(1, results.size());
        assertNull(results.get(0));
    }

    @Test public void selectedDocumentsAreReturnedOnlyToTheOriginalSession() {
        WebView web = connect();
        transferLogin(web);
        Endpoint home = new Connections(app).last();
        List<Uri[]> results = new ArrayList<>();
        int mode = FileChooserParams.MODE_OPEN_MULTIPLE;
        Uri a = Uri.parse("content://example/document/one");
        Uri b = Uri.parse("content://example/document/two");
        ClipData files = ClipData.newRawUri("files", a);
        files.addItem(new ClipData.Item(b));
        Intent data = new Intent();
        data.setClipData(files);
        assertTrue(app.transfers.choose(web, home, results::add, mode));
        app.onActivityResult(shadowOf(app).getNextStartedActivityForResult().requestCode, MainActivity.RESULT_OK, data);
        assertArrayEquals(new Uri[] {a, b}, results.get(0));
        assertTrue(app.transfers.choose(web, home, results::add, mode));
        app.onActivityResult(shadowOf(app).getNextStartedActivityForResult().requestCode, MainActivity.RESULT_OK,
            new Intent().setData(Uri.parse("file:///private")));
        assertNull(results.get(1));
        assertTrue(app.transfers.choose(web, home, results::add, mode));
        CookieManager.getInstance().setCookie(TRANSFERS, SESSION.replace("test-", "next-") + "; Secure; Path=/");
        app.onActivityResult(shadowOf(app).getNextStartedActivityForResult().requestCode, MainActivity.RESULT_OK, data);
        assertNull(results.get(2));
    }

    @Test public void savingRequiresAGestureOnTheTransferPageAndNeverIncludesTheSessionInTheIntent() {
        WebView web = connect();
        transferLogin(web);
        String link = SAVE + Uri.encode("验收 + 报告.pdf");
        for (WebResourceRequest blocked : new WebResourceRequest[] {
                request(link, "GET", false, true, java.util.Collections.emptyMap()),
                request(link, "GET", true, false, java.util.Collections.emptyMap()),
                request(link.replace("25d9", "other/"), "GET", true, true, java.util.Collections.emptyMap())}) {
            assertTrue(web.getWebViewClient().shouldOverrideUrlLoading(web, blocked));
            assertNull(shadowOf(app).getNextStartedActivityForResult());
        }
        WebResourceRequest click = request(link, "GET", true, true, java.util.Collections.emptyMap());
        web.loadUrl("https://192.168.1.100:8124/#transfers");
        assertTrue(web.getWebViewClient().shouldOverrideUrlLoading(web, click));
        assertNull(shadowOf(app).getNextStartedActivityForResult());
        web.loadUrl(TRANSFERS);
        assertTrue(web.getWebViewClient().shouldOverrideUrlLoading(web, click));
        IntentForResult picker = shadowOf(app).getNextStartedActivityForResult();
        assertEquals(Intent.ACTION_CREATE_DOCUMENT, picker.intent.getAction());
        assertEquals("验收 + 报告.pdf", picker.intent.getStringExtra(Intent.EXTRA_TITLE));
        assertEquals(1, picker.intent.getExtras().size());
        assertNull(picker.intent.getData());
        app.onActivityResult(picker.requestCode, MainActivity.RESULT_CANCELED, null);
        assertTrue(web.getWebViewClient().shouldOverrideUrlLoading(web,
            request(SAVE + "..%2Fprivate", "GET", true, true, java.util.Collections.emptyMap())));
        picker = shadowOf(app).getNextStartedActivityForResult();
        assertEquals("download", picker.intent.getStringExtra(Intent.EXTRA_TITLE));
    }

    private WebResourceRequest request(String url, String method, boolean gesture, boolean topLevel, Map<String, String> headers) {
        return new WebResourceRequest() {
            @Override public Uri getUrl() { return Uri.parse(url); }
            @Override public boolean isForMainFrame() { return topLevel; }
            @Override public boolean hasGesture() { return gesture; }
            @Override public boolean isRedirect() { return false; }
            @Override public String getMethod() { return method; }
            @Override public Map<String, String> getRequestHeaders() { return headers; }
        };
    }

    @Test public void handoffInvalidatesPendingEnrollmentButPreferencesAndOtherOriginsDoNot() {
        WebView web = connect();
        String origin = new Connections(app).last().origin;
        Map<String, String> change = java.util.Collections.singletonMap("x-household-account-switch", "1");
        int before = TaskPush.generation();
        web.getWebViewClient().shouldInterceptRequest(web, request(origin + "/api/account", "POST", false, false,
            java.util.Collections.emptyMap()));
        web.getWebViewClient().shouldInterceptRequest(web, request("https://192.168.1.100:8124/api/account",
            "POST", false, false, change));
        assertEquals(before, TaskPush.generation());
        for (String path : new String[]{"/api/account", "/api/logout", "/api/app/login"}) {
            web.getWebViewClient().shouldInterceptRequest(web, request(origin + path, "POST", false, false, change));
            assertEquals(++before, TaskPush.generation());
        }
    }

    @Test public void taskNotificationsRequireAHomeGestureNativeConfirmationAndPermission() {
        WebView web = connect();
        shadowOf(app.getApplication()).denyPermissions(android.Manifest.permission.POST_NOTIFICATIONS);
        assertTrue(web.getWebViewClient().shouldOverrideUrlLoading(web, taskLink(false, true)));
        assertTrue(web.getWebViewClient().shouldOverrideUrlLoading(web, taskLink(true, false)));
        web.loadUrl("https://192.168.1.100:8124/");
        assertTrue(web.getWebViewClient().shouldOverrideUrlLoading(web, taskLink(true, true)));
        assertNull(ShadowAlertDialog.getLatestAlertDialog());
        web.loadUrl("https://192.168.1.100:8766/#tasks");
        assertTrue(web.getWebViewClient().shouldOverrideUrlLoading(web, taskLink(true, true)));
        AlertDialog dialog = ShadowAlertDialog.getLatestAlertDialog();
        assertNotNull(dialog);
        assertNull(shadowOf(app).getLastRequestedPermission());
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).performClick();
        shadowOf(Looper.getMainLooper()).idle();
        PermissionsRequest prompt = shadowOf(app).getLastRequestedPermission();
        assertArrayEquals(new String[]{android.Manifest.permission.POST_NOTIFICATIONS}, prompt.requestedPermissions);
        app.onRequestPermissionsResult(prompt.requestCode, prompt.requestedPermissions, new int[]{PERMISSION_DENIED});
        assertNull(TaskPush.current(app));
    }

    @Test public void launcherShortcutCanRecoverEvenWhenTheDashboardIsOffline() {
        WebView web = connect();
        app.onNewIntent(new Intent("cn.household.hub.CONNECTIONS").setData(Uri.parse("https://other.example/")));
        assertEquals(View.INVISIBLE, web.getVisibility());
        assertEquals("https://192.168.1.100:8766", ((EditText) app.findViewById(R.id.address)).getText().toString());
        app.onBackPressed();
        assertEquals(View.VISIBLE, web.getVisibility());
    }

    @Test public void accountShortcutReopensOnlyTheSavedSecureOriginWithoutIdentityOrHistory() {
        WebView first = connect();
        app.onNewIntent(new Intent("cn.household.hub.ACCOUNT").setData(Uri.parse("https://other.example/#account"))
            .putExtra("username", "someone").putExtra("session", "untrusted"));
        WebView next = app.findViewById(android.R.id.content).findViewWithTag("dashboard");
        assertNotSame(first, next);
        assertEquals("https://192.168.1.100:8766/#account", shadowOf(next).getLastLoadedUrl());
        assertEquals("https://192.168.1.100:8766/", new Connections(app).last().initialUrl);
        assertEquals(2, app.getSharedPreferences("dashboard", 0).getAll().size());
    }

    @Test public void cleartextBlocksRecordingAndAccountAccess() {
        address.setText("http://10.10.0.2:8765");
        app.findViewById(R.id.connect).performClick();
        ShadowAlertDialog.getLatestAlertDialog().getButton(AlertDialog.BUTTON_POSITIVE).performClick();
        shadowOf(Looper.getMainLooper()).idle();
        assertNull(app.findViewById(R.id.address));
        WebView web = app.findViewById(android.R.id.content).findViewWithTag("dashboard");
        shadowOf(app.getApplication()).grantPermissions(RECORD_AUDIO);
        Probe mic = new Probe("http://10.10.0.2:8765", RESOURCE_AUDIO_CAPTURE);
        web.getWebChromeClient().onPermissionRequest(mic);
        assertTrue(mic.denied);
        app.onNewIntent(new Intent("cn.household.hub.ACCOUNT"));
        assertNotNull(app.findViewById(R.id.address));
        assertEquals("http://10.10.0.2:8765", new Connections(app).last().origin);
    }

    private static final class Probe extends PermissionRequest {
        final Uri origin;
        final String[] resources;
        String[] granted;
        boolean denied;

        Probe(String origin, String... resources) {
            this.origin = Uri.parse(origin);
            this.resources = resources;
        }
        @Override public Uri getOrigin() { return origin; }
        @Override public String[] getResources() { return resources; }
        @Override public void grant(String[] resources) { assertPending(); granted = resources; }
        @Override public void deny() { assertPending(); denied = true; }
        void assertPending() { assertNull(granted); assertFalse(denied); }
    }

    private Probe requestMic(WebView web) {
        Probe request = new Probe("https://192.168.1.100:8766/", RESOURCE_AUDIO_CAPTURE);
        web.getWebChromeClient().onPermissionRequest(request);
        return request;
    }

    private void answerMicPrompt(int result) {
        PermissionsRequest prompt = shadowOf(app).getLastRequestedPermission();
        assertNotNull(prompt);
        assertArrayEquals(new String[]{RECORD_AUDIO}, prompt.requestedPermissions);
        if (result == PERMISSION_GRANTED) shadowOf(app.getApplication()).grantPermissions(RECORD_AUDIO);
        app.onRequestPermissionsResult(prompt.requestCode, prompt.requestedPermissions, new int[]{result});
    }

    @Test public void declareBothAudioPermissionsButOnlyPromptForRecording() throws Exception {
        List<String> permissions = Arrays.asList(app.getPackageManager()
            .getPackageInfo(app.getPackageName(), PackageManager.GET_PERMISSIONS).requestedPermissions);
        assertTrue(permissions.contains(RECORD_AUDIO));
        assertTrue(permissions.contains(MODIFY_AUDIO_SETTINGS));
        WebView web = connect();
        shadowOf(app.getApplication()).denyPermissions(RECORD_AUDIO);
        Probe first = requestMic(web);
        first.assertPending();
        answerMicPrompt(PERMISSION_GRANTED);
        assertArrayEquals(new String[]{RESOURCE_AUDIO_CAPTURE}, first.granted);
        assertArrayEquals(new String[]{RESOURCE_AUDIO_CAPTURE}, requestMic(web).granted);
    }

    @Test public void denyingThePromptStillAllowsRetryAfterGrantingInSettings() {
        WebView web = connect();
        shadowOf(app.getApplication()).denyPermissions(RECORD_AUDIO);
        Probe denied = requestMic(web);
        denied.assertPending();
        answerMicPrompt(PERMISSION_DENIED);
        assertTrue(denied.denied);
        shadowOf(app.getApplication()).grantPermissions(RECORD_AUDIO);
        assertArrayEquals(new String[]{RESOURCE_AUDIO_CAPTURE}, requestMic(web).granted);
    }

    @Test public void canceledRecordingRequestsNeverReceiveALateGrant() {
        WebView web = connect();
        shadowOf(app.getApplication()).denyPermissions(RECORD_AUDIO);
        Probe canceled = requestMic(web);
        canceled.assertPending();
        web.getWebChromeClient().onPermissionRequestCanceled(canceled);
        answerMicPrompt(PERMISSION_GRANTED);
        canceled.assertPending();
        assertArrayEquals(new String[]{RESOURCE_AUDIO_CAPTURE}, requestMic(web).granted);
    }

    @Test public void backgroundingDeniesPendingAndNewRecordingRequests() {
        WebView web = connect();
        shadowOf(app.getApplication()).denyPermissions(RECORD_AUDIO);
        Probe pending = requestMic(web);
        pending.assertPending();
        task.pause().stop();
        assertTrue(pending.denied);
        answerMicPrompt(PERMISSION_GRANTED);
        assertTrue(requestMic(web).denied);
        task.restart().start().resume();
        assertArrayEquals(new String[]{RESOURCE_AUDIO_CAPTURE}, requestMic(web).granted);
    }

    @Test public void denyUnrelatedOriginsAndCameraAccessEvenDuringAnActiveSession() {
        WebView web = connect();
        shadowOf(app.getApplication()).grantPermissions(RECORD_AUDIO);
        String origin = "https://192.168.1.100:8766";
        for (Probe blocked : new Probe[]{
            new Probe(origin, PermissionRequest.RESOURCE_VIDEO_CAPTURE),
            new Probe(origin, RESOURCE_AUDIO_CAPTURE, PermissionRequest.RESOURCE_VIDEO_CAPTURE),
            new Probe("https://192.168.1.100:8124", RESOURCE_AUDIO_CAPTURE),
            new Probe("https://other.example/", RESOURCE_AUDIO_CAPTURE),
        }) {
            web.getWebChromeClient().onPermissionRequest(blocked);
            assertTrue(blocked.denied);
        }
        web.loadUrl("https://192.168.1.100:8124/");
        assertTrue(requestMic(web).denied);
    }

    @Test public void connectAndReturnToDashboardWithoutReloadingIt() {
        WebView web = connect();
        assertEquals("https://192.168.1.100:8766/", shadowOf(web).getLastLoadedUrl());
        assertTrue(web.getSettings().getJavaScriptEnabled());
        assertTrue(web.getSettings().getDomStorageEnabled());
        assertFalse(web.getSettings().getAllowFileAccess());
        assertFalse(web.getSettings().getAllowContentAccess());
        app.showSettings();
        assertEquals(View.INVISIBLE, web.getVisibility());
        assertEquals("https://192.168.1.100:8766", ((EditText) app.findViewById(R.id.address)).getText().toString());
        app.findViewById(R.id.cancel).performClick();
        assertEquals(View.VISIBLE, web.getVisibility());
        app.fail(web, "无法连接", "请检查地址");
        app.findViewById(R.id.retry).performClick();
        WebView retry = app.findViewById(android.R.id.content).findViewWithTag("dashboard");
        assertNotSame(web, retry);
        assertEquals("https://192.168.1.100:8766/", shadowOf(retry).getLastLoadedUrl());
        app.fail(retry, "无法连接", "请检查地址");
        app.findViewById(R.id.change).performClick();
        assertNotNull(app.findViewById(R.id.address));
    }
}
