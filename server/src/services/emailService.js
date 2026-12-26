import axios from 'axios';
import { prisma } from '../config/db.js';
import { hashToken, generateRawToken } from './sessionService.js';
import { logger } from '../utils/logger.js';

export const createEmailVerificationToken = async (userId) => {
  const rawToken = generateRawToken();
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 Hours

  await prisma.verificationToken.create({
    data: { userId, tokenHash, expiresAt }
  });

  return rawToken;
};

export const verifyEmailToken = async (rawToken) => {
  if (!rawToken || typeof rawToken !== 'string') return false;
  const tokenHash = hashToken(rawToken.trim());

  try {
    const tokenRecord = await prisma.verificationToken.findUnique({
      where: { tokenHash }
    });

    if (!tokenRecord || new Date() > new Date(tokenRecord.expiresAt)) {
      if (tokenRecord) await prisma.verificationToken.delete({ where: { id: tokenRecord.id } }).catch(() => {});
      return false;
    }

    await prisma.$transaction([
      prisma.user.update({
        where: { id: tokenRecord.userId },
        data: { emailVerified: true }
      }),
      prisma.verificationToken.delete({ where: { id: tokenRecord.id } })
    ]);
    return true;
  } catch (err) {
    logger.error('Verify email token failed:', err);
    return false;
  }
};

export const createPasswordResetToken = async (userId) => {
  const rawToken = generateRawToken();
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + 1 * 60 * 60 * 1000); // 1 Hour

  await prisma.passwordResetToken.create({
    data: { userId, tokenHash, expiresAt }
  });

  return rawToken;
};

/**
 * Send transactional email via Resend API when RESEND_API_KEY is configured.
 * Never logs raw verification/reset tokens in plaintext when delivery is unconfigured.
 */
export const sendEmail = async (to, subject, textBody) => {
  const apiKey = (process.env.RESEND_API_KEY || '').trim();
  const from = (process.env.EMAIL_FROM || 'Musicfy <onboarding@resend.dev>').trim();

  if (apiKey && apiKey.startsWith('re_') && apiKey.length > 10 && to) {
    try {
      await axios.post(
        'https://api.resend.com/emails',
        {
          from,
          to: [to],
          subject,
          text: textBody
        },
        {
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json'
          },
          timeout: 10000
        }
      );
      logger.info(`[EMAIL] Delivered "${subject}"`);
      return true;
    } catch (err) {
      logger.error(`[EMAIL] Delivery failed for "${subject}":`, err?.response?.data?.message || err.message);
      return false;
    }
  }

  logger.warn(`[EMAIL] RESEND_API_KEY not configured; suppressed message "${subject}"`);
  return false;
};

// Backwards-compatible alias for existing callers
export const sendMockEmail = sendEmail;
