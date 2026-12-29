import type { Request, Response } from 'express';
import { rateLimit, ipKeyGenerator, type RateLimitRequestHandler } from 'express-rate-limit';
import { env } from '../config/env.js';
import { ApiError, reqId } from './errors.js';

export interface RateLimitDimension {
  key: string;
  limit: number;
  windowSeconds: number;
}

const memoryBuckets = new Map<string, { count: number; resetAt: number }>();

function effectiveLimit(limit: number): number {
  return env.NODE_ENV === 'production' ? limit : Math.max(limit * 50, 1000);
}

function pruneExpiredBuckets(now: number) {
  if (memoryBuckets.size < 2000) return;
  for (const [k, v] of memoryBuckets.entries()) {
    if (v.resetAt <= now) memoryBuckets.delete(k);
  }
}

function checkBucket(dim: RateLimitDimension, increment: boolean) {
  const now = Date.now();
  pruneExpiredBuckets(now);

  const maxAllowed = effectiveLimit(dim.limit);
  const existing = memoryBuckets.get(dim.key);
  if (!existing || existing.resetAt <= now) {
    if (increment) {
      memoryBuckets.set(dim.key, { count: 1, resetAt: now + dim.windowSeconds * 1000 });
    }
    return { allowed: true, retryAfter: dim.windowSeconds };
  }

  if (increment) {
    existing.count += 1;
  }
  const currentCount = existing.count + (increment ? 0 : 1);
  return {
    allowed: currentCount <= maxAllowed,
    retryAfter: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
  };
}

export async function enforceRateLimit(dimensions: RateLimitDimension[]): Promise<void> {
  for (const dim of dimensions) {
    const res = checkBucket(dim, true);
    if (!res.allowed) {
      throw new ApiError(429, 'RATE_LIMITED', 'Too many requests; retry shortly', {
        retry_after_seconds: res.retryAfter,
      });
    }
  }
}

export async function ensureNotRateLimited(dimensions: RateLimitDimension[]): Promise<void> {
  for (const dim of dimensions) {
    const res = checkBucket(dim, false);
    if (!res.allowed) {
      throw new ApiError(429, 'RATE_LIMITED', 'Too many requests; retry shortly', {
        retry_after_seconds: res.retryAfter,
      });
    }
  }
}

export function incrementRateLimit(dimensions: RateLimitDimension[]): void {
  for (const dim of dimensions) {
    checkBucket(dim, true);
  }
}

export function clearRateLimitKeys(keys: string[]): void {
  for (const key of keys) {
    memoryBuckets.delete(key);
  }
}

export function extractClientIp(req: Request): string {
  const fwd = req.header('x-forwarded-for');
  if (fwd) return fwd.split(',')[0].trim();
  return req.ip || '127.0.0.1';
}

export function extractDeviceId(req: Request): string {
  return (
    req.header('x-device-id')?.trim() ||
    req.header('user-agent')?.slice(0, 64) ||
    'unknown-device'
  );
}

export function createExpressRateLimiter(options: {
  name: string;
  windowMs: number;
  limit: number;
  includeDevice?: boolean;
  bypassInNonProd?: boolean;
  writesOnly?: boolean;
}): RateLimitRequestHandler {
  const isProd = env.NODE_ENV === 'production';
  const maxRequests =
    options.bypassInNonProd !== false && !isProd
      ? Math.max(options.limit * 50, 1000)
      : options.limit;

  return rateLimit({
    windowMs: options.windowMs,
    limit: maxRequests,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: options.writesOnly
      ? (req: Request) => req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS'
      : undefined,
    validate: {
      xForwardedForHeader: false,
      ip: false,
    },
    keyGenerator: (req: Request) => {
      const normalizedIp = ipKeyGenerator(req.ip || '127.0.0.1');
      if (options.includeDevice) {
        return `${options.name}:${normalizedIp}:${extractDeviceId(req)}`;
      }
      return `${options.name}:${normalizedIp}`;
    },
    handler: (req: Request, res: Response) => {
      const rlInfo = (req as Request & { rateLimit?: { resetTime?: Date } }).rateLimit;
      const retryAfter = rlInfo?.resetTime
        ? Math.max(1, Math.ceil((rlInfo.resetTime.getTime() - Date.now()) / 1000))
        : Math.max(1, Math.ceil(options.windowMs / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({
        error: 'Too many requests; retry shortly',
        code: 'RATE_LIMITED',
        request_id: reqId(req),
        details: { retry_after_seconds: retryAfter, limiter: options.name },
      });
    },
  });
}

export function createApiRateLimiter() {
  return createExpressRateLimiter({
    name: 'api-global',
    windowMs: 60_000,
    limit: 240,
  });
}

export function createAuthRateLimiter() {
  return createExpressRateLimiter({
    name: 'auth-member',
    windowMs: 5 * 60_000,
    limit: 30,
    includeDevice: true,
  });
}

export function createRecoveryRateLimiter() {
  return createExpressRateLimiter({
    name: 'auth-recovery',
    windowMs: 5 * 60_000,
    limit: 12,
    includeDevice: true,
  });
}

export function createStaffAuthRateLimiter() {
  return createExpressRateLimiter({
    name: 'auth-staff',
    windowMs: 5 * 60_000,
    limit: 20,
    includeDevice: true,
  });
}

export function createFinancialWriteLimiter() {
  return createExpressRateLimiter({
    name: 'financial-write',
    windowMs: 60_000,
    limit: 45,
    writesOnly: true,
  });
}

export function createChallengeRateLimiter() {
  return createExpressRateLimiter({
    name: 'auth-challenge',
    windowMs: 5 * 60_000,
    limit: 15,
    includeDevice: true,
  });
}

export function createWebhookRateLimiter() {
  return createExpressRateLimiter({
    name: 'webhooks',
    windowMs: 60_000,
    limit: 180,
  });
}
