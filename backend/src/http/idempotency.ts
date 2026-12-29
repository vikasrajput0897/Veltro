import { Prisma } from '@prisma/client';
import type { Response } from 'express';
import { prisma } from '../db/prisma.js';
import { sha256Hex } from '../security/crypto.js';
import { ApiError } from './errors.js';

const inFlightLocks = new Set<string>();

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export async function executeIdempotent<T>(params: {
  actorId: string;
  operation: string;
  idempotencyKey: string | undefined;
  requestBody: unknown;
  requireKey?: boolean;
  handler: () => Promise<{ status: number; body: T }>;
}): Promise<{ status: number; body: T; replayed: boolean }> {
  const key = params.idempotencyKey?.trim() ?? '';
  if (!key) {
    if (params.requireKey !== false) {
      throw new ApiError(
        400,
        'IDEMPOTENCY_KEY_REQUIRED',
        'Idempotency-Key header is required for financial writes'
      );
    }
    const res = await params.handler();
    return { ...res, replayed: false };
  }

  if (key.length > 128) {
    throw new ApiError(422, 'INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key exceeds 128 characters');
  }

  const requestHash = sha256Hex(canonicalJson(params.requestBody ?? {}));

  const checkExisting = async () => {
    const existing = await prisma.idempotencyRecord.findUnique({
      where: {
        actorId_operation_idempotencyKey: {
          actorId: params.actorId,
          operation: params.operation,
          idempotencyKey: key,
        },
      },
    });
    if (!existing) return null;
    if (existing.requestHash !== requestHash) {
      throw new ApiError(
        409,
        'IDEMPOTENCY_CONFLICT',
        'Idempotency-Key was reused with a different request payload'
      );
    }
    return {
      status: existing.statusCode,
      body: existing.responseBody as T,
      replayed: true,
    };
  };

  const first = await checkExisting();
  if (first) return first;

  const lockKey = `idem:${params.actorId}:${params.operation}:${sha256Hex(key)}`;
  if (inFlightLocks.has(lockKey)) {
    await new Promise((r) => setTimeout(r, 150));
    const retry = await checkExisting();
    if (retry) return retry;
    throw new ApiError(409, 'IDEMPOTENCY_IN_FLIGHT', 'Duplicate request currently in progress');
  }
  inFlightLocks.add(lockKey);

  try {
    const second = await checkExisting();
    if (second) return second;

    const result = await params.handler();
    try {
      await prisma.idempotencyRecord.create({
        data: {
          actorId: params.actorId,
          operation: params.operation,
          idempotencyKey: key,
          requestHash,
          statusCode: result.status,
          responseBody: result.body as Prisma.InputJsonValue,
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        },
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        const raced = await checkExisting();
        if (raced) return raced;
      }
      throw e;
    }

    return { ...result, replayed: false };
  } finally {
    inFlightLocks.delete(lockKey);
  }
}

export function sendIdempotentJson<T>(
  res: Response,
  result: { status: number; body: T; replayed: boolean }
) {
  if (result.replayed) {
    res.setHeader('x-idempotency-replayed', 'true');
  }
  return res.status(result.status).json(result.body);
}
