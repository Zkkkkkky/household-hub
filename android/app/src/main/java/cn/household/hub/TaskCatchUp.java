package cn.household.hub;

import android.app.job.JobParameters;
import android.app.job.JobService;
import java.io.IOException;
import org.json.JSONException;

/** A persisted job can catch up after reboot or process loss, without starting a service in the background. */
public final class TaskCatchUp extends JobService {
    private Thread worker;

    @Override public boolean onStartJob(JobParameters params) {
        worker = new Thread(() -> {
            try {
                TaskPush.receive(this, new TaskFeed(), false);
            } catch (IOException | JSONException | SecurityException unavailable) {
                // Keep the cursor unchanged until connectivity returns.
            } finally {
                if (!Thread.currentThread().isInterrupted()) jobFinished(params, false);
            }
        }, "task-catch-up");
        worker.start();
        return true;
    }

    @Override public boolean onStopJob(JobParameters params) {
        if (worker != null) worker.interrupt();
        return false;
    }
}
