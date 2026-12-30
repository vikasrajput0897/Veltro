import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import pinoHttp from 'pino-http';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { attachRequestId, errorHandler } from './http/errors.js';
import {
  createApiRateLimiter,
  createAuthRateLimiter,
  createChallengeRateLimiter,
  createFinancialWriteLimiter,
  createRecoveryRateLimiter,
  createStaffAuthRateLimiter,
  createWebhookRateLimiter,
} from './http/rate-limit.js';
import { prisma } from './db/prisma.js';
import { authRouter } from './routes/auth.js';
import { accountRouter } from './routes/account.js';
import { marketRouter } from './routes/market.js';
import { ordersRouter } from './routes/orders.js';
import { walletRouter } from './routes/wallet.js';
import { opsRouter } from './routes/ops.js';

export function createApp() {
  const app = express();

  app.set('trust proxy', 1);
  app.use(attachRequestId);
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => (req as express.Request & { requestId?: string }).requestId ?? '',
    })
  );
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    })
  );

  const allowedOrigins = env.CORS_ORIGIN.split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  app.use(
    cors({
      origin(origin, cb) {
        if (!origin || allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
          return cb(null, true);
        }
        return cb(new Error('Origin not allowed by CORS'));
      },
      credentials: true,
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'Idempotency-Key',
        'X-Device-Id',
        'X-Request-Id',
      ],
      exposedHeaders: ['X-Request-Id', 'X-Idempotency-Replayed', 'Retry-After'],
    })
  );

  app.use(cookieParser());
  app.use(
    express.json({
      limit: '2mb',
      verify(req, _res, buf) {
        (req as express.Request & { rawBody?: string }).rawBody = buf.toString('utf8');
      },
    })
  );

  app.get('/v1/health', async (_req, res) => {
    let dbUp = false;
    let outboxBacklog = 0;
    try {
      await prisma.$queryRaw`SELECT 1`;
      dbUp = true;
      outboxBacklog = await prisma.outboxEvent.count({
        where: { status: { in: ['PENDING', 'FAILED'] } },
      });
    } catch {
      dbUp = false;
    }
    res.status(dbUp ? 200 : 503).json({
      service: 'veltro-api',
      status: dbUp ? 'ok' : 'degraded',
      postgres: dbUp ? 'up' : 'down',
      outbox_backlog: outboxBacklog,
      checked_at: new Date().toISOString(),
    });
  });

  // Express-rate-limit tiered protection across API, auth, financial writes, and webhooks
  const apiLimiter = createApiRateLimiter();
  const authLimiter = createAuthRateLimiter();
  const recoveryLimiter = createRecoveryRateLimiter();
  const staffAuthLimiter = createStaffAuthRateLimiter();
  const financialLimiter = createFinancialWriteLimiter();
  const challengeLimiter = createChallengeRateLimiter();
  const webhookLimiter = createWebhookRateLimiter();

  app.use('/v1', apiLimiter);
  app.use('/v1/auth/login', authLimiter);
  app.use('/v1/auth/register', authLimiter);
  app.use('/v1/auth/otp', authLimiter);
  app.use('/v1/auth/recovery', recoveryLimiter);
  app.use('/v1/auth/challenges', challengeLimiter);
  app.use('/v1/ops/auth/login', staffAuthLimiter);
  app.use('/v1/quotes', financialLimiter);
  app.use('/v1/orders', financialLimiter);
  app.use('/v1/withdrawals', financialLimiter);
  app.use(['/v1/callbacks', '/v1/webhooks'], webhookLimiter);

  app.use('/v1/auth', authRouter);
  app.use('/v1', accountRouter);
  app.use('/v1', marketRouter);
  app.use('/v1', ordersRouter);
  app.use('/v1', walletRouter);
  app.use('/v1/ops', opsRouter);
  // PRD Page 18 contract aliases for staff dispute proposals & approvals only
  app.use('/v1/cases', (req, res, next) => {
    if (!/^\/[^/]+\/(proposals|approvals)\/?$/.test(req.path)) {
      return next();
    }
    req.url = `/cases${req.url}`;
    opsRouter(req, res, next);
  });

  app.use((req, res) => {
    res.status(404).json({
      error: `Route ${req.method} ${req.path} not found`,
      code: 'NOT_FOUND',
      request_id: (req as express.Request & { requestId?: string }).requestId ?? '',
    });
  });

  app.use(errorHandler);
  return app;
}
