import crypto from 'crypto';

const DEFAULT_TTL_SEC = 15 * 60; // 15 minutes
const VALID_TRACK_ID_RE = /^[a-zA-Z0-9_-]{6,20}$/;

const getSigningSecret = () => {
  const secret = (process.env.STREAM_SIGNING_SECRET || process.env.JWT_SECRET || '').trim();
  if (!secret || secret.length < 32) {
    throw new Error('STREAM_SIGNING_SECRET (or JWT_SECRET) must be set and at least 32 characters long.');
  }
  return secret;
};

const computeSignature = (trackId, expSec) => {
  const payload = `stream:${trackId}:${expSec}`;
  return crypto
    .createHmac('sha256', getSigningSecret())
    .update(payload)
    .digest('base64url');
};

/**
 * Creates a short-lived HMAC-SHA256 signed query string scoped to a single trackId.
 * Safe to pass to native HTML5 <audio> tags without exposing long-lived session tokens.
 */
export const createSignedStreamParams = (trackId, ttlSec = DEFAULT_TTL_SEC) => {
  const cleanId = String(trackId || '').trim();
  if (!VALID_TRACK_ID_RE.test(cleanId)) {
    throw new Error('Invalid track ID for stream signing.');
  }
  const safeTtl = Math.max(60, Math.min(3600, Math.round(Number(ttlSec) || DEFAULT_TTL_SEC)));
  const exp = Math.floor(Date.now() / 1000) + safeTtl;
  const sig = computeSignature(cleanId, exp);
  return { trackId: cleanId, exp, sig, expiresAt: new Date(exp * 1000).toISOString() };
};

/**
 * Verifies a signed stream request using constant-time comparison.
 */
export const verifySignedStreamParams = (trackId, expParam, sigParam) => {
  try {
    const cleanId = String(trackId || '').trim();
    if (!VALID_TRACK_ID_RE.test(cleanId)) return false;

    const exp = Number(expParam);
    if (!Number.isInteger(exp) || exp <= Math.floor(Date.now() / 1000)) {
      return false;
    }

    if (typeof sigParam !== 'string' || !sigParam.trim()) return false;

    const expected = computeSignature(cleanId, exp);
    const actualBuf = Buffer.from(sigParam.trim(), 'utf8');
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (actualBuf.length !== expectedBuf.length) return false;

    return crypto.timingSafeEqual(actualBuf, expectedBuf);
  } catch {
    return false;
  }
};
