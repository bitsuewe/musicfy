import { logger } from '../utils/logger.js';
import { prisma } from '../config/db.js';

const ensureTrackExists = async (trackId, track, durationOverride = null) => {
  const existing = await prisma.track.findUnique({ where: { id: trackId } });
  if (existing) return existing;

  const safeThumb =
    typeof track?.thumbnail === 'string' && track.thumbnail.startsWith('https://')
      ? track.thumbnail.slice(0, 500)
      : `https://i.ytimg.com/vi/${encodeURIComponent(trackId)}/hqdefault.jpg`;

  const rawDur = durationOverride ?? track?.durationSec;
  const duration = Number.isFinite(Number(rawDur))
    ? Math.max(0, Math.min(86400, Math.round(Number(rawDur))))
    : 200;

  return prisma.track.create({
    data: {
      id: trackId,
      title: typeof track?.title === 'string' && track.title.trim() ? track.title.trim().slice(0, 200) : 'Unknown Track',
      artistName: typeof track?.artistName === 'string' && track.artistName.trim() ? track.artistName.trim().slice(0, 120) : 'Unknown Artist',
      thumbnail: safeThumb,
      durationSec: duration,
      category: typeof track?.category === 'string' && track.category.trim() ? track.category.trim().slice(0, 60) : 'Music'
    }
  });
};

export const toggleLikeTrack = async (req, res) => {
  try {
    const userId = req.user.id;
    const { trackId } = req.params;
    const { track } = req.body || {};

    if (!trackId || trackId.length > 64) return res.status(400).json({ error: 'Valid Track ID is required' });

    // Create track if missing; never overwrite existing global Track metadata
    await ensureTrackExists(trackId, track);

    const existingLike = await prisma.like.findUnique({
      where: { userId_trackId: { userId, trackId } }
    });

    if (existingLike) {
      await prisma.like.delete({ where: { id: existingLike.id } });
      return res.json({ liked: false, message: 'Unliked track' });
    } else {
      await prisma.like.create({ data: { userId, trackId } });
      return res.json({ liked: true, message: 'Liked track' });
    }
  } catch (err) {
    logger.error('Toggle like error:', err);
    return res.status(500).json({ error: 'Failed to toggle track like' });
  }
};

export const getUserLikes = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.json({ likes: [] });

    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || '100', 10) || 100));
    const offset = Math.max(0, parseInt(req.query.offset || '0', 10) || 0);

    const dbLikes = await prisma.like.findMany({
      where: { userId },
      include: { track: true },
      orderBy: { createdAt: 'desc' },
      take: limit,
      skip: offset
    });

    return res.json({ likes: dbLikes || [], pagination: { limit, offset } });
  } catch (err) {
    logger.error('Get user likes error:', err);
    return res.status(500).json({ error: 'Failed to fetch user likes' });
  }
};

export const logHistory = async (req, res) => {
  try {
    const userId = req.user.id;
    const { trackId, track, durationSec, completed, skipped } = req.body || {};

    if (!trackId || typeof trackId !== 'string' || trackId.length > 64) {
      return res.status(400).json({ error: 'Valid Track ID required' });
    }

    const safeDuration = Number.isFinite(Number(durationSec))
      ? Math.max(0, Math.min(86400, Math.round(Number(durationSec))))
      : 0;

    // Create track if missing; never overwrite existing global Track metadata
    await ensureTrackExists(trackId, track, safeDuration || null);

    await prisma.listeningHistory.create({
      data: {
        userId,
        trackId,
        durationSec: safeDuration,
        completed: completed === true,
        skipped: skipped === true
      }
    });

    return res.json({ success: true });
  } catch (err) {
    logger.error('Log history error:', err);
    return res.status(500).json({ error: 'Failed to log history' });
  }
};

export const getUserHistory = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.json({ history: [] });

    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '30', 10) || 30));

    const history = await prisma.listeningHistory.findMany({
      where: { userId },
      include: { track: true },
      orderBy: { playedAt: 'desc' },
      take: limit
    });

    return res.json({ history: history || [] });
  } catch (err) {
    logger.error('Get user history error:', err);
    return res.status(500).json({ error: 'Failed to fetch user history' });
  }
};

export const getUserProfile = async (req, res) => {
  try {
    const { id } = req.params;
    if (!id) return res.status(400).json({ error: 'User ID is required' });

    const dbUser = await prisma.user.findFirst({
      where: {
        OR: [{ id }, { username: id }]
      },
      select: {
        id: true,
        username: true,
        avatar: true,
        bio: true,
        createdAt: true,
        playlists: {
          where: { isPublic: true },
          include: { tracks: { include: { track: true } } }
        },
        likes: {
          take: 50,
          include: { track: true },
          orderBy: { createdAt: 'desc' }
        },
        history: {
          take: 30,
          include: { track: true },
          orderBy: { playedAt: 'desc' }
        },
        _count: {
          select: { followers: true, following: true, playlists: true, likes: true, history: true }
        }
      }
    });

    if (!dbUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    const isSelfOrAdmin = req.user && (req.user.id === dbUser.id || req.user.role === 'ADMIN');
    let isFollowing = false;
    if (req.user && req.user.id !== dbUser.id) {
      const followRecord = await prisma.follow.findUnique({
        where: { followerId_followingId: { followerId: req.user.id, followingId: dbUser.id } },
        select: { followerId: true }
      });
      isFollowing = Boolean(followRecord);
    }

    return res.json({
      user: {
        id: dbUser.id,
        username: dbUser.username,
        avatarUrl: dbUser.avatar || `https://api.dicebear.com/7.x/bottts/svg?seed=${encodeURIComponent(dbUser.username)}`,
        bio: dbUser.bio || 'Exploring atmospheric music on Musicfy.',
        createdAt: dbUser.createdAt,
        isFollowing,
        playlists: dbUser.playlists || [],
        likes: isSelfOrAdmin ? (dbUser.likes || []) : [],
        history: isSelfOrAdmin ? (dbUser.history || []) : [],
        _count: {
          playlists: dbUser._count?.playlists || 0,
          likes: dbUser._count?.likes || 0,
          history: dbUser._count?.history || 0,
          followers: dbUser._count?.followers || 0,
          following: dbUser._count?.following || 0
        }
      }
    });
  } catch (err) {
    logger.error('Get profile error:', err);
    return res.status(500).json({ error: 'Failed to fetch user profile' });
  }
};

export const toggleFollowUser = async (req, res) => {
  try {
    const followerId = req.user.id;
    const { userId: followingId } = req.params;

    if (followerId === followingId) {
      return res.status(400).json({ error: 'Cannot follow yourself' });
    }

    const existingFollow = await prisma.follow.findUnique({
      where: {
        followerId_followingId: { followerId, followingId }
      }
    });

    if (existingFollow) {
      await prisma.follow.delete({
        where: {
          followerId_followingId: { followerId, followingId }
        }
      });
      return res.json({ following: false, message: 'Unfollowed user' });
    } else {
      await prisma.follow.create({ data: { followerId, followingId } });
      return res.json({ following: true, message: 'Followed user' });
    }
  } catch (err) {
    logger.error('Follow toggle error:', err);
    return res.status(500).json({ error: 'Failed to toggle follow status' });
  }
};

export const getActivityFeed = async (req, res) => {
  try {
    const userId = req.user.id;
    const follows = await prisma.follow.findMany({
      where: { followerId: userId },
      select: { followingId: true }
    });
    // Scope feed to the viewer and users they follow (protects stranger privacy)
    const allowedUserIds = Array.from(new Set([userId, ...follows.map((f) => f.followingId)]));

    const history = await prisma.listeningHistory.findMany({
      where: { userId: { in: allowedUserIds } },
      include: {
        track: true,
        user: { select: { id: true, username: true, avatar: true } }
      },
      orderBy: { playedAt: 'desc' },
      take: 20
    });

    const feed = (history || []).map((item) => ({
      ...item,
      action: 'listened to',
      user: item.user
        ? {
            id: item.user.id,
            username: item.user.username,
            avatar: item.user.avatar,
            avatarUrl: item.user.avatar || `https://api.dicebear.com/7.x/bottts/svg?seed=${encodeURIComponent(item.user.username)}`
          }
        : null
    }));

    return res.json({ feed });
  } catch (err) {
    logger.error('Get activity feed error:', err);
    return res.status(500).json({ error: 'Failed to fetch activity feed' });
  }
};

export const getNotifications = async (req, res) => {
  try {
    const userId = req.user.id;
    const notifications = await prisma.notification.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: 20
    });

    return res.json({ notifications: notifications || [] });
  } catch (err) {
    logger.error('Get notifications error:', err);
    return res.status(500).json({ error: 'Failed to fetch notifications' });
  }
};

export const markNotificationRead = async (req, res) => {
  try {
    const userId = req.user.id;
    const { id } = req.params;
    const updated = await prisma.notification.updateMany({
      where: { id, userId },
      data: { isRead: true }
    });
    if (updated.count === 0) {
      return res.status(404).json({ error: 'Notification not found' });
    }
    return res.json({ success: true });
  } catch (err) {
    logger.error('Mark notification read error:', err);
    return res.status(500).json({ error: 'Failed to update notification' });
  }
};

export const markAllNotificationsRead = async (req, res) => {
  try {
    const userId = req.user.id;
    await prisma.notification.updateMany({
      where: { userId, isRead: false },
      data: { isRead: true }
    });
    return res.json({ success: true });
  } catch (err) {
    logger.error('Mark all notifications read error:', err);
    return res.status(500).json({ error: 'Failed to mark notifications read' });
  }
};
