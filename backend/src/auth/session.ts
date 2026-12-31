import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { ChallengePurpose, Prisma, UserRole } from '@prisma/client';
import { prisma } from '../db/prisma.js';
import { env } from '../config/env.js';
import { ApiError } from '../http/errors.js';
import { sha256Hex } from '../security/crypto.js';
import {
  ACCESS_TOKEN_TTL_SEC,
  MEMBER_ACCESS_COOKIE,
  MEMBER_REFRESH_COOKIE,
  REFRESH_TOKEN_TTL_SEC,
  signMemberAccessJwt,
  signMemberRefreshJwt,
  signStaffAccessJwt,
  signStaffRefreshJwt,
  STAFF_ACCESS_COOKIE,
  STAFF_REFRESH_COOKIE,
  verifyMemberAccessJwt,
  verifyMemberRefreshJwt,
  verifyStaffAccessJwt,
  verifyStaffRefreshJwt,
} from '../security/jwt.js';

export const STAFF_ROLES: UserRole[] = ['SUPPORT', 'COMPLIANCE', 'TREASURY', 'ADMIN'];
export const MAX_ACTIVE_SESSIONS = 6;

export interface AuthenticatedActor {
  userId: string;
  publicRef: string;
  phone: string;
  email: string | null;
  displayName: string;
  role: UserRole;
  kycStatus: string;
  status: string;
  riskTier: string;
  tradingRestricted: boolean;
  withdrawalHoldUntil: Date | null;
  sessionId: string;
  tokenVersion: number;
  audScope: 'MEMBER' | 'OPS';
}

export type AuthedRequest = Request & { actor?: AuthenticatedActor };

function cookieOptions(maxAgeSec: number) {
  const isProd = env.NODE_ENV === 'production';
  const sameSite = isProd ? env.COOKIE_SAME_SITE : 'lax';
  return {
    httpOnly: true,
    sameSite,
    secure: isProd || sameSite === 'none',
    path: '/',
    maxAge: maxAgeSec * 1000,
  };
}

export function setMemberCookies(res: Response, accessToken: string, refreshToken: string) {
  res.cookie(MEMBER_ACCESS_COOKIE, accessToken, cookieOptions(ACCESS_TOKEN_TTL_SEC));
  res.cookie(MEMBER_REFRESH_COOKIE, refreshToken, cookieOptions(REFRESH_TOKEN_TTL_SEC));
}

export function clearMemberCookies(res: Response) {
  res.clearCookie(MEMBER_ACCESS_COOKIE, { path: '/' });
  res.clearCookie(MEMBER_REFRESH_COOKIE, { path: '/' });
}

export function setStaffCookies(res: Response, accessToken: string, refreshToken: string) {
  res.cookie(STAFF_ACCESS_COOKIE, accessToken, cookieOptions(ACCESS_TOKEN_TTL_SEC));
  res.cookie(STAFF_REFRESH_COOKIE, refreshToken, cookieOptions(REFRESH_TOKEN_TTL_SEC));
}

export function clearStaffCookies(res: Response) {
  res.clearCookie(STAFF_ACCESS_COOKIE, { path: '/' });
  res.clearCookie(STAFF_REFRESH_COOKIE, { path: '/' });
}

function getBearerToken(req: Request): string | null {
  const auth = req.header('authorization');
  if (!auth) return null;
  const [scheme, tok] = auth.split(' ');
  return scheme?.toLowerCase() === 'bearer' && tok ? tok.trim() : null;
}

export async function createSessionTokens(params: {
  userId: string;
  role: UserRole;
  tokenVersion: number;
  audience: 'MEMBER' | 'OPS';
  deviceLabel: string;
  ipAddress: string;
  userAgent: string;
}) {
  const sessionId = crypto.randomUUID();
  const isOps = params.audience === 'OPS';
  const accessToken = isOps
    ? await signStaffAccessJwt({
        userId: params.userId,
        sessionId,
        role: params.role,
        tokenVersion: params.tokenVersion,
      })
    : await signMemberAccessJwt({
        userId: params.userId,
        sessionId,
        role: params.role,
        tokenVersion: params.tokenVersion,
      });
  const refreshToken = isOps
    ? await signStaffRefreshJwt({
        userId: params.userId,
        sessionId,
        role: params.role,
        tokenVersion: params.tokenVersion,
      })
    : await signMemberRefreshJwt({
        userId: params.userId,
        sessionId,
        role: params.role,
        tokenVersion: params.tokenVersion,
      });

  await prisma.authSession.create({
    data: {
      id: sessionId,
      userId: params.userId,
      audience: params.audience,
      refreshTokenHash: sha256Hex(refreshToken),
      deviceLabel: params.deviceLabel,
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
      expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_SEC * 1000),
    },
  });

  // Retain only the latest MAX_ACTIVE_SESSIONS active sessions per user/audience
  const overflowSessions = await prisma.authSession.findMany({
    where: {
      userId: params.userId,
      audience: params.audience,
      revokedAt: null,
      expiresAt: { gt: new Date() },
    },
    orderBy: [{ lastSeenAt: 'desc' }, { createdAt: 'desc' }],
    skip: MAX_ACTIVE_SESSIONS,
    select: { id: true },
  });
  if (overflowSessions.length > 0) {
    await prisma.authSession.updateMany({
      where: { id: { in: overflowSessions.map((s) => s.id) } },
      data: { revokedAt: new Date() },
    });
  }

  return { sessionId, accessToken, refreshToken };
}

export async function resolveOptionalMember(req: Request): Promise<AuthenticatedActor | null> {
  const token = getBearerToken(req) ?? (req.cookies?.[MEMBER_ACCESS_COOKIE] as string | undefined) ?? null;
  if (!token) return null;

  try {
    const claims = await verifyMemberAccessJwt(token);

    const session = await prisma.authSession.findUnique({
      where: { id: claims.sid },
      include: { user: true },
    });
    if (
      !session ||
      session.audience !== 'MEMBER' ||
      session.revokedAt ||
      session.expiresAt <= new Date() ||
      session.user.tokenVersion !== claims.tv
    ) {
      return null;
    }

    return {
      userId: session.user.id,
      publicRef: session.user.publicRef,
      phone: session.user.phone,
      email: session.user.email,
      displayName: session.user.displayName,
      role: session.user.role,
      kycStatus: session.user.kycStatus,
      status: session.user.status,
      riskTier: session.user.riskTier,
      tradingRestricted: session.user.tradingRestricted,
      withdrawalHoldUntil: session.user.withdrawalHoldUntil,
      sessionId: session.id,
      tokenVersion: session.user.tokenVersion,
      audScope: 'MEMBER',
    };
  } catch {
    return null;
  }
}

export async function resolveOptionalStaff(req: Request): Promise<AuthenticatedActor | null> {
  const token = getBearerToken(req) ?? (req.cookies?.[STAFF_ACCESS_COOKIE] as string | undefined) ?? null;
  if (!token) return null;

  try {
    const claims = await verifyStaffAccessJwt(token);
    const session = await prisma.authSession.findUnique({
      where: { id: claims.sid },
      include: { user: true },
    });
    if (
      !session ||
      session.audience !== 'OPS' ||
      session.revokedAt ||
      session.expiresAt <= new Date() ||
      session.user.status !== 'ACTIVE' ||
      session.user.tokenVersion !== claims.tv ||
      !STAFF_ROLES.includes(session.user.role)
    ) {
      return null;
    }

    return {
      userId: session.user.id,
      publicRef: session.user.publicRef,
      phone: session.user.phone,
      email: session.user.email,
      displayName: session.user.displayName,
      role: session.user.role,
      kycStatus: session.user.kycStatus,
      status: session.user.status,
      riskTier: session.user.riskTier,
      tradingRestricted: session.user.tradingRestricted,
      withdrawalHoldUntil: session.user.withdrawalHoldUntil,
      sessionId: session.id,
      tokenVersion: session.user.tokenVersion,
      audScope: 'OPS',
    };
  } catch {
    return null;
  }
}

export async function requireMember(req: Request, _res: Response, next: NextFunction) {
  try {
    const actor = await resolveOptionalMember(req);
    if (!actor) throw new ApiError(401, 'UNAUTHORIZED', 'Member authentication required');
    if (actor.status === 'SUSPENDED') {
      throw new ApiError(403, 'ACCOUNT_SUSPENDED', 'Account is suspended');
    }
    (req as AuthedRequest).actor = actor;
    next();
  } catch (err) {
    next(err);
  }
}

export function requireStaff(allowedRoles?: UserRole[]) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const token = getBearerToken(req) ?? (req.cookies?.[STAFF_ACCESS_COOKIE] as string | undefined) ?? null;
      if (!token) throw new ApiError(401, 'STAFF_UNAUTHORIZED', 'Staff authentication required');

      let claims;
      try {
        claims = await verifyStaffAccessJwt(token);
      } catch {
        throw new ApiError(401, 'STAFF_UNAUTHORIZED', 'Invalid or expired staff JWT');
      }

      const session = await prisma.authSession.findUnique({
        where: { id: claims.sid },
        include: { user: true },
      });

      if (
        !session ||
        session.audience !== 'OPS' ||
        session.revokedAt ||
        session.expiresAt <= new Date() ||
        session.user.status !== 'ACTIVE' ||
        session.user.tokenVersion !== claims.tv ||
        !STAFF_ROLES.includes(session.user.role)
      ) {
        throw new ApiError(401, 'STAFF_UNAUTHORIZED', 'Staff session inactive or invalid role');
      }

      if (allowedRoles && !allowedRoles.includes(session.user.role)) {
        throw new ApiError(
          403,
          'FORBIDDEN_ROLE',
          `Role ${session.user.role} is not permitted for this endpoint`
        );
      }

      (req as AuthedRequest).actor = {
        userId: session.user.id,
        publicRef: session.user.publicRef,
        phone: session.user.phone,
        email: session.user.email,
        displayName: session.user.displayName,
        role: session.user.role,
        kycStatus: session.user.kycStatus,
        status: session.user.status,
        riskTier: session.user.riskTier,
        tradingRestricted: session.user.tradingRestricted,
        withdrawalHoldUntil: session.user.withdrawalHoldUntil,
        sessionId: session.id,
        tokenVersion: session.user.tokenVersion,
        audScope: 'OPS',
      };
      next();
    } catch (err) {
      next(err);
    }
  };
}

export async function rotateRefreshToken(refreshToken: string, audience: 'MEMBER' | 'OPS') {
  let claims;
  try {
    claims =
      audience === 'OPS'
        ? await verifyStaffRefreshJwt(refreshToken)
        : await verifyMemberRefreshJwt(refreshToken);
  } catch {
    throw new ApiError(401, 'INVALID_REFRESH_TOKEN', 'Invalid refresh token');
  }

  const session = await prisma.authSession.findUnique({
    where: { id: claims.sid },
    include: { user: true },
  });

  if (
    !session ||
    session.audience !== audience ||
    session.revokedAt ||
    session.expiresAt <= new Date() ||
    session.user.tokenVersion !== claims.tv ||
    session.refreshTokenHash !== sha256Hex(refreshToken)
  ) {
    throw new ApiError(401, 'SESSION_REVOKED', 'Refresh session is no longer valid');
  }

  const nextRefresh =
    audience === 'OPS'
      ? await signStaffRefreshJwt({
          userId: session.user.id,
          sessionId: session.id,
          role: session.user.role,
          tokenVersion: session.user.tokenVersion,
        })
      : await signMemberRefreshJwt({
          userId: session.user.id,
          sessionId: session.id,
          role: session.user.role,
          tokenVersion: session.user.tokenVersion,
        });
  const nextAccess =
    audience === 'OPS'
      ? await signStaffAccessJwt({
          userId: session.user.id,
          sessionId: session.id,
          role: session.user.role,
          tokenVersion: session.user.tokenVersion,
        })
      : await signMemberAccessJwt({
          userId: session.user.id,
          sessionId: session.id,
          role: session.user.role,
          tokenVersion: session.user.tokenVersion,
        });

  await prisma.authSession.update({
    where: { id: session.id },
    data: { refreshTokenHash: sha256Hex(nextRefresh), lastSeenAt: new Date() },
  });

  return { accessToken: nextAccess, refreshToken: nextRefresh, user: session.user };
}

export async function revokeSession(sessionId: string): Promise<void> {
  await prisma.authSession.updateMany({
    where: { id: sessionId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

export async function revokeAllUserSessions(userId: string): Promise<number> {
  const updated = await prisma.user.update({
    where: { id: userId },
    data: { tokenVersion: { increment: 1 } },
    select: { tokenVersion: true },
  });
  await prisma.authSession.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  return updated.tokenVersion;
}

export async function consumeVerifiedChallenge(
  tx: Prisma.TransactionClient,
  params: {
    userId: string;
    challengeId: string;
    purpose: ChallengePurpose;
    orderId?: string;
  }
) {
  const challenge = await tx.authChallenge.findUnique({ where: { id: params.challengeId } });
  if (!challenge || challenge.userId !== params.userId) {
    throw new ApiError(403, 'INVALID_CHALLENGE', 'Security challenge is invalid');
  }
  if (challenge.purpose !== params.purpose) {
    throw new ApiError(403, 'CHALLENGE_PURPOSE_MISMATCH', 'Challenge purpose mismatch');
  }
  if (params.orderId && challenge.orderId !== params.orderId) {
    throw new ApiError(403, 'CHALLENGE_ORDER_MISMATCH', 'Challenge is not bound to this order');
  }
  if (challenge.status !== 'VERIFIED') {
    throw new ApiError(403, 'CHALLENGE_NOT_VERIFIED', 'Challenge not verified or already used');
  }
  if (challenge.expiresAt <= new Date()) {
    await tx.authChallenge.update({ where: { id: challenge.id }, data: { status: 'EXPIRED' } });
    throw new ApiError(403, 'CHALLENGE_EXPIRED', 'Security challenge has expired');
  }
  const updated = await tx.authChallenge.updateMany({
    where: { id: challenge.id, status: 'VERIFIED' },
    data: { status: 'CONSUMED', consumedAt: new Date() },
  });
  if (updated.count === 0) {
    throw new ApiError(409, 'CHALLENGE_ALREADY_USED', 'Challenge already consumed');
  }
}
