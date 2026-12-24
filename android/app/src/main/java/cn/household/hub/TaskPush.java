package cn.household.hub;

import android.annotation.SuppressLint;
import android.app.KeyguardManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import java.io.IOException;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** One private, revocable subscription. Both delivery paths share the same committed cursor. */
final class TaskPush {
    static final String OPEN = "cn.household.hub.TASKS";
    static final String STOP = "cn.household.hub.STOP_TASKS";
    static final String RESULTS = "task-results";
    static final String LISTENING = "task-listener";
    static final int STATUS_ID = 37;
    static final int JOB_ID = 38;
    private static int generation;

    private static SharedPreferences store(Context context) {
        return context.getSharedPreferences("task-push", Context.MODE_PRIVATE);
    }

    static synchronized TaskFeed.Subscription current(Context context) {
        SharedPreferences prefs = store(context);
        if (!prefs.contains("token")) return null;
        return new TaskFeed.Subscription(prefs.getString("origin", ""), prefs.getString("token", ""),
            prefs.getLong("after", 0), prefs.getLong("expires", 0));
    }

    static synchronized int generation() {
        return generation;
    }

    static synchronized boolean paused(Context context) {
        return store(context).getBoolean("checking", false);
    }

    // This runs on WebView's request thread before the new credentials can be used.
    // A process restart must not revive delivery under an unverified login.
    @SuppressLint("ApplySharedPref")
    static synchronized void pauseForLogin(Context context) {
        generation++;
        if (current(context) == null) return;
        if (!store(context).edit().putBoolean("checking", true).commit()) {
            disable(context);
            return;
        }
        stop(context);
    }

    static synchronized boolean confirmLogin(Context context, int expected) {
        if (generation != expected || !paused(context)) return false;
        generation++;
        store(context).edit().remove("checking").apply();
        if (start(context)) return true;
        disable(context);
        return false;
    }

    static synchronized void rejectLogin(Context context, int expected) {
        if (generation == expected && paused(context)) disable(context);
    }

    static synchronized boolean enable(Context context, TaskFeed.Subscription subscription, int expected) {
        if (generation != expected || current(context) != null || subscription.expires <= System.currentTimeMillis() || !permitted(context)) {
            return false;
        }
        generation++;
        store(context).edit().putString("origin", subscription.origin).putString("token", subscription.token)
            .putLong("after", subscription.after).putLong("expires", subscription.expires).apply();
        if (start(context)) return true;
        clear(context);
        return false;
    }

    private static boolean start(Context context) {
        JobInfo backup = new JobInfo.Builder(JOB_ID, new ComponentName(context, TaskCatchUp.class))
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
            .setPeriodic(15 * 60_000L)
            .setPersisted(true)
            .build();
        try {
            if (context.getSystemService(JobScheduler.class).schedule(backup) != JobScheduler.RESULT_SUCCESS) return false;
        } catch (IllegalStateException | SecurityException denied) {
            return false;
        }
        return resume(context);
    }

    static synchronized boolean resume(Context context) {
        TaskFeed.Subscription subscription = current(context);
        if (subscription == null || paused(context)) return false;
        if (subscription.expires <= System.currentTimeMillis() || !permitted(context)) {
            disable(context);
            return false;
        }
        try {
            context.startForegroundService(new Intent(context, TaskListener.class));
            return true;
        } catch (IllegalStateException | SecurityException denied) {
            return false;
        }
    }

    static synchronized void disable(Context context) {
        TaskFeed.Subscription subscription = current(context);
        clear(context);
        if (subscription != null) revoke(subscription);
    }

    static void revoke(TaskFeed.Subscription subscription) {
        new Thread(() -> new TaskFeed().revoke(subscription), "task-revoke").start();
    }

    private static void clear(Context context) {
        generation++;
        store(context).edit().clear().apply();
        stop(context);
    }

    private static void stop(Context context) {
        context.getSystemService(JobScheduler.class).cancel(JOB_ID);
        context.stopService(new Intent(context, TaskListener.class));
        NotificationManager notifications = context.getSystemService(NotificationManager.class);
        for (android.service.notification.StatusBarNotification item : notifications.getActiveNotifications()) {
            if (RESULTS.equals(item.getTag())) notifications.cancel(item.getTag(), item.getId());
        }
    }

    static boolean permitted(Context context) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (!manager.areNotificationsEnabled()) return false;
        manager.createNotificationChannel(new NotificationChannel(LISTENING, "管家后台连接", NotificationManager.IMPORTANCE_LOW));
        manager.createNotificationChannel(new NotificationChannel(RESULTS, "定时任务结果", NotificationManager.IMPORTANCE_DEFAULT));
        return manager.getNotificationChannel(RESULTS).getImportance() != NotificationManager.IMPORTANCE_NONE;
    }

    static Notification status(Context context, String message) {
        PendingIntent stop = PendingIntent.getService(context, 0,
            new Intent(context, TaskListener.class).setAction(STOP), PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(context, LISTENING)
            .setSmallIcon(R.drawable.house).setContentTitle("家庭管家 · 定时通知")
            .setContentText(message).setContentIntent(dashboard(context))
            .setOnlyAlertOnce(true).setOngoing(true).setShowWhen(false)
            .addAction(new Notification.Action.Builder(null, "关闭通知", stop).build()).build();
    }

    private static PendingIntent dashboard(Context context) {
        return PendingIntent.getActivity(context, 0,
            new Intent(context, MainActivity.class).setAction(OPEN)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE);
    }

    private static Notification result(Context context, String title, String summary) {
        PendingIntent open = dashboard(context);
        Notification redacted = new Notification.Builder(context, RESULTS).setSmallIcon(R.drawable.house)
            .setContentTitle("家庭管家").setContentText("有新的定时任务结果，解锁后点击查看。")
            .setContentIntent(open).setAutoCancel(true).build();
        KeyguardManager keyguard = context.getSystemService(KeyguardManager.class);
        if (keyguard.isDeviceLocked() || keyguard.isKeyguardLocked()) return redacted;
        return new Notification.Builder(context, RESULTS).setSmallIcon(R.drawable.house)
            .setVisibility(Notification.VISIBILITY_PRIVATE).setPublicVersion(redacted)
            .setContentTitle(title).setContentText(summary).setStyle(new Notification.BigTextStyle().bigText(summary))
            .setContentIntent(open).setAutoCancel(true).setOnlyAlertOnce(true).build();
    }

    static boolean receive(Context context, TaskFeed feed, boolean wait) throws IOException, JSONException {
        TaskFeed.Subscription before;
        int expected;
        synchronized (TaskPush.class) {
            expected = generation;
            before = current(context);
            if (before == null || paused(context)) return false;
            if (before.expires <= System.currentTimeMillis() || !permitted(context)) {
                disable(context);
                return false;
            }
        }
        JSONArray items;
        try {
            items = feed.read(before, wait);
        } catch (TaskFeed.Rejected revoked) {
            synchronized (TaskPush.class) {
                if (generation == expected) clear(context);
            }
            return false;
        }
        if (Thread.currentThread().isInterrupted()) return false;
        return deliver(context, before, expected, items);
    }

    @SuppressLint("MissingPermission") // Rechecked after the potentially long network wait.
    private static synchronized boolean deliver(Context context, TaskFeed.Subscription before, int expected, JSONArray items)
            throws JSONException {
        TaskFeed.Subscription now = current(context);
        if (generation != expected || now == null || !before.token.equals(now.token)) return false;
        if (now.expires <= System.currentTimeMillis() || !permitted(context)) {
            disable(context);
            return false;
        }
        long after = now.after;
        for (int i = 0; i < items.length(); i++) {
            JSONObject item = items.getJSONObject(i);
            long id = item.getLong("id");
            if (id <= after) continue;
            Notification message = result(context, item.getString("title"), item.getString("summary"));
            context.getSystemService(NotificationManager.class).notify(RESULTS, Long.hashCode(id), message);
            after = id;
            store(context).edit().putLong("after", after).apply();
        }
        return true;
    }
}
