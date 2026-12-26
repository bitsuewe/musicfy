package com.musicfy.app;

import android.content.Context;
import android.content.Intent;
import androidx.core.content.ContextCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(name = "NativeAudioPlugin")
public class NativeAudioPlugin extends Plugin {

    private static final long MIN_VALID_AUDIO_BYTES = 50000L;
    private static NativeAudioPlugin instance;
    private final ExecutorService downloadExecutor = Executors.newFixedThreadPool(2);
    private final Object manifestLock = new Object();

    @Override
    public void load() {
        super.load();
        instance = this;
    }

    @Override
    protected void handleOnDestroy() {
        downloadExecutor.shutdownNow();
        super.handleOnDestroy();
    }

    public static void notifyAction(String action) {
        if (instance != null) {
            JSObject ret = new JSObject();
            ret.put("action", action);
            instance.notifyListeners("mediaAction", ret);
        }
    }

    public static void notifySeek(long positionSec) {
        if (instance != null) {
            JSObject ret = new JSObject();
            ret.put("action", "seek");
            ret.put("position", positionSec);
            instance.notifyListeners("mediaAction", ret);
        }
    }

    public static void notifyNativeState(String state, int positionSec, int durationSec, String detail) {
        if (instance != null) {
            JSObject ret = new JSObject();
            ret.put("state", state);
            ret.put("position", Math.max(0, positionSec));
            ret.put("duration", Math.max(0, durationSec));
            if (detail != null && !detail.isEmpty()) {
                ret.put("detail", detail);
            }
            instance.notifyListeners("nativeState", ret);
        }
    }

    public static void notifyNativeProgress(int positionSec, int durationSec) {
        if (instance != null) {
            JSObject ret = new JSObject();
            ret.put("position", Math.max(0, positionSec));
            ret.put("duration", Math.max(0, durationSec));
            instance.notifyListeners("nativeProgress", ret);
        }
    }

    private static void notifyDownloadProgress(String trackId, double progress) {
        if (instance != null) {
            JSObject ret = new JSObject();
            ret.put("trackId", trackId);
            ret.put("progress", progress);
            instance.notifyListeners("offlineDownloadProgress", ret);
        }
    }

    private String sanitizeSegment(String raw, String fallback) {
        if (raw == null) return fallback;
        String clean = raw.trim().replaceAll("[^a-zA-Z0-9_-]", "");
        if (clean.isEmpty()) return fallback;
        return clean.length() > 64 ? clean.substring(0, 64) : clean;
    }

    private File getUserOfflineDir(Context context, String userId) {
        String safeUser = sanitizeSegment(userId, "");
        if (safeUser.isEmpty()) return null;
        File dir = new File(new File(context.getFilesDir(), "offline"), safeUser);
        if (!dir.exists()) {
            dir.mkdirs();
        }
        return dir;
    }

    private File getManifestFile(File userDir) {
        return new File(userDir, "manifest.json");
    }

    private JSONArray readManifest(File userDir) {
        File manifestFile = getManifestFile(userDir);
        if (!manifestFile.exists()) return new JSONArray();
        try (FileInputStream fis = new FileInputStream(manifestFile);
             BufferedReader reader = new BufferedReader(new InputStreamReader(fis, StandardCharsets.UTF_8))) {
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = reader.readLine()) != null) {
                sb.append(line);
            }
            return new JSONArray(sb.toString());
        } catch (Exception e) {
            return new JSONArray();
        }
    }

    private void writeManifest(File userDir, JSONArray arr) throws Exception {
        File manifestFile = getManifestFile(userDir);
        File tmpFile = new File(userDir, "manifest.json.tmp");
        try (FileOutputStream fos = new FileOutputStream(tmpFile)) {
            fos.write(arr.toString().getBytes(StandardCharsets.UTF_8));
            fos.flush();
        }
        if (!tmpFile.renameTo(manifestFile)) {
            try (FileOutputStream fos = new FileOutputStream(manifestFile)) {
                fos.write(arr.toString().getBytes(StandardCharsets.UTF_8));
                fos.flush();
            }
            tmpFile.delete();
        }
    }

    private String extForContentType(String contentType) {
        if (contentType == null) return "m4a";
        String ct = contentType.toLowerCase();
        if (ct.contains("mp4") || ct.contains("m4a") || ct.contains("aac")) return "m4a";
        if (ct.contains("mpeg") || ct.contains("mp3")) return "mp3";
        if (ct.contains("ogg")) return "ogg";
        if (ct.contains("webm")) return "webm";
        return "m4a";
    }

    private File findAudioFileForTrack(File userDir, JSONArray manifest, String safeTrackId) {
        for (int i = 0; i < manifest.length(); i++) {
            JSONObject item = manifest.optJSONObject(i);
            if (item != null && safeTrackId.equals(sanitizeSegment(item.optString("id"), ""))) {
                String storedPath = item.optString("filePath", "");
                if (!storedPath.isEmpty()) {
                    File f = new File(storedPath);
                    if (f.exists() && f.length() >= MIN_VALID_AUDIO_BYTES) {
                        return f;
                    }
                }
            }
        }
        for (String ext : new String[]{"m4a", "webm", "mp3", "ogg"}) {
            File candidate = new File(userDir, safeTrackId + "." + ext);
            if (candidate.exists() && candidate.length() >= MIN_VALID_AUDIO_BYTES) {
                return candidate;
            }
        }
        return null;
    }

    @PluginMethod
    public void downloadOfflineFile(PluginCall call) {
        final String userId = call.getString("userId", "");
        final String trackId = call.getString("trackId", "");
        final String rawUrl = call.getString("url", "");
        final String token = call.getString("token", "");
        final String title = call.getString("title", "Track");
        final String artistName = call.getString("artistName", "Artist");
        final String thumbnail = call.getString("thumbnail", "");
        final int durationSec = call.getInt("durationSec", 200);
        final String category = call.getString("category", "Music");
        final boolean isManual = Boolean.TRUE.equals(call.getBoolean("isManual", true));

        final Context context = getContext();
        if (context == null) {
            call.reject("Context is null");
            return;
        }
        final File userDir = getUserOfflineDir(context, userId);
        final String safeTrackId = sanitizeSegment(trackId, "");
        if (userDir == null || safeTrackId.isEmpty()) {
            call.reject("Sign in required for offline downloads.");
            return;
        }
        if (rawUrl == null || (!rawUrl.startsWith("https://") && !rawUrl.startsWith("http://"))) {
            call.reject("Invalid download URL.");
            return;
        }

        downloadExecutor.execute(() -> {
            HttpURLConnection conn = null;
            InputStream in = null;
            FileOutputStream out = null;
            File tmpFile = new File(userDir, safeTrackId + ".part");
            String lastErr = null;

            // Build candidate attempts: 1) On-device Innertube IOS direct audio/mp4, 2) Server fallback URL
            java.util.List<String[]> attempts = new java.util.ArrayList<>();
            YouTubeAudioResolver.ResolvedAudio resolved = YouTubeAudioResolver.resolve(trackId, false);
            if (resolved != null && resolved.url != null) {
                attempts.add(new String[]{"direct", resolved.url, resolved.userAgent, resolved.ext});
            }
            if (rawUrl != null && (rawUrl.startsWith("https://") || rawUrl.startsWith("http://"))) {
                attempts.add(new String[]{"server", rawUrl, "Mozilla/5.0 (Linux; Android 14) Musicfy/1.0", ""});
            }

            if (attempts.isEmpty()) {
                call.reject("Could not locate audio stream for this track.");
                return;
            }

            for (int attemptIdx = 0; attemptIdx < attempts.size(); attemptIdx++) {
                String[] attempt = attempts.get(attemptIdx);
                String mode = attempt[0];
                String targetUrl = attempt[1];
                String ua = attempt[2];
                String hintExt = attempt[3];

                try {
                    URL url = new URL(targetUrl);
                    conn = (HttpURLConnection) url.openConnection();
                    conn.setRequestMethod("GET");
                    conn.setConnectTimeout(12000);
                    conn.setReadTimeout(30000);
                    conn.setInstanceFollowRedirects(true);
                    if (ua != null && !ua.isEmpty()) {
                        conn.setRequestProperty("User-Agent", ua);
                    }
                    if ("server".equals(mode) && token != null && !token.trim().isEmpty()) {
                        conn.setRequestProperty("Authorization", "Bearer " + token.trim());
                    }
                    conn.connect();

                    int code = conn.getResponseCode();
                    if ("direct".equals(mode) && (code == 403 || code == 410)) {
                        YouTubeAudioResolver.invalidate(trackId);
                        YouTubeAudioResolver.ResolvedAudio fresh = YouTubeAudioResolver.resolve(trackId, true);
                        if (fresh != null && fresh.url != null) {
                            conn.disconnect();
                            conn = null;
                            attempts.add(attemptIdx + 1, new String[]{"direct-retry", fresh.url, fresh.userAgent, fresh.ext});
                            continue;
                        }
                    }
                    if ("server".equals(mode) && (code == 401 || code == 403)) {
                        lastErr = "Please sign in again to download this track.";
                        continue;
                    }
                    if (code < 200 || code >= 300) {
                        lastErr = code >= 500
                                ? "Audio server is temporarily unavailable (HTTP " + code + ")."
                                : "Download failed (HTTP " + code + ").";
                        continue;
                    }

                    String contentType = conn.getContentType();
                    if (contentType != null) {
                        String ctLower = contentType.toLowerCase();
                        if (ctLower.contains("application/json") || ctLower.contains("text/html")) {
                            lastErr = "Server did not return an audio file.";
                            continue;
                        }
                    }

                    long totalLength = conn.getContentLengthLong();
                    String ext = (hintExt != null && !hintExt.isEmpty()) ? hintExt : extForContentType(contentType);
                    File destFile = new File(userDir, safeTrackId + "." + ext);

                    in = conn.getInputStream();
                    out = new FileOutputStream(tmpFile);

                    byte[] buffer = new byte[16384];
                    int read;
                    long received = 0L;
                    long lastEmit = 0L;

                    while ((read = in.read(buffer)) != -1) {
                        out.write(buffer, 0, read);
                        received += read;
                        if (totalLength > 0) {
                            long now = System.currentTimeMillis();
                            if (now - lastEmit > 250L) {
                                lastEmit = now;
                                double pct = Math.min(0.95, (double) received / (double) totalLength);
                                notifyDownloadProgress(trackId, pct);
                            }
                        }
                    }
                    out.flush();
                    out.close();
                    out = null;
                    in.close();
                    in = null;
                    conn.disconnect();
                    conn = null;

                    if (received < MIN_VALID_AUDIO_BYTES) {
                        tmpFile.delete();
                        lastErr = "Downloaded file was incomplete or invalid.";
                        continue;
                    }

                    if (destFile.exists()) {
                        destFile.delete();
                    }
                    if (!tmpFile.renameTo(destFile)) {
                        lastErr = "Failed to save offline file to device storage.";
                        continue;
                    }

                    // Update user-scoped manifest.json atomically
                    synchronized (manifestLock) {
                        JSONArray manifest = readManifest(userDir);
                        JSONArray next = new JSONArray();
                        for (int i = 0; i < manifest.length(); i++) {
                            JSONObject item = manifest.optJSONObject(i);
                            if (item != null && !safeTrackId.equals(sanitizeSegment(item.optString("id"), ""))) {
                                next.put(item);
                            }
                        }

                        JSONObject entry = new JSONObject();
                        entry.put("id", trackId);
                        entry.put("userId", userId);
                        entry.put("title", title);
                        entry.put("artistName", artistName);
                        entry.put("thumbnail", thumbnail);
                        entry.put("durationSec", durationSec);
                        entry.put("category", category);
                        entry.put("fileSize", received);
                        entry.put("filePath", destFile.getAbsolutePath());
                        entry.put("contentType", contentType != null ? contentType : "audio/" + ext);
                        entry.put("downloadedAt", System.currentTimeMillis());
                        entry.put("isManual", isManual);
                        next.put(entry);

                        writeManifest(userDir, next);
                    }

                    notifyDownloadProgress(trackId, 1.0);
                    JSObject res = new JSObject();
                    res.put("filePath", destFile.getAbsolutePath());
                    res.put("fileSize", received);
                    res.put("ext", ext);
                    res.put("source", mode);
                    call.resolve(res);
                    return;
                } catch (Exception e) {
                    tmpFile.delete();
                    lastErr = "Download error: " + (e.getMessage() != null ? e.getMessage() : "network failure");
                } finally {
                    try { if (out != null) { out.close(); out = null; } } catch (Exception ignored) {}
                    try { if (in != null) { in.close(); in = null; } } catch (Exception ignored) {}
                    if (conn != null) { conn.disconnect(); conn = null; }
                }
            }

            call.reject(lastErr != null ? lastErr : "Could not download audio for this track.");
        });
    }

    @PluginMethod
    public void getOfflineFilePath(PluginCall call) {
        String userId = call.getString("userId", "");
        String trackId = call.getString("trackId", "");
        Context context = getContext();
        if (context == null) {
            call.resolve(new JSObject().put("filePath", JSONObject.NULL));
            return;
        }
        File userDir = getUserOfflineDir(context, userId);
        String safeTrackId = sanitizeSegment(trackId, "");
        if (userDir == null || safeTrackId.isEmpty()) {
            call.resolve(new JSObject().put("filePath", JSONObject.NULL));
            return;
        }
        synchronized (manifestLock) {
            JSONArray manifest = readManifest(userDir);
            File f = findAudioFileForTrack(userDir, manifest, safeTrackId);
            JSObject ret = new JSObject();
            ret.put("filePath", f != null ? f.getAbsolutePath() : JSONObject.NULL);
            ret.put("exists", f != null);
            call.resolve(ret);
        }
    }

    @PluginMethod
    public void listOfflineFiles(PluginCall call) {
        String userId = call.getString("userId", "");
        Context context = getContext();
        JSArray outList = new JSArray();
        if (context == null) {
            call.resolve(new JSObject().put("tracks", outList));
            return;
        }
        File userDir = getUserOfflineDir(context, userId);
        if (userDir == null) {
            call.resolve(new JSObject().put("tracks", outList));
            return;
        }
        synchronized (manifestLock) {
            JSONArray manifest = readManifest(userDir);
            JSONArray cleaned = new JSONArray();
            boolean dirty = false;

            for (int i = 0; i < manifest.length(); i++) {
                JSONObject item = manifest.optJSONObject(i);
                if (item == null) continue;
                String safeTrackId = sanitizeSegment(item.optString("id"), "");
                File f = findAudioFileForTrack(userDir, manifest, safeTrackId);
                if (f != null) {
                    try {
                        item.put("filePath", f.getAbsolutePath());
                        item.put("fileSize", f.length());
                    } catch (Exception ignored) {}
                    cleaned.put(item);
                    outList.put(item);
                } else {
                    dirty = true;
                }
            }
            if (dirty) {
                try { writeManifest(userDir, cleaned); } catch (Exception ignored) {}
            }
        }
        JSObject ret = new JSObject();
        ret.put("tracks", outList);
        call.resolve(ret);
    }

    @PluginMethod
    public void deleteOfflineFile(PluginCall call) {
        String userId = call.getString("userId", "");
        String trackId = call.getString("trackId", "");
        Context context = getContext();
        if (context == null) {
            call.resolve();
            return;
        }
        File userDir = getUserOfflineDir(context, userId);
        String safeTrackId = sanitizeSegment(trackId, "");
        if (userDir == null || safeTrackId.isEmpty()) {
            call.resolve();
            return;
        }
        synchronized (manifestLock) {
            JSONArray manifest = readManifest(userDir);
            JSONArray next = new JSONArray();
            for (int i = 0; i < manifest.length(); i++) {
                JSONObject item = manifest.optJSONObject(i);
                if (item == null) continue;
                if (safeTrackId.equals(sanitizeSegment(item.optString("id"), ""))) {
                    String fp = item.optString("filePath", "");
                    if (!fp.isEmpty()) {
                        new File(fp).delete();
                    }
                } else {
                    next.put(item);
                }
            }
            for (String ext : new String[]{"m4a", "webm", "mp3", "ogg", "part"}) {
                File f = new File(userDir, safeTrackId + "." + ext);
                if (f.exists()) f.delete();
            }
            try { writeManifest(userDir, next); } catch (Exception ignored) {}
        }
        call.resolve();
    }

    @PluginMethod
    public void clearAutoCachedOfflineFiles(PluginCall call) {
        String userId = call.getString("userId", "");
        Context context = getContext();
        if (context == null) {
            call.resolve();
            return;
        }
        File userDir = getUserOfflineDir(context, userId);
        if (userDir == null) {
            call.resolve();
            return;
        }
        synchronized (manifestLock) {
            JSONArray manifest = readManifest(userDir);
            JSONArray next = new JSONArray();
            for (int i = 0; i < manifest.length(); i++) {
                JSONObject item = manifest.optJSONObject(i);
                if (item == null) continue;
                if (!item.optBoolean("isManual", true)) {
                    String fp = item.optString("filePath", "");
                    if (!fp.isEmpty()) {
                        new File(fp).delete();
                    }
                } else {
                    next.put(item);
                }
            }
            try { writeManifest(userDir, next); } catch (Exception ignored) {}
        }
        call.resolve();
    }

    @PluginMethod
    public void playTrackNative(PluginCall call) {
        String trackId = call.getString("trackId", "");
        if (trackId == null || trackId.trim().isEmpty()) {
            call.reject("trackId is required");
            return;
        }
        String fallbackUrl = call.getString("fallbackUrl", "");
        String title = call.getString("title", "Musicfy");
        String artist = call.getString("artist", "Playing Music");
        String artwork = call.getString("artwork", "");
        Integer positionSec = call.getInt("position", 0);
        Integer durationSec = call.getInt("duration", 0);
        Double volume = call.getDouble("volume", 0.8);

        Context context = getContext();
        if (context == null) {
            call.reject("Context is null");
            return;
        }

        Intent intent = new Intent(context, MusicPlaybackService.class);
        intent.setAction(MusicPlaybackService.ACTION_PLAY_TRACK);
        intent.putExtra(MusicPlaybackService.EXTRA_TRACK_ID, trackId.trim());
        intent.putExtra(MusicPlaybackService.EXTRA_URL, fallbackUrl != null ? fallbackUrl.trim() : "");
        intent.putExtra(MusicPlaybackService.EXTRA_TITLE, title);
        intent.putExtra(MusicPlaybackService.EXTRA_ARTIST, artist);
        intent.putExtra(MusicPlaybackService.EXTRA_ARTWORK, artwork);
        intent.putExtra(MusicPlaybackService.EXTRA_POSITION_SEC, positionSec != null ? Math.max(0, positionSec) : 0);
        intent.putExtra(MusicPlaybackService.EXTRA_DURATION_SEC, durationSec != null ? Math.max(0, durationSec) : 0);
        intent.putExtra(MusicPlaybackService.EXTRA_VOLUME, volume != null ? Math.max(0.0f, Math.min(1.0f, volume.floatValue())) : 0.8f);

        try {
            ContextCompat.startForegroundService(context, intent);
            call.resolve();
        } catch (Exception e) {
            call.reject("Failed to start native track playback: " + e.getMessage());
        }
    }

    @PluginMethod
    public void playUrl(PluginCall call) {
        String url = call.getString("url", "");
        if (url == null || url.trim().isEmpty()) {
            call.reject("Stream URL is required");
            return;
        }
        String title = call.getString("title", "Musicfy");
        String artist = call.getString("artist", "Playing Music");
        String artwork = call.getString("artwork", "");
        Integer positionSec = call.getInt("position", 0);
        Integer durationSec = call.getInt("duration", 0);
        Double volume = call.getDouble("volume", 0.8);

        Context context = getContext();
        if (context == null) {
            call.reject("Context is null");
            return;
        }

        Intent intent = new Intent(context, MusicPlaybackService.class);
        intent.setAction(MusicPlaybackService.ACTION_PLAY_URL);
        intent.putExtra(MusicPlaybackService.EXTRA_URL, url.trim());
        intent.putExtra(MusicPlaybackService.EXTRA_TITLE, title);
        intent.putExtra(MusicPlaybackService.EXTRA_ARTIST, artist);
        intent.putExtra(MusicPlaybackService.EXTRA_ARTWORK, artwork);
        intent.putExtra(MusicPlaybackService.EXTRA_POSITION_SEC, positionSec != null ? Math.max(0, positionSec) : 0);
        intent.putExtra(MusicPlaybackService.EXTRA_DURATION_SEC, durationSec != null ? Math.max(0, durationSec) : 0);
        intent.putExtra(MusicPlaybackService.EXTRA_VOLUME, volume != null ? Math.max(0.0f, Math.min(1.0f, volume.floatValue())) : 0.8f);

        try {
            ContextCompat.startForegroundService(context, intent);
            call.resolve();
        } catch (Exception e) {
            call.reject("Failed to start native playback: " + e.getMessage());
        }
    }

    @PluginMethod
    public void pauseNative(PluginCall call) {
        sendServiceAction(call, MusicPlaybackService.ACTION_PAUSE_NATIVE);
    }

    @PluginMethod
    public void resumeNative(PluginCall call) {
        sendServiceAction(call, MusicPlaybackService.ACTION_RESUME_NATIVE);
    }

    @PluginMethod
    public void seekNative(PluginCall call) {
        Integer positionSec = call.getInt("position", 0);
        Context context = getContext();
        if (context == null) {
            call.reject("Context is null");
            return;
        }
        Intent intent = new Intent(context, MusicPlaybackService.class);
        intent.setAction(MusicPlaybackService.ACTION_SEEK_NATIVE);
        intent.putExtra(MusicPlaybackService.EXTRA_POSITION_SEC, positionSec != null ? Math.max(0, positionSec) : 0);
        try {
            context.startService(intent);
            call.resolve();
        } catch (Exception e) {
            call.reject("Failed to seek native playback: " + e.getMessage());
        }
    }

    @PluginMethod
    public void setNativeVolume(PluginCall call) {
        Double volume = call.getDouble("volume", 0.8);
        Context context = getContext();
        if (context == null) {
            call.reject("Context is null");
            return;
        }
        Intent intent = new Intent(context, MusicPlaybackService.class);
        intent.setAction(MusicPlaybackService.ACTION_SET_VOLUME);
        intent.putExtra(MusicPlaybackService.EXTRA_VOLUME, volume != null ? Math.max(0.0f, Math.min(1.0f, volume.floatValue())) : 0.8f);
        try {
            context.startService(intent);
            call.resolve();
        } catch (Exception e) {
            call.reject("Failed to set native volume: " + e.getMessage());
        }
    }

    @PluginMethod
    public void stopNative(PluginCall call) {
        sendServiceAction(call, MusicPlaybackService.ACTION_STOP_NATIVE);
    }

    private void sendServiceAction(PluginCall call, String action) {
        Context context = getContext();
        if (context == null) {
            call.reject("Context is null");
            return;
        }
        Intent intent = new Intent(context, MusicPlaybackService.class);
        intent.setAction(action);
        try {
            context.startService(intent);
            call.resolve();
        } catch (Exception e) {
            call.reject("Failed to send service action: " + e.getMessage());
        }
    }

    @PluginMethod
    public void updateTrackInfo(PluginCall call) {
        String title = call.getString("title", "Musicfy");
        String artist = call.getString("artist", "Playing Music");
        String artwork = call.getString("artwork", "");
        Boolean isPlaying = call.getBoolean("isPlaying", false);
        Integer positionSec = call.getInt("position", 0);
        Integer durationSec = call.getInt("duration", 0);

        Context context = getContext();
        if (context != null) {
            Intent intent = new Intent(context, MusicPlaybackService.class);
            intent.setAction(MusicPlaybackService.ACTION_UPDATE);
            intent.putExtra(MusicPlaybackService.EXTRA_TITLE, title);
            intent.putExtra(MusicPlaybackService.EXTRA_ARTIST, artist);
            intent.putExtra(MusicPlaybackService.EXTRA_ARTWORK, artwork);
            intent.putExtra(MusicPlaybackService.EXTRA_IS_PLAYING, isPlaying != null && isPlaying);
            intent.putExtra(MusicPlaybackService.EXTRA_POSITION_SEC, positionSec != null ? Math.max(0, positionSec) : 0);
            intent.putExtra(MusicPlaybackService.EXTRA_DURATION_SEC, durationSec != null ? Math.max(0, durationSec) : 0);

            try {
                ContextCompat.startForegroundService(context, intent);
                call.resolve();
            } catch (Exception e) {
                call.reject("Failed to start playback service: " + e.getMessage());
            }
        } else {
            call.reject("Context is null");
        }
    }

    @PluginMethod
    public void stopPlayback(PluginCall call) {
        sendServiceAction(call, MusicPlaybackService.ACTION_STOP);
    }
}
