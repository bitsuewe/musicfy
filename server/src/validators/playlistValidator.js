export const validatePlaylistInput = (req, res, next) => {
  const { title } = req.body;

  if (!title || typeof title !== 'string' || !title.trim()) {
    return res.status(400).json({ error: 'Playlist title is required' });
  }

  if (title.length > 100) {
    return res.status(400).json({ error: 'Playlist title cannot exceed 100 characters' });
  }

  next();
};

export const validateAddTrackInput = (req, res, next) => {
  const { trackId, track } = req.body || {};
  const resolvedId = typeof trackId === 'string' && trackId.trim()
    ? trackId.trim()
    : (track && typeof track === 'object' && typeof track.id === 'string' ? track.id.trim() : '');

  if (!resolvedId || resolvedId.length > 64) {
    return res.status(400).json({ error: 'A valid trackId (or track.id) is required' });
  }

  req.body.trackId = resolvedId;
  next();
};
