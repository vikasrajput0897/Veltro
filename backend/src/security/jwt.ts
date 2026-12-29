import { SignJWT, jwtVerify, type JWTPayload } from 'jose';
import { UserRole } from '@prisma/client';
import { env } from '../config/env.js';

export const MEMBER_ACCESS_COOKIE = 'vl_member_access';
export const MEMBER_REFRESH_COOKIE = 'vl_member_refresh';
export const STAFF_ACCESS_COOKIE = 'vl_staff_access';
export const STAFF_REFRESH_COOKIE = 'vl_staff_refresh';

export const ACCESS_TOKEN_TTL_SEC = 15 * 60;
export const REFRESH_TOKEN_TTL_SEC = 7 * 24 * 60 * 60;

export interface AppJwtClaims extends JWTPayload {
  sub: string;
  sid: string;
  role: UserRole;
  tv: number;
  aud_scope: 'MEMBER' | 'OPS';
  typ: 'access' | 'refresh';
}

const enc = new TextEncoder();

export async function signMemberAccessJwt(p: {
  userId: string;
  sessionId: string;
  role: UserRole;
  tokenVersion: number;
}) {
  return new SignJWT({ sid: p.sessionId, role: p.role, tv: p.tokenVersion, aud_scope: 'MEMBER', typ: 'access' })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(p.userId)
    .setIssuer('veltro:member')
    .setAudience('veltro:member-api')
    .setIssuedAt()
    .setExpirationTime(`${ACCESS_TOKEN_TTL_SEC}s`)
    .sign(enc.encode(env.JWT_SECRET));
}

export async function signMemberRefreshJwt(p: {
  userId: string;
  sessionId: string;
  role: UserRole;
  tokenVersion: number;
}) {
  return new SignJWT({ sid: p.sessionId, role: p.role, tv: p.tokenVersion, aud_scope: 'MEMBER', typ: 'refresh' })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(p.userId)
    .setIssuer('veltro:member')
    .setAudience('veltro:member-refresh')
    .setIssuedAt()
    .setExpirationTime(`${REFRESH_TOKEN_TTL_SEC}s`)
    .sign(enc.encode(env.JWT_REFRESH_SECRET));
}

export async function verifyMemberAccessJwt(token: string): Promise<AppJwtClaims> {
  const { payload } = await jwtVerify(token, enc.encode(env.JWT_SECRET), {
    issuer: 'veltro:member',
    audience: 'veltro:member-api',
  });
  if (payload.aud_scope !== 'MEMBER' || payload.typ !== 'access' || !payload.sub) {
    throw new Error('Invalid member access token');
  }
  return payload as AppJwtClaims;
}

export async function verifyMemberRefreshJwt(token: string): Promise<AppJwtClaims> {
  const { payload } = await jwtVerify(token, enc.encode(env.JWT_REFRESH_SECRET), {
    issuer: 'veltro:member',
    audience: 'veltro:member-refresh',
  });
  if (payload.aud_scope !== 'MEMBER' || payload.typ !== 'refresh' || !payload.sub) {
    throw new Error('Invalid member refresh token');
  }
  return payload as AppJwtClaims;
}

export async function signStaffAccessJwt(p: {
  userId: string;
  sessionId: string;
  role: UserRole;
  tokenVersion: number;
}) {
  return new SignJWT({ sid: p.sessionId, role: p.role, tv: p.tokenVersion, aud_scope: 'OPS', typ: 'access' })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(p.userId)
    .setIssuer('veltro:ops')
    .setAudience('veltro:ops-api')
    .setIssuedAt()
    .setExpirationTime(`${ACCESS_TOKEN_TTL_SEC}s`)
    .sign(enc.encode(env.JWT_STAFF_SECRET));
}

export async function signStaffRefreshJwt(p: {
  userId: string;
  sessionId: string;
  role: UserRole;
  tokenVersion: number;
}) {
  return new SignJWT({ sid: p.sessionId, role: p.role, tv: p.tokenVersion, aud_scope: 'OPS', typ: 'refresh' })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(p.userId)
    .setIssuer('veltro:ops')
    .setAudience('veltro:ops-refresh')
    .setIssuedAt()
    .setExpirationTime(`${REFRESH_TOKEN_TTL_SEC}s`)
    .sign(enc.encode(env.JWT_STAFF_REFRESH_SECRET));
}

export async function verifyStaffAccessJwt(token: string): Promise<AppJwtClaims> {
  const { payload } = await jwtVerify(token, enc.encode(env.JWT_STAFF_SECRET), {
    issuer: 'veltro:ops',
    audience: 'veltro:ops-api',
  });
  if (payload.aud_scope !== 'OPS' || payload.typ !== 'access' || !payload.sub) {
    throw new Error('Invalid staff access token');
  }
  return payload as AppJwtClaims;
}

export async function verifyStaffRefreshJwt(token: string): Promise<AppJwtClaims> {
  const { payload } = await jwtVerify(token, enc.encode(env.JWT_STAFF_REFRESH_SECRET), {
    issuer: 'veltro:ops',
    audience: 'veltro:ops-refresh',
  });
  if (payload.aud_scope !== 'OPS' || payload.typ !== 'refresh' || !payload.sub) {
    throw new Error('Invalid staff refresh token');
  }
  return payload as AppJwtClaims;
}
