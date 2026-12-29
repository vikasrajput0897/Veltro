import { Prisma, PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma.js';

const SENSITIVE_KEYS = new Set([
  'password',
  'passwordhash',
  'secret',
  'totpsecret',
  'bankref',
  'bank_ref',
  'accountdetails',
  'beneficiaryname',
  'pin',
  'otp',
  'token',
  'refreshtoken',
  'accesstoken',
]);

export function redactMetadata(obj: unknown): Prisma.InputJsonValue {
  if (obj === null || obj === undefined) return {};
  if (typeof obj !== 'object') return String(obj);
  if (Array.isArray(obj)) return obj.map((v) => redactMetadata(v));

  const out: Record<string, Prisma.InputJsonValue> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const normalized = k.toLowerCase().replace(/[^a-z0-9_]/g, '');
    if (SENSITIVE_KEYS.has(normalized) || normalized.includes('password') || normalized.includes('secret')) {
      out[k] = '[REDACTED]';
    } else if (typeof v === 'bigint') {
      out[k] = v.toString();
    } else if (v instanceof Date) {
      out[k] = v.toISOString();
    } else if (typeof v === 'object' && v !== null) {
      out[k] = redactMetadata(v);
    } else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[k] = v;
    } else {
      out[k] = String(v);
    }
  }
  return out;
}

export async function recordAuditLog(
  db: Prisma.TransactionClient | PrismaClient,
  entry: {
    requestId: string;
    actorRole: string;
    actorId: string;
    action: string;
    targetType: string;
    targetId: string;
    reason?: string | null;
    metadata?: Record<string, unknown>;
  }
) {
  await db.auditLog.create({
    data: {
      requestId: entry.requestId,
      actorRole: entry.actorRole,
      actorId: entry.actorId,
      action: entry.action,
      targetType: entry.targetType,
      targetId: entry.targetId,
      reason: entry.reason ?? null,
      metadata: entry.metadata ? redactMetadata(entry.metadata) : {},
    },
  });
}

export async function createNotification(
  db: Prisma.TransactionClient | PrismaClient,
  params: {
    userId: string;
    title: string;
    body: string;
    deepLink: string;
    category: string;
  }
) {
  await db.notification.create({
    data: {
      userId: params.userId,
      title: params.title,
      body: params.body,
      deepLink: params.deepLink,
      category: params.category,
    },
  });
}
