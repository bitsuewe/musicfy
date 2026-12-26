import { Capacitor, registerPlugin } from '@capacitor/core';
import api from './api';

const NativeAudio = registerPlugin('NativeAudioPlugin');

const DB_NAME = 'musicfy_offline_db';
const DB_VERSION = 4; // Bumped to 4 for strictly user-scoped manifest & audio keys
const MIN_VALID_AUDIO_BYTES = 50000;

let dbPromise = null;

export const getCurrentOfflineUserId = () => {
  try {
    const raw = localStorage.getItem('musicfy_user');
    if (raw) {
      const u = JSON.parse(raw);
      if (u && u.id) return String(u.id).trim();
    }
  } catch (e) {}
  return null;
};

const isNativeAndroid = () => {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
  } catch {
    return false;
  }
};

const getScopedKey = (userId, trackId) => `${userId}::${String(trackId)}`;

const isRecordOwnedByUser = (record, userId) => {
  if (!record || !userId) return false;
  if (record.userId && String(record.userId) === String(userId)) return true;
  if (typeof record.id === 'string' && record.id.startsWith(`${userId}::`)) return true;
  return false;
};

export const openDB = () => {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || !window.indexedDB) {
      return reject(new Error('IndexedDB not supported in this browser'));
    }

    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains('audio')) {
        db.createObjectStore('audio', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('manifest')) {
        db.createObjectStore('manifest', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('settings')) {
        db.createObjectStore('settings', { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains('stats')) {
        db.createObjectStore('stats', { keyPath: 'id' });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      resolve(db);
      // Automatically purge previous fake/dummy audio blobs in the background
      purgeLegacyDummyAudio(db).catch(() => {});
    };
    request.onerror = (e) => {
      dbPromise = null;
      reject(request.error || e);
    };
  });

  return dbPromise;
};

// UI storage event listeners
const listeners = new Set();
export const subscribeToStorageUpdates = (cb) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

const notifyListeners = () => {
  listeners.forEach((cb) => {
    try { cb(); } catch (e) {}
  });
};

/**
 * Automatically purge legacy synthetic placeholder audio blobs (< 50KB or audio/wav)
 * and unscoped legacy entries from IndexedDB so accounts never share downloads.
 */
export const purgeLegacyDummyAudio = async (passedDb = null) => {
  if (isNativeAndroid()) return;
  try {
    const db = passedDb || await openDB();
    const audioRecords = await new Promise((resolve) => {
      const tx = db.transaction(['audio'], 'readonly');
      const req = tx.objectStore('audio').getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });

    for (const record of audioRecords) {
      const isWav = record.type === 'audio/wav' || record.blob?.type === 'audio/wav';
      const isTooSmall = (record.size || record.blob?.size || 0) < MIN_VALID_AUDIO_BYTES;
      const isUnscoped = typeof record.id === 'string' && !record.id.includes('::') && !record.userId;
      if (isWav || isTooSmall || isUnscoped) {
        await removeRecordByKey(db, record.id);
      }
    }
  } catch (e) {}
};

const removeRecordByKey = async (db, key) => {
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['audio', 'manifest'], 'readwrite');
      tx.objectStore('audio').delete(key);
      tx.objectStore('manifest').delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) {}
};

/**
 * Check if a track is downloaded for the current signed-in user.
 * Verifies both manifest metadata and actual audio file/blob exist.
 */
export const isTrackDownloaded = async (trackId) => {
  if (!trackId) return false;
  const userId = getCurrentOfflineUserId();
  if (!userId) return false;

  if (isNativeAndroid()) {
    try {
      const res = await NativeAudio.getOfflineFilePath({ userId, trackId: String(trackId) });
      return Boolean(res?.exists && res?.filePath);
    } catch {
      return false;
    }
  }

  const scopedKey = getScopedKey(userId, trackId);
  try {
    const db = await openDB();
    return new Promise((resolve) => {
      const tx = db.transaction(['manifest', 'audio'], 'readonly');
      let hasManifest = false;
      let hasAudio = false;
      const mReq = tx.objectStore('manifest').get(scopedKey);
      const aReq = tx.objectStore('audio').getKey(scopedKey);
      mReq.onsuccess = () => { hasManifest = !!mReq.result; };
      aReq.onsuccess = () => { hasAudio = aReq.result !== undefined; };
      tx.oncomplete = () => resolve(hasManifest && hasAudio);
      tx.onerror = () => resolve(false);
    });
  } catch (e) {
    return false;
  }
};

/**
 * Offline audio URL cache for Web IndexedDB object URLs
 */
const activeObjectUrls = new Map();

export const revokeAllOfflineObjectUrls = () => {
  for (const url of activeObjectUrls.values()) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore already-revoked URL
    }
  }
  activeObjectUrls.clear();
};

/**
 * Returns { url, isNativeFile } for playback so Android APK plays offline files
 * directly inside MusicPlaybackService's native MediaPlayer (keeps playing with screen off!),
 * while browsers receive an IndexedDB blob object URL.
 */
export const getOfflineAudioSource = async (trackId) => {
  if (!trackId) return null;
  const userId = getCurrentOfflineUserId();
  if (!userId) return null;

  if (isNativeAndroid()) {
    try {
      const res = await NativeAudio.getOfflineFilePath({ userId, trackId: String(trackId) });
      if (res?.exists && res?.filePath) {
        return { url: res.filePath, isNativeFile: true };
      }
      return null;
    } catch {
      return null;
    }
  }

  const scopedKey = getScopedKey(userId, trackId);
  try {
    const db = await openDB();
    const blobRecord = await new Promise((resolve) => {
      const tx = db.transaction(['audio'], 'readonly');
      const store = tx.objectStore('audio');
      const req = store.get(scopedKey);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });

    if (!blobRecord || !blobRecord.blob) return null;

    if (activeObjectUrls.has(scopedKey)) {
      return { url: activeObjectUrls.get(scopedKey), isNativeFile: false };
    }

    const objectUrl = URL.createObjectURL(blobRecord.blob);
    activeObjectUrls.set(scopedKey, objectUrl);
    return { url: objectUrl, isNativeFile: false };
  } catch (e) {
    return null;
  }
};

export const getOfflineAudioUrl = async (trackId) => {
  const source = await getOfflineAudioSource(trackId);
  return source ? source.url : null;
};

/**
 * Download a track for offline playback.
 * - Android APK: Streams directly to app-private filesDir/offline/<userId>/ (zero RAM buffering, native background playback).
 * - Web browsers: Streams with ReadableStream progress into user-scoped IndexedDB.
 */
export const downloadTrackOffline = async (track, isManual = true, onProgress = null, onError = null) => {
  const trackId = String(track?.id || track?._id || track?.trackId || track?.videoId || '');
  if (!trackId) {
    if (onError) onError('Invalid track ID.');
    return false;
  }

  const userId = getCurrentOfflineUserId();
  if (!userId) {
    if (onError) onError('Please sign in to download songs for offline listening.');
    return false;
  }

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    if (onError) onError('You are offline. Connect to the internet to download.');
    return false;
  }

  const apiBase = (api.defaults?.baseURL || '').replace(/\/+$/, '');
  if (!apiBase) {
    if (onError) onError('API server URL is not configured.');
    return false;
  }

  const safeTrackId = encodeURIComponent(trackId);
  const candidateEndpoints = [
    `${apiBase}/music/download/${safeTrackId}`,
    `${apiBase}/music/stream/${safeTrackId}`
  ];

  const token = (() => {
    try { return localStorage.getItem('musicfy_token'); } catch (e) { return null; }
  })();

  // Android Native File Storage path (zero WebView RAM buffering!)
  if (isNativeAndroid()) {
    let progressHandle = null;
    if (onProgress) {
      onProgress(0.05);
      try {
        progressHandle = await NativeAudio.addListener('offlineDownloadProgress', (data) => {
          if (data && String(data.trackId) === trackId && typeof data.progress === 'number') {
            onProgress(data.progress);
          }
        });
      } catch (e) {}
    }

    let lastNativeErr = null;
    try {
      for (const url of candidateEndpoints) {
        try {
          await NativeAudio.downloadOfflineFile({
            userId,
            trackId,
            url,
            token: token || '',
            title: track.title || 'Track',
            artistName: track.artistName || 'Artist',
            thumbnail: track.thumbnail || 'https://i.ytimg.com/vi/fHI8X4OXluQ/hqdefault.jpg',
            durationSec: Number(track.durationSec) || 200,
            category: track.category || 'Music',
            isManual: !!isManual
          });
          if (onProgress) onProgress(1.0);
          notifyListeners();
          return true;
        } catch (err) {
          lastNativeErr = err?.message || 'Download failed.';
          if (String(lastNativeErr).toLowerCase().includes('sign in')) {
            break;
          }
        }
      }
      if (onError) onError(lastNativeErr || 'Could not download audio for this track.');
      return false;
    } finally {
      if (progressHandle && progressHandle.remove) {
        try { progressHandle.remove(); } catch (e) {}
      }
    }
  }

  // Web Browser path (user-scoped IndexedDB)
  if (onProgress) onProgress(0.05);

  let blob = null;
  let lastErrorMsg = null;
  const fetchHeaders = token ? { Authorization: `Bearer ${token}` } : {};

  for (const url of candidateEndpoints) {
    let timeoutId = null;
    try {
      const controller = new AbortController();
      timeoutId = setTimeout(() => controller.abort(), 90000);
      const res = await fetch(url, {
        signal: controller.signal,
        mode: 'cors',
        credentials: 'include',
        headers: fetchHeaders
      });

      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          lastErrorMsg = 'Please sign in again to download this track.';
          break;
        } else if (res.status === 502 || res.status === 503 || res.status === 504) {
          lastErrorMsg = 'Audio server is temporarily unavailable for this track.';
        } else {
          lastErrorMsg = `Download failed (HTTP ${res.status}).`;
        }
        continue;
      }

      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('application/json') || contentType.includes('text/html')) {
        lastErrorMsg = 'Server did not return an audio file.';
        continue;
      }

      let resBlob = null;
      const contentLength = parseInt(res.headers.get('content-length') || '0', 10);

      if (res.body && typeof res.body.getReader === 'function' && onProgress) {
        const reader = res.body.getReader();
        const chunks = [];
        let received = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            chunks.push(value);
            received += value.byteLength;
            if (contentLength > 0) {
              const pct = 0.05 + Math.min(0.85, (received / contentLength) * 0.85);
              onProgress(pct);
            }
          }
        }
        resBlob = new Blob(chunks, { type: contentType.startsWith('audio/') ? contentType : 'audio/mp4' });
      } else {
        resBlob = await res.blob();
      }

      if (resBlob && resBlob.size >= MIN_VALID_AUDIO_BYTES && !resBlob.type.includes('json') && !resBlob.type.includes('html')) {
        blob = resBlob;
        break;
      } else {
        lastErrorMsg = 'Downloaded file was incomplete or invalid.';
      }
    } catch (e) {
      if (e?.name === 'AbortError') {
        lastErrorMsg = 'Download timed out. Try again on a faster connection.';
      } else {
        lastErrorMsg = 'Network error while downloading track.';
      }
      console.warn(`Download attempt failed for ${url}:`, e?.message || e);
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }

  if (!blob || blob.size < MIN_VALID_AUDIO_BYTES) {
    const finalReason = lastErrorMsg || 'Could not download audio for this track.';
    console.warn(`Could not acquire authentic audio stream for track ${trackId}: ${finalReason}`);
    if (onError) onError(finalReason);
    return false;
  }

  if (onProgress) onProgress(0.92);

  const scopedKey = getScopedKey(userId, trackId);
  try {
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['audio', 'manifest'], 'readwrite');
      tx.objectStore('audio').put({
        id: scopedKey,
        userId,
        trackId,
        blob,
        size: blob.size,
        type: blob.type || 'audio/mp4'
      });

      tx.objectStore('manifest').put({
        id: scopedKey,
        userId,
        trackId,
        title: track.title || 'Track',
        artistName: track.artistName || 'Artist',
        thumbnail: track.thumbnail || 'https://i.ytimg.com/vi/fHI8X4OXluQ/hqdefault.jpg',
        durationSec: track.durationSec || 200,
        category: track.category || 'Music',
        fileSize: blob.size,
        downloadedAt: Date.now(),
        isManual: !!isManual
      });

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    if (onProgress) onProgress(1.0);
    notifyListeners();
    return true;
  } catch (err) {
    console.error('Save to IndexedDB error:', err);
    if (onError) onError('Failed to save track to local storage.');
    return false;
  }
};

/**
 * Remove a track download for the current signed-in user
 */
export const removeTrackDownload = async (trackId) => {
  if (!trackId) return;
  const userId = getCurrentOfflineUserId();
  if (!userId) return;

  if (isNativeAndroid()) {
    try {
      await NativeAudio.deleteOfflineFile({ userId, trackId: String(trackId) });
      notifyListeners();
    } catch (e) {}
    return;
  }

  const scopedKey = getScopedKey(userId, trackId);
  if (activeObjectUrls.has(scopedKey)) {
    try {
      URL.revokeObjectURL(activeObjectUrls.get(scopedKey));
    } catch (e) {}
    activeObjectUrls.delete(scopedKey);
  }

  try {
    const db = await openDB();
    await removeRecordByKey(db, scopedKey);
    notifyListeners();
  } catch (e) {}
};

/**
 * Retrieve all downloaded tracks strictly for the current signed-in user
 */
export const getAllDownloadedTracks = async () => {
  const userId = getCurrentOfflineUserId();
  if (!userId) {
    return { manualTracks: [], autoCachedTracks: [], allTracks: [] };
  }

  let manifestList = [];
  if (isNativeAndroid()) {
    try {
      const res = await NativeAudio.listOfflineFiles({ userId });
      manifestList = Array.isArray(res?.tracks) ? res.tracks : [];
    } catch {
      manifestList = [];
    }
  } else {
    try {
      const db = await openDB();
      const rawList = await new Promise((resolve) => {
        const tx = db.transaction(['manifest'], 'readonly');
        const req = tx.objectStore('manifest').getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve([]);
      });
      manifestList = rawList
        .filter((item) => isRecordOwnedByUser(item, userId))
        .map((item) => ({
          ...item,
          id: item.trackId || String(item.id).replace(`${userId}::`, '')
        }));
    } catch (e) {
      manifestList = [];
    }
  }

  const manualTracks = [];
  const autoCachedTracks = [];

  for (const track of manifestList) {
    if (track.isManual) manualTracks.push(track);
    else autoCachedTracks.push(track);
  }

  manualTracks.sort((a, b) => (b.downloadedAt || 0) - (a.downloadedAt || 0));
  autoCachedTracks.sort((a, b) => (b.downloadedAt || 0) - (a.downloadedAt || 0));

  return {
    manualTracks,
    autoCachedTracks,
    allTracks: [...manualTracks, ...autoCachedTracks]
  };
};

/**
 * Format bytes into human-readable string
 */
export const formatBytes = (bytes) => {
  if (!bytes || bytes === 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1000) {
    return `${(mb / 1024).toFixed(1)} GB`;
  }
  return `${Math.round(mb)} MB`;
};

/**
 * Get offline storage usage strictly for the current signed-in user
 */
export const getOfflineStorageUsage = async () => {
  const { manualTracks, autoCachedTracks, allTracks } = await getAllDownloadedTracks();

  let manualBytes = 0;
  let autoCachedBytes = 0;

  manualTracks.forEach((t) => { manualBytes += (Number(t.fileSize) || 0); });
  autoCachedTracks.forEach((t) => { autoCachedBytes += (Number(t.fileSize) || 0); });

  const totalBytes = manualBytes + autoCachedBytes;

  return {
    manualCount: manualTracks.length,
    autoCachedCount: autoCachedTracks.length,
    totalCount: allTracks.length,
    manualBytes,
    autoCachedBytes,
    totalBytes,
    formattedTotal: formatBytes(totalBytes),
    formattedManual: formatBytes(manualBytes),
    formattedAuto: formatBytes(autoCachedBytes)
  };
};

/**
 * Purge only auto-cached songs for the current signed-in user
 */
export const clearAutoCachedTracks = async () => {
  const userId = getCurrentOfflineUserId();
  if (!userId) return;

  if (isNativeAndroid()) {
    try {
      await NativeAudio.clearAutoCachedOfflineFiles({ userId });
      notifyListeners();
    } catch (e) {}
    return;
  }

  const { autoCachedTracks } = await getAllDownloadedTracks();
  for (const t of autoCachedTracks) {
    await removeTrackDownload(t.id);
  }
};

/**
 * Read and write offline settings (scoped per user)
 */
const getSettingsKey = () => {
  const userId = getCurrentOfflineUserId();
  return userId ? `offline_settings::${userId}` : 'offline_settings';
};

export const getOfflineSettings = async () => {
  const defaults = { smartDownloadLimit: 50, smartDownloadEnabled: true };
  try {
    const db = await openDB();
    const key = getSettingsKey();
    return new Promise((resolve) => {
      const tx = db.transaction(['settings'], 'readonly');
      const req = tx.objectStore('settings').get(key);
      req.onsuccess = () => resolve(req.result ? req.result.value : defaults);
      req.onerror = () => resolve(defaults);
    });
  } catch (e) {
    return defaults;
  }
};

export const updateOfflineSettings = async (updates) => {
  const current = await getOfflineSettings();
  const next = { ...current, ...updates };
  try {
    const db = await openDB();
    const key = getSettingsKey();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['settings'], 'readwrite');
      tx.objectStore('settings').put({ key, value: next });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    notifyListeners();
  } catch (e) {}
  return next;
};
