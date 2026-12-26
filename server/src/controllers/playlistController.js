import { logger } from '../utils/logger.js';
import { prisma } from '../config/db.js';

export const getPlaylists = async (req, res) => {
  try {
    const userId = req.user?.id;
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '50', 10) || 50));
    const offset = Math.max(0, parseInt(req.query.offset || '0', 10) || 0);

    const playlists = await prisma.playlist.findMany({
      where: userId
        ? {
            OR: [
              { ownerId: userId },
              { collaborators: { some: { userId } } },
              { isPublic: true }
            ]
          }
        : { isPublic: true },
      include: {
        owner: { select: { id: true, username: true, avatar: true } },
        tracks: {
          include: { track: true },
          orderBy: { position: 'asc' },
          take: 200
        }
      },
      orderBy: { updatedAt: 'desc' },
      take: limit,
      skip: offset
    });

    return res.json({ playlists: playlists || [], pagination: { limit, offset } });
  } catch (err) {
    logger.error('Get playlists error:', err);
    return res.status(500).json({ error: 'Failed to fetch playlists' });
  }
};

export const createPlaylist = async (req, res) => {
  try {
    const userId = req.user.id;
    const { title, description, isPublic, isCollab, coverUrl } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ error: 'Playlist title is required' });
    }

    const playlist = await prisma.playlist.create({
      data: {
        title: title.trim(),
        description: description || '',
        coverUrl: coverUrl || 'https://images.unsplash.com/photo-1614613535308-eb5fbd3d2c17?auto=format&fit=crop&w=600&q=80',
        isPublic: isPublic !== false,
        isCollab: isCollab === true,
        ownerId: userId
      },
      include: {
        owner: { select: { id: true, username: true, avatar: true } },
        tracks: { include: { track: true } }
      }
    });

    return res.status(201).json({ playlist });
  } catch (err) {
    logger.error('Create playlist error:', err);
    return res.status(500).json({ error: 'Failed to create playlist' });
  }
};

const ensureTrackExists = async (trackId, track) => {
  const existing = await prisma.track.findUnique({ where: { id: trackId } });
  if (existing) return existing;

  const safeThumb =
    typeof track?.thumbnail === 'string' && track.thumbnail.startsWith('https://')
      ? track.thumbnail.slice(0, 500)
      : `https://i.ytimg.com/vi/${encodeURIComponent(trackId)}/hqdefault.jpg`;

  const duration = Number.isFinite(Number(track?.durationSec))
    ? Math.max(0, Math.min(86400, Math.round(Number(track.durationSec))))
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

const canModifyPlaylist = (playlist, userId) => {
  if (!playlist || !userId) return false;
  if (playlist.ownerId === userId) return true;
  if (playlist.isCollab && Array.isArray(playlist.collaborators)) {
    return playlist.collaborators.some((c) => c.userId === userId);
  }
  return false;
};

export const getPlaylistById = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user?.id;

    const playlist = await prisma.playlist.findUnique({
      where: { id },
      include: {
        owner: { select: { id: true, username: true, avatar: true } },
        collaborators: { select: { userId: true } },
        tracks: {
          include: { track: true },
          orderBy: { position: 'asc' }
        }
      }
    });

    if (!playlist) {
      return res.status(404).json({ error: 'Playlist not found' });
    }

    const canView =
      playlist.isPublic ||
      (userId && (playlist.ownerId === userId || playlist.collaborators.some((c) => c.userId === userId)));

    if (!canView) {
      return res.status(403).json({ error: 'You do not have permission to view this private playlist' });
    }

    return res.json({ playlist });
  } catch (err) {
    logger.error('Get playlist by id error:', err);
    return res.status(500).json({ error: 'Failed to fetch playlist' });
  }
};

export const updatePlaylist = async (req, res) => {
  try {
    const { id } = req.params;
    const { title, description, coverUrl, isPublic } = req.body;

    const existing = await prisma.playlist.findUnique({ where: { id } });
    if (!existing) {
      return res.status(404).json({ error: 'Playlist not found' });
    }

    if (existing.ownerId !== req.user.id && req.user.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Unauthorized to update this playlist' });
    }

    const safeCover =
      typeof coverUrl === 'string' && coverUrl.startsWith('https://')
        ? coverUrl.slice(0, 500)
        : undefined;

    const updated = await prisma.playlist.update({
      where: { id },
      data: {
        title: typeof title === 'string' && title.trim() ? title.trim().slice(0, 100) : undefined,
        description: typeof description === 'string' ? description.slice(0, 500) : undefined,
        coverUrl: safeCover,
        isPublic: typeof isPublic === 'boolean' ? isPublic : undefined
      },
      include: {
        owner: { select: { id: true, username: true, avatar: true } },
        tracks: { include: { track: true }, orderBy: { position: 'asc' } }
      }
    });

    return res.json({ playlist: updated });
  } catch (err) {
    logger.error('Update playlist error:', err);
    return res.status(500).json({ error: 'Failed to update playlist' });
  }
};

export const deletePlaylist = async (req, res) => {
  try {
    const { id } = req.params;
    const existing = await prisma.playlist.findUnique({ where: { id } });

    if (!existing) {
      return res.status(404).json({ error: 'Playlist not found' });
    }

    if (existing.ownerId !== req.user.id && req.user.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Unauthorized to delete this playlist' });
    }

    await prisma.playlist.delete({ where: { id } });

    return res.json({ success: true, message: 'Playlist deleted' });
  } catch (err) {
    logger.error('Delete playlist error:', err);
    return res.status(500).json({ error: 'Failed to delete playlist' });
  }
};

export const addTrackToPlaylist = async (req, res) => {
  try {
    const { id } = req.params;
    const { track } = req.body || {};
    const trackId = typeof req.body?.trackId === 'string' && req.body.trackId.trim()
      ? req.body.trackId.trim()
      : (typeof track?.id === 'string' ? track.id.trim() : '');

    if (!trackId) {
      return res.status(400).json({ error: 'Track ID is required' });
    }

    const playlist = await prisma.playlist.findUnique({
      where: { id },
      include: { collaborators: { select: { userId: true } } }
    });

    if (!playlist) {
      return res.status(404).json({ error: 'Playlist not found' });
    }

    if (!canModifyPlaylist(playlist, req.user.id) && req.user.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Unauthorized to modify this playlist' });
    }

    // Create track if missing; never overwrite existing global Track metadata
    await ensureTrackExists(trackId, track);

    // Atomically compute next position and insert track
    await prisma.$transaction(async (tx) => {
      const lastItem = await tx.playlistTrack.findFirst({
        where: { playlistId: id },
        orderBy: { position: 'desc' },
        select: { position: true }
      });
      const nextPosition = lastItem ? lastItem.position + 1 : 0;
      await tx.playlistTrack.create({
        data: {
          playlistId: id,
          trackId,
          position: nextPosition,
          addedById: req.user.id
        }
      });
    });

    const updatedPlaylist = await prisma.playlist.findUnique({
      where: { id },
      include: {
        owner: { select: { id: true, username: true, avatar: true } },
        tracks: { include: { track: true }, orderBy: { position: 'asc' } }
      }
    });

    return res.json({ success: true, playlist: updatedPlaylist });
  } catch (err) {
    logger.error('Add track error:', err);
    return res.status(500).json({ error: 'Failed to add track to playlist' });
  }
};

export const removeTrackFromPlaylist = async (req, res) => {
  try {
    const { id, trackId } = req.params;

    const playlist = await prisma.playlist.findUnique({
      where: { id },
      include: { collaborators: { select: { userId: true } } }
    });

    if (!playlist) {
      return res.status(404).json({ error: 'Playlist not found' });
    }

    if (!canModifyPlaylist(playlist, req.user.id) && req.user.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Unauthorized to modify this playlist' });
    }

    await prisma.playlistTrack.deleteMany({
      where: { playlistId: id, trackId }
    });

    const updatedPlaylist = await prisma.playlist.findUnique({
      where: { id },
      include: {
        owner: { select: { id: true, username: true, avatar: true } },
        tracks: { include: { track: true }, orderBy: { position: 'asc' } }
      }
    });

    return res.json({ success: true, playlist: updatedPlaylist });
  } catch (err) {
    logger.error('Remove track error:', err);
    return res.status(500).json({ error: 'Failed to remove track from playlist' });
  }
};
