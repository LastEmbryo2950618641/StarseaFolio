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
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.file.StandardOpenOption;
import android.webkit.JsPromptResult;
import org.json.JSONException;
import org.json.JSONObject;
import java.util.UUID;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.SecureRandom;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

public final class WorkbenchActivity extends Activity {
    private static final int PORT = 46387;
    private static final String ORIGIN = "http://127.0.0.1:" + PORT;
    private static final int FILE_PICKER = 1, PICK_BOOK = 2, SAVE_BOOK = 3;
    private static final long MAX_BOOK_BYTES = 64L * 1024 * 1024;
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
    private JsPromptResult bookPrompt;
    private File transferFile;
    private String transferTicket;
    private static native int runNode(String script, String dataDirectory, String token, String manifestUrl);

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
                CreativeWorkService.observe(getApplicationContext());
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
            int exitCode = runNode(new File(slot, "local-runtime.mjs").getPath(), privateFiles.getPath(), TOKEN, BuildConfig.UPDATE_MANIFEST_URL);
            failure = "本机后端已退出（" + exitCode + "）。请重新打开应用。";
        } catch (IOException | LinkageError | RuntimeException error) {
            android.util.Log.e("StarseaFolio", "Cannot start local runtime", error);
            failure = "无法启动本机创作台，请重新打开应用。";
        } finally {
            CreativeWorkService.runtimeExited();
        }
    }

    @Override protected void onResume() {
        super.onResume();
        CreativeWorkService.onVisible(this);
    }

    @Override protected void onPause() {
        CreativeWorkService.onHidden(this);
        super.onPause();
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
            @Override public boolean onJsPrompt(WebView view, String url, String message, String payload, JsPromptResult result) {
                if ("starsea:app-update".equals(message)) {
                    // Only the trusted local frame may ask for app identity or open a download.
                    if (!url.startsWith(ORIGIN + "/")) { result.cancel(); return true; }
                    try {
                        JSONObject command = new JSONObject(payload);
                        if (!TOKEN.equals(command.optString("token"))) { result.cancel(); return true; }
                        String action = command.optString("action");
                        if ("identity".equals(action)) {
                            android.content.pm.PackageManager pm = getPackageManager();
                            android.content.pm.PackageInfo info = pm.getPackageInfo(getPackageName(), 0);
                            result.confirm(new JSONObject()
                                .put("version", info.versionName)
                                .put("buildNumber", String.valueOf(info.getLongVersionCode()))
                                .toString());
                        } else if ("open".equals(action)) {
                            String downloadUrl = command.optString("downloadUrl");
                            if (!isAllowedDownloadUrl(downloadUrl)) throw new IllegalArgumentException("下载地址无效");
                            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(downloadUrl));
                            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                            startActivity(intent);
                            result.confirm(new JSONObject().put("ok", true).toString());
                        } else {
                            throw new IllegalArgumentException("更新操作无效");
                        }
                    } catch (Exception e) {
                        String error = e.getMessage() == null ? "更新操作失败" : e.getMessage();
                        result.confirm("{\"error\":" + JSONObject.quote(error) + "}");
                    }
                    return true;
                }
                if (!"starsea:book-document".equals(message)) return super.onJsPrompt(view, url, message, payload, result);
                // Validate the requesting frame as well as the process-scoped bearer. Never expose a generic file bridge.
                if (!url.startsWith(ORIGIN + "/") || bookPrompt != null) { result.cancel(); return true; }
                try {
                    JSONObject command = new JSONObject(payload);
                    if (!TOKEN.equals(command.optString("token"))) { result.cancel(); return true; }
                    boolean saving = "save".equals(command.getString("action"));
                    if (!saving && !"pick".equals(command.optString("action"))) throw new IOException("文件操作无效");
                    String ticket = saving ? command.getString("ticket") : UUID.randomUUID().toString();
                    if (!ticket.equals(UUID.fromString(ticket).toString())) throw new IOException("书籍文件编号无效");
                    File dir = new File(getFilesDir(), "workbench/book-transfer");
                    Files.createDirectories(dir.toPath());
                    File file = new File(dir, (saving ? "out-" : "in-") + ticket + ".zip");
                    if (saving && (!file.isFile() || file.length() > MAX_BOOK_BYTES)) throw new IOException("未找到可保存的书籍包");
                    Intent intent = new Intent(saving ? Intent.ACTION_CREATE_DOCUMENT : Intent.ACTION_OPEN_DOCUMENT);
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    intent.setType("application/zip");
                    if (saving) intent.putExtra(Intent.EXTRA_TITLE, command.getString("filename").replace('/', '_').replace('\\', '_'));
                    bookPrompt = result; transferFile = file; transferTicket = ticket;
                    startActivityForResult(intent, saving ? SAVE_BOOK : PICK_BOOK);
                } catch (Exception e) {
                    bookPrompt = null; transferFile = null; transferTicket = null;
                    result.confirm(bookReply(null, "无法打开系统文件选择器：" + e.getMessage()));
                }
                return true;
            }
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
        if ((code == PICK_BOOK || code == SAVE_BOOK) && bookPrompt != null) {
            final JsPromptResult prompt = bookPrompt;
            final File file = transferFile;
            final String ticket = transferTicket;
            final Uri uri = data == null ? null : data.getData();
            bookPrompt = null; transferFile = null; transferTicket = null;
            if (result != RESULT_OK || uri == null || !"content".equals(uri.getScheme())) {
                if (code == SAVE_BOOK) discardTransfer(file);
                prompt.confirm(bookReply("cancelled", null));
                return;
            }
            new Thread(() -> {
                String reply;
                try {
                    try (InputStream in = code == SAVE_BOOK ? Files.newInputStream(file.toPath()) : getContentResolver().openInputStream(uri);
                         OutputStream out = code == SAVE_BOOK ? getContentResolver().openOutputStream(uri, "wt") : Files.newOutputStream(file.toPath(), StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE)) {
                        if (in == null || out == null) throw new IOException("无法读取或写入所选文件");
                        byte[] buffer = new byte[65536]; long total = 0; int count;
                        while ((count = in.read(buffer)) != -1) {
                            total += count;
                            if (total > MAX_BOOK_BYTES) throw new IOException("ZIP 超过 64 MiB");
                            out.write(buffer, 0, count);
                        }
                        if (total == 0) throw new IOException("文件内容为空");
                    }
                    reply = bookReply(code == SAVE_BOOK ? "saved" : ticket, null);
                } catch (Exception error) {
                    if (code == PICK_BOOK) discardTransfer(file);
                    reply = bookReply(null, "书籍文件传输失败：" + error.getMessage());
                } finally { if (code == SAVE_BOOK) discardTransfer(file); }
                final String response = reply;
                MAIN.post(() -> { if (!isDestroyed()) prompt.confirm(response); });
            }, "starsea-book-transfer").start();
        } else if (code == FILE_PICKER && pendingFiles != null) {
            pendingFiles.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result, data));
            pendingFiles = null;
        }
    }

    /** Only HTTPS GitHub release APK links may be handed to the browser. */
    private static boolean isAllowedDownloadUrl(String value) {
        try {
            Uri uri = Uri.parse(value);
            if (!"https".equals(uri.getScheme())) return false;
            String host = uri.getHost();
            if (host == null) return false;
            boolean hostOk = "github.com".equals(host) || "objects.githubusercontent.com".equals(host);
            return hostOk && uri.getPath() != null && uri.getPath().contains("/releases/");
        } catch (Exception e) {
            return false;
        }
    }

    private static String bookReply(String value, String error) {
        try { return new JSONObject().put(error == null ? "value" : "error", error == null ? value : error).toString(); }
        catch (JSONException e) { throw new IllegalStateException(e); }
    }

    private static void discardTransfer(File file) {
        try { if (file != null) Files.deleteIfExists(file.toPath()); }
        catch (IOException e) { android.util.Log.w("StarseaFolio", "Temporary book retained until next cleanup", e); }
    }

    @Override protected void onDestroy() {
        if (bookPrompt != null) { bookPrompt.cancel(); bookPrompt = null; }
        if (pendingFiles != null) pendingFiles.onReceiveValue(null);
        if (workbench != null) workbench.destroy();
        super.onDestroy();
    }
}
