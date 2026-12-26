import { logger } from '../utils/logger.js';
import { prisma } from '../config/db.js';

export const getAdminStats = async (req, res) => {
  try {
    const totalUsers = await prisma.user.count();
    const totalPlaylists = await prisma.playlist.count();
    const totalLikes = await prisma.like.count();
    const totalPlays = await prisma.listeningHistory.count();
    const totalTracks = await prisma.track.count();

    const topTracks = await prisma.listeningHistory.groupBy({
      by: ['trackId'],
      _count: { trackId: true },
      orderBy: { _count: { trackId: 'desc' } },
      take: 5
    });

    const populatedTopTracks = await Promise.all(topTracks.map(async item => {
      const track = await prisma.track.findUnique({ where: { id: item.trackId } });
      return {
        track,
        plays: item._count.trackId
      };
    }));

    return res.json({
      stats: {
        totalUsers,
        totalPlaylists,
        totalLikes,
        totalPlays,
        totalTracks,
        apiQuotaStatus: process.env.YOUTUBE_API_KEY?.trim() ? 'YouTube Data API Configured' : 'Fallback Mode (No API Key)',
        cacheHitRate: 'N/A'
      },
      topTracks: populatedTopTracks
    });
  } catch (err) {
    logger.error('Admin stats error:', err);
    return res.status(500).json({ error: 'Failed to fetch admin stats' });
  }
};

export const getAdminUsers = async (req, res) => {
  try {
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '50', 10) || 50));
    const offset = Math.max(0, parseInt(req.query.offset || '0', 10) || 0);

    const dbUsers = await prisma.user.findMany({
      select: {
        id: true,
        username: true,
        email: true,
        avatar: true,
        role: true,
        createdAt: true,
        _count: { select: { playlists: true, likes: true, history: true } }
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
      skip: offset
    });

    const users = dbUsers.map((u) => ({
      ...u,
      avatarUrl: u.avatar || `https://api.dicebear.com/7.x/bottts/svg?seed=${encodeURIComponent(u.username)}`
    }));

    return res.json({ users, pagination: { limit, offset } });
  } catch (err) {
    logger.error('Admin users error:', err);
    return res.status(500).json({ error: 'Failed to fetch admin users' });
  }
};
