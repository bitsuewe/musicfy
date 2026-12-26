package com.musicfy.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.MediaPlayer;
import android.net.Uri;
import android.os.Binder;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.support.v4.media.MediaMetadataCompat;
import android.support.v4.media.session.MediaSessionCompat;
import android.support.v4.media.session.PlaybackStateCompat;
import android.util.Log;

import androidx.core.app.NotificationCompat;
import androidx.media.app.NotificationCompat.MediaStyle;

import java.io.File;
import java.io.FileInputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class MusicPlaybackService extends Service {

    public static final String CHANNEL_ID = "musicfy_playback_channel";
    public static final int NOTIFICATION_ID = 10101;

    public static final String ACTION_PLAY = "com.musicfy.app.PLAY";
    public static final String ACTION_PAUSE = "com.musicfy.app.PAUSE";
    public static final String ACTION_PREV = "com.musicfy.app.PREV";
    public static final String ACTION_NEXT = "com.musicfy.app.NEXT";
    public static final String ACTION_STOP = "com.musicfy.app.STOP";
    public static final String ACTION_UPDATE = "com.musicfy.app.UPDATE";

    // Native MediaPlayer engine actions (run completely independent of WebView lifecycle)
    public static final String ACTION_PLAY_TRACK = "com.musicfy.app.PLAY_TRACK";
    public static final String ACTION_PLAY_URL = "com.musicfy.app.PLAY_URL";
    public static final String ACTION_PAUSE_NATIVE = "com.musicfy.app.PAUSE_NATIVE";
    public static final String ACTION_RESUME_NATIVE = "com.musicfy.app.RESUME_NATIVE";
    public static final String ACTION_SEEK_NATIVE = "com.musicfy.app.SEEK_NATIVE";
    public static final String ACTION_SET_VOLUME = "com.musicfy.app.SET_VOLUME";
    public static final String ACTION_STOP_NATIVE = "com.musicfy.app.STOP_NATIVE";

    public static final String EXTRA_TRACK_ID = "extra_track_id";
    public static final String EXTRA_URL = "extra_url";
    public static final String EXTRA_TITLE = "extra_title";
    public static final String EXTRA_ARTIST = "extra_artist";
    public static final String EXTRA_ARTWORK = "extra_artwork";
    public static final String EXTRA_IS_PLAYING = "extra_is_playing";
    public static final String EXTRA_POSITION_SEC = "extra_position_sec";
    public static final String EXTRA_DURATION_SEC = "extra_duration_sec";
    public static final String EXTRA_VOLUME = "extra_volume";

    private MediaSessionCompat mediaSession;
    private PowerManager.WakeLock wakeLock;
    private NotificationManager notificationManager;
    private AudioManager audioManager;
    private AudioFocusRequest audioFocusRequest;
    private boolean hasAudioFocus = false;
    private boolean resumeOnFocusGain = false;
    private boolean noisyReceiverRegistered = false;

    // Native MediaPlayer state
    private MediaPlayer mediaPlayer;
    private volatile boolean usingNativePlayer = false;
    private boolean mediaPlayerPrepared = false;
    private long pendingSeekMs = 0L;
    private float userVolume = 0.8f;
    private int playbackGeneration = 0;

    private String currentTitle = "Musicfy";
    private String currentArtist = "Playing Music";
    private volatile String currentArtworkUrl = "";
    private boolean isPlaying = false;
    private long currentPositionMs = 0L;
    private long currentDurationMs = 0L;
    private volatile Bitmap currentArtBitmap = null;
    private final ExecutorService artworkExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService resolveExecutor = Executors.newSingleThreadExecutor();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private long lastNotificationProgressUpdateMs = 0L;
    private String activeTrackIdForRetry = null;
    private String activeFallbackUrlForRetry = null;
    private boolean retriedFreshUrl = false;

    private final Runnable progressRunnable = new Runnable() {
        @Override
        public void run() {
            if (usingNativePlayer && mediaPlayer != null && mediaPlayerPrepared && isPlaying) {
                try {
                    if (mediaPlayer.isPlaying()) {
                        int posMs = Math.max(0, mediaPlayer.getCurrentPosition());
                        int durMs = Math.max(0, mediaPlayer.getDuration());
                        currentPositionMs = posMs;
                        if (durMs > 0) {
                            currentDurationMs = durMs;
                        }
                        NativeAudioPlugin.notifyNativeProgress(posMs / 1000, (int) (currentDurationMs / 1000));

                        long now = System.currentTimeMillis();
                        if (now - lastNotificationProgressUpdateMs > 4000L) {
                            lastNotificationProgressUpdateMs = now;
                            updateMediaSessionState();
                        }
                    }
                } catch (Exception ignored) {}
                mainHandler.postDelayed(this, 500L);
            }
        }
    };

    private final AudioManager.OnAudioFocusChangeListener audioFocusChangeListener = focusChange -> {
        if (!usingNativePlayer) return;
        switch (focusChange) {
            case AudioManager.AUDIOFOCUS_LOSS:
                resumeOnFocusGain = false;
                hasAudioFocus = false;
                pauseNativeInternal(true);
                break;
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT:
                resumeOnFocusGain = isPlaying;
                pauseNativeInternal(true);
                break;
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK:
                if (mediaPlayer != null && mediaPlayerPrepared) {
                    try {
                        float duckVol = userVolume * 0.25f;
                        mediaPlayer.setVolume(duckVol, duckVol);
                    } catch (Exception ignored) {}
                }
                break;
            case AudioManager.AUDIOFOCUS_GAIN:
                hasAudioFocus = true;
                if (mediaPlayer != null && mediaPlayerPrepared) {
                    try {
                        mediaPlayer.setVolume(userVolume, userVolume);
                    } catch (Exception ignored) {}
                }
                if (resumeOnFocusGain) {
                    resumeOnFocusGain = false;
                    resumeNativeInternal(true);
                }
                break;
        }
    };

    private final BroadcastReceiver noisyReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction()) && isPlaying) {
                if (usingNativePlayer) {
                    resumeOnFocusGain = false;
                    pauseNativeInternal(true);
                } else {
                    isPlaying = false;
                    releaseWakeLock();
                    NativeAudioPlugin.notifyAction("pause");
                    updateNotificationAndSession();
                }
            }
        }
    };

    private final IBinder binder = new LocalBinder();

    public class LocalBinder extends Binder {
        public MusicPlaybackService getService() {
            return MusicPlaybackService.this;
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();

        notificationManager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        createNotificationChannel();

        try {
            registerReceiver(noisyReceiver, new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY));
            noisyReceiverRegistered = true;
        } catch (Exception ignored) {}

        PowerManager powerManager = (PowerManager) getSystemService(Context.POWER_SERVICE);
        if (powerManager != null) {
            wakeLock = powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Musicfy:AudioWakeLock");
            wakeLock.setReferenceCounted(false);
        }

        mediaSession = new MediaSessionCompat(this, "MusicfyMediaSession");
        mediaSession.setFlags(MediaSessionCompat.FLAG_HANDLES_MEDIA_BUTTONS | MediaSessionCompat.FLAG_HANDLES_TRANSPORT_CONTROLS);
        mediaSession.setActive(true);

        mediaSession.setCallback(new MediaSessionCompat.Callback() {
            @Override
            public void onPlay() {
                if (usingNativePlayer) {
                    resumeNativeInternal(true);
                } else {
                    NativeAudioPlugin.notifyAction("play");
                }
            }

            @Override
            public void onPause() {
                if (usingNativePlayer) {
                    resumeOnFocusGain = false;
                    pauseNativeInternal(true);
                } else {
                    NativeAudioPlugin.notifyAction("pause");
                }
            }

            @Override
            public void onSkipToNext() {
                NativeAudioPlugin.notifyAction("next");
            }

            @Override
            public void onSkipToPrevious() {
                NativeAudioPlugin.notifyAction("prev");
            }

            @Override
            public void onStop() {
                releaseNativePlayer();
                releaseWakeLock();
                NativeAudioPlugin.notifyAction("stop");
                stopForegroundCompat();
                stopSelf();
            }

            @Override
            public void onSeekTo(long pos) {
                long sec = Math.max(0L, pos / 1000L);
                if (usingNativePlayer) {
                    seekNativeInternal(sec, true);
                } else {
                    NativeAudioPlugin.notifySeek(sec);
                }
            }
        });
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID,
                    "Musicfy Playback",
                    NotificationManager.IMPORTANCE_LOW
            );
            channel.setDescription("Music playback controls and lock screen widgets");
            channel.setShowBadge(false);
            channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            if (notificationManager != null) {
                notificationManager.createNotificationChannel(channel);
            }
        }
    }

    private boolean requestAudioFocus() {
        if (audioManager == null) return false;
        if (hasAudioFocus) return true;

        int result;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            AudioAttributes attrs = new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                    .build();
            audioFocusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                    .setAudioAttributes(attrs)
                    .setAcceptsDelayedFocusGain(true)
                    .setOnAudioFocusChangeListener(audioFocusChangeListener, mainHandler)
                    .build();
            result = audioManager.requestAudioFocus(audioFocusRequest);
        } else {
            result = audioManager.requestAudioFocus(
                    audioFocusChangeListener,
                    AudioManager.STREAM_MUSIC,
                    AudioManager.AUDIOFOCUS_GAIN
            );
        }
        hasAudioFocus = (result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED);
        return hasAudioFocus;
    }

    private void abandonAudioFocus() {
        if (audioManager == null) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && audioFocusRequest != null) {
                audioManager.abandonAudioFocusRequest(audioFocusRequest);
            } else {
                audioManager.abandonAudioFocus(audioFocusChangeListener);
            }
        } catch (Exception ignored) {}
        hasAudioFocus = false;
        resumeOnFocusGain = false;
    }

    private void startProgressUpdates() {
        mainHandler.removeCallbacks(progressRunnable);
        mainHandler.postDelayed(progressRunnable, 500L);
    }

    private void stopProgressUpdates() {
        mainHandler.removeCallbacks(progressRunnable);
    }

    private void releaseNativePlayer() {
        playbackGeneration += 1;
        stopProgressUpdates();
        mediaPlayerPrepared = false;
        usingNativePlayer = false;
        if (mediaPlayer != null) {
            try {
                mediaPlayer.setOnPreparedListener(null);
                mediaPlayer.setOnCompletionListener(null);
                mediaPlayer.setOnErrorListener(null);
                mediaPlayer.setOnBufferingUpdateListener(null);
                mediaPlayer.reset();
                mediaPlayer.release();
            } catch (Exception ignored) {}
            mediaPlayer = null;
        }
        abandonAudioFocus();
    }

    private void startNativeTrack(String trackId, String fallbackUrl, String title, String artist, String artworkUrl, int positionSec, int durationSec, float volume, boolean forceRefresh) {
        releaseNativePlayer();

        final int gen = ++playbackGeneration;
        usingNativePlayer = true;
        mediaPlayerPrepared = false;
        activeTrackIdForRetry = trackId;
        activeFallbackUrlForRetry = (fallbackUrl != null && !fallbackUrl.isEmpty()) ? fallbackUrl : null;
        retriedFreshUrl = forceRefresh;
        userVolume = Math.max(0.0f, Math.min(1.0f, volume));
        currentTitle = (title != null && !title.isEmpty()) ? title : "Musicfy";
        currentArtist = (artist != null && !artist.isEmpty()) ? artist : "Playing Music";
        pendingSeekMs = Math.max(0L, positionSec) * 1000L;
        currentPositionMs = pendingSeekMs;
        currentDurationMs = Math.max(0L, durationSec) * 1000L;
        isPlaying = true;

        acquireWakeLock();
        if (artworkUrl != null && !artworkUrl.equals(currentArtworkUrl)) {
            currentArtworkUrl = artworkUrl;
            updateNotificationAndSession();
            loadArtworkAsync(artworkUrl);
        } else {
            updateNotificationAndSession();
        }

        requestAudioFocus();
        NativeAudioPlugin.notifyNativeState("buffering", positionSec, durationSec, null);

        resolveExecutor.execute(() -> {
            YouTubeAudioResolver.ResolvedAudio resolved = YouTubeAudioResolver.resolve(trackId, forceRefresh);
            final String targetUrl;
            final String targetUa;
            if (resolved != null && resolved.url != null) {
                targetUrl = resolved.url;
                targetUa = resolved.userAgent;
            } else if (fallbackUrl != null && !fallbackUrl.isEmpty()) {
                targetUrl = fallbackUrl;
                targetUa = "Mozilla/5.0 (Linux; Android 14) Musicfy/1.0";
            } else {
                mainHandler.post(() -> handleNativeError(gen, "resolve_failed"));
                return;
            }

            mainHandler.post(() -> {
                if (gen != playbackGeneration || !usingNativePlayer) return;
                attachMediaPlayer(gen, targetUrl, targetUa);
            });
        });
    }

    private void startNativeUrl(String url, String title, String artist, String artworkUrl, int positionSec, int durationSec, float volume) {
        releaseNativePlayer();

        final int gen = ++playbackGeneration;
        usingNativePlayer = true;
        mediaPlayerPrepared = false;
        activeTrackIdForRetry = null;
        activeFallbackUrlForRetry = null;
        retriedFreshUrl = true;
        userVolume = Math.max(0.0f, Math.min(1.0f, volume));
        currentTitle = (title != null && !title.isEmpty()) ? title : "Musicfy";
        currentArtist = (artist != null && !artist.isEmpty()) ? artist : "Playing Music";
        pendingSeekMs = Math.max(0L, positionSec) * 1000L;
        currentPositionMs = pendingSeekMs;
        currentDurationMs = Math.max(0L, durationSec) * 1000L;
        isPlaying = true;

        acquireWakeLock();
        // Start foreground immediately to meet Android 12+ 5-second rule before async buffering completes
        if (artworkUrl != null && !artworkUrl.equals(currentArtworkUrl)) {
            currentArtworkUrl = artworkUrl;
            updateNotificationAndSession();
            loadArtworkAsync(artworkUrl);
        } else {
            updateNotificationAndSession();
        }

        requestAudioFocus();
        NativeAudioPlugin.notifyNativeState("buffering", positionSec, durationSec, null);

        attachMediaPlayer(gen, url, "Mozilla/5.0 (Linux; Android 14) Musicfy/1.0");
    }

    private void attachMediaPlayer(final int gen, final String url, final String userAgent) {
        try {
            final MediaPlayer mp = new MediaPlayer();
            mediaPlayer = mp;
            mp.setAudioAttributes(
                    new AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_MEDIA)
                            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                            .build()
            );
            mp.setWakeMode(getApplicationContext(), PowerManager.PARTIAL_WAKE_LOCK);
            mp.setVolume(userVolume, userVolume);

            if (url.startsWith("https://") || url.startsWith("http://")) {
                Map<String, String> headers = new HashMap<>();
                headers.put("User-Agent", (userAgent != null && !userAgent.isEmpty())
                        ? userAgent
                        : YouTubeAudioResolver.IOS_USER_AGENT);
                mp.setDataSource(getApplicationContext(), Uri.parse(url), headers);
            } else {
                String localPath = url.startsWith("file://") ? Uri.parse(url).getPath() : url;
                File localFile = (localPath != null) ? new File(localPath) : null;
                if (localFile == null || !localFile.exists()) {
                    handleNativeError(gen, "offline_file_missing");
                    return;
                }
                try (FileInputStream fis = new FileInputStream(localFile)) {
                    mp.setDataSource(fis.getFD());
                }
            }

            mp.setOnPreparedListener(player -> {
                if (gen != playbackGeneration || mediaPlayer != player) return;
                mediaPlayerPrepared = true;
                try {
                    int durMs = Math.max(0, player.getDuration());
                    if (durMs > 0) {
                        currentDurationMs = durMs;
                    }
                    if (pendingSeekMs > 0 && (currentDurationMs == 0 || pendingSeekMs < currentDurationMs - 1000L)) {
                        player.seekTo((int) pendingSeekMs);
                    }
                    pendingSeekMs = 0L;
                    player.setVolume(userVolume, userVolume);
                    if (isPlaying) {
                        player.start();
                        acquireWakeLock();
                        startProgressUpdates();
                        Log.i("MusicfyAudio", "Native MediaPlayer started (" + currentDurationMs + "ms)");
                        NativeAudioPlugin.notifyNativeState(
                                "playing",
                                (int) (Math.max(0, player.getCurrentPosition()) / 1000),
                                (int) (currentDurationMs / 1000),
                                null
                        );
                    } else {
                        NativeAudioPlugin.notifyNativeState(
                                "paused",
                                (int) (Math.max(0, player.getCurrentPosition()) / 1000),
                                (int) (currentDurationMs / 1000),
                                null
                        );
                    }
                    updateNotificationAndSession();
                } catch (Exception e) {
                    handleNativeError(gen, "prepare_failed: " + e.getMessage());
                }
            });

            mp.setOnCompletionListener(player -> {
                if (gen != playbackGeneration || mediaPlayer != player) return;
                isPlaying = false;
                stopProgressUpdates();
                currentPositionMs = currentDurationMs;
                updateNotificationAndSession();
                NativeAudioPlugin.notifyNativeState(
                        "ended",
                        (int) (currentPositionMs / 1000),
                        (int) (currentDurationMs / 1000),
                        null
                );
            });

            mp.setOnErrorListener((player, what, extra) -> {
                if (gen != playbackGeneration) return true;
                Log.e("MusicfyAudio", "MediaPlayer error what=" + what + " extra=" + extra);
                // If cached googlevideo URL failed once, invalidate cache & retry fresh once
                if (activeTrackIdForRetry != null && !retriedFreshUrl) {
                    String retryId = activeTrackIdForRetry;
                    String retryFallback = activeFallbackUrlForRetry;
                    YouTubeAudioResolver.invalidate(retryId);
                    startNativeTrack(
                            retryId,
                            retryFallback,
                            currentTitle,
                            currentArtist,
                            currentArtworkUrl,
                            (int) (currentPositionMs / 1000L),
                            (int) (currentDurationMs / 1000L),
                            userVolume,
                            true
                    );
                    return true;
                }
                handleNativeError(gen, "media_error_" + what + "_" + extra);
                return true;
            });

            mp.prepareAsync();
        } catch (Exception e) {
            Log.e("MusicfyAudio", "DataSource failed: " + e.getMessage());
            handleNativeError(gen, "datasource_failed: " + e.getMessage());
        }
    }

    private void handleNativeError(int gen, String detail) {
        if (gen != playbackGeneration) return;
        releaseNativePlayer();
        isPlaying = false;
        releaseWakeLock();
        updateNotificationAndSession();
        NativeAudioPlugin.notifyNativeState("error", (int) (currentPositionMs / 1000), (int) (currentDurationMs / 1000), detail);
    }

    private void pauseNativeInternal(boolean notifyJs) {
        isPlaying = false;
        stopProgressUpdates();
        if (mediaPlayer != null && mediaPlayerPrepared) {
            try {
                if (mediaPlayer.isPlaying()) {
                    mediaPlayer.pause();
                }
                currentPositionMs = Math.max(0, mediaPlayer.getCurrentPosition());
            } catch (Exception ignored) {}
        }
        releaseWakeLock();
        updateNotificationAndSession();
        if (notifyJs) {
            NativeAudioPlugin.notifyNativeState(
                    "paused",
                    (int) (currentPositionMs / 1000),
                    (int) (currentDurationMs / 1000),
                    null
            );
        }
    }

    private void resumeNativeInternal(boolean notifyJs) {
        if (!usingNativePlayer || mediaPlayer == null) {
            if (notifyJs) NativeAudioPlugin.notifyAction("play");
            return;
        }
        isPlaying = true;
        acquireWakeLock();
        requestAudioFocus();
        if (mediaPlayerPrepared) {
            try {
                mediaPlayer.setVolume(userVolume, userVolume);
                mediaPlayer.start();
                currentPositionMs = Math.max(0, mediaPlayer.getCurrentPosition());
                startProgressUpdates();
            } catch (Exception ignored) {}
        }
        updateNotificationAndSession();
        if (notifyJs) {
            NativeAudioPlugin.notifyNativeState(
                    "playing",
                    (int) (currentPositionMs / 1000),
                    (int) (currentDurationMs / 1000),
                    null
            );
        }
    }

    private void seekNativeInternal(long positionSec, boolean notifyJs) {
        long clampedMs = Math.max(0L, positionSec) * 1000L;
        if (currentDurationMs > 0L) {
            clampedMs = Math.min(currentDurationMs, clampedMs);
        }
        currentPositionMs = clampedMs;
        if (mediaPlayer != null && mediaPlayerPrepared) {
            try {
                mediaPlayer.seekTo((int) clampedMs);
            } catch (Exception ignored) {}
        } else {
            pendingSeekMs = clampedMs;
        }
        updateMediaSessionState();
        if (notifyJs) {
            NativeAudioPlugin.notifyNativeProgress((int) (clampedMs / 1000L), (int) (currentDurationMs / 1000L));
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && intent.getAction() != null) {
            String action = intent.getAction();

            if (ACTION_PLAY_TRACK.equals(action)) {
                String trackId = intent.getStringExtra(EXTRA_TRACK_ID);
                if (trackId != null && !trackId.isEmpty()) {
                    startNativeTrack(
                            trackId,
                            intent.getStringExtra(EXTRA_URL),
                            intent.getStringExtra(EXTRA_TITLE),
                            intent.getStringExtra(EXTRA_ARTIST),
                            intent.getStringExtra(EXTRA_ARTWORK),
                            intent.getIntExtra(EXTRA_POSITION_SEC, 0),
                            intent.getIntExtra(EXTRA_DURATION_SEC, 0),
                            intent.getFloatExtra(EXTRA_VOLUME, 0.8f),
                            false
                    );
                }
            } else if (ACTION_PLAY_URL.equals(action)) {
                String url = intent.getStringExtra(EXTRA_URL);
                if (url != null && !url.isEmpty()) {
                    startNativeUrl(
                            url,
                            intent.getStringExtra(EXTRA_TITLE),
                            intent.getStringExtra(EXTRA_ARTIST),
                            intent.getStringExtra(EXTRA_ARTWORK),
                            intent.getIntExtra(EXTRA_POSITION_SEC, 0),
                            intent.getIntExtra(EXTRA_DURATION_SEC, 0),
                            intent.getFloatExtra(EXTRA_VOLUME, 0.8f)
                    );
                }
            } else if (ACTION_PAUSE_NATIVE.equals(action)) {
                resumeOnFocusGain = false;
                pauseNativeInternal(false);
            } else if (ACTION_RESUME_NATIVE.equals(action)) {
                resumeNativeInternal(false);
            } else if (ACTION_SEEK_NATIVE.equals(action)) {
                seekNativeInternal(Math.max(0L, intent.getIntExtra(EXTRA_POSITION_SEC, 0)), false);
            } else if (ACTION_SET_VOLUME.equals(action)) {
                userVolume = Math.max(0.0f, Math.min(1.0f, intent.getFloatExtra(EXTRA_VOLUME, 0.8f)));
                if (mediaPlayer != null && mediaPlayerPrepared) {
                    try {
                        mediaPlayer.setVolume(userVolume, userVolume);
                    } catch (Exception ignored) {}
                }
            } else if (ACTION_STOP_NATIVE.equals(action)) {
                releaseNativePlayer();
            } else if (ACTION_UPDATE.equals(action)) {
                currentTitle = intent.getStringExtra(EXTRA_TITLE);
                if (currentTitle == null) currentTitle = "Musicfy";
                currentArtist = intent.getStringExtra(EXTRA_ARTIST);
                if (currentArtist == null) currentArtist = "Playing Music";
                String newArtUrl = intent.getStringExtra(EXTRA_ARTWORK);
                boolean nextPlaying = intent.getBooleanExtra(EXTRA_IS_PLAYING, false);
                if (!usingNativePlayer) {
                    isPlaying = nextPlaying;
                    currentPositionMs = Math.max(0L, intent.getIntExtra(EXTRA_POSITION_SEC, 0)) * 1000L;
                    int durSec = intent.getIntExtra(EXTRA_DURATION_SEC, 0);
                    if (durSec > 0) {
                        currentDurationMs = durSec * 1000L;
                    }
                    if (isPlaying) {
                        acquireWakeLock();
                    } else {
                        releaseWakeLock();
                    }
                }

                if (newArtUrl != null && !newArtUrl.equals(currentArtworkUrl)) {
                    currentArtworkUrl = newArtUrl;
                    updateNotificationAndSession();
                    loadArtworkAsync(newArtUrl);
                } else {
                    updateNotificationAndSession();
                }
            } else if (ACTION_PLAY.equals(action)) {
                if (usingNativePlayer) {
                    resumeNativeInternal(true);
                } else {
                    NativeAudioPlugin.notifyAction("play");
                }
            } else if (ACTION_PAUSE.equals(action)) {
                if (usingNativePlayer) {
                    resumeOnFocusGain = false;
                    pauseNativeInternal(true);
                } else {
                    NativeAudioPlugin.notifyAction("pause");
                }
            } else if (ACTION_NEXT.equals(action)) {
                NativeAudioPlugin.notifyAction("next");
            } else if (ACTION_PREV.equals(action)) {
                NativeAudioPlugin.notifyAction("prev");
            } else if (ACTION_STOP.equals(action)) {
                releaseNativePlayer();
                releaseWakeLock();
                NativeAudioPlugin.notifyAction("stop");
                stopForegroundCompat();
                stopSelf();
            }
        }

        return START_NOT_STICKY;
    }

    private void stopForegroundCompat() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } else {
            stopForeground(true);
        }
    }

    private void acquireWakeLock() {
        if (wakeLock != null && !wakeLock.isHeld()) {
            wakeLock.acquire(3 * 60 * 60 * 1000L);
        }
    }

    private void releaseWakeLock() {
        if (wakeLock != null && wakeLock.isHeld()) {
            wakeLock.release();
        }
    }

    private void loadArtworkAsync(final String urlString) {
        if (urlString == null || !urlString.startsWith("https://")) {
            currentArtBitmap = null;
            return;
        }
        artworkExecutor.execute(() -> {
            Bitmap bitmap = null;
            HttpURLConnection connection = null;
            InputStream input = null;
            try {
                URL url = new URL(urlString);
                connection = (HttpURLConnection) url.openConnection();
                connection.setDoInput(true);
                connection.setConnectTimeout(5000);
                connection.setReadTimeout(5000);
                connection.connect();
                input = connection.getInputStream();
                BitmapFactory.Options bounds = new BitmapFactory.Options();
                bounds.inSampleSize = 2;
                bitmap = BitmapFactory.decodeStream(input, null, bounds);
            } catch (Exception e) {
                bitmap = null;
            } finally {
                try {
                    if (input != null) input.close();
                } catch (Exception ignored) {}
                if (connection != null) connection.disconnect();
            }
            if (urlString.equals(currentArtworkUrl)) {
                currentArtBitmap = bitmap;
                mainHandler.post(this::updateNotificationAndSession);
            }
        });
    }

    private void updateMediaSessionState() {
        if (mediaSession == null) return;
        int state = isPlaying ? PlaybackStateCompat.STATE_PLAYING : PlaybackStateCompat.STATE_PAUSED;
        long actions = PlaybackStateCompat.ACTION_PLAY | PlaybackStateCompat.ACTION_PAUSE |
                PlaybackStateCompat.ACTION_PLAY_PAUSE | PlaybackStateCompat.ACTION_SKIP_TO_NEXT |
                PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS | PlaybackStateCompat.ACTION_STOP |
                PlaybackStateCompat.ACTION_SEEK_TO;

        PlaybackStateCompat.Builder stateBuilder = new PlaybackStateCompat.Builder()
                .setActions(actions)
                .setState(state, currentPositionMs, isPlaying ? 1.0f : 0.0f);

        mediaSession.setPlaybackState(stateBuilder.build());
    }

    private void updateNotificationAndSession() {
        updateMediaSessionState();

        MediaMetadataCompat.Builder metaBuilder = new MediaMetadataCompat.Builder()
                .putString(MediaMetadataCompat.METADATA_KEY_TITLE, currentTitle)
                .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, currentArtist)
                .putString(MediaMetadataCompat.METADATA_KEY_ALBUM, "Musicfy");

        if (currentDurationMs > 0L) {
            metaBuilder.putLong(MediaMetadataCompat.METADATA_KEY_DURATION, currentDurationMs);
        }

        if (currentArtBitmap != null) {
            metaBuilder.putBitmap(MediaMetadataCompat.METADATA_KEY_ALBUM_ART, currentArtBitmap);
        }
        mediaSession.setMetadata(metaBuilder.build());

        Intent openAppIntent = new Intent(this, MainActivity.class);
        openAppIntent.setFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent contentPendingIntent = PendingIntent.getActivity(
                this,
                0,
                openAppIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        PendingIntent prevPendingIntent = PendingIntent.getService(
                this, 1, new Intent(this, MusicPlaybackService.class).setAction(ACTION_PREV),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        PendingIntent playPausePendingIntent = PendingIntent.getService(
                this, 2, new Intent(this, MusicPlaybackService.class).setAction(isPlaying ? ACTION_PAUSE : ACTION_PLAY),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        PendingIntent nextPendingIntent = PendingIntent.getService(
                this, 3, new Intent(this, MusicPlaybackService.class).setAction(ACTION_NEXT),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        PendingIntent stopPendingIntent = PendingIntent.getService(
                this, 4, new Intent(this, MusicPlaybackService.class).setAction(ACTION_STOP),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_media_play)
                .setContentTitle(currentTitle)
                .setContentText(currentArtist)
                .setSubText("Musicfy")
                .setContentIntent(contentPendingIntent)
                .setDeleteIntent(stopPendingIntent)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setOngoing(isPlaying)
                .setShowWhen(false)
                .addAction(android.R.drawable.ic_media_previous, "Previous", prevPendingIntent)
                .addAction(
                        isPlaying ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play,
                        isPlaying ? "Pause" : "Play",
                        playPausePendingIntent
                )
                .addAction(android.R.drawable.ic_media_next, "Next", nextPendingIntent)
                .setStyle(new MediaStyle()
                        .setMediaSession(mediaSession.getSessionToken())
                        .setShowActionsInCompactView(0, 1, 2)
                        .setShowCancelButton(true)
                        .setCancelButtonIntent(stopPendingIntent));

        if (currentArtBitmap != null) {
            builder.setLargeIcon(currentArtBitmap);
        }

        Notification notification = builder.build();

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    @Override
    public void onDestroy() {
        if (noisyReceiverRegistered) {
            try { unregisterReceiver(noisyReceiver); } catch (Exception ignored) {}
            noisyReceiverRegistered = false;
        }
        releaseNativePlayer();
        releaseWakeLock();
        artworkExecutor.shutdownNow();
        resolveExecutor.shutdownNow();
        if (mediaSession != null) {
            mediaSession.setActive(false);
            mediaSession.release();
        }
        stopForegroundCompat();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return binder;
    }
}
