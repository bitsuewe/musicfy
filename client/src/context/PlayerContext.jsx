import React, { createContext, useContext, useState, useEffect, useRef, useCallback } from 'react';
import { registerPlugin, Capacitor } from '@capacitor/core';
import api from '../services/api';
import {
  getOfflineAudioSource,
  getAllDownloadedTracks,
  isTrackDownloaded
} from '../services/webOfflineStorage';
import {
  recordWebTrackListening,
  recordWebTrackLike,
  syncWebSmartDownloads
} from '../services/webSmartDownloadEngine';
import { useAuth } from './AuthContext';

const NativeAudio = registerPlugin('NativeAudioPlugin');

const PlayerContext = createContext(null);

const DEFAULT_TRACK = {
  id: "fHI8X4OXluQ",
  title: "Blinding Lights",
  artistName: "The Weeknd",
  thumbnail: "https://i.ytimg.com/vi/fHI8X4OXluQ/hqdefault.jpg",
  durationSec: 200,
  viewCount: "750M",
  category: "Synthwave"
};

const STORAGE_KEY = 'musicfy_playback_state';

const getRecentsKey = (userId) => (userId ? `musicfy_recents_${userId}` : 'musicfy_guest_recents');
const getLikesKey = (userId) => (userId ? `musicfy_likes_${userId}` : 'musicfy_guest_likes');

// Helper to load saved playback state
const getSavedPlaybackState = () => {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (e) {
    return null;
  }
};

const getSavedRecentTracks = (userId) => {
  try {
    const raw = localStorage.getItem(getRecentsKey(userId));
    if (!raw) return [];
    return JSON.parse(raw);
  } catch (e) {
    return [];
  }
};

const getSavedLikedTracks = (userId) => {
  try {
    const raw = localStorage.getItem(getLikesKey(userId));
    if (!raw) return [];
    return JSON.parse(raw);
  } catch (e) {
    return [];
  }
};

export const PlayerProvider = ({ children }) => {
  const { user } = useAuth();
  const userRef = useRef(user);
  useEffect(() => { userRef.current = user; }, [user]);

  const savedState = getSavedPlaybackState();
  const savedRecents = getSavedRecentTracks(user?.id);
  const savedLikes = getSavedLikedTracks(user?.id);

  const [currentTrack, setCurrentTrack] = useState(savedState?.currentTrack || DEFAULT_TRACK);
  const [queue, setQueue] = useState(savedState?.queue?.length ? savedState.queue : [savedState?.currentTrack || DEFAULT_TRACK]);
  const [currentIndex, setCurrentIndex] = useState(savedState?.currentIndex || 0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(savedState?.currentTime || 0);
  const [duration, setDuration] = useState(savedState?.duration || savedState?.currentTrack?.durationSec || 200);
  const [volume, setVolume] = useState(savedState?.volume ?? 80);
  const [isMuted, setIsMuted] = useState(false);
  const [shuffle, setShuffle] = useState(savedState?.shuffle || false);
  const [repeatMode, setRepeatMode] = useState(savedState?.repeatMode || 'off');
  const [playerReady, setPlayerReady] = useState(false);
  const [likedTrackIds, setLikedTrackIds] = useState(new Set(savedLikes.map(t => t.id)));
  const [recentlyPlayed, setRecentlyPlayed] = useState(savedRecents);
  const [toastMessage, setToastMessage] = useState(null);
  const toastTimeoutRef = useRef(null);
  const [showSidePlayer, setShowSidePlayer] = useState(false);
  const [autoPlaySimilar, setAutoPlaySimilar] = useState(true);

  const playerRef = useRef(null);
  const progressIntervalRef = useRef(null);
  const userInitiatedPauseRef = useRef(false);
  const isChangingTrackRef = useRef(false);
  const activeEngineRef = useRef('youtube'); // 'native' | 'audio' | 'youtube'
  const isScrubbingRef = useRef(false);
  const lastSaveTimeRef = useRef(0);
  const lastSeekTimeRef = useRef(0);
  const initialSeekDoneRef = useRef(false);
  const playRequestIdRef = useRef(0);
  const streamExpiresAtRef = useRef(0);
  const activeAudioIsRemoteRef = useRef(false);
  const startYouTubeFallbackRef = useRef(null);

  // Synchronous references to avoid stale closure in MediaSession and background events
  const currentTrackRef = useRef(currentTrack);
  const isPlayingRef = useRef(isPlaying);
  const currentTimeRef = useRef(currentTime);
  const durationRef = useRef(duration);
  const queueRef = useRef(queue);
  const currentIndexRef = useRef(currentIndex);
  const repeatModeRef = useRef(repeatMode);
  const shuffleRef = useRef(shuffle);
  const autoPlaySimilarRef = useRef(autoPlaySimilar);

  useEffect(() => { currentTrackRef.current = currentTrack; }, [currentTrack]);
  useEffect(() => { isPlayingRef.current = isPlaying; }, [isPlaying]);
  useEffect(() => { currentTimeRef.current = currentTime; }, [currentTime]);
  useEffect(() => { durationRef.current = duration; }, [duration]);
  useEffect(() => { queueRef.current = queue; }, [queue]);
  useEffect(() => { currentIndexRef.current = currentIndex; }, [currentIndex]);
  useEffect(() => { repeatModeRef.current = repeatMode; }, [repeatMode]);
  useEffect(() => { shuffleRef.current = shuffle; }, [shuffle]);
  useEffect(() => { autoPlaySimilarRef.current = autoPlaySimilar; }, [autoPlaySimilar]);

  const audioContextRef = useRef(null);
  const keepAliveOscRef = useRef(null);

  // Web Audio Continuous Background Keeper: Keeps browser tabs audible (skip on native Android where MusicPlaybackService handles backgrounding,
  // because a second silent <audio> anchor fights Android WebView's audio focus and auto-pauses the real track!)
  const startKeepAliveAudio = useCallback(() => {
    try {
      if (typeof window === 'undefined') return;
      if (Capacitor.isNativePlatform()) return;
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;

      if (!audioContextRef.current) {
        audioContextRef.current = new AudioCtx();
      }
      const ctx = audioContextRef.current;
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
      if (!keepAliveOscRef.current) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        gain.gain.value = 0.0001; // Inaudible (-80dB), prevents background audio suspension
        osc.frequency.value = 40;
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        keepAliveOscRef.current = osc;
      }
      if (navigator.audioSession) {
        navigator.audioSession.type = 'playback';
      }

      // Also trigger silent HTML5 audio element
      const anchor = document.getElementById('musicfy-bg-audio-anchor');
      if (anchor) {
        anchor.muted = false;
        anchor.volume = 0.01;
        const p = anchor.play();
        if (p && p.catch) p.catch(() => {});
      }
    } catch (e) {}
  }, []);

  const stopKeepAliveAudio = useCallback(() => {
    try {
      if (keepAliveOscRef.current) {
        try { keepAliveOscRef.current.stop(); } catch (e) {}
        try { keepAliveOscRef.current.disconnect(); } catch (e) {}
        keepAliveOscRef.current = null;
      }
      if (audioContextRef.current && audioContextRef.current.state === 'running') {
        audioContextRef.current.suspend().catch(() => {});
      }
      const anchor = document.getElementById('musicfy-bg-audio-anchor');
      if (anchor) anchor.pause();
    } catch (e) {}
  }, []);

  const startAudioAnchor = startKeepAliveAudio;
  const stopAudioAnchor = stopKeepAliveAudio;

  const [keepScreenAwake, setKeepScreenAwake] = useState(true);
  const [isPipActive, setIsPipActive] = useState(false);
  const isPipSupported = typeof document !== 'undefined' && 'pictureInPictureEnabled' in document;

  const wakeLockRef = useRef(null);

  // Screen Wake Lock API: Prevents mobile screen from turning off or sleeping during music playback
  const requestWakeLock = useCallback(async () => {
    if ('wakeLock' in navigator && keepScreenAwake) {
      try {
        if (!wakeLockRef.current) {
          wakeLockRef.current = await navigator.wakeLock.request('screen');
          wakeLockRef.current.addEventListener('release', () => {
            wakeLockRef.current = null;
          });
        }
      } catch (e) {}
    }
  }, [keepScreenAwake]);

  const releaseWakeLock = useCallback(async () => {
    if (wakeLockRef.current) {
      try {
        await wakeLockRef.current.release();
        wakeLockRef.current = null;
      } catch (e) {}
    }
  }, []);

  const pipAnimIntervalRef = useRef(null);
  const pipArtworkImgRef = useRef(null);
  const pipVinylAngleRef = useRef(0);

  // Live Picture-in-Picture Frame Renderer with Rotating Vinyl, Live Album Art & Progress
  const startPipAnimation = useCallback((track) => {
    try {
      const canvas = document.getElementById('musicfy-pip-canvas');
      const video = document.getElementById('musicfy-pip-video');
      if (!canvas || !video || !track) return;

      // Preload current track artwork
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.src = track.thumbnail || 'https://i.ytimg.com/vi/fHI8X4OXluQ/hqdefault.jpg';
      pipArtworkImgRef.current = img;

      // Ensure stream is bound to video element with active track
      if (!video.srcObject && canvas.captureStream) {
        try {
          const stream = canvas.captureStream(15);
          video.srcObject = stream;
          video.play().catch(() => {});
        } catch (e) {}
      }

      if (pipAnimIntervalRef.current) {
        clearInterval(pipAnimIntervalRef.current);
      }

      pipAnimIntervalRef.current = setInterval(() => {
        const cv = document.getElementById('musicfy-pip-canvas');
        if (!cv) return;
        const ctx = cv.getContext('2d');
        if (!ctx) return;

        const w = 512;
        const h = 512;

        // 1. Dark Gradient Background
        const bgGrad = ctx.createLinearGradient(0, 0, w, h);
        bgGrad.addColorStop(0, '#09090B');
        bgGrad.addColorStop(1, '#18181C');
        ctx.fillStyle = bgGrad;
        ctx.fillRect(0, 0, w, h);

        // 2. Animated Rotating Vinyl Record (behind album art)
        if (isPlayingRef.current) {
          pipVinylAngleRef.current = (pipVinylAngleRef.current + 0.04) % (Math.PI * 2);
        }
        ctx.save();
        ctx.translate(330, 200);
        ctx.rotate(pipVinylAngleRef.current);
        ctx.beginPath();
        ctx.arc(0, 0, 140, 0, Math.PI * 2);
        ctx.fillStyle = '#141418';
        ctx.fill();
        ctx.strokeStyle = '#27272A';
        ctx.lineWidth = 2;
        ctx.stroke();

        for (let r = 120; r > 45; r -= 18) {
          ctx.beginPath();
          ctx.arc(0, 0, r, 0, Math.PI * 2);
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.05)';
          ctx.lineWidth = 1;
          ctx.stroke();
        }
        // Center label
        ctx.beginPath();
        ctx.arc(0, 0, 42, 0, Math.PI * 2);
        ctx.fillStyle = '#10B981';
        ctx.fill();
        ctx.beginPath();
        ctx.arc(0, 0, 12, 0, Math.PI * 2);
        ctx.fillStyle = '#09090B';
        ctx.fill();
        ctx.restore();

        // 3. Album Art Card
        const art = pipArtworkImgRef.current;
        if (art && art.complete && art.naturalWidth > 0) {
          ctx.save();
          ctx.shadowColor = 'rgba(0, 0, 0, 0.8)';
          ctx.shadowBlur = 24;
          ctx.drawImage(art, 32, 60, 260, 260);
          ctx.restore();
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.15)';
          ctx.lineWidth = 2;
          ctx.strokeRect(32, 60, 260, 260);
        }

        // 4. Live Player Info Banner (Bottom)
        ctx.fillStyle = 'rgba(18, 18, 22, 0.96)';
        ctx.fillRect(0, 360, w, 152);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.1)';
        ctx.fillRect(0, 360, w, 1);

        // Song Title
        const cur = currentTrackRef.current;
        ctx.fillStyle = '#FAFAFA';
        ctx.font = 'bold 22px system-ui, -apple-system, sans-serif';
        ctx.fillText((cur?.title || 'Musicfy').slice(0, 24), 28, 404);

        // Artist Name
        ctx.fillStyle = '#10B981';
        ctx.font = '600 16px system-ui, -apple-system, sans-serif';
        ctx.fillText((cur?.artistName || 'Artist').slice(0, 30), 28, 434);

        // Dynamic Equalizer Bars
        const colors = ['#10B981', '#34D399', '#6EE7B7', '#10B981'];
        for (let i = 0; i < 4; i++) {
          const barHeight = isPlayingRef.current ? Math.sin(Date.now() / 140 + i * 1.3) * 12 + 16 : 4;
          ctx.fillStyle = colors[i];
          ctx.fillRect(435 + i * 13, 434 - barHeight, 8, barHeight);
        }

        // Live Progress Bar (Bottom 6px)
        const cSec = currentTimeRef.current || 0;
        const dSec = durationRef.current || 200;
        const pct = Math.min(1, Math.max(0, cSec / (dSec || 1)));
        ctx.fillStyle = 'rgba(255, 255, 255, 0.15)';
        ctx.fillRect(0, 506, w, 6);
        ctx.fillStyle = '#10B981';
        ctx.fillRect(0, 506, w * pct, 6);
      }, 66);
    } catch (e) {}
  }, []);

  const updatePipCanvas = startPipAnimation;

  // Toggle Native Picture-in-Picture Floating Player (Allows cross-app multitasking on iOS/Android)
  const togglePictureInPicture = async () => {
    try {
      const video = document.getElementById('musicfy-pip-video');
      if (!video) return;

      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
        setIsPipActive(false);
      } else if (document.pictureInPictureEnabled && video.requestPictureInPicture) {
        startPipAnimation(currentTrackRef.current);
        await video.play().catch(() => {});
        await video.requestPictureInPicture();
        setIsPipActive(true);
        showToast('Floating Player active! Music continues playing across all apps.');
      }
    } catch (e) {
      console.warn('PiP error:', e);
      showToast('Floating Player not supported on this device/browser');
    }
  };

  // Sync Picture-in-Picture open/close state
  useEffect(() => {
    const video = document.getElementById('musicfy-pip-video');
    if (!video) return;
    const onEnter = () => setIsPipActive(true);
    const onLeave = () => {
      setIsPipActive(false);
      if (pipAnimIntervalRef.current) clearInterval(pipAnimIntervalRef.current);
    };
    video.addEventListener('enterpictureinpicture', onEnter);
    video.addEventListener('leavepictureinpicture', onLeave);
    return () => {
      video.removeEventListener('enterpictureinpicture', onEnter);
      video.removeEventListener('leavepictureinpicture', onLeave);
    };
  }, []);

  // (Consolidated visibilitychange listener is defined alongside page lifecycle events below)

  // Media Session & Native Android Foreground Notification Sync
  // Skip ACTION_UPDATE when native MediaPlayer owns playback (it updates metadata/progress/state directly in Java)
  const syncNativeNotification = useCallback((track, playing, pos = currentTimeRef.current, dur = durationRef.current) => {
    if (!Capacitor.isNativePlatform() || !track) return;
    if (activeEngineRef.current === 'native') return;
    try {
      NativeAudio.updateTrackInfo({
        title: track.title || 'Musicfy',
        artist: track.artistName || 'Playing Music',
        artwork: track.thumbnail || 'https://i.ytimg.com/vi/fHI8X4OXluQ/hqdefault.jpg',
        isPlaying: Boolean(playing),
        position: Math.max(0, Math.round(Number(pos) || 0)),
        duration: Math.max(0, Math.round(Number(dur) || 0))
      }).catch(() => {});
    } catch (e) {}
  }, []);

  const updateMediaSessionMetadata = useCallback((track) => {
    // Only push native foreground notification if playback is actually active (avoids fake Playing notification & WakeLock on launch)
    if (isPlayingRef.current) {
      syncNativeNotification(track, true);
    }

    if (!('mediaSession' in navigator) || !track) return;
    try {
      const artworkUrl = track.thumbnail || 'https://i.ytimg.com/vi/fHI8X4OXluQ/hqdefault.jpg';
      navigator.mediaSession.metadata = new window.MediaMetadata({
        title: track.title || 'Track',
        artist: track.artistName || 'Artist',
        album: track.category || 'Musicfy',
        artwork: [
          { src: artworkUrl, sizes: '96x96', type: 'image/jpeg' },
          { src: artworkUrl, sizes: '128x128', type: 'image/jpeg' },
          { src: artworkUrl, sizes: '192x192', type: 'image/jpeg' },
          { src: artworkUrl, sizes: '256x256', type: 'image/jpeg' },
          { src: artworkUrl, sizes: '384x384', type: 'image/jpeg' },
          { src: artworkUrl, sizes: '512x512', type: 'image/jpeg' }
        ]
      });
    } catch (e) {}
  }, [syncNativeNotification]);

  const updateMediaSessionPlaybackState = useCallback((playing) => {
    syncNativeNotification(currentTrackRef.current, playing);

    if ('mediaSession' in navigator) {
      try {
        navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
      } catch (e) {}
    }
  }, [syncNativeNotification]);

  const updateMediaSessionPosition = useCallback((pos, dur) => {
    if (isPlayingRef.current) {
      syncNativeNotification(currentTrackRef.current, true, pos, dur);
    }
    if ('mediaSession' in navigator && 'setPositionState' in navigator.mediaSession) {
      try {
        const d = Math.max(1, Number(dur) || 200);
        const p = Math.min(d, Math.max(0, Number(pos) || 0));
        navigator.mediaSession.setPositionState({
          duration: d,
          playbackRate: 1,
          position: p
        });
      } catch (e) {}
    }
  }, [syncNativeNotification]);

  // Helper to persist state to localStorage
  const saveState = useCallback((overrides = {}) => {
    try {
      const data = {
        currentTrack: overrides.currentTrack !== undefined ? overrides.currentTrack : currentTrackRef.current,
        currentTime: overrides.currentTime !== undefined ? overrides.currentTime : currentTimeRef.current,
        duration: overrides.duration !== undefined ? overrides.duration : durationRef.current,
        queue: overrides.queue !== undefined ? overrides.queue : queueRef.current,
        currentIndex: overrides.currentIndex !== undefined ? overrides.currentIndex : currentIndexRef.current,
        volume: overrides.volume !== undefined ? overrides.volume : volume,
        shuffle: overrides.shuffle !== undefined ? overrides.shuffle : shuffleRef.current,
        repeatMode: overrides.repeatMode !== undefined ? overrides.repeatMode : repeatModeRef.current,
        timestamp: Date.now()
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch (e) {}
  }, [volume]);

  const saveRecentTrack = (track) => {
    if (!track || !track.id) return;
    setRecentlyPlayed(prev => {
      const filtered = (prev || []).filter(t => t && t.id !== track.id);
      const updated = [track, ...filtered].slice(0, 20);
      try {
        localStorage.setItem(getRecentsKey(userRef.current?.id), JSON.stringify(updated));
      } catch (e) {}
      return updated;
    });
  };

  // Sync on beforeunload
  useEffect(() => {
    const handleUnload = () => {
      saveState();
    };
    window.addEventListener('beforeunload', handleUnload);
    return () => window.removeEventListener('beforeunload', handleUnload);
  }, [saveState]);

  // User synchronization: Re-hydrate user-scoped likes and playback history when account changes
  useEffect(() => {
    const activeUserId = user?.id || null;

    // Clear any obsolete shared legacy keys
    try {
      localStorage.removeItem('spicify_user_liked_tracks');
      localStorage.removeItem('spicify_user_recent_tracks');
    } catch (e) {}

    const localLikes = getSavedLikedTracks(activeUserId);
    const localRecents = getSavedRecentTracks(activeUserId);

    setLikedTrackIds(new Set(localLikes.map(t => t.id || t.trackId)));
    setRecentlyPlayed(localRecents);

    if (activeUserId) {
      Promise.allSettled([
        api.get('/likes'),
        api.get('/history')
      ]).then(([likesRes, historyRes]) => {
        if (likesRes.status === 'fulfilled' && Array.isArray(likesRes.value.data?.likes)) {
          const dbLikes = likesRes.value.data.likes.map(l => l.track || l).filter(Boolean);
          if (dbLikes.length > 0) {
            const ids = new Set(dbLikes.map(t => t.id || t.trackId));
            setLikedTrackIds(ids);
            try {
              localStorage.setItem(getLikesKey(activeUserId), JSON.stringify(dbLikes));
            } catch (e) {}
          } else {
            // New user or 0 likes: guarantee clean empty liked state
            setLikedTrackIds(new Set());
            try {
              localStorage.setItem(getLikesKey(activeUserId), JSON.stringify([]));
            } catch (e) {}
          }
        }

        if (historyRes.status === 'fulfilled' && Array.isArray(historyRes.value.data?.history)) {
          const history = historyRes.value.data.history || [];
          if (history.length > 0) {
            const uniqueHistoryTracks = [];
            const seen = new Set();
            history.forEach(h => {
              const tr = h.track || h;
              if (tr && tr.id && !seen.has(tr.id)) {
                seen.add(tr.id);
                uniqueHistoryTracks.push(tr);
              }
            });

            if (uniqueHistoryTracks.length > 0) {
              setRecentlyPlayed(uniqueHistoryTracks);
              try {
                localStorage.setItem(getRecentsKey(activeUserId), JSON.stringify(uniqueHistoryTracks));
              } catch (e) {}
            }
          }
        }
      }).catch(() => {});
    }
  }, [user?.id]);

  // Load YouTube IFrame Player API
  useEffect(() => {
    const targetVideoId = currentTrack?.id || DEFAULT_TRACK.id;

    if (!window.YT) {
      const tag = document.createElement('script');
      tag.src = 'https://www.youtube.com/iframe_api';
      const firstScriptTag = document.getElementsByTagName('script')[0];
      firstScriptTag.parentNode.insertBefore(tag, firstScriptTag);

      window.onYouTubeIframeAPIReady = () => {
        initPlayer(targetVideoId);
      };
    } else {
      initPlayer(targetVideoId);
    }

    return () => {
      if (progressIntervalRef.current) clearInterval(progressIntervalRef.current);
    };
  }, []);

  // Update MediaSession metadata when currentTrack changes
  useEffect(() => {
    if (currentTrack) {
      updateMediaSessionMetadata(currentTrack);
    }
  }, [currentTrack, updateMediaSessionMetadata]);

  const initPlayer = (videoId) => {
    if (playerRef.current) return;

    playerRef.current = new window.YT.Player('musicfy-yt-player-iframe', {
      height: '100%',
      width: '100%',
      videoId: videoId,
      playerVars: {
        autoplay: 0,
        controls: 0,
        disablekb: 1,
        fs: 0,
        modestbranding: 1,
        rel: 0,
        playsinline: 1,
        enablejsapi: 1,
        iv_load_policy: 3,
        start: Math.floor(currentTime || 0),
        origin: window.location.origin
      },
      events: {
        onReady: (event) => {
          setPlayerReady(true);
          event.target.setVolume(volume);

          if (currentTime > 0 && !initialSeekDoneRef.current) {
            initialSeekDoneRef.current = true;
            try {
              event.target.seekTo(currentTime, true);
            } catch (e) {}
          }
        },
        onStateChange: (event) => {
          // Ignore YouTube iframe events when native <audio> engine is active (prevents dual playback / auto-pause conflicts)
          if (activeEngineRef.current !== 'youtube') return;

          if (event.data === window.YT.PlayerState.PLAYING) {
            isChangingTrackRef.current = false;
            userInitiatedPauseRef.current = false;
            isPlayingRef.current = true;
            setIsPlaying(true);
            startKeepAliveAudio();
            requestWakeLock();
            startPipAnimation(currentTrackRef.current);
            updateMediaSessionPlaybackState(true);
            const d = event.target.getDuration();
            if (d) {
              const durSec = Math.round(d);
              setDuration(durSec);
              updateMediaSessionPosition(currentTimeRef.current, durSec);
            }
            startProgressTimer();
          } else if (event.data === window.YT.PlayerState.PAUSED) {
            // Strictly prevent auto-resume when track is transitioning or user initiated pause
            if (!userInitiatedPauseRef.current && isPlayingRef.current && !isChangingTrackRef.current) {
              try {
                if (playerRef.current && playerRef.current.playVideo) {
                  playerRef.current.playVideo();
                }
              } catch (e) {}
            } else if (userInitiatedPauseRef.current) {
              setIsPlaying(false);
              stopKeepAliveAudio();
              releaseWakeLock();
              updateMediaSessionPlaybackState(false);
              stopProgressTimer();
              saveState();
            }
          } else if (event.data === window.YT.PlayerState.ENDED) {
            setIsPlaying(false);
            stopProgressTimer();
            handleTrackEnded();
          }
        }
      }
    });
  };

  const pauseTrack = (skipNativeSync = false) => {
    userInitiatedPauseRef.current = true;
    const audioEl = typeof document !== 'undefined' ? document.getElementById('musicfy-offline-audio') : null;
    if (audioEl && !audioEl.paused) audioEl.pause();
    if (playerRef.current && playerRef.current.pauseVideo) {
      try { playerRef.current.pauseVideo(); } catch (e) {}
    }
    if (activeEngineRef.current === 'native' && Capacitor.isNativePlatform() && !skipNativeSync) {
      NativeAudio.pauseNative().catch(() => {});
    }
    isPlayingRef.current = false;
    setIsPlaying(false);
    stopKeepAliveAudio();
    releaseWakeLock();
    if (!skipNativeSync) {
      updateMediaSessionPlaybackState(false);
    } else if ('mediaSession' in navigator) {
      try { navigator.mediaSession.playbackState = 'paused'; } catch (e) {}
    }
    saveState();
  };

  const startProgressTimer = () => {
    stopProgressTimer();
    progressIntervalRef.current = setInterval(() => {
      if (isScrubbingRef.current) return;
      if (Date.now() - lastSeekTimeRef.current < 1000) return;
      // Native MediaPlayer pushes progress events directly from MusicPlaybackService
      if (activeEngineRef.current === 'native') return;

      let time = 0;
      const audioEl = typeof document !== 'undefined' ? document.getElementById('musicfy-offline-audio') : null;

      if (activeEngineRef.current === 'audio' && audioEl) {
        time = Math.round(audioEl.currentTime || 0);
      } else if (playerRef.current && playerRef.current.getCurrentTime) {
        try {
          time = Math.round(playerRef.current.getCurrentTime() || 0);
        } catch (e) {}
      }

      if (time !== undefined && !isNaN(time)) {
        setCurrentTime(time);
        currentTimeRef.current = time;

        const now = Date.now();
        if (now - lastSaveTimeRef.current > 4000) {
          lastSaveTimeRef.current = now;
          saveState({ currentTime: time });
          updateMediaSessionPosition(time, durationRef.current);
        }

        // 🔒 Spotify guest preview restriction: non-logged-in users can only play 30 seconds
        if (!userRef.current && time >= 30) {
          pauseTrack();
          showToast('Preview ended (30s) — Sign in to listen to full tracks and download offline.');
        }
      }
    }, 250);
  };

  const stopProgressTimer = () => {
    if (progressIntervalRef.current) clearInterval(progressIntervalRef.current);
  };

  const handleTrackEnded = async () => {
    const cur = currentTrackRef.current;
    if (cur && userRef.current) {
      api.post('/history', {
        trackId: cur.id,
        track: cur,
        durationSec: durationRef.current,
        completed: true
      }).catch(() => {});
    }

    if (repeatModeRef.current === 'one') {
      // Replay the current track from 0 with fresh audio engine spin
      playTrack(currentTrackRef.current, null, 0);
      return;
    }

    const q = queueRef.current;
    const curIdx = currentIndexRef.current;
    let nextIdx = curIdx + 1;

    if (shuffleRef.current) {
      nextIdx = Math.floor(Math.random() * q.length);
    }

    if (nextIdx < q.length) {
      setCurrentIndex(nextIdx);
      playTrack(q[nextIdx]);
      return;
    }

    if (repeatModeRef.current === 'all') {
      setCurrentIndex(0);
      playTrack(q[0]);
      return;
    }

    if (autoPlaySimilarRef.current && cur) {
      try {
        const res = await api.get(`/music/search?q=${encodeURIComponent(cur.artistName)}`);
        const newTracks = (res.data.tracks || []).filter(t => t.id !== cur.id && !q.some(item => item.id === t.id));
        
        if (newTracks.length > 0) {
          const nextAutoTrack = newTracks[0];
          const updatedQ = [...q, ...newTracks];
          setQueue(updatedQ);
          setCurrentIndex(q.length);
          playTrack(nextAutoTrack, updatedQ);
          showToast(`Autoplaying next: "${nextAutoTrack.title}"`);
          return;
        }
      } catch (err) {}
    }

    // When repeat is 'off' and queue ended, stop cleanly
    setIsPlaying(false);
    stopProgressTimer();
    updateMediaSessionPlaybackState(false);
  };

  const showToast = (msg) => {
    if (toastTimeoutRef.current) {
      clearTimeout(toastTimeoutRef.current);
    }
    setToastMessage(msg);
    toastTimeoutRef.current = setTimeout(() => {
      setToastMessage(null);
      toastTimeoutRef.current = null;
    }, 2800);
  };

  const playTrack = (track, newQueue = null, startTime = 0) => {
    if (!track || !track.id) return;

    // Immediately flag track change to suppress any accidental pauses/resumes of previous track
    isChangingTrackRef.current = true;
    userInitiatedPauseRef.current = false;

    // Synchronously stop and unload previous audio immediately to eliminate audio lag and dual playback
    const existingAudio = typeof document !== 'undefined' ? document.getElementById('musicfy-offline-audio') : null;
    if (existingAudio) {
      try {
        existingAudio.pause();
        existingAudio.currentTime = 0;
        existingAudio.removeAttribute('src');
        existingAudio.load();
      } catch (e) {}
    }
    if (playerRef.current && playerRef.current.pauseVideo) {
      try {
        playerRef.current.pauseVideo();
      } catch (e) {}
    }

    let updatedQueue = queueRef.current;
    let nextIdx = currentIndexRef.current;

    if (newQueue && Array.isArray(newQueue) && newQueue.length > 0) {
      updatedQueue = newQueue;
      setQueue(newQueue);
      const idx = newQueue.findIndex(t => t.id === track.id);
      nextIdx = idx >= 0 ? idx : 0;
      setCurrentIndex(nextIdx);
    } else if (!queueRef.current.some(t => t.id === track.id)) {
      updatedQueue = [...queueRef.current, track];
      setQueue(updatedQueue);
      nextIdx = queueRef.current.length;
      setCurrentIndex(nextIdx);
    } else {
      const idx = queueRef.current.findIndex(t => t.id === track.id);
      nextIdx = idx >= 0 ? idx : 0;
      setCurrentIndex(nextIdx);
    }

    setCurrentTrack(track);
    isPlayingRef.current = true;
    setIsPlaying(true);
    setCurrentTime(startTime);
    setDuration(track.durationSec || 200);

    startKeepAliveAudio();
    requestWakeLock();
    startPipAnimation(track);
    updateMediaSessionMetadata(track);
    updateMediaSessionPlaybackState(true);
    updateMediaSessionPosition(startTime, track.durationSec || 200);

    saveRecentTrack(track);

    if (!userRef.current) {
      showToast('Guest preview mode (30s) • Sign in for full tracks');
    }

    if (userRef.current) {
      api.post('/history', {
        trackId: track.id,
        track,
        durationSec: track.durationSec || 200,
        completed: false
      }).catch(() => {});
    }

    saveState({
      currentTrack: track,
      queue: updatedQueue,
      currentIndex: nextIdx,
      currentTime: startTime,
      duration: track.durationSec || 200
    });

    recordWebTrackListening(track, false);

    const requestId = ++playRequestIdRef.current;

    const startYouTubeFallback = (audioEl, resumeSec = startTime) => {
      if (requestId !== playRequestIdRef.current) return;
      const wasNative = activeEngineRef.current === 'native';
      activeEngineRef.current = 'youtube';
      activeAudioIsRemoteRef.current = false;
      streamExpiresAtRef.current = 0;

      if (wasNative && Capacitor.isNativePlatform()) {
        NativeAudio.stopNative().catch(() => {});
      }

      if (audioEl) {
        try {
          audioEl.onerror = null;
          audioEl.pause();
          audioEl.removeAttribute('src');
          audioEl.load();
        } catch (e) {}
      }

      if (playerRef.current && playerRef.current.loadVideoById) {
        try {
          playerRef.current.loadVideoById({
            videoId: track.id,
            startSeconds: resumeSec || 0
          });
          setIsPlaying(true);
          updateMediaSessionPlaybackState(true);
          startProgressTimer();

          // Resilient fallback to clear isChangingTrackRef once YouTube iframe buffers
          setTimeout(() => {
            if (isChangingTrackRef.current && requestId === playRequestIdRef.current) {
              isChangingTrackRef.current = false;
              if (isPlayingRef.current && playerRef.current && playerRef.current.playVideo) {
                try { playerRef.current.playVideo(); } catch (e) {}
              }
            }
          }, 1200);
        } catch (err) {
          console.warn('YouTube playback error:', err);
          isChangingTrackRef.current = false;
        }
      } else {
        isChangingTrackRef.current = false;
      }
    };
    startYouTubeFallbackRef.current = (resumeSec) => {
      const audioEl = typeof document !== 'undefined' ? document.getElementById('musicfy-offline-audio') : null;
      startYouTubeFallback(audioEl, resumeSec);
    };

    const startDirectAudio = (audioEl, src, resumeSec, isRemote, expiresAtMs = 0) => {
      if (!audioEl || requestId !== playRequestIdRef.current) return;
      const wasNative = activeEngineRef.current === 'native';
      activeEngineRef.current = 'audio';
      activeAudioIsRemoteRef.current = isRemote;
      streamExpiresAtRef.current = expiresAtMs;

      if (wasNative && Capacitor.isNativePlatform()) {
        NativeAudio.stopNative().catch(() => {});
      }

      if (playerRef.current && playerRef.current.pauseVideo) {
        try { playerRef.current.pauseVideo(); } catch (e) {}
      }

      let fellBack = false;
      audioEl.onerror = () => {
        if (requestId !== playRequestIdRef.current || fellBack) return;
        if (isRemote) {
          fellBack = true;
          const resumeAt = Math.max(0, Math.round(audioEl.currentTime || resumeSec || 0));
          startYouTubeFallback(audioEl, resumeAt);
        }
      };

      audioEl.onloadedmetadata = () => {
        if (requestId !== playRequestIdRef.current) return;
        if (resumeSec > 0) {
          try { audioEl.currentTime = resumeSec; } catch (e) {}
        }
        if (audioEl.duration && !isNaN(audioEl.duration) && isFinite(audioEl.duration)) {
          const d = Math.round(audioEl.duration);
          setDuration(d);
          updateMediaSessionPosition(resumeSec, d);
        }
      };

      audioEl.ontimeupdate = () => {
        if (requestId !== playRequestIdRef.current || isScrubbingRef.current) return;
        const t = Math.round(audioEl.currentTime);
        setCurrentTime(t);
        currentTimeRef.current = t;
      };

      audioEl.onended = () => {
        if (requestId !== playRequestIdRef.current) return;
        recordWebTrackListening(track, true);
        handleTrackEnded();
      };

      audioEl.onplay = () => {
        if (requestId !== playRequestIdRef.current) return;
        isPlayingRef.current = true;
        setIsPlaying(true);
        updateMediaSessionPlaybackState(true);
        startKeepAliveAudio();
      };

      audioEl.onpause = () => {
        if (requestId !== playRequestIdRef.current) return;
        if (userInitiatedPauseRef.current) {
          isPlayingRef.current = false;
          setIsPlaying(false);
          updateMediaSessionPlaybackState(false);
        } else if (isPlayingRef.current && !isChangingTrackRef.current && !audioEl.ended) {
          // Guard against unintended background/tab-switch pause when the user didn't click pause
          audioEl.play().catch(() => {});
        }
      };

      audioEl.src = src;
      audioEl.volume = (isMuted ? 0 : volume) / 100;
      if (!isRemote && resumeSec > 0) {
        try { audioEl.currentTime = resumeSec; } catch (e) {}
      }
      audioEl.play().catch((err) => {
        if (requestId !== playRequestIdRef.current) return;
        if (isRemote && !fellBack && err?.name !== 'AbortError' && err?.name !== 'NotAllowedError') {
          fellBack = true;
          startYouTubeFallback(audioEl, resumeSec);
        }
      });
      isChangingTrackRef.current = false;
    };

    getOfflineAudioSource(track.id).then(async (offlineSource) => {
      if (requestId !== playRequestIdRef.current) return;
      const audioEl = typeof document !== 'undefined' ? document.getElementById('musicfy-offline-audio') : null;

      // 1. Offline cached track (zero latency, native background audio even with screen off!)
      if (offlineSource && offlineSource.url) {
        if (offlineSource.isNativeFile && Capacitor.isNativePlatform()) {
          activeEngineRef.current = 'native';
          activeAudioIsRemoteRef.current = false;
          streamExpiresAtRef.current = 0;
          isChangingTrackRef.current = false;

          if (audioEl) {
            try {
              audioEl.onerror = null;
              audioEl.pause();
              audioEl.removeAttribute('src');
              audioEl.load();
            } catch (e) {}
          }
          if (playerRef.current && playerRef.current.pauseVideo) {
            try { playerRef.current.pauseVideo(); } catch (e) {}
          }

          try {
            await NativeAudio.playUrl({
              url: offlineSource.url,
              title: track.title || 'Musicfy',
              artist: track.artistName || 'Playing Music',
              artwork: track.thumbnail || 'https://i.ytimg.com/vi/fHI8X4OXluQ/hqdefault.jpg',
              position: Math.max(0, Math.round(startTime || 0)),
              duration: Math.max(0, Math.round(track.durationSec || 200)),
              volume: Math.max(0, Math.min(1, (isMuted ? 0 : volume) / 100))
            });
            return;
          } catch (nativeOfflineErr) {
            console.warn('Native offline playback failed:', nativeOfflineErr);
            if (requestId !== playRequestIdRef.current) return;
          }
        } else if (audioEl) {
          startDirectAudio(audioEl, offlineSource.url, startTime, false, 0);
          return;
        }
      }

      // 2. Signed-in online track:
      //    - On native Android APK: resolve direct audio/mp4 (AAC itag 140) on the phone's own IP inside
      //      MusicPlaybackService's foreground MediaPlayer (zero datacenter bot-blocks, zero cold-start delay,
      //      guaranteed audio with screen off & across other apps!).
      //    - On web browsers: use short-lived HMAC-signed <audio> stream from backend.
      if (userRef.current && (typeof navigator === 'undefined' || navigator.onLine)) {
        if (Capacitor.isNativePlatform()) {
          activeEngineRef.current = 'native';
          activeAudioIsRemoteRef.current = false;
          streamExpiresAtRef.current = 0;
          isChangingTrackRef.current = false;

          if (audioEl) {
            try {
              audioEl.onerror = null;
              audioEl.pause();
              audioEl.removeAttribute('src');
              audioEl.load();
            } catch (e) {}
          }
          if (playerRef.current && playerRef.current.pauseVideo) {
            try { playerRef.current.pauseVideo(); } catch (e) {}
          }

          try {
            await NativeAudio.playTrackNative({
              trackId: track.id,
              fallbackUrl: '',
              title: track.title || 'Musicfy',
              artist: track.artistName || 'Playing Music',
              artwork: track.thumbnail || 'https://i.ytimg.com/vi/fHI8X4OXluQ/hqdefault.jpg',
              position: Math.max(0, Math.round(startTime || 0)),
              duration: Math.max(0, Math.round(track.durationSec || 200)),
              volume: Math.max(0, Math.min(1, (isMuted ? 0 : volume) / 100))
            });
            return;
          } catch (nativeErr) {
            console.warn('Native playTrackNative failed, falling back:', nativeErr);
            if (requestId !== playRequestIdRef.current) return;
          }
        }

        try {
          const res = await api.post(`/music/stream-url/${encodeURIComponent(track.id)}`);
          if (requestId !== playRequestIdRef.current) return;
          const signedUrl = res.data?.url;
          const expiresAtMs = res.data?.expiresAt ? Date.parse(res.data.expiresAt) : Date.now() + 10 * 60 * 1000;
          if (signedUrl && typeof signedUrl === 'string' && signedUrl.startsWith('http')) {
            if (Capacitor.isNativePlatform()) {
              activeEngineRef.current = 'native';
              activeAudioIsRemoteRef.current = true;
              streamExpiresAtRef.current = expiresAtMs;
              isChangingTrackRef.current = false;
              await NativeAudio.playUrl({
                url: signedUrl,
                title: track.title || 'Musicfy',
                artist: track.artistName || 'Playing Music',
                artwork: track.thumbnail || 'https://i.ytimg.com/vi/fHI8X4OXluQ/hqdefault.jpg',
                position: Math.max(0, Math.round(startTime || 0)),
                duration: Math.max(0, Math.round(track.durationSec || 200)),
                volume: Math.max(0, Math.min(1, (isMuted ? 0 : volume) / 100))
              });
              return;
            } else if (audioEl) {
              startDirectAudio(audioEl, signedUrl, startTime, true, expiresAtMs);
              return;
            }
          }
        } catch (err) {
          // Fall through cleanly to YouTube IFrame engine
        }
      }

      // 3. Guest preview or fallback: YouTube IFrame Audio Engine
      startYouTubeFallback(audioEl, startTime);
    });
  };

  const togglePlay = () => {
    const audioEl = typeof document !== 'undefined' ? document.getElementById('musicfy-offline-audio') : null;
    if (isPlaying) {
      userInitiatedPauseRef.current = true;
      if (activeEngineRef.current === 'native' && Capacitor.isNativePlatform()) {
        NativeAudio.pauseNative().catch(() => {});
      }
      if (activeEngineRef.current === 'audio' && audioEl && !audioEl.paused) {
        audioEl.pause();
      }
      if (playerRef.current && playerRef.current.pauseVideo) {
        try { playerRef.current.pauseVideo(); } catch (e) {}
      }
      isPlayingRef.current = false;
      setIsPlaying(false);
      stopKeepAliveAudio();
      releaseWakeLock();
      updateMediaSessionPlaybackState(false);
      saveState();
    } else {
      // If guest resumes from >= 30s (e.g. saved position from earlier), restart preview at 0 instead of pausing instantly
      if (!userRef.current && currentTimeRef.current >= 30) {
        seekTo(0);
      }

      // If resuming a remote signed URL that has expired (or is within 30s of expiry), mint a fresh one
      if (
        (activeEngineRef.current === 'audio' || activeEngineRef.current === 'native') &&
        activeAudioIsRemoteRef.current &&
        streamExpiresAtRef.current > 0 &&
        Date.now() > streamExpiresAtRef.current - 30000 &&
        currentTrackRef.current &&
        userRef.current
      ) {
        playTrack(currentTrackRef.current, queueRef.current, currentTimeRef.current);
        return;
      }

      userInitiatedPauseRef.current = false;
      isPlayingRef.current = true;
      startKeepAliveAudio();
      requestWakeLock();
      startPipAnimation(currentTrackRef.current);
      updateMediaSessionPlaybackState(true);
      setIsPlaying(true);

      if (activeEngineRef.current === 'native' && Capacitor.isNativePlatform()) {
        NativeAudio.resumeNative().catch(() => {});
      } else if (activeEngineRef.current === 'audio' && audioEl && audioEl.src) {
        audioEl.play().catch(() => {});
      } else if (playerRef.current && playerRef.current.playVideo) {
        try { playerRef.current.playVideo(); } catch (e) {}
      }
      startProgressTimer();
    }
  };

  const playNext = async () => {
    const q = queueRef.current;
    if (q.length === 0) return;

    let nextIdx = currentIndexRef.current + 1;
    if (shuffleRef.current) {
      nextIdx = Math.floor(Math.random() * q.length);
    }

    if (nextIdx >= q.length) {
      if (repeatModeRef.current === 'all') {
        nextIdx = 0;
      } else if (autoPlaySimilarRef.current && currentTrackRef.current) {
        try {
          const res = await api.get(`/music/search?q=${encodeURIComponent(currentTrackRef.current.artistName)}`);
          const newTracks = (res.data.tracks || []).filter(t => !q.some(item => item.id === t.id));
          if (newTracks.length > 0) {
            const updatedQ = [...q, ...newTracks];
            setQueue(updatedQ);
            nextIdx = q.length;
            playTrack(newTracks[0], updatedQ);
            return;
          } else {
            nextIdx = 0;
          }
        } catch (e) {
          nextIdx = 0;
        }
      } else {
        nextIdx = 0;
      }
    }

    const nextTrack = q[nextIdx];
    if (nextTrack) {
      setCurrentIndex(nextIdx);
      playTrack(nextTrack);
    }
  };

  const playPrev = () => {
    if (currentTimeRef.current > 3) {
      seekTo(0);
      return;
    }

    const q = queueRef.current;
    let prevIdx = currentIndexRef.current - 1;
    if (prevIdx < 0) prevIdx = q.length - 1;

    const prevTrack = q[prevIdx];
    if (prevTrack) {
      setCurrentIndex(prevIdx);
      playTrack(prevTrack);
    }
  };

  const seekTo = (seconds) => {
    const sec = Math.max(0, Math.min(durationRef.current || 300, Math.round(seconds)));
    lastSeekTimeRef.current = Date.now();
    setCurrentTime(sec);
    currentTimeRef.current = sec;

    const audioEl = typeof document !== 'undefined' ? document.getElementById('musicfy-offline-audio') : null;

    if (activeEngineRef.current === 'native' && Capacitor.isNativePlatform()) {
      NativeAudio.seekNative({ position: sec }).catch(() => {});
    } else if (activeEngineRef.current === 'audio' && audioEl && audioEl.src) {
      try {
        audioEl.currentTime = sec;
        if (isPlayingRef.current && audioEl.paused) {
          audioEl.play().catch(() => {});
        }
      } catch (e) {}
    } else if (playerRef.current && playerRef.current.seekTo) {
      try {
        playerRef.current.seekTo(sec, true);
        // Force immediate audio continuation from the seek point without requiring play/pause
        if (isPlayingRef.current) {
          playerRef.current.playVideo();
        }
      } catch (e) {}
    }

    updateMediaSessionPosition(sec, durationRef.current);
    saveState({ currentTime: sec });
  };

  const setVolumeLevel = (val) => {
    setVolume(val);
    saveState({ volume: val });
    const audioEl = typeof document !== 'undefined' ? document.getElementById('musicfy-offline-audio') : null;
    if (audioEl) audioEl.volume = val / 100;
    if (Capacitor.isNativePlatform()) {
      NativeAudio.setNativeVolume({ volume: Math.max(0, Math.min(1, val / 100)) }).catch(() => {});
    }

    if (playerRef.current && playerRef.current.setVolume) {
      playerRef.current.setVolume(val);
      if (val === 0) setIsMuted(true);
      else if (isMuted) setIsMuted(false);
    }
  };

  const toggleMute = () => {
    const nextMuted = !isMuted;
    setIsMuted(nextMuted);
    const audioEl = typeof document !== 'undefined' ? document.getElementById('musicfy-offline-audio') : null;
    if (audioEl) audioEl.muted = nextMuted;
    if (Capacitor.isNativePlatform()) {
      NativeAudio.setNativeVolume({ volume: nextMuted ? 0 : Math.max(0, Math.min(1, volume / 100)) }).catch(() => {});
    }

    if (!playerRef.current) return;
    if (nextMuted) {
      playerRef.current.mute();
    } else {
      playerRef.current.unMute();
    }
  };

  // Register Native Media Session Action Handlers
  useEffect(() => {
    if (!('mediaSession' in navigator)) return;

    const handlers = [
      ['play', () => {
        userInitiatedPauseRef.current = false;
        if (activeEngineRef.current === 'native' && Capacitor.isNativePlatform()) {
          NativeAudio.resumeNative().catch(() => {});
        } else {
          const audioEl = document.getElementById('musicfy-offline-audio');
          if (audioEl && audioEl.src) {
            audioEl.play().catch(() => {});
          } else if (playerRef.current && playerRef.current.playVideo) {
            playerRef.current.playVideo();
          }
        }
        isPlayingRef.current = true;
        setIsPlaying(true);
        startKeepAliveAudio();
        updateMediaSessionPlaybackState(true);
      }],
      ['pause', () => {
        pauseTrack();
      }],
      ['previoustrack', () => playPrev()],
      ['nexttrack', () => playNext()],
      ['seekto', (details) => {
        if (details.seekTime !== undefined) {
          seekTo(details.seekTime);
        }
      }],
      ['seekbackward', (details) => {
        const offset = details.seekOffset || 10;
        seekTo(Math.max(0, currentTimeRef.current - offset));
      }],
      ['seekforward', (details) => {
        const offset = details.seekOffset || 10;
        seekTo(Math.min(durationRef.current, currentTimeRef.current + offset));
      }],
      ['stop', () => {
        pauseTrack();
        seekTo(0);
      }]
    ];

    handlers.forEach(([action, handler]) => {
      try {
        navigator.mediaSession.setActionHandler(action, handler);
      } catch (e) {}
    });

    return () => {
      handlers.forEach(([action]) => {
        try {
          navigator.mediaSession.setActionHandler(action, null);
        } catch (e) {}
      });
    };
  }, [startAudioAnchor, updateMediaSessionPlaybackState]);

  // Unified Page Visibility & Lifecycle Event Handling (Guarantees zero dual audio playback across tabs/apps)
  useEffect(() => {
    const handleVisibilityChange = () => {
      // Native MediaPlayer runs in MusicPlaybackService independently of WebView visibility
      if (activeEngineRef.current === 'native') return;

      if (document.hidden) {
        // App went to background (user switched apps or minimized window)
        if (isPlayingRef.current && !userInitiatedPauseRef.current && !isChangingTrackRef.current) {
          startKeepAliveAudio();
          updateMediaSessionPlaybackState(true);

          if (activeEngineRef.current === 'audio') {
            const audioEl = document.getElementById('musicfy-offline-audio');
            if (audioEl && audioEl.src && audioEl.paused) {
              audioEl.play().catch(() => {});
            }
            if (playerRef.current && playerRef.current.pauseVideo) {
              try { playerRef.current.pauseVideo(); } catch (e) {}
            }
          } else if (activeEngineRef.current === 'youtube') {
            const audioEl = document.getElementById('musicfy-offline-audio');
            if (audioEl && !audioEl.paused) {
              try { audioEl.pause(); } catch (e) {}
            }
            if (playerRef.current && playerRef.current.playVideo) {
              try { playerRef.current.playVideo(); } catch (e) {}
            }
          }
        }
      } else {
        // App returned to foreground
        if (audioContextRef.current && audioContextRef.current.state === 'suspended') {
          audioContextRef.current.resume().catch(() => {});
        }
        if (isPlayingRef.current && !userInitiatedPauseRef.current && !isChangingTrackRef.current) {
          if (activeEngineRef.current === 'audio') {
            const audioEl = document.getElementById('musicfy-offline-audio');
            if (audioEl && audioEl.src && audioEl.paused && !audioEl.ended) {
              audioEl.play().catch(() => {});
            }
          } else if (activeEngineRef.current === 'youtube' && playerRef.current?.playVideo) {
            try {
              const st = playerRef.current.getPlayerState?.();
              if (st !== window.YT?.PlayerState?.PLAYING) {
                playerRef.current.playVideo();
              }
            } catch (e) {}
          }
        }
        if (activeEngineRef.current === 'youtube' && playerRef.current && playerRef.current.getCurrentTime) {
          try {
            const time = Math.round(playerRef.current.getCurrentTime());
            setCurrentTime(time);
            if (isPlayingRef.current) {
              updateMediaSessionPosition(time, durationRef.current);
            }
          } catch (e) {}
        }
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handleVisibilityChange);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handleVisibilityChange);
    };
  }, [startKeepAliveAudio, updateMediaSessionPlaybackState, updateMediaSessionPosition]);

  // Global Keyboard Shortcuts (active whenever user is not typing in an input/textarea)
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (!e || typeof e.key !== 'string') return;
      const keyLower = e.key.toLowerCase();
      const activeEl = document.activeElement;
      const isInput = activeEl && (
        activeEl.tagName === 'INPUT' ||
        activeEl.tagName === 'TEXTAREA' ||
        activeEl.tagName === 'SELECT' ||
        activeEl.isContentEditable
      );

      // Focus search bar shortcut: Ctrl+K or '/' key
      if ((e.key === '/' || ((e.ctrlKey || e.metaKey) && keyLower === 'k')) && !isInput) {
        e.preventDefault();
        const searchInput = document.getElementById('musicfy-header-search-input');
        if (searchInput) {
          searchInput.focus();
          searchInput.select();
        }
        return;
      }

      if (isInput) return;

      // Spacebar: Play / Pause toggle
      if (e.code === 'Space' || e.key === ' ') {
        e.preventDefault();
        togglePlay();
        return;
      }

      // Next Track: 'N' key OR Ctrl/Alt + ArrowRight
      if (keyLower === 'n' || ((e.ctrlKey || e.altKey) && e.key === 'ArrowRight')) {
        e.preventDefault();
        playNext();
        return;
      }

      // Previous Track: 'P' key OR Ctrl/Alt + ArrowLeft
      if (keyLower === 'p' || ((e.ctrlKey || e.altKey) && e.key === 'ArrowLeft')) {
        e.preventDefault();
        playPrev();
        return;
      }

      // Seek Forward 5s: ArrowRight (without modifier) or 'L' key
      if (e.key === 'ArrowRight' || keyLower === 'l') {
        e.preventDefault();
        seekTo(currentTimeRef.current + 5);
        return;
      }

      // Seek Backward 5s: ArrowLeft (without modifier) or 'J' key
      if (e.key === 'ArrowLeft' || keyLower === 'j') {
        e.preventDefault();
        seekTo(currentTimeRef.current - 5);
        return;
      }

      // Mute / Unmute: 'M' key
      if (keyLower === 'm') {
        e.preventDefault();
        toggleMute();
        return;
      }

      // Repeat toggle: 'R' key
      if (keyLower === 'r') {
        e.preventDefault();
        const next = repeatModeRef.current === 'off' ? 'all' : repeatModeRef.current === 'all' ? 'one' : 'off';
        setRepeatMode(next);
        saveState({ repeatMode: next });
        showToast(next === 'all' ? 'Repeat: Entire Queue' : next === 'one' ? 'Repeat: Single Track' : 'Repeat: Off');
        return;
      }

      // Shuffle toggle: 'S' key
      if (keyLower === 's') {
        e.preventDefault();
        const next = !shuffleRef.current;
        setShuffle(next);
        saveState({ shuffle: next });
        showToast(next ? 'Shuffle: On' : 'Shuffle: Off');
        return;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [togglePlay, playNext, playPrev, seekTo, toggleMute, saveState]);

  // Native Android Media Notification, Lock Screen & MediaPlayer Event Listeners
  // Keep latest handlers in a ref so listeners are registered only once (prevents dropped events)
  const nativeHandlersRef = useRef({});
  nativeHandlersRef.current = { togglePlay, pauseTrack, playNext, playPrev, seekTo, handleTrackEnded, saveState, showToast };

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;

    const handles = [];
    let active = true;

    const attach = (eventName, cb) => {
      try {
        NativeAudio.addListener(eventName, cb).then((handle) => {
          if (active) {
            handles.push(handle);
          } else if (handle && handle.remove) {
            handle.remove();
          }
        }).catch(() => {});
      } catch (e) {}
    };

    attach('mediaAction', (data) => {
      if (!data || !data.action) return;
      const h = nativeHandlersRef.current;
      if (data.action === 'play') {
        if (!isPlayingRef.current) h.togglePlay();
      } else if (data.action === 'pause') {
        if (isPlayingRef.current) h.pauseTrack();
      } else if (data.action === 'stop') {
        h.pauseTrack(true);
      } else if (data.action === 'next') {
        h.playNext();
      } else if (data.action === 'prev') {
        h.playPrev();
      } else if (data.action === 'seek' && typeof data.position === 'number') {
        h.seekTo(data.position);
      }
    });

    attach('nativeProgress', (data) => {
      if (activeEngineRef.current !== 'native' || !data) return;
      if (isScrubbingRef.current || Date.now() - lastSeekTimeRef.current < 1000) return;

      if (typeof data.duration === 'number' && data.duration > 0) {
        setDuration(data.duration);
        durationRef.current = data.duration;
      }
      if (typeof data.position === 'number') {
        const pos = Math.max(0, Math.round(data.position));
        setCurrentTime(pos);
        currentTimeRef.current = pos;

        const now = Date.now();
        if (now - lastSaveTimeRef.current > 4000) {
          lastSaveTimeRef.current = now;
          nativeHandlersRef.current.saveState({ currentTime: pos });
        }
      }
    });

    attach('nativeState', (data) => {
      if (!data || !data.state) return;
      const h = nativeHandlersRef.current;

      if (typeof data.duration === 'number' && data.duration > 0) {
        setDuration(data.duration);
        durationRef.current = data.duration;
      }
      if (typeof data.position === 'number' && !isScrubbingRef.current) {
        const pos = Math.max(0, Math.round(data.position));
        setCurrentTime(pos);
        currentTimeRef.current = pos;
      }

      if (data.state === 'playing') {
        isChangingTrackRef.current = false;
        userInitiatedPauseRef.current = false;
        isPlayingRef.current = true;
        setIsPlaying(true);
      } else if (data.state === 'paused') {
        isPlayingRef.current = false;
        setIsPlaying(false);
        h.saveState();
      } else if (data.state === 'ended') {
        if (activeEngineRef.current !== 'native') return;
        isPlayingRef.current = false;
        setIsPlaying(false);
        if (currentTrackRef.current) {
          recordWebTrackListening(currentTrackRef.current, true);
        }
        h.handleTrackEnded();
      } else if (data.state === 'error') {
        if (activeEngineRef.current !== 'native') return;
        console.warn('Native MediaPlayer error, falling back to YouTube:', data.detail || 'unknown');
        h.showToast('Background stream unavailable — playing via YouTube');
        if (typeof startYouTubeFallbackRef.current === 'function') {
          startYouTubeFallbackRef.current(currentTimeRef.current || 0);
        }
      }
    });

    return () => {
      active = false;
      handles.forEach((handle) => {
        if (handle && handle.remove) {
          try { handle.remove(); } catch (e) {}
        }
      });
    };
  }, []);

  const addToQueue = (track) => {
    if (!track || !track.id) return;
    const updated = [...queueRef.current, track];
    setQueue(updated);
    saveState({ queue: updated });
    showToast(`Added "${track.title}" to Queue`);
  };

  const removeFromQueue = (indexToRemove) => {
    const updated = queueRef.current.filter((_, i) => i !== indexToRemove);
    setQueue(updated);
    let nextIdx = currentIndexRef.current;
    if (indexToRemove < currentIndexRef.current) {
      nextIdx = currentIndexRef.current - 1;
      setCurrentIndex(nextIdx);
    }
    saveState({ queue: updated, currentIndex: nextIdx });
    showToast('Removed track from Queue');
  };

  const clearQueue = () => {
    if (currentTrackRef.current) {
      const single = [currentTrackRef.current];
      setQueue(single);
      setCurrentIndex(0);
      saveState({ queue: single, currentIndex: 0 });
      showToast('Queue cleared');
    }
  };

  // ❤️ Liked Songs persistence (strictly scoped per user)
  const toggleLike = async (track) => {
    if (!track || !track.id) return;
    const activeUserId = userRef.current?.id || null;

    if (!activeUserId) {
      showToast('Please sign in to save songs to your Liked Songs.');
      return;
    }

    const isCurrentlyLiked = likedTrackIds.has(track.id);
    const updatedLikes = new Set(likedTrackIds);

    let savedList = getSavedLikedTracks(activeUserId);

    if (isCurrentlyLiked) {
      updatedLikes.delete(track.id);
      savedList = savedList.filter(t => (t.id || t.trackId) !== track.id);
      showToast(`Removed "${track.title}" from Liked Songs`);
    } else {
      updatedLikes.add(track.id);
      savedList = [track, ...savedList.filter(t => (t.id || t.trackId) !== track.id)];
      showToast(`Saved "${track.title}" to Liked Songs`);
    }

    setLikedTrackIds(updatedLikes);
    recordWebTrackLike(track, !isCurrentlyLiked);

    try {
      localStorage.setItem(getLikesKey(activeUserId), JSON.stringify(savedList));
    } catch (e) {}

    try {
      await api.post(`/tracks/${track.id}/like`, { track });
    } catch (err) {
      // Offline fallback
    }
  };

  const isLiked = (trackId) => likedTrackIds.has(trackId);

  const playOfflineQueue = async (onlySmart = false) => {
    try {
      const { manualTracks, autoCachedTracks, allTracks } = await getAllDownloadedTracks();
      const list = onlySmart ? autoCachedTracks : allTracks;
      if (list && list.length > 0) {
        playTrack(list[0], list);
      } else {
        showToast('No offline tracks available yet. Tap download on any song!');
      }
    } catch (e) {}
  };

  return (
    <PlayerContext.Provider value={{
      currentTrack,
      queue,
      currentIndex,
      isPlaying,
      currentTime,
      duration,
      volume,
      isMuted,
      shuffle,
      repeatMode,
      playerReady,
      recentlyPlayed,
      toastMessage,
      showSidePlayer,
      isGuest: !user,
      isPreview: !user,
      pauseTrack,
      showToast,
      autoPlaySimilar,
      backgroundPlayEnabled: true,
      keepScreenAwake,
      setKeepScreenAwake,
      toggleKeepScreenAwake: () => setKeepScreenAwake(!keepScreenAwake),
      isPipActive,
      isPipSupported,
      togglePictureInPicture,
      playTrack,
      togglePlay,
      playNext,
      playPrev,
      seekTo,
      setIsScrubbing: (val) => { isScrubbingRef.current = Boolean(val); },
      setVolumeLevel,
      toggleMute,
      playOfflineQueue,
      setShuffle: () => {
        const next = !shuffle;
        setShuffle(next);
        saveState({ shuffle: next });
        showToast(next ? 'Shuffle: On' : 'Shuffle: Off');
      },
      setRepeatMode: () => {
        const next = repeatMode === 'off' ? 'all' : repeatMode === 'all' ? 'one' : 'off';
        setRepeatMode(next);
        saveState({ repeatMode: next });
        showToast(next === 'all' ? 'Repeat: Entire Queue' : next === 'one' ? 'Repeat: Single Track' : 'Repeat: Off');
      },
      addToQueue,
      removeFromQueue,
      clearQueue,
      toggleLike,
      isLiked,
      likedTrackIds,
      setShowSidePlayer,
      toggleSidePlayer: () => setShowSidePlayer(!showSidePlayer),
      setAutoPlaySimilar: () => setAutoPlaySimilar(!autoPlaySimilar)
    }}>
      {children}
    </PlayerContext.Provider>
  );
};

export const usePlayer = () => useContext(PlayerContext);

