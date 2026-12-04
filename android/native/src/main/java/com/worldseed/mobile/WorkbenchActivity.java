package com.worldseed.mobile;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.view.ViewGroup;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.TextView;
import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.SecureRandom;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

public final class WorkbenchActivity extends Activity {
    private static final int PORT = 46387;
    private static final String ORIGIN = "http://127.0.0.1:" + PORT;
    private static final int FILE_PICKER = 1;
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final byte[] SECRET = new byte[32];
    private static final String TOKEN;
    private static boolean started;
    private static volatile boolean ready;
    private static volatile String failure;
    private static String booksRoot;
    static {
        new SecureRandom().nextBytes(SECRET);
        TOKEN = Base64.encodeToString(SECRET, Base64.NO_PADDING | Base64.NO_WRAP | Base64.URL_SAFE);
    }

    private WebView workbench;
    private TextView status;
    private ValueCallback<Uri[]> pendingFiles;
    private static native int runNode(String script, String dataDirectory, String token);

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        status = new TextView(this);
        status.setText("正在启动本机创作台…");
        status.setGravity(android.view.Gravity.CENTER);
        setContentView(status);
        if (!started) {
            started = true;
            File files = getFilesDir();
            File slot = new File(getCodeCacheDir(), "workbench");
            File readyFile = new File(slot, "ready");
            try {
                Files.deleteIfExists(readyFile.toPath());
                new Thread(() -> startRuntime(files, slot), "starsea-runtime").start();
                new Thread(() -> waitForRuntime(readyFile), "starsea-startup").start();
            } catch (IOException error) {
                android.util.Log.e("StarseaFolio", "Cannot prepare local runtime", error);
                failure = "无法准备本机创作台，请重新打开应用。";
            }
        }
        showWhenReady();
    }

    private void startRuntime(File files, File slot) {
        try {
            Files.createDirectories(slot.toPath());
            try (ZipInputStream zip = new ZipInputStream(getAssets().open("workbench.zip"))) {
                ZipEntry entry;
                while ((entry = zip.getNextEntry()) != null) {
                    File target = new File(slot, entry.getName()).getCanonicalFile();
                    if (!target.toPath().startsWith(slot.getCanonicalFile().toPath())) throw new IOException("Invalid asset path");
                    if (entry.isDirectory()) Files.createDirectories(target.toPath());
                    else {
                        Files.createDirectories(target.toPath().getParent());
                        Files.copy(zip, target.toPath(), StandardCopyOption.REPLACE_EXISTING);
                    }
                }
            }
            File privateFiles = files.getCanonicalFile();
            booksRoot = new File(privateFiles, "workbench/books").getPath();
            System.loadLibrary("starsea_runtime");
            int exitCode = runNode(new File(slot, "local-runtime.mjs").getPath(), privateFiles.getPath(), TOKEN);
            failure = "本机后端已退出（" + exitCode + "）。请重新打开应用。";
        } catch (IOException | LinkageError | RuntimeException error) {
            android.util.Log.e("StarseaFolio", "Cannot start local runtime", error);
            failure = "无法启动本机创作台，请重新打开应用。";
        }
    }

    private void waitForRuntime(File readyFile) {
        long deadline = android.os.SystemClock.elapsedRealtime() + 45000;
        while (failure == null && android.os.SystemClock.elapsedRealtime() < deadline) {
            if (readyFile.isFile()) {
                ready = true;
                return;
            }
            android.os.SystemClock.sleep(150);
        }
        if (failure == null) failure = "本机创作台启动超时，请重新打开应用。";
    }

    private void showWhenReady() {
        if (isDestroyed() || isFinishing()) return;
        if (failure != null) status.setText(failure);
        else if (ready) openWorkbench();
        else MAIN.postDelayed(this::showWhenReady, 150);
    }

    private void openWorkbench() {
        workbench = new WebView(this);
        workbench.getSettings().setJavaScriptEnabled(true);
        workbench.getSettings().setDomStorageEnabled(true);
        workbench.getSettings().setAllowFileAccess(false);
        workbench.getSettings().setAllowContentAccess(true);
        workbench.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                return !"http".equals(uri.getScheme()) || !"127.0.0.1".equals(uri.getHost()) || uri.getPort() != PORT;
            }
        });
        workbench.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (pendingFiles != null) pendingFiles.onReceiveValue(null);
                pendingFiles = callback;
                try { startActivityForResult(params.createIntent(), FILE_PICKER); }
                catch (android.content.ActivityNotFoundException missing) {
                    pendingFiles = null;
                    callback.onReceiveValue(null);
                }
                return true;
            }
        });
        setContentView(workbench, new ViewGroup.LayoutParams(-1, -1));
        workbench.loadUrl(ORIGIN + "/#local-session=" + TOKEN + "&books-root=" + Uri.encode(booksRoot));
    }

    @Override protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        if (code == FILE_PICKER && pendingFiles != null) {
            pendingFiles.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result, data));
            pendingFiles = null;
        }
    }

    @Override protected void onDestroy() {
        if (pendingFiles != null) pendingFiles.onReceiveValue(null);
        if (workbench != null) workbench.destroy();
        super.onDestroy();
    }
}
