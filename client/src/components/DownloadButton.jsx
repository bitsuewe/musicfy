import React, { useState, useEffect, useRef } from 'react';
import { Download, CheckCircle2, Loader2, Trash2 } from 'lucide-react';
import { usePlayer } from '../context/PlayerContext';
import { useAuth } from '../context/AuthContext';
import {
  isTrackDownloaded,
  downloadTrackOffline,
  removeTrackDownload,
  subscribeToStorageUpdates
} from '../services/webOfflineStorage';

export default function DownloadButton({
  track,
  size = 18,
  className = '',
  iconClassName = '',
  onComplete = null
}) {
  const [isDownloaded, setIsDownloaded] = useState(false);
  const [isDownloading, setIsDownloading] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const confirmTimerRef = useRef(null);
  const { user } = useAuth();
  const player = usePlayer();
  const showToast = player?.showToast || console.log;

  const trackId = track?.id || track?._id || track?.trackId || track?.videoId;

  useEffect(() => {
    let mounted = true;
    const checkStatus = async () => {
      if (!trackId) return;
      const dl = await isTrackDownloaded(trackId);
      if (mounted) setIsDownloaded(dl);
    };

    checkStatus();
    const unsub = subscribeToStorageUpdates(checkStatus);
    return () => {
      mounted = false;
      unsub();
      if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
    };
  }, [trackId]);

  const handleToggle = async (e) => {
    e.stopPropagation();
    if (!trackId) return;

    if (!user) {
      showToast('Please sign in to download songs for offline listening.');
      return;
    }

    const trackTitle = (track?.title || track?.name || 'this track').trim() || 'this track';

    if (isDownloaded) {
      if (!confirmRemove) {
        setConfirmRemove(true);
        showToast('Tap again to remove from offline downloads');
        if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
        confirmTimerRef.current = setTimeout(() => setConfirmRemove(false), 3000);
        return;
      }
      if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
      setConfirmRemove(false);
      await removeTrackDownload(trackId);
      setIsDownloaded(false);
      showToast(`Removed "${trackTitle}" from offline downloads`);
      return;
    }

    if (isDownloading) return;

    let failureReason = null;
    try {
      setIsDownloading(true);
      const success = await downloadTrackOffline(track, true, null, (reason) => {
        failureReason = reason;
      });
      if (success) {
        setIsDownloaded(true);
        showToast(`Downloaded "${trackTitle}"! Ready offline.`);
        if (onComplete) onComplete();
      } else {
        showToast(failureReason || `Could not complete download for "${trackTitle}"`);
      }
    } catch (err) {
      console.warn('Download error:', err);
      showToast(`Download failed for "${trackTitle}"`);
    } finally {
      setIsDownloading(false);
    }
  };

  if (isDownloading) {
    return (
      <button
        type="button"
        disabled
        className={`p-1.5 rounded-full hover:bg-white/10 transition-colors flex items-center justify-center ${className}`}
        title="Downloading for offline listening..."
      >
        <Loader2 className={`animate-spin text-[#10B981] ${iconClassName}`} style={{ width: size, height: size }} />
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={handleToggle}
      className={`p-1.5 rounded-full hover:bg-white/10 transition-all active:scale-90 flex items-center justify-center ${className}`}
      title={
        confirmRemove
          ? 'Tap again to remove offline download'
          : isDownloaded
            ? 'Downloaded (Tap to remove)'
            : 'Download for offline playback'
      }
    >
      {confirmRemove ? (
        <Trash2
          className={`text-red-400 transition-transform ${iconClassName}`}
          style={{ width: size, height: size }}
        />
      ) : isDownloaded ? (
        <CheckCircle2
          className={`text-[#10B981] fill-[#10B981]/20 transition-transform ${iconClassName}`}
          style={{ width: size, height: size }}
        />
      ) : (
        <Download
          className={`text-[#8E8E93] hover:text-white transition-colors ${iconClassName}`}
          style={{ width: size, height: size }}
        />
      )}
    </button>
  );
}
