package cn.household.hub;

import android.app.Service;
import android.content.Intent;
import android.os.IBinder;
import java.io.IOException;
import org.json.JSONException;

/** User-started, visible LAN subscription. Closing the dashboard does not own its lifecycle. */
public final class TaskListener extends Service {
    private Thread worker;

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && TaskPush.STOP.equals(intent.getAction())) {
            TaskPush.disable(this);
            return START_NOT_STICKY;
        }
        if (TaskPush.current(this) == null || TaskPush.paused(this) || !TaskPush.permitted(this)) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (worker == null || !worker.isAlive()) {
            show("正在连接家庭看板…");
            worker = new Thread(this::listen, "task-listener");
            worker.start();
        }
        return START_STICKY;
    }

    private void show(String text) {
        startForeground(TaskPush.STATUS_ID, TaskPush.status(this, text));
    }

    private void listen() {
        TaskFeed feed = new TaskFeed();
        int retry = 0;
        boolean waiting = false;
        while (!Thread.currentThread().isInterrupted()) {
            try {
                if (!TaskPush.receive(this, feed, waiting)) return;
                if (!waiting) show("正在接收定时任务结果");
                waiting = true;
                retry = 0;
            } catch (IOException | JSONException | SecurityException unavailable) {
                if (Thread.currentThread().isInterrupted()) return;
                if (retry == 0) show("暂时连不上家庭看板，将自动重试");
                waiting = false;
                retry = Math.min(60, retry == 0 ? 2 : retry * 2);
                try {
                    Thread.sleep(retry * 1000L);
                } catch (InterruptedException stopped) {
                    return;
                }
            }
        }
    }

    @Override public void onDestroy() {
        if (worker != null) worker.interrupt();
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }
}
