package com.musicfy.app;

import android.content.Context;
import android.content.Intent;
import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "NativeAudioPlugin")
public class NativeAudioPlugin extends Plugin {

    private static NativeAudioPlugin instance;

    @Override
    public void load() {
        super.load();
        instance = this;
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
