import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import axios from 'axios';
import { Innertube, UniversalCache } from 'youtubei.js';
import { logger } from '../utils/logger.js';

const execFileAsync = promisify(execFile);

// Bounded LRU-like cache for audio URLs (2 hours TTL, max 500 entries)
const audioUrlCache = new Map();
const CACHE_LIFETIME_MS = 2 * 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 500;

const setCachedAudioUrl = (key, url) => {
  const now = Date.now();
  if (audioUrlCache.size >= MAX_CACHE_ENTRIES) {
    for (const [k, v] of audioUrlCache) {
      if (now - v.timestamp >= CACHE_LIFETIME_MS || audioUrlCache.size >= MAX_CACHE_ENTRIES) {
        audioUrlCache.delete(k);
      }
      if (audioUrlCache.size < MAX_CACHE_ENTRIES) break;
    }
  }
  audioUrlCache.set(key, { url, timestamp: now });
};

// Concurrency limit to prevent yt-dlp subprocess DoS
const MAX_CONCURRENT_STREAMS = parseInt(process.env.MAX_CONCURRENT_STREAMS || '8', 10);
let activeStreams = 0;

const VALID_VIDEO_ID_RE = /^[a-zA-Z0-9_-]{6,20}$/;
const sanitizeVideoId = (videoId) => {
  const id = String(videoId || '').trim();
  return VALID_VIDEO_ID_RE.test(id) ? id : null;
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
 * Extracts direct playable audio stream URL for a YouTube video ID
 * Uses high-fidelity yt-dlp engine with Innertube fallback
 */
export const getDirectAudioUrl = async (videoId) => {
  const sanitizedId = sanitizeVideoId(videoId);
  if (!sanitizedId) return null;

  // Check cache
  const cached = audioUrlCache.get(sanitizedId);
  if (cached && Date.now() - cached.timestamp < CACHE_LIFETIME_MS) {
    return cached.url;
  }

  const videoUrl = `https://www.youtube.com/watch?v=${sanitizedId}`;

  // Tier 1: yt-dlp direct audio stream extraction via execFile (no shell)
  const candidateCommands = [
    { cmd: 'yt-dlp', args: ['-g', '-f', 'bestaudio', '--no-playlist', videoUrl] },
    { cmd: './yt-dlp', args: ['-g', '-f', 'bestaudio', '--no-playlist', videoUrl] },
    { cmd: 'python3', args: ['-m', 'yt_dlp', '-g', '-f', 'bestaudio', '--no-playlist', videoUrl] },
    { cmd: 'python', args: ['-m', 'yt_dlp', '-g', '-f', 'bestaudio', '--no-playlist', videoUrl] },
    { cmd: 'py', args: ['-m', 'yt_dlp', '-g', '-f', 'bestaudio', '--no-playlist', videoUrl] }
  ];

  for (const option of candidateCommands) {
    try {
      const { stdout } = await execFileAsync(option.cmd, option.args, { timeout: 14000 });
      const lines = stdout.trim().split('\n').map((l) => l.trim()).filter((l) => l.startsWith('https://'));
      if (lines.length > 0 && lines[0]) {
        const directUrl = lines[0];
        setCachedAudioUrl(sanitizedId, directUrl);
        return directUrl;
      }
    } catch (err) {
      // Try next candidate executable
    }
  }

  // Tier 2: Innertube fallback
  try {
    const yt = await getInnertube();
    const info = await yt.getInfo(sanitizedId);
    const audioFormat = info.chooseFormat({ type: 'audio', quality: 'best' });
    if (audioFormat) {
      const decipheredUrl = audioFormat.decipher ? await audioFormat.decipher(yt.session.player).catch(() => null) : audioFormat.url;
      if (decipheredUrl && decipheredUrl.startsWith('https://')) {
        setCachedAudioUrl(sanitizedId, decipheredUrl);
        return decipheredUrl;
      }
    }
  } catch (err) {
    logger.warn(`Innertube fallback extraction warning for ${sanitizedId}:`, err.message);
  }

  return null;
};

/**
 * Stream real track audio directly to response using yt-dlp native stdout stream
 * @param {string} videoId 
 * @param {import('express').Response} res 
 * @param {boolean} asDownload 
 * @param {string} filename 
 */
export const pipeAudioStream = async (videoId, res, asDownload = false, filename = 'track.webm', rangeHeader = null, preferRangeProxy = false) => {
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

  const cleanFilename = `${String(filename || '').replace(/\.[a-z0-9]+$/i, '').replace(/[^a-zA-Z0-9_\-\s.]/g, '').trim() || sanitizedId}.webm`;

  const headers = {
    'Content-Type': 'audio/webm',
    'Cache-Control': 'private, max-age=3600',
    'Accept-Ranges': 'bytes'
  };

  if (asDownload) {
    headers['Content-Disposition'] = `attachment; filename="${cleanFilename}"`;
  }

  const videoUrl = `https://www.youtube.com/watch?v=${sanitizedId}`;

  const tryDirectUrlProxy = async () => {
    try {
      const directUrl = await getDirectAudioUrl(sanitizedId);
      if (!directUrl) return false;

      const reqHeaders = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': '*/*'
      };
      if (rangeHeader && typeof rangeHeader === 'string' && /^bytes=\d*-\d*$/.test(rangeHeader.trim())) {
        reqHeaders.Range = rangeHeader.trim();
      }

      const response = await axios({
        method: 'get',
        url: directUrl,
        responseType: 'stream',
        headers: reqHeaders,
        validateStatus: (status) => status >= 200 && status < 300,
        timeout: 20000
      });

      const contentType = response.headers['content-type'];
      if (contentType && contentType.startsWith('audio/')) {
        headers['Content-Type'] = contentType;
      }
      if (response.headers['content-length']) {
        headers['Content-Length'] = response.headers['content-length'];
      }
      if (response.headers['content-range']) {
        headers['Content-Range'] = response.headers['content-range'];
      }

      const statusCode = response.status === 206 ? 206 : 200;
      if (res.destroyed || res.writableEnded) {
        response.data.destroy?.();
        return true;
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
      return true;
    } catch (err) {
      logger.warn(`Direct URL proxy warning for ${sanitizedId}:`, err.message);
      return false;
    }
  };

  // Prefer cached Range-capable proxy for <audio> playback (required for iOS Safari & smooth seeking)
  if ((preferRangeProxy || rangeHeader) && !asDownload) {
    const proxied = await tryDirectUrlProxy();
    if (proxied) return;
  }

  // Tier 1: Direct native yt-dlp stdout streaming (stderr ignored to prevent pipe deadlock)
  const skipDirectStdout = Boolean(rangeHeader && !asDownload);
  const candidateExecutables = skipDirectStdout ? [] : [
    { cmd: 'yt-dlp', args: ['-f', 'bestaudio', '--no-playlist', '-o', '-', videoUrl] },
    { cmd: './yt-dlp', args: ['-f', 'bestaudio', '--no-playlist', '-o', '-', videoUrl] },
    { cmd: 'python3', args: ['-m', 'yt_dlp', '-f', 'bestaudio', '--no-playlist', '-o', '-', videoUrl] },
    { cmd: 'python', args: ['-m', 'yt_dlp', '-f', 'bestaudio', '--no-playlist', '-o', '-', videoUrl] },
    { cmd: 'py', args: ['-m', 'yt_dlp', '-f', 'bestaudio', '--no-playlist', '-o', '-', videoUrl] }
  ];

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
          res.writeHead(200, headers);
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

  // Tier 2 fallback (if not already tried above)
  if (!((preferRangeProxy || rangeHeader) && !asDownload)) {
    const proxied = await tryDirectUrlProxy();
    if (proxied) return;
  }

  releaseSlot();
  if (!res.headersSent) {
    return res.status(502).json({
      error: 'Audio stream temporarily unavailable for this track',
      videoId: sanitizedId
    });
  }
};
