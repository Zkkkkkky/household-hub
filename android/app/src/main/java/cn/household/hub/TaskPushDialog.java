package cn.household.hub;

import android.Manifest;
import android.app.AlertDialog;
import android.content.pm.PackageManager;
import android.os.Build;
import android.webkit.CookieManager;
import android.webkit.WebView;
import android.widget.Toast;
import java.io.IOException;
import java.text.DateFormat;
import java.util.Date;
import org.json.JSONException;

/** Enrollment always starts with a visible dashboard gesture and an explicit native confirmation. */
final class TaskPushDialog {
    static final int NOTIFY = 18;
    private final MainActivity activity;
    private WebView view;
    private Endpoint site;
    private boolean enrolling;
    private int checking = -1;

    TaskPushDialog(MainActivity activity) {
        this.activity = activity;
    }

    void show(WebView source, Endpoint endpoint) {
        if (enrolling || !activity.active(source) || endpoint.remote || !endpoint.secure || !endpoint.isHome(source.getUrl())) return;
        view = source;
        site = endpoint;
        TaskFeed.Subscription current = TaskPush.current(activity);
        String status = current == null ? "未开启" : TaskPush.paused(activity) ? "已暂停，等待核对当前账号" :
            "已开启，有效至 " + DateFormat.getDateTimeInstance().format(new Date(current.expires));
        AlertDialog.Builder dialog = new AlertDialog.Builder(activity)
            .setTitle("定时任务通知")
            .setMessage(status + "。\n\n允许在家庭 Wi-Fi 下保持连接，关闭 App 界面或锁屏也能接收当前账号的任务结果。"
                + "锁屏时点击通知，解锁后查看。省电模式可能延迟送达。\n\n授权有效期 30 天，可随时关闭。")
            .setNegativeButton("取消", null)
            .setPositiveButton(current == null ? "开启通知" : "重新订阅", (d, which) -> start());
        if (current != null) {
            dialog.setNeutralButton("关闭通知", (d, which) -> {
                TaskPush.disable(activity);
                toast("已关闭这台手机的任务通知。");
            });
        }
        dialog.show();
    }

    private void start() {
        if (enrolling || !activity.active(view) || !site.isHome(view.getUrl())) return;
        enrolling = true;
        if (Build.VERSION.SDK_INT >= 33 &&
                activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            activity.requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, NOTIFY);
        } else {
            permission(true);
        }
    }

    // HA and the dashboard can share an IP. Only pass the dashboard session cookie.
    static String sessionCookie(String cookies) {
        if (cookies == null) return null;
        for (String raw : cookies.split(";")) {
            String cookie = raw.trim();
            if (cookie.matches("__Host-household_session=[a-zA-Z0-9_-]{43}")) return cookie;
        }
        return null;
    }

    private String currentCookie(Endpoint endpoint) {
        return sessionCookie(CookieManager.getInstance().getCookie(endpoint.origin + "/api/task-push"));
    }

    // Ordinary app sessions expire sooner than the opt-in notification grant. Reuse
    // it only if the server confirms that the newly authenticated account owns it.
    void checkLogin(WebView source, Endpoint endpoint) {
        if (!activity.active(source) || endpoint.remote || !endpoint.secure ||
                !endpoint.isDashboard(source.getUrl()) || !TaskPush.paused(activity)) return;
        int expected = TaskPush.generation();
        if (checking == expected) return;
        TaskFeed.Subscription pending = TaskPush.current(activity);
        if (pending == null || !endpoint.origin.equals(pending.origin)) return;
        String cookie = currentCookie(endpoint);
        if (cookie == null) return;
        checking = expected;
        new Thread(() -> {
            try {
                new TaskFeed().check(pending, cookie);
                activity.runOnUiThread(() -> {
                    if (activity.active(source) && endpoint.isDashboard(source.getUrl()) &&
                            cookie.equals(currentCookie(endpoint))) TaskPush.confirmLogin(activity, expected);
                });
            } catch (TaskFeed.Rejected revoked) {
                activity.runOnUiThread(() -> {
                    TaskPush.rejectLogin(activity, expected);
                });
            } catch (IOException | JSONException | RuntimeException unavailable) {
                activity.runOnUiThread(() -> {
                    if (activity.active(source) && TaskPush.generation() == expected) {
                        toast("暂时无法核对任务通知账号，已暂停接收。请重新打开看板重试。");
                    }
                });
            } finally {
                activity.runOnUiThread(() -> {
                    if (checking == expected) checking = -1;
                });
            }
        }, "task-account").start();
    }

    void permission(boolean granted) {
        if (!enrolling) return;
        enrolling = false;
        if (!activity.active(view) || !site.isHome(view.getUrl())) return;
        if (!granted || !TaskPush.permitted(activity)) {
            toast("请在系统设置中允许家庭管家发送「定时任务结果」通知。");
            return;
        }
        String cookie = currentCookie(site);
        if (cookie == null) {
            toast("请先登录管家账号。");
            return;
        }
        // Renewal revokes the old token on the server and wakes any pending poll.
        // Detach it first so a late 401 cannot cancel the replacement.
        if (TaskPush.current(activity) != null) TaskPush.disable(activity);
        int expected = TaskPush.generation();
        enrolling = true;
        toast("正在连接家庭看板…");
        new Thread(() -> {
            try {
                TaskFeed.Subscription result = new TaskFeed().subscribe(site.origin, cookie);
                activity.runOnUiThread(() -> {
                    enrolling = false;
                    if (!activity.active(view) || !site.isHome(view.getUrl()) || !cookie.equals(currentCookie(site))) {
                        TaskPush.revoke(result);
                        return;
                    }
                    if (TaskPush.enable(activity, result, expected)) {
                        toast("已开启任务通知，可在这里关闭或重新订阅。");
                    } else {
                        TaskPush.revoke(result);
                        toast("未能启用后台通知，请检查登录状态和系统后台权限。");
                    }
                });
            } catch (IOException | JSONException | RuntimeException failure) {
                activity.runOnUiThread(() -> {
                    enrolling = false;
                    if (activity.active(view)) toast("订阅失败，请检查家庭网络、管家账号和电脑上的推送设置。");
                });
            }
        }, "task-subscribe").start();
    }

    private void toast(String text) {
        Toast.makeText(activity, text, Toast.LENGTH_LONG).show();
    }
}
