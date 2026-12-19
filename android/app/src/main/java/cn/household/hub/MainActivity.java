package cn.household.hub;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Insets;
import android.os.Build;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.view.inputmethod.InputMethodManager;
import android.webkit.CookieManager;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebStorage;
import android.webkit.WebView;
import android.widget.FrameLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import androidx.webkit.WebSettingsCompat;
import androidx.webkit.WebViewFeature;

public final class MainActivity extends Activity {
    private static final int RECORD = 17;
    private static final String CONNECTIONS = "cn.household.hub.CONNECTIONS";
    private static final String ACCOUNT = "cn.household.hub.ACCOUNT";
    private FrameLayout root;
    private Connections connections;
    private View settings;
    private WebView web;
    private Endpoint endpoint;
    private ProgressBar progress;
    private View video;
    private WebChromeClient.CustomViewCallback videoCallback;
    private PermissionRequest mic;
    private boolean stopped;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        root = new FrameLayout(this);
        setContentView(root);
        if (Build.VERSION.SDK_INT >= 33) setRecentsScreenshotEnabled(false);
        else getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            root.setOnApplyWindowInsetsListener((v, insets) -> {
                Insets edges = insets.getInsets(WindowInsets.Type.systemBars()
                    | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                v.setPadding(edges.left, edges.top, edges.right, edges.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        connections = new Connections(this);
        Endpoint last = connections.last();
        if (ACCOUNT.equals(getIntent().getAction())) openAccount();
        else if (last == null || CONNECTIONS.equals(getIntent().getAction())) showSettings();
        else open(last);
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (CONNECTIONS.equals(intent.getAction())) {
            hideVideo();
            showSettings();
        } else if (ACCOUNT.equals(intent.getAction())) {
            openAccount();
        }
    }

    // Use only the saved origin. The dashboard verifies the current session
    // and displays its login, lock or account form before loading private data.
    private void openAccount() {
        Endpoint last = connections.last();
        if (last == null || !last.secure) {
            showSettings();
            Toast.makeText(this, "请先连接 HTTPS 看板，再打开管家账号。", Toast.LENGTH_LONG).show();
            return;
        }
        open(last, true);
    }

    private void bars(boolean dashboard) {
        int color = getColor(dashboard ? R.color.night : R.color.paper);
        root.setBackgroundColor(color);
        getWindow().setStatusBarColor(color);
        getWindow().setNavigationBarColor(color);
        root.setSystemUiVisibility(dashboard ? 0 :
            View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
    }

    void showSettings() {
        if (settings != null) return;
        if (web != null) {
            web.setVisibility(View.INVISIBLE);
            web.onPause();
            denyMic();
        }
        bars(false);
        settings = connections.screen(web != null);
        root.addView(settings);
    }

    private void removeSettings() {
        getSystemService(InputMethodManager.class).hideSoftInputFromWindow(root.getWindowToken(), 0);
        if (settings != null) root.removeView(settings);
        settings = null;
    }

    void closeSettings() {
        if (web == null) { finish(); return; }
        removeSettings();
        bars(true);
        web.setVisibility(View.VISIBLE);
        web.onResume();
    }

    void clearLogin() {
        removeSettings();
        if (web != null) web.clearCache(true);
        disposeWeb();
        WebStorage.getInstance().deleteAllData();
        CookieManager.getInstance().removeAllCookies(cleared -> {
            CookieManager.getInstance().flush();
            if (!isFinishing() && !isDestroyed()) showSettings();
        });
    }

    void open(Endpoint destination) {
        open(destination, false);
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void open(Endpoint destination, boolean account) {
        removeSettings();
        disposeWeb();
        root.removeAllViews();
        // Keep only the root URL for retries; pairing links are single-use.
        endpoint = Endpoint.parse(destination.origin, destination.remote);
        bars(true);
        web = new WebView(this);
        web.setTag("dashboard");
        web.setSaveEnabled(false);
        web.setBackgroundColor(getColor(R.color.night));
        WebSettings config = web.getSettings();
        config.setJavaScriptEnabled(true);
        config.setDomStorageEnabled(true);
        config.setAllowFileAccess(false);
        config.setAllowContentAccess(false);
        config.setGeolocationEnabled(false);
        config.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        config.setUserAgentString(config.getUserAgentString() + " HouseholdAndroid/1");
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);
        if (endpoint.remote) {
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_AUTHENTICATION)) {
                fail(web, "需要更新系统 WebView", "公网登录需要通行密钥。请更新 Android System WebView 和系统凭据服务后再试。");
                return;
            }
            WebSettingsCompat.setWebAuthenticationSupport(config, WebSettingsCompat.WEB_AUTHENTICATION_SUPPORT_FOR_APP);
        }
        web.setWebViewClient(new DashboardClient(this, endpoint));
        web.setWebChromeClient(new MediaClient(web));
        root.addView(web);
        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progress.setProgressTintList(getColorStateList(android.R.color.holo_green_light));
        int height = Math.round(3 * getResources().getDisplayMetrics().density);
        root.addView(progress, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, height, Gravity.TOP));
        web.loadUrl(account ? endpoint.origin + "/#account" : destination.initialUrl);
    }

    boolean active(WebView view) {
        return view == web && view != null && settings == null && !isFinishing() && !isDestroyed();
    }

    void fail(WebView source, String title, String message) {
        if (source == null || source != web) return;
        boolean editing = settings != null;
        disposeWeb();
        bars(false);
        if (editing) {
            settings.findViewById(R.id.cancel).setVisibility(View.GONE);
            return;
        }
        root.removeAllViews();
        View panel = getLayoutInflater().inflate(R.layout.error, root, false);
        ((TextView) panel.findViewById(R.id.headline)).setText(title);
        ((TextView) panel.findViewById(R.id.message)).setText(message);
        panel.findViewById(R.id.retry).setOnClickListener(v -> open(endpoint));
        panel.findViewById(R.id.change).setOnClickListener(v -> showSettings());
        root.addView(panel);
    }

    private void disposeWeb() {
        denyMic();
        hideVideo();
        if (web == null) return;
        WebView old = web;
        web = null;
        root.removeView(old);
        if (progress != null) root.removeView(progress);
        progress = null;
        old.destroy();
    }

    @Override public void onBackPressed() {
        if (video != null) { hideVideo(); return; }
        if (settings != null) { closeSettings(); return; }
        if (web == null) { showSettings(); return; }
        if (!endpoint.isDashboard(web.getUrl())) { showSettings(); return; }
        WebView current = web;
        // A locked account must stay locked. Only change the current document's
        // tab, never restore a page from an earlier member's WebView history.
        current.evaluateJavascript("(()=>{if(!document.querySelector('a.brand'))return null;"
            + "const d=[...document.querySelectorAll('dialog[open]')].pop();"
            + "if(!d)return false;if(d.dispatchEvent(new Event('cancel',{cancelable:true})))d.close();"
            + "else if(d.id==='account-dialog')return 1;return true})()",
            handled -> {
                if (!active(current) || "true".equals(handled)) return;
                if ("1".equals(handled)) { moveTaskToBack(true); return; }
                if (!"false".equals(handled)) { showSettings(); return; }
                if (endpoint.isHome(current.getUrl()) && current.getUrl().contains("#")
                        && !current.getUrl().endsWith("#devices")) current.evaluateJavascript("location.replace('/#devices')", null);
                else moveTaskToBack(true);
            });
    }

    private boolean canRecord(PermissionRequest request) {
        return active(web) && !stopped && endpoint.secure
            && endpoint.isDashboard(web.getUrl()) && endpoint.isDashboard(request.getOrigin().toString());
    }

    private void denyMic() {
        if (mic != null) { mic.deny(); mic = null; }
    }

    @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(code, permissions, results);
        if (code != RECORD || mic == null) return;
        if (results.length == 1 && results[0] == PackageManager.PERMISSION_GRANTED && canRecord(mic)) {
            mic.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
            mic = null;
        } else {
            denyMic();
            Toast.makeText(this, "可在系统设置中允许麦克风，也可以继续打字。", Toast.LENGTH_LONG).show();
        }
    }

    private final class MediaClient extends WebChromeClient {
        private final WebView owner;
        MediaClient(WebView owner) { this.owner = owner; }

        @Override public void onProgressChanged(WebView view, int percent) {
            if (view != web || progress == null) return;
            progress.setVisibility(percent >= 100 ? View.GONE : View.VISIBLE);
            progress.setProgress(percent);
        }

        @Override public void onPermissionRequest(PermissionRequest request) {
            String[] resources = request.getResources();
            if (owner != web || mic != null || !canRecord(request) || resources.length != 1
                    || !PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resources[0])) {
                request.deny();
            } else if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
            } else {
                mic = request;
                requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, RECORD);
            }
        }

        @Override public void onPermissionRequestCanceled(PermissionRequest request) {
            if (mic == request) mic = null;
        }

        @Override public void onShowCustomView(View view, CustomViewCallback callback) {
            if (!active(owner) || video != null || !endpoint.isDashboard(owner.getUrl())) {
                callback.onCustomViewHidden();
                return;
            }
            video = view;
            videoCallback = callback;
            root.addView(view);
        }

        @Override public void onHideCustomView() {
            if (owner == web) hideVideo();
        }
    }

    private void hideVideo() {
        if (video == null) return;
        root.removeView(video);
        video = null;
        WebChromeClient.CustomViewCallback callback = videoCallback;
        videoCallback = null;
        callback.onCustomViewHidden();
    }

    @Override protected void onStop() {
        stopped = true;
        if (web != null) {
            hideVideo();
            denyMic();
            web.setVisibility(View.INVISIBLE);
            web.onPause();
            CookieManager.getInstance().flush();
        }
        super.onStop();
    }

    @Override protected void onStart() {
        super.onStart();
        stopped = false;
        if (web != null && settings == null) {
            web.setVisibility(View.VISIBLE);
            web.onResume();
        }
    }

    @Override protected void onDestroy() {
        disposeWeb();
        super.onDestroy();
    }
}
