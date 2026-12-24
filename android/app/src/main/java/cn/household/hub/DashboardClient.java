package cn.household.hub;

import android.graphics.Bitmap;
import android.net.http.SslError;
import android.webkit.CookieManager;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.SslErrorHandler;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;
import java.io.ByteArrayInputStream;

final class DashboardClient extends WebViewClient {
    private final MainActivity activity;
    private final Endpoint site;

    DashboardClient(MainActivity activity, Endpoint site) {
        this.activity = activity;
        this.site = site;
    }

    @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
        String target = request.getUrl().toString();
        if (site.allows(target)) {
            if (request.isForMainFrame()) activity.browserLogin.cancel(view);
            return false;
        }
        if (activity.active(view) && request.isForMainFrame() && request.hasGesture()) {
            if ("household://browser-login".equals(target) && !request.isRedirect()
                    && "GET".equals(request.getMethod())) {
                activity.browserLogin.start(view, site);
            } else if (("household://connection".equals(target) || "household://connection/".equals(target))
                    && site.isDashboard(view.getUrl())) {
                activity.showSettings();
            } else if (("household://task-push".equals(target) || "household://task-push/".equals(target))
                    && !site.remote && site.secure && site.isHome(view.getUrl())) {
                activity.showTaskPush(view, site);
            } else if (target.startsWith("household://transfer/") && !request.isRedirect()
                    && "GET".equals(request.getMethod())) {
                activity.transfers.save(view, site, target);
            } else {
                Toast.makeText(activity, "仅打开已选入口。如需公网配对，请在「外出」粘贴配对链接。", Toast.LENGTH_LONG).show();
            }
        }
        return true;
    }

    @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        if (site.remote && "POST".equals(request.getMethod()) && site.isDashboard(request.getUrl().toString())) {
            String path = request.getUrl().getPath();
            if ("/api/logout".equals(path) || "/api/remote/login/verify".equals(path)) {
                view.post(() -> activity.browserLogin.cancel(view));
            }
        }
        // Remove previously delivered results before an account hand-off. Preference saves
        // also POST to /api/account and do not carry the switch header.
        if (site.secure && !site.remote && "POST".equals(request.getMethod())
                && site.isDashboard(request.getUrl().toString())) {
            String path = request.getUrl().getPath();
            if ("/api/app/login".equals(path)) {
                activity.transfers.cancel();
                TaskPush.pauseForLogin(activity.getApplicationContext());
            } else if ("/api/logout".equals(path) ||
                    ("/api/account".equals(path) && request.getRequestHeaders().entrySet().stream().anyMatch(
                        header -> "X-Household-Account-Switch".equalsIgnoreCase(header.getKey()) && "1".equals(header.getValue())))) {
                activity.transfers.cancel();
                TaskPush.disable(activity.getApplicationContext());
            }
        }
        if (site.allows(request.getUrl().toString())) return null;
        // Generated media and inline graphics never initiate a network request.
        String scheme = request.getUrl().getScheme();
        if (!request.isForMainFrame() && ("blob".equals(scheme) || "data".equals(scheme))) return null;
        return new WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", null,
            new ByteArrayInputStream(new byte[0]));
    }

    @Override public void onPageStarted(WebView view, String url, Bitmap icon) {
        if (activity.active(view)) activity.phone.invalidate();
        activity.browserLogin.cancel(view);
        activity.transfers.cancel();
        if (!site.allows(url)) {
            view.stopLoading();
            activity.fail(view, "已拦截外部地址", "请使用本机保存的管家入口和对应的登录页面。");
        }
    }

    @Override public void doUpdateVisitedHistory(WebView view, String url, boolean reload) {
        // Also invalidate same-document navigations that skip onPageStarted.
        activity.browserLogin.cancel(view);
    }

    @Override public void onPageFinished(WebView view, String url) {
        if (!activity.active(view) || !site.isDashboard(url)) return;
        CookieManager.getInstance().flush();
        activity.checkTaskLogin(view, site);
        // Discard navigations from the previous member even when the
        // dashboard reloads on #account or an OAuth callback.
        view.clearHistory();
    }

    @Override public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
        handler.cancel();
        activity.fail(view, "无法验证证书", site.remote ? "请核对公网域名、证书有效期和手机时间。"
            : "请先安装并核对家庭 CA 证书，确认地址与签发证书时的 IP 一致。");
    }

    @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
        if (!request.isForMainFrame()) return;
        activity.fail(view, "暂时连不上管家", site.remote ? "请检查手机网络、域名和家中公网网关。"
            : "请确认已连接家庭 Wi-Fi，电脑上的看板和局域网入口已启动。");
    }

    @Override public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
        if (request.isForMainFrame()) {
            activity.fail(view, "管家暂时无法响应", "服务返回 " + response.getStatusCode() + "，请稍后重试或核对地址。");
        }
    }

    @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
        activity.fail(view, "看板已暂停", "页面进程已关闭，请重新连接。");
        return true;
    }
}
