import api from './api';

const DB_NAME = 'musicfy_offline_db';
const DB_VERSION = 3; // Bumped to 3 to purge legacy fake audio blobs

let dbPromise = null;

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
 * from IndexedDB so user only plays genuine audio files.
 * Kept aligned with the 50KB download validation threshold so short valid tracks are never deleted.
 */
const MIN_VALID_AUDIO_BYTES = 50000;

export const purgeLegacyDummyAudio = async (passedDb = null) => {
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
      if (isWav || isTooSmall) {
        await removeTrackDownload(record.id);
      }
    }
  } catch (e) {}
};

/**
 * Check if a track is downloaded in IndexedDB (verifies both manifest & actual audio blob exist)
 */
export const isTrackDownloaded = async (trackId) => {
  if (!trackId) return false;
  const tid = String(trackId);
  try {
    const db = await openDB();
    return new Promise((resolve) => {
      const tx = db.transaction(['manifest', 'audio'], 'readonly');
      let hasManifest = false;
      let hasAudio = false;
      const mReq = tx.objectStore('manifest').get(tid);
      const aReq = tx.objectStore('audio').getKey(tid);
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
 * Get offline audio blob object URL for playback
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

export const getOfflineAudioUrl = async (trackId) => {
  if (!trackId) return null;
  const tid = String(trackId);
  try {
    const db = await openDB();
    const blobRecord = await new Promise((resolve) => {
      const tx = db.transaction(['audio'], 'readonly');
      const store = tx.objectStore('audio');
      const req = store.get(tid);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });

    if (!blobRecord || !blobRecord.blob) return null;

    if (activeObjectUrls.has(tid)) {
      return activeObjectUrls.get(tid);
    }

    const objectUrl = URL.createObjectURL(blobRecord.blob);
    activeObjectUrls.set(tid, objectUrl);
    return objectUrl;
  } catch (e) {
    return null;
  }
};

/**
 * Download a track for offline playback into IndexedDB
 * Authentic Stream Strategy: Downloads real audio stream directly from backend
 * Never substitutes dummy soundtracks or synthetic audio!
 */
export const downloadTrackOffline = async (track, isManual = true, onProgress = null, onError = null) => {
  const trackId = String(track?.id || track?._id || track?.trackId || track?.videoId || '');
  if (!trackId) {
    if (onError) onError('Invalid track ID.');
    return false;
  }

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    if (onError) onError('You are offline. Connect to the internet to download.');
    return false;
  }

  if (onProgress) onProgress(0.05);

  let blob = null;
  let lastErrorMsg = null;

  // 1. Use the configured API base URL with auth credentials (no hardcoded localhost/prod URLs)
  const apiBase = (api.defaults?.baseURL || '').replace(/\/+$/, '');
  const safeTrackId = encodeURIComponent(trackId);
  const candidateEndpoints = apiBase
    ? [
        `${apiBase}/music/download/${safeTrackId}`,
        `${apiBase}/music/stream/${safeTrackId}`
      ]
    : [];

  if (candidateEndpoints.length === 0) {
    if (onError) onError('API server URL is not configured.');
    return false;
  }

  const token = (() => {
    try { return localStorage.getItem('musicfy_token'); } catch (e) { return null; }
  })();
  const fetchHeaders = token ? { Authorization: `Bearer ${token}` } : {};

  for (const url of candidateEndpoints) {
    let timeoutId = null;
    try {
      const controller = new AbortController();
      timeoutId = setTimeout(() => controller.abort(), 90000); // 90s for full real audio download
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
        resBlob = new Blob(chunks, { type: contentType.startsWith('audio/') ? contentType : 'audio/webm' });
      } else {
        resBlob = await res.blob();
      }

      // Ensure blob is authentic audio and not an error response or small dummy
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

  // 2. If real stream could not be fetched, fail honestly!
  // NEVER generate dummy/piano synthesized audio loops.
  if (!blob || blob.size < MIN_VALID_AUDIO_BYTES) {
    const finalReason = lastErrorMsg || `Could not download audio for this track.`;
    console.warn(`Could not acquire authentic audio stream for track ${trackId}: ${finalReason}`);
    if (onError) onError(finalReason);
    return false;
  }

  if (onProgress) onProgress(0.92);

  // 3. Save real audio stream to IndexedDB
  try {
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['audio', 'manifest'], 'readwrite');
      const audioStore = tx.objectStore('audio');
      const manifestStore = tx.objectStore('manifest');

      audioStore.put({
        id: trackId,
        blob: blob,
        size: blob.size,
        type: blob.type || 'audio/webm'
      });

      manifestStore.put({
        id: trackId,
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
    return false;
  }
};

/**
 * Remove a track download from IndexedDB
 */
export const removeTrackDownload = async (trackId) => {
  if (!trackId) return;
  const tid = String(trackId);

  if (activeObjectUrls.has(tid)) {
    try {
      URL.revokeObjectURL(activeObjectUrls.get(tid));
    } catch (e) {}
    activeObjectUrls.delete(tid);
  }

  try {
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['audio', 'manifest'], 'readwrite');
      tx.objectStore('audio').delete(tid);
      tx.objectStore('manifest').delete(tid);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    notifyListeners();
  } catch (e) {}
};

/**
 * Retrieve all downloaded tracks from IndexedDB
 */
export const getAllDownloadedTracks = async () => {
  try {
    const db = await openDB();
    const manifestList = await new Promise((resolve) => {
      const tx = db.transaction(['manifest'], 'readonly');
      const store = tx.objectStore('manifest');
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });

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
  } catch (e) {
    return { manualTracks: [], autoCachedTracks: [], allTracks: [] };
  }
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
 * Get offline storage usage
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
 * Purge only auto-cached songs
 */
export const clearAutoCachedTracks = async () => {
  const { autoCachedTracks } = await getAllDownloadedTracks();
  for (const t of autoCachedTracks) {
    await removeTrackDownload(t.id);
  }
};

/**
 * Read and write offline settings
 */
export const getOfflineSettings = async () => {
  const defaults = { smartDownloadLimit: 50, smartDownloadEnabled: true };
  try {
    const db = await openDB();
    return new Promise((resolve) => {
      const tx = db.transaction(['settings'], 'readonly');
      const req = tx.objectStore('settings').get('offline_settings');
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
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['settings'], 'readwrite');
      tx.objectStore('settings').put({ key: 'offline_settings', value: next });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    notifyListeners();
  } catch (e) {}
  return next;
};
