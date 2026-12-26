import { logger } from '../utils/logger.js';
import { searchYouTubeTracks, getTrendingTracks, getArtistProfile } from '../services/youtubeService.js';
import { getPersonalizedRecommendations } from '../services/recommendationService.js';
import { pipeAudioStream } from '../services/audioStreamService.js';
import { createSignedStreamParams } from '../utils/streamSigner.js';
import { prisma } from '../config/db.js';

export const searchMusic = async (req, res) => {
  try {
    const { q, category } = req.query;
    if (!q || !q.trim()) {
      const trending = await getTrendingTracks();
      return res.json({ tracks: trending, category: 'trending' });
    }

    const tracks = await searchYouTubeTracks(q.trim(), category || 'all');
    
    // Batch-insert returned tracks if missing (single DB round-trip; never overwrites existing records)
    const rows = tracks
      .slice(0, 20)
      .filter((tr) => tr && typeof tr.id === 'string' && tr.id.trim())
      .map((tr) => ({
        id: tr.id.trim().slice(0, 64),
        title: String(tr.title || 'Unknown Track').slice(0, 200),
        artistName: String(tr.artistName || 'Unknown Artist').slice(0, 120),
        channelId: tr.channelId ? String(tr.channelId).slice(0, 64) : null,
        thumbnail: typeof tr.thumbnail === 'string' && tr.thumbnail.startsWith('https://')
          ? tr.thumbnail.slice(0, 500)
          : `https://i.ytimg.com/vi/${encodeURIComponent(tr.id.trim())}/hqdefault.jpg`,
        durationSec: Number.isFinite(Number(tr.durationSec)) ? Math.max(0, Math.round(Number(tr.durationSec))) : 200,
        viewCount: tr.viewCount ? String(tr.viewCount).slice(0, 40) : null,
        publishedAt: tr.publishedAt ? String(tr.publishedAt).slice(0, 40) : null,
        category: String(tr.category || 'Music').slice(0, 60)
      }));

    if (rows.length > 0) {
      await prisma.track.createMany({ data: rows, skipDuplicates: true }).catch(() => {});
    }

    return res.json({ tracks, query: q });
  } catch (err) {
    logger.error('Search music error:', err);
    return res.status(500).json({ error: 'Search failed' });
  }
};

export const getTrending = async (req, res) => {
  try {
    const tracks = await getTrendingTracks();
    return res.json({ tracks });
  } catch (err) {
    logger.error('Get trending error:', err);
    return res.status(500).json({ error: 'Failed to fetch trending music' });
  }
};

export const getArtist = async (req, res) => {
  try {
    const { id } = req.params;
    const profile = await getArtistProfile(id);
    return res.json(profile);
  } catch (err) {
    logger.error('Get artist error:', err);
    return res.status(500).json({ error: 'Failed to fetch artist profile' });
  }
};

export const getRecommendations = async (req, res) => {
  try {
    const userId = req.user?.id;
    const recs = await getPersonalizedRecommendations(userId);
    return res.json(recs);
  } catch (err) {
    logger.error('Get recommendations error:', err);
    return res.status(500).json({ error: 'Failed to fetch recommendations' });
  }
};

export const getStreamUrl = async (req, res) => {
  try {
    const { id } = req.params;
    const cleanId = String(id || '').trim();
    if (!cleanId) {
      return res.status(400).json({ error: 'Track ID is required' });
    }

    const { exp, sig, expiresAt } = createSignedStreamParams(cleanId);
    const protocol = req.headers['x-forwarded-proto']?.split(',')[0]?.trim() || req.protocol || 'https';
    const host = req.get('host');
    const url = `${protocol}://${host}/api/music/stream/${encodeURIComponent(cleanId)}?exp=${exp}&sig=${encodeURIComponent(sig)}`;

    return res.json({ url, expiresAt });
  } catch (err) {
    logger.error('Get stream URL error:', err);
    if (err.message?.includes('Invalid track ID')) {
      return res.status(400).json({ error: 'Invalid YouTube Video ID' });
    }
    return res.status(500).json({ error: 'Unable to sign stream URL' });
  }
};

export const streamTrack = async (req, res) => {
  try {
    const { id } = req.params;
    if (!id || !id.trim()) {
      return res.status(400).json({ error: 'Track ID is required' });
    }
    // Prefer Range-capable direct proxy so mobile <audio> seeking works (especially iOS Safari)
    await pipeAudioStream(id.trim(), res, false, 'track.webm', req.headers.range || null, true);
  } catch (err) {
    logger.error('Stream track error:', err);
    if (!res.headersSent) {
      return res.status(500).json({ error: 'Stream failed' });
    }
  }
};

export const downloadTrack = async (req, res) => {
  try {
    const { id } = req.params;
    if (!id || !id.trim()) {
      return res.status(400).json({ error: 'Track ID is required' });
    }
    await pipeAudioStream(id.trim(), res, true);
  } catch (err) {
    logger.error('Download track error:', err);
    if (!res.headersSent) {
      return res.status(500).json({ error: 'Download failed' });
    }
  }
};

