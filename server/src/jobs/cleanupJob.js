import { prisma } from '../config/db.js';
import { logger } from '../utils/logger.js';

export const runCleanupJob = async () => {
  try {
    logger.info('Running background database maintenance job...');
    const now = new Date();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

    const [deletedHistory, deletedSessions, deletedVerifications, deletedResets] = await Promise.all([
      prisma.listeningHistory.deleteMany({
        where: { completed: false, playedAt: { lt: thirtyDaysAgo } }
      }).catch(() => ({ count: 0 })),
      prisma.session.deleteMany({
        where: { expiresAt: { lt: now } }
      }).catch(() => ({ count: 0 })),
      prisma.verificationToken.deleteMany({
        where: { expiresAt: { lt: now } }
      }).catch(() => ({ count: 0 })),
      prisma.passwordResetToken.deleteMany({
        where: { expiresAt: { lt: now } }
      }).catch(() => ({ count: 0 }))
    ]);

    logger.info(
      `Cleanup job complete. Purged ${deletedHistory.count} history, ${deletedSessions.count} sessions, ${deletedVerifications.count} verification tokens, ${deletedResets.count} reset tokens.`
    );
  } catch (err) {
    logger.error('Database cleanup job encountered an error:', err);
  }
};
