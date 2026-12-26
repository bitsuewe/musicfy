package com.musicfy.app;

import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;

/**
 * Resolves direct HTTPS audio/mp4 (AAC itag 140) stream URLs from YouTube Innertube IOS client
 * directly on the user's device IP (avoids datacenter IP bot-blocks and double-hop proxy latency).
 */
public final class YouTubeAudioResolver {

    private static final String TAG = "MusicfyAudio";
    public static final String IOS_USER_AGENT = "com.google.ios.youtube/20.11.6 (iPhone10,4; U; CPU iOS 16_7_7 like Mac OS X)";
    private static final String PLAYER_ENDPOINT = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";
    private static final Pattern VALID_ID = Pattern.compile("^[a-zA-Z0-9_-]{6,20}$");
    private static final long CACHE_TTL_MS = 90L * 60L * 1000L; // 90 minutes (googlevideo URLs expire ~6h)
    private static final int MAX_CACHE_ENTRIES = 200;

    private static final Map<String, ResolvedAudio> CACHE = new ConcurrentHashMap<>();

    public static final class ResolvedAudio {
        public final String url;
        public final String mimeType;
        public final String ext;
        public final long contentLength;
        public final int bitrate;
        public final String userAgent;
        public final long resolvedAtMs;

        ResolvedAudio(String url, String mimeType, String ext, long contentLength, int bitrate, String userAgent) {
            this.url = url;
            this.mimeType = mimeType;
            this.ext = ext;
            this.contentLength = contentLength;
            this.bitrate = bitrate;
            this.userAgent = userAgent;
            this.resolvedAtMs = System.currentTimeMillis();
        }
    }

    private YouTubeAudioResolver() {}

    public static void invalidate(String trackId) {
        if (trackId != null) {
            CACHE.remove(trackId.trim());
        }
    }

    public static ResolvedAudio resolve(String rawTrackId, boolean forceRefresh) {
        if (rawTrackId == null) return null;
        String trackId = rawTrackId.trim();
        if (!VALID_ID.matcher(trackId).matches()) {
            Log.w(TAG, "Invalid video ID rejected: " + trackId);
            return null;
        }

        if (!forceRefresh) {
            ResolvedAudio cached = CACHE.get(trackId);
            if (cached != null && (System.currentTimeMillis() - cached.resolvedAtMs) < CACHE_TTL_MS) {
                return cached;
            }
        }

        HttpURLConnection conn = null;
        InputStream in = null;
        try {
            JSONObject client = new JSONObject();
            client.put("clientName", "IOS");
            client.put("clientVersion", "20.11.6");
            client.put("deviceMake", "Apple");
            client.put("deviceModel", "iPhone10,4");
            client.put("hl", "en");
            client.put("gl", "US");
            client.put("osName", "iOS");
            client.put("osVersion", "16.7.7.20H330");
            client.put("userAgent", IOS_USER_AGENT);

            JSONObject context = new JSONObject();
            context.put("client", client);

            JSONObject payload = new JSONObject();
            payload.put("videoId", trackId);
            payload.put("context", context);

            byte[] bodyBytes = payload.toString().getBytes(StandardCharsets.UTF_8);

            URL url = new URL(PLAYER_ENDPOINT);
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setConnectTimeout(12000);
            conn.setReadTimeout(12000);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("User-Agent", IOS_USER_AGENT);
            conn.setRequestProperty("X-YouTube-Client-Name", "5");
            conn.setRequestProperty("X-YouTube-Client-Version", "20.11.6");
            conn.setFixedLengthStreamingMode(bodyBytes.length);

            try (OutputStream out = conn.getOutputStream()) {
                out.write(bodyBytes);
                out.flush();
            }

            int status = conn.getResponseCode();
            in = (status >= 200 && status < 300) ? conn.getInputStream() : conn.getErrorStream();
            if (in == null) {
                Log.w(TAG, "Innertube empty response HTTP " + status + " for " + trackId);
                return null;
            }

            StringBuilder sb = new StringBuilder();
            try (BufferedReader reader = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) {
                    sb.append(line);
                }
            }

            if (status < 200 || status >= 300) {
                Log.w(TAG, "Innertube HTTP " + status + " for " + trackId);
                return null;
            }

            JSONObject root = new JSONObject(sb.toString());
            JSONObject playability = root.optJSONObject("playabilityStatus");
            String playStatus = (playability != null) ? playability.optString("status", "") : "";
            if (!"OK".equals(playStatus)) {
                String reason = (playability != null) ? playability.optString("reason", "") : "";
                Log.w(TAG, "Innertube unplayable for " + trackId + ": " + playStatus + " " + reason);
                return null;
            }

            JSONObject streamingData = root.optJSONObject("streamingData");
            if (streamingData == null) {
                Log.w(TAG, "Innertube missing streamingData for " + trackId);
                return null;
            }

            JSONArray adaptive = streamingData.optJSONArray("adaptiveFormats");
            if (adaptive == null || adaptive.length() == 0) {
                Log.w(TAG, "Innertube missing adaptiveFormats for " + trackId);
                return null;
            }

            ResolvedAudio bestMp4 = null;
            ResolvedAudio bestAny = null;

            for (int i = 0; i < adaptive.length(); i++) {
                JSONObject fmt = adaptive.optJSONObject(i);
                if (fmt == null) continue;
                String mime = fmt.optString("mimeType", "").toLowerCase();
                String audioUrl = fmt.optString("url", "");
                if (!mime.startsWith("audio/") || !audioUrl.startsWith("https://")) {
                    continue;
                }

                int bitrate = fmt.optInt("bitrate", 0);
                long contentLen = 0L;
                try {
                    String lenStr = fmt.optString("contentLength", "0");
                    contentLen = Long.parseLong(lenStr);
                } catch (Exception ignored) {}

                String cleanMime = mime.split(";")[0].trim();
                String ext = cleanMime.contains("mp4") || cleanMime.contains("m4a") || cleanMime.contains("aac")
                        ? "m4a"
                        : cleanMime.contains("mpeg") || cleanMime.contains("mp3")
                            ? "mp3"
                            : cleanMime.contains("ogg") ? "ogg" : "webm";

                ResolvedAudio candidate = new ResolvedAudio(audioUrl, cleanMime, ext, contentLen, bitrate, IOS_USER_AGENT);
                if (cleanMime.contains("mp4")) {
                    if (bestMp4 == null || candidate.bitrate > bestMp4.bitrate) {
                        bestMp4 = candidate;
                    }
                }
                if (bestAny == null || candidate.bitrate > bestAny.bitrate) {
                    bestAny = candidate;
                }
            }

            ResolvedAudio chosen = (bestMp4 != null) ? bestMp4 : bestAny;
            if (chosen == null) {
                Log.w(TAG, "Innertube returned no direct audio URLs for " + trackId);
                return null;
            }

            if (CACHE.size() >= MAX_CACHE_ENTRIES) {
                CACHE.clear();
            }
            CACHE.put(trackId, chosen);
            Log.i(TAG, "Resolved direct audio for " + trackId + " (" + chosen.mimeType + ", " + chosen.bitrate + "bps, " + chosen.contentLength + "B)");
            return chosen;
        } catch (Exception e) {
            Log.e(TAG, "Innertube resolve error for " + trackId + ": " + e.getMessage());
            return null;
        } finally {
            try { if (in != null) in.close(); } catch (Exception ignored) {}
            if (conn != null) conn.disconnect();
        }
    }
}
