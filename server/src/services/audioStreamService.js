import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import axios from 'axios';
import { Innertube, UniversalCache } from 'youtubei.js';
import { logger } from '../utils/logger.js';

const execFileAsync = promisify(execFile);

const IOS_USER_AGENT = 'com.google.ios.youtube/19.29.1 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X)';
const WEB_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// Bounded LRU-like cache for audio stream descriptors (2 hours TTL, max 500 entries)
const audioUrlCache = new Map();
const CACHE_LIFETIME_MS = 2 * 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 500;

const setCachedAudioEntry = (key, entry) => {
  const now = Date.now();
  if (audioUrlCache.size >= MAX_CACHE_ENTRIES) {
    for (const [k, v] of audioUrlCache) {
      if (now - v.timestamp >= CACHE_LIFETIME_MS || audioUrlCache.size >= MAX_CACHE_ENTRIES) {
        audioUrlCache.delete(k);
      }
      if (audioUrlCache.size < MAX_CACHE_ENTRIES) break;
    }
  }
  audioUrlCache.set(key, { ...entry, timestamp: now });
};

const getCachedAudioEntry = (key) => {
  const cached = audioUrlCache.get(key);
  if (!cached) return null;
  if (Date.now() - cached.timestamp >= CACHE_LIFETIME_MS) {
    audioUrlCache.delete(key);
    return null;
  }
  return cached;
};

// Concurrency limit to prevent subprocess / proxy DoS
const MAX_CONCURRENT_STREAMS = parseInt(process.env.MAX_CONCURRENT_STREAMS || '8', 10);
let activeStreams = 0;

const VALID_VIDEO_ID_RE = /^[a-zA-Z0-9_-]{6,20}$/;
const sanitizeVideoId = (videoId) => {
  const id = String(videoId || '').trim();
  return VALID_VIDEO_ID_RE.test(id) ? id : null;
};

const extForContentType = (contentType) => {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('mp4') || ct.includes('m4a') || ct.includes('aac')) return 'm4a';
  if (ct.includes('mpeg') || ct.includes('mp3')) return 'mp3';
  if (ct.includes('ogg')) return 'ogg';
  return 'webm';
};

const normalizeAudioContentType = (rawType, fallback = 'audio/mp4') => {
  const ct = String(rawType || '').split(';')[0].trim().toLowerCase();
  if (ct.startsWith('audio/')) return ct;
  return fallback;
};

let innertubeInstance = null;
let initPromise = null;

export const getInnertube = async () => {
  if (innertubeInstance) return innertubeInstance;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    try {
      logger.info('Initializing Innertube client...');
      innertubeInstance = await Innertube.create({
        cache: new UniversalCache(false),
        generate_session_locally: true
      });
      logger.info('Innertube client successfully initialized.');
      return innertubeInstance;
    } catch (err) {
      logger.error('Failed to initialize Innertube client:', err);
      initPromise = null;
      throw err;
    }
  })();

  return initPromise;
};

/**
 * Extracts a direct playable audio stream descriptor for a YouTube video ID.
 * Priority:
 *  1) Innertube IOS client (fast, zero subprocess, returns direct audio/mp4 AAC itag 140 URLs with Range & Content-Length)
 *  2) yt-dlp preferring m4a/mp4a (universally decoded by Android MediaPlayer, iOS Safari, and browsers)
 *  3) Innertube default client fallback
 */
export const getDirectAudioEntry = async (videoId, forceRefresh = false) => {
  const sanitizedId = sanitizeVideoId(videoId);
  if (!sanitizedId) return null;

  if (!forceRefresh) {
    const cached = getCachedAudioEntry(sanitizedId);
    if (cached && cached.url) return cached;
  }

  // Tier 1: Innertube IOS client (direct m4a/mp4 AAC URL with Content-Length & 206 Range support)
  try {
    const yt = await getInnertube();
    const info = await yt.getBasicInfo(sanitizedId, { client: 'IOS' });
    const adaptive = info.streaming_data?.adaptive_formats || [];
    const audioFormats = adaptive
      .filter((f) => f && f.has_audio && !f.has_video && typeof f.url === 'string' && f.url.startsWith('https://'));

    if (audioFormats.length > 0) {
      const mp4Formats = audioFormats.filter((f) => String(f.mime_type || '').toLowerCase().includes('mp4'));
      const pool = mp4Formats.length > 0 ? mp4Formats : audioFormats;
      pool.sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));
      const best = pool[0];
      const entry = {
        url: best.url,
        contentType: normalizeAudioContentType(best.mime_type, 'audio/mp4'),
        contentLength: Number(best.content_length) || null,
        userAgent: IOS_USER_AGENT
      };
      setCachedAudioEntry(sanitizedId, entry);
      return entry;
    }
  } catch (err) {
    logger.warn(`Innertube IOS extraction warning for ${sanitizedId}:`, err.message);
  }

  const videoUrl = `https://www.youtube.com/watch?v=${sanitizedId}`;

  // Tier 2: yt-dlp direct audio URL preferring m4a/mp4a via execFile (no shell)
  const formatSelector = 'bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio';
  const candidateCommands = [
    { cmd: 'yt-dlp', args: ['-g', '-f', formatSelector, '--no-playlist', videoUrl] },
    { cmd: './yt-dlp', args: ['-g', '-f', formatSelector, '--no-playlist', videoUrl] },
    { cmd: 'python3', args: ['-m', 'yt_dlp', '-g', '-f', formatSelector, '--no-playlist', videoUrl] },
    { cmd: 'python', args: ['-m', 'yt_dlp', '-g', '-f', formatSelector, '--no-playlist', videoUrl] },
    { cmd: 'py', args: ['-m', 'yt_dlp', '-g', '-f', formatSelector, '--no-playlist', videoUrl] }
  ];

  for (const option of candidateCommands) {
    try {
      const { stdout } = await execFileAsync(option.cmd, option.args, { timeout: 14000 });
      const lines = stdout.trim().split('\n').map((l) => l.trim()).filter((l) => l.startsWith('https://'));
      if (lines.length > 0 && lines[0]) {
        const entry = {
          url: lines[0],
          contentType: lines[0].includes('mime=audio%2Fmp4') || lines[0].includes('mime=audio/mp4') ? 'audio/mp4' : 'audio/webm',
          contentLength: null,
          userAgent: WEB_USER_AGENT
        };
        setCachedAudioEntry(sanitizedId, entry);
        return entry;
      }
    } catch (err) {
      // Try next candidate executable
    }
  }

  // Tier 3: Innertube default client fallback (preferring mp4)
  try {
    const yt = await getInnertube();
    const info = await yt.getInfo(sanitizedId);
    const audioFormat =
      info.chooseFormat({ type: 'audio', quality: 'best', format: 'mp4' }) ||
      info.chooseFormat({ type: 'audio', quality: 'best' });
    if (audioFormat) {
      const decipheredUrl = audioFormat.decipher ? await audioFormat.decipher(yt.session.player).catch(() => null) : audioFormat.url;
      if (decipheredUrl && decipheredUrl.startsWith('https://')) {
        const entry = {
          url: decipheredUrl,
          contentType: normalizeAudioContentType(audioFormat.mime_type, 'audio/mp4'),
          contentLength: Number(audioFormat.content_length) || null,
          userAgent: WEB_USER_AGENT
        };
        setCachedAudioEntry(sanitizedId, entry);
        return entry;
      }
    }
  } catch (err) {
    logger.warn(`Innertube default fallback warning for ${sanitizedId}:`, err.message);
  }

  return null;
};

/**
 * Backward-compatible helper returning only the direct HTTPS audio URL string.
 */
export const getDirectAudioUrl = async (videoId) => {
  const entry = await getDirectAudioEntry(videoId);
  return entry ? entry.url : null;
};

/**
 * Streams or downloads real track audio directly to response.
 * Always prefers cached Range-capable direct URL proxy first (audio/mp4 AAC with Content-Length)
 * so Android MediaPlayer, iOS Safari, and progress-tracked offline downloads all work reliably.
 */
export const pipeAudioStream = async (videoId, res, asDownload = false, filename = 'track', rangeHeader = null) => {
  const sanitizedId = sanitizeVideoId(videoId);
  if (!sanitizedId) {
    return res.status(400).json({ error: 'Valid YouTube Video ID is required' });
  }

  if (activeStreams >= MAX_CONCURRENT_STREAMS) {
    return res.status(503).json({ error: 'Streaming server busy. Please retry shortly.' });
  }

  activeStreams += 1;
  let released = false;
  const releaseSlot = () => {
    if (!released) {
      released = true;
      activeStreams = Math.max(0, activeStreams - 1);
    }
  };
  res.on('close', releaseSlot);
  res.on('finish', releaseSlot);

  const baseName = String(filename || '').replace(/\.[a-z0-9]+$/i, '').replace(/[^a-zA-Z0-9_\-\s.]/g, '').trim() || sanitizedId;

  const tryDirectUrlProxy = async (forceRefresh = false) => {
    try {
      const entry = await getDirectAudioEntry(sanitizedId, forceRefresh);
      if (!entry || !entry.url) return { ok: false, retryable: false };

      const reqHeaders = {
        'User-Agent': entry.userAgent || IOS_USER_AGENT,
        'Accept': '*/*'
      };
      if (rangeHeader && typeof rangeHeader === 'string' && /^bytes=\d*-\d*$/.test(rangeHeader.trim()) && !asDownload) {
        reqHeaders.Range = rangeHeader.trim();
      }

      const response = await axios({
        method: 'get',
        url: entry.url,
        responseType: 'stream',
        headers: reqHeaders,
        validateStatus: (status) => status >= 200 && status < 300,
        timeout: 20000
      });

      const resolvedContentType = normalizeAudioContentType(response.headers['content-type'], entry.contentType || 'audio/mp4');
      const headers = {
        'Content-Type': resolvedContentType,
        'Cache-Control': 'private, max-age=3600',
        'Accept-Ranges': 'bytes'
      };
      if (response.headers['content-length']) {
        headers['Content-Length'] = response.headers['content-length'];
      }
      if (response.headers['content-range']) {
        headers['Content-Range'] = response.headers['content-range'];
      }
      if (asDownload) {
        const ext = extForContentType(resolvedContentType);
        headers['Content-Disposition'] = `attachment; filename="${baseName}.${ext}"`;
      }

      const statusCode = response.status === 206 ? 206 : 200;
      if (res.destroyed || res.writableEnded) {
        response.data.destroy?.();
        return { ok: true, retryable: false };
      }
      if (!res.headersSent) {
        res.writeHead(statusCode, headers);
      }

      response.data.pipe(res);
      res.once('close', () => {
        if (response.data && response.data.destroy) {
          response.data.destroy();
        }
        releaseSlot();
      });
      return { ok: true, retryable: false };
    } catch (err) {
      const status = err.response?.status;
      logger.warn(`Direct URL proxy warning for ${sanitizedId} (refresh=${forceRefresh}):`, status || err.message);
      // If cached googlevideo URL expired (403/410), invalidate and allow one fresh retry
      if (!forceRefresh && (status === 403 || status === 410)) {
        audioUrlCache.delete(sanitizedId);
        return { ok: false, retryable: true };
      }
      return { ok: false, retryable: false };
    }
  };

  // Tier 1: Direct cached Range-capable proxy (m4a/mp4 with Content-Length — preferred for both stream & download)
  let proxyResult = await tryDirectUrlProxy(false);
  if (!proxyResult.ok && proxyResult.retryable) {
    proxyResult = await tryDirectUrlProxy(true);
  }
  if (proxyResult.ok) return;

  // Tier 2: Direct native yt-dlp stdout fallback (stderr ignored to prevent pipe deadlock)
  const skipDirectStdout = Boolean(rangeHeader && !asDownload);
  const videoUrl = `https://www.youtube.com/watch?v=${sanitizedId}`;
  const formatSelector = 'bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio';
  const candidateExecutables = skipDirectStdout ? [] : [
    { cmd: 'yt-dlp', args: ['-f', formatSelector, '--no-playlist', '-o', '-', videoUrl] },
    { cmd: './yt-dlp', args: ['-f', formatSelector, '--no-playlist', '-o', '-', videoUrl] },
    { cmd: 'python3', args: ['-m', 'yt_dlp', '-f', formatSelector, '--no-playlist', '-o', '-', videoUrl] },
    { cmd: 'python', args: ['-m', 'yt_dlp', '-f', formatSelector, '--no-playlist', '-o', '-', videoUrl] },
    { cmd: 'py', args: ['-m', 'yt_dlp', '-f', formatSelector, '--no-playlist', '-o', '-', videoUrl] }
  ];

  const fallbackHeaders = {
    'Content-Type': 'audio/mp4',
    'Cache-Control': 'private, max-age=3600',
    'Accept-Ranges': 'bytes'
  };
  if (asDownload) {
    fallbackHeaders['Content-Disposition'] = `attachment; filename="${baseName}.m4a"`;
  }

  for (const execOption of candidateExecutables) {
    if (res.destroyed || res.writableEnded) break;
    try {
      const child = spawn(execOption.cmd, execOption.args, { stdio: ['ignore', 'pipe', 'ignore'] });
      let headerWritten = false;
      let startTimer = null;

      const onClientClose = () => {
        try { child.kill('SIGTERM'); } catch (e) {}
        releaseSlot();
      };
      res.once('close', onClientClose);

      const streamSuccess = await new Promise((resolve) => {
        const settle = (ok) => {
          if (startTimer) {
            clearTimeout(startTimer);
            startTimer = null;
          }
          resolve(ok);
        };

        child.stdout.once('data', (firstChunk) => {
          if (res.destroyed || res.writableEnded) {
            try { child.kill('SIGTERM'); } catch (e) {}
            settle(true);
            return;
          }
          headerWritten = true;
          res.writeHead(200, fallbackHeaders);
          res.write(firstChunk);
          child.stdout.pipe(res);
          settle(true);
        });

        child.on('error', () => {
          res.removeListener('close', onClientClose);
          if (!headerWritten) settle(false);
        });

        child.on('close', () => {
          if (!headerWritten) {
            res.removeListener('close', onClientClose);
            settle(false);
          }
        });

        // 10s timeout to start emitting chunks
        startTimer = setTimeout(() => {
          if (!headerWritten) {
            res.removeListener('close', onClientClose);
            try { child.kill('SIGTERM'); } catch (e) {}
            settle(false);
          }
        }, 10000);
      });

      if (streamSuccess) {
        return;
      }
    } catch (e) {
      // Try next executable
    }
  }

  releaseSlot();
  if (!res.headersSent) {
    return res.status(502).json({
      error: 'Audio stream temporarily unavailable for this track',
      videoId: sanitizedId
    });
  }
};
