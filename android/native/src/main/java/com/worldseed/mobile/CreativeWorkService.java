package com.worldseed.mobile;

import android.Manifest;
import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.FileObserver;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.util.Log;
import java.io.File;
import java.lang.ref.WeakReference;

/** Node and the workbench share a process, but the workbench Activity need not stay alive. */
public final class CreativeWorkService extends Service {
    private static final String CHANNEL = "creative-work";
    private static final String MARKER = "creative-work.active";
    private static final String TAG = "StarseaFolio";
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final long LEASE_MS = 5 * 60_000L;
    private static FileObserver observer;
    private static WeakReference<Activity> visible = new WeakReference<>(null);
    private static CreativeWorkService instance;
    private static boolean busy, starting, timedOut;
    private static final Runnable EXPIRE = () -> {
        busy = false;
        if (instance != null) instance.finishWork();
    };
    private PowerManager.WakeLock cpu;

    static void observe(Context app) {
        File dir = app.getFilesDir();
        File marker = new File(dir, MARKER);
        // Only CLOSE_WRITE from this process counts; never restore a stale flag after process death.
        observer = new FileObserver(dir, FileObserver.CLOSE_WRITE) {
            @Override public void onEvent(int event, String path) {
                if (!MARKER.equals(path)) return;
                boolean working = marker.length() == 1;
                MAIN.post(() -> update(app, working));
            }
        };
        observer.startWatching();
    }

    static void onVisible(Activity activity) {
        visible = new WeakReference<>(activity);
        timedOut = false;
        if (busy) ensureStarted(activity.getApplicationContext());
    }

    static void onHidden(Activity activity) {
        if (visible.get() == activity) visible.clear();
    }

    static void runtimeExited() {
        MAIN.post(() -> {
            MAIN.removeCallbacks(EXPIRE);
            EXPIRE.run();
            if (observer != null) observer.stopWatching();
            observer = null;
        });
    }

    private static void update(Context app, boolean working) {
        MAIN.removeCallbacks(EXPIRE);
        busy = working;
        if (!busy) {
            // Absorb handoffs between an author turn and a detached ingest job.
            MAIN.postDelayed(EXPIRE, 1000);
            return;
        }
        MAIN.postDelayed(EXPIRE, LEASE_MS);
        if (instance != null) instance.renewCpu();
        else ensureStarted(app);
    }

    private static void ensureStarted(Context app) {
        if (starting || instance != null || timedOut) return;
        try {
            app.startForegroundService(new Intent(app, CreativeWorkService.class));
            starting = true;
        } catch (IllegalStateException | SecurityException denied) {
            // Android may forbid a fresh start in the background. Retry only when visible again.
            timedOut = true;
            Log.w(TAG, "Background work protection unavailable", denied);
            return;
        }
        Activity activity = visible.get();
        if (activity != null && Build.VERSION.SDK_INT >= 33
                && app.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            android.content.SharedPreferences prefs = app.getSharedPreferences(CHANNEL, MODE_PRIVATE);
            if (!prefs.getBoolean("asked", false)) {
                prefs.edit().putBoolean("asked", true).apply();
                activity.requestPermissions(new String[]{ Manifest.permission.POST_NOTIFICATIONS }, 4);
            }
        }
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        starting = false;
        NotificationManager notifications = getSystemService(NotificationManager.class);
        notifications.createNotificationChannel(new NotificationChannel(CHANNEL, "创作任务", NotificationManager.IMPORTANCE_LOW));
        Intent open = new Intent(this, WorkbenchActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        Notification.Builder notice = new Notification.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_notify_sync_noanim)
            .setContentTitle("星海余页正在处理创作任务")
            .setContentText("点按返回工作台，查看进度或停止任务。")
            .setContentIntent(PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE))
            .setCategory(Notification.CATEGORY_PROGRESS).setOngoing(true).setOnlyAlertOnce(true);
        if (Build.VERSION.SDK_INT >= 31) notice.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        try {
            startForeground(1, notice.build(), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } catch (IllegalStateException | SecurityException denied) {
            timedOut = true;
            Log.w(TAG, "Cannot promote work service", denied);
            stopSelf();
            return START_NOT_STICKY;
        }
        instance = this;
        if (busy && !timedOut) renewCpu();
        else finishWork();
        return START_NOT_STICKY;
    }

    private void renewCpu() {
        if (cpu == null) {
            cpu = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "StarseaFolio:CreativeWork");
            cpu.setReferenceCounted(false);
        }
        cpu.acquire(LEASE_MS);
    }

    private void releaseCpu() {
        if (cpu != null && cpu.isHeld()) cpu.release();
        if (instance == this) instance = null;
    }

    private void finishWork() {
        releaseCpu();
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    @Override public void onTimeout(int startId, int fgsType) {
        timedOut = true;
        Log.w(TAG, "Android background dataSync allowance exhausted");
        finishWork();
    }

    @Override public void onDestroy() {
        releaseCpu();
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
