package cn.household.hub;

import android.app.AlertDialog;
import android.content.SharedPreferences;
import android.view.View;
import android.view.inputmethod.EditorInfo;
import android.widget.EditText;
import android.widget.RadioGroup;
import android.widget.TextView;

/** The two networks have independent origins, sessions and trust requirements. */
final class Connections {
    private final MainActivity activity;
    private final SharedPreferences prefs;

    Connections(MainActivity activity) {
        this.activity = activity;
        prefs = activity.getSharedPreferences("dashboard", 0);
    }

    private String key(boolean remote) {
        return remote ? "publicOrigin" : "homeOrigin";
    }

    private String saved(boolean remote) {
        return prefs.getString(key(remote), "");
    }

    Endpoint last() {
        boolean remote = prefs.getBoolean("remote", false);
        try {
            return Endpoint.parse(saved(remote), remote);
        } catch (IllegalArgumentException invalid) {
            return null;
        }
    }

    View screen(boolean canCancel) {
        View view = activity.getLayoutInflater().inflate(R.layout.connect, null);
        View form = view.findViewById(R.id.form);
        int maxWidth = Math.round(536 * activity.getResources().getDisplayMetrics().density);
        view.addOnLayoutChangeListener((v, x, y, right, bottom, a, b, c, d) -> {
            int width = Math.min(maxWidth, right - x);
            if (width > 0 && form.getLayoutParams().width != width) {
                form.getLayoutParams().width = width;
                form.requestLayout();
            }
        });
        View cancel = view.findViewById(R.id.cancel);
        cancel.setVisibility(canCancel ? View.VISIBLE : View.GONE);
        cancel.setOnClickListener(v -> activity.closeSettings());
        EditText address = view.findViewById(R.id.address);
        TextView label = view.findViewById(R.id.label);
        TextView help = view.findViewById(R.id.help);
        RadioGroup modes = view.findViewById(R.id.modes);
        String[] drafts = {saved(false), saved(true)};
        modes.setOnCheckedChangeListener((group, checked) -> {
            boolean remote = checked == R.id.remote;
            if (address.getTag() != null) drafts[(int) address.getTag()] = address.getText().toString();
            address.setTag(remote ? 1 : 0);
            address.setError(null);
            address.setText(drafts[remote ? 1 : 0]);
            address.setHint(remote ? "https://home.example.com" : "https://192.168.1.100:8766");
            address.setSelectAllOnFocus(true);
            address.selectAll();
            label.setText(remote ? "公网地址或首次配对链接" : "家中看板地址");
            help.setText(remote ? "请先在电脑上关联签名证书。首次绑定可粘贴「远程访问」生成的链接，手机只保存网址。"
                    : "连接家庭 Wi-Fi 后使用。安装家庭 CA 证书，用 HTTPS 登录管家账号和使用语音。");
        });
        modes.check(prefs.getBoolean("remote", false) ? R.id.remote : R.id.lan);
        View connect = view.findViewById(R.id.connect);
        connect.setOnClickListener(v -> {
            try {
                Endpoint next = Endpoint.parse(address.getText().toString(), modes.getCheckedRadioButtonId() == R.id.remote);
                if (!next.secure) {
                    new AlertDialog.Builder(activity).setTitle("使用明文连接？")
                        .setMessage("HTTP 无法保护设备画面和对话，也无法登录管家账号或使用麦克风。仅在可信家庭网络内使用。")
                        .setNegativeButton("返回修改", null)
                        .setPositiveButton("继续连接", (dialog, which) -> save(next)).show();
                } else {
                    save(next);
                }
            } catch (IllegalArgumentException invalid) {
                address.requestFocus();
                address.setError(invalid.getMessage());
            }
        });
        address.setOnEditorActionListener((v, action, event) ->
            action == EditorInfo.IME_ACTION_GO && connect.performClick());
        View forget = view.findViewById(R.id.forget);
        forget.setVisibility(last() == null ? View.GONE : View.VISIBLE);
        forget.setOnClickListener(v -> new AlertDialog.Builder(activity)
            .setTitle("清除这台手机的连接？")
            .setMessage("将关闭定时通知，清除所有入口的手机登录密钥、已存地址和登录状态。系统通行密钥仍会保留，如需解除绑定，请在家中打开「远程访问」。")
            .setNegativeButton("取消", null).setPositiveButton("清除", (dialog, which) -> {
                prefs.edit().clear().apply();
                activity.clearLogin();
            }).show());
        return view;
    }

    private void save(Endpoint next) {
        TaskFeed.Subscription subscription = TaskPush.current(activity);
        if (subscription != null && !next.origin.equals(subscription.origin)) {
            TaskPush.disable(activity);
            android.widget.Toast.makeText(activity, "已切换入口，原看板的定时通知已关闭。", android.widget.Toast.LENGTH_LONG).show();
        }
        // Never persist the full input, an OAuth return URL or a #pair fragment.
        prefs.edit().putString(key(next.remote), next.origin).putBoolean("remote", next.remote).apply();
        activity.open(next);
    }
}
