package cn.household.hub;

import android.app.Activity;
import android.content.ClipData;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Process;
import android.provider.DocumentsContract;
import android.webkit.CookieManager;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient.FileChooserParams;
import android.webkit.WebView;
import android.widget.Toast;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import javax.net.ssl.HttpsURLConnection;

/** The system picker grants access only to the documents selected for this operation. */
final class TransferPicker {
    private static final Pattern SAVE = Pattern.compile("household://transfer/"
        + "([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\\?name=([^&#]{1,765})");
    private final MainActivity activity;
    private final AtomicReference<Pending> current = new AtomicReference<>();
    private int sequence;

    private static final class Pending {
        final WebView view;
        final Endpoint site;
        final String cookie;
        final int request;
        final ValueCallback<Uri[]> upload;
        final String id;

        Pending(WebView view, Endpoint site, String cookie, int request, ValueCallback<Uri[]> upload, String id) {
            this.view = view;
            this.site = site;
            this.cookie = cookie;
            this.request = request;
            this.upload = upload;
            this.id = id;
        }
    }

    TransferPicker(MainActivity activity) {
        this.activity = activity;
    }

    private String cookie(WebView view, Endpoint site) {
        if (!activity.active(view) || site.remote || !site.secure ||
                !(site.origin + "/#transfers").equals(view.getUrl())) return null;
        return TaskPushDialog.sessionCookie(CookieManager.getInstance().getCookie(site.origin + "/api/transfers"));
    }

    boolean choose(WebView view, Endpoint site, ValueCallback<Uri[]> callback, int mode) {
        if (mode != FileChooserParams.MODE_OPEN_MULTIPLE && mode != FileChooserParams.MODE_OPEN) return false;
        return launch(view, site, callback, null, new Intent(Intent.ACTION_OPEN_DOCUMENT).setType("*/*")
            .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, mode == FileChooserParams.MODE_OPEN_MULTIPLE));
    }

    void save(WebView view, Endpoint site, String link) {
        Matcher parts = SAVE.matcher(link);
        if (!parts.matches()) return;
        String name = Uri.decode(parts.group(2)).trim();
        if (name.isEmpty() || ".".equals(name) || "..".equals(name)
                || name.matches("(?s).*[\\\\/\\p{Cc}\\u202a-\\u202e\\u2066-\\u2069].*")) name = "download";
        launch(view, site, null, parts.group(1), new Intent(Intent.ACTION_CREATE_DOCUMENT)
            .setType("application/octet-stream").putExtra(Intent.EXTRA_TITLE, name));
    }

    private boolean launch(WebView view, Endpoint site, ValueCallback<Uri[]> upload, String id, Intent intent) {
        String session = cookie(view, site);
        if (session == null) return false;
        Pending op = new Pending(view, site, session, 100 + (sequence++ & 0x7fff), upload, id);
        if (!current.compareAndSet(null, op)) {
            toast("请等待当前文件处理完成。");
            return false;
        }
        try {
            activity.startActivityForResult(intent.addCategory(Intent.CATEGORY_OPENABLE), op.request);
            return true;
        } catch (RuntimeException unavailable) {
            current.compareAndSet(op, null);
            toast("无法打开系统文件选择器。");
            return false;
        }
    }

    // May also run on WebView's interception thread when a member signs out.
    void cancel() {
        Pending op = current.getAndSet(null);
        if (op != null && op.upload != null) activity.runOnUiThread(() -> op.upload.onReceiveValue(null));
    }

    private boolean granted(Uri uri, int flag) {
        return uri != null && "content".equals(uri.getScheme()) && uri.getAuthority() != null &&
            activity.checkUriPermission(uri, Process.myPid(), Process.myUid(), flag) == PackageManager.PERMISSION_GRANTED;
    }

    void result(int request, int result, Intent data) {
        Pending op = current.get();
        if (op == null || request != op.request) return;
        if (result != Activity.RESULT_OK || data == null || !op.cookie.equals(cookie(op.view, op.site))) {
            cancel();
            return;
        }
        if (op.upload != null) {
            ClipData clip = data.getClipData();
            Uri[] files = new Uri[clip == null ? 1 : clip.getItemCount()];
            for (int i = 0; i < files.length; i++) {
                files[i] = clip == null ? data.getData() : clip.getItemAt(i).getUri();
                if (!granted(files[i], Intent.FLAG_GRANT_READ_URI_PERMISSION)) {
                    cancel();
                    toast("无法读取文件，请重新选择。");
                    return;
                }
            }
            if (current.compareAndSet(op, null)) op.upload.onReceiveValue(files);
            return;
        }
        Uri output = data.getData();
        if (!granted(output, Intent.FLAG_GRANT_WRITE_URI_PERMISSION)) {
            cancel();
            toast("无法写入这个位置，请重新选择。");
            return;
        }
        toast("正在保存文件…");
        new Thread(() -> download(op, output), "transfer-download").start();
    }

    private void download(Pending op, Uri output) {
        boolean saved = false;
        try {
            URL target = new URL(op.site.origin + "/api/transfers/" + op.id);
            HttpsURLConnection connection = (HttpsURLConnection) target.openConnection();
            try (OutputStream out = activity.getContentResolver().openOutputStream(output)) {
                if (out == null) throw new IOException();
                copy(connection, op.cookie, out, () -> current.get() == op);
            } finally {
                connection.disconnect();
            }
            saved = current.get() == op;
        } catch (IOException | RuntimeException failed) {
            // Report only a generic error, never the URL, local path or session cookie.
        }
        if (!saved) {
            // ACTION_CREATE_DOCUMENT creates a new document, never an existing file.
            try {
                DocumentsContract.deleteDocument(activity.getContentResolver(), output);
            } catch (IOException | RuntimeException ignored) {}
        }
        String message = saved ? "文件已保存。" : "保存失败，请刷新中转站并检查网络和可用空间。";
        activity.runOnUiThread(() -> {
            if (current.compareAndSet(op, null) && activity.active(op.view)) toast(message);
        });
    }

    static void copy(HttpsURLConnection connection, String cookie, OutputStream out, BooleanSupplier current)
            throws IOException {
        if (!current.getAsBoolean()) throw new IOException();
        connection.setInstanceFollowRedirects(false);
        connection.setUseCaches(false);
        connection.setConnectTimeout(8000);
        connection.setReadTimeout(30000);
        connection.setRequestProperty("Accept-Encoding", "identity");
        connection.setRequestProperty("Cookie", cookie);
        if (connection.getResponseCode() != 200 || !"application/octet-stream".equals(connection.getContentType())
                || !String.valueOf(connection.getHeaderField("Content-Disposition")).startsWith("attachment;")) {
            throw new IOException();
        }
        long remaining = connection.getContentLengthLong();
        if (remaining < 0) throw new IOException();
        try (InputStream in = connection.getInputStream()) {
            byte[] buffer = new byte[65536];
            int count;
            while ((count = in.read(buffer)) != -1) {
                if (!current.getAsBoolean() || count > remaining) throw new IOException();
                out.write(buffer, 0, count);
                remaining -= count;
            }
        }
        if (remaining != 0) throw new IOException();
    }

    private void toast(String message) {
        Toast.makeText(activity, message, Toast.LENGTH_LONG).show();
    }
}
