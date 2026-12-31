import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import QRCode from 'qrcode';
import { prisma } from '../db/prisma.js';
import { ApiError, asyncHandler, reqId } from '../http/errors.js';
import {
  clearRateLimitKeys,
  enforceRateLimit,
  ensureNotRateLimited,
  extractClientIp,
  extractDeviceId,
  incrementRateLimit,
} from '../http/rate-limit.js';
import {
  buildOtpAuthUri,
  decryptString,
  encryptString,
  generateOpaqueRef,
  generateTotpSecret,
  hashPassword,
  maskPhone,
  sha256Hex,
  verifyPassword,
  verifyTotpCode,
} from '../security/crypto.js';
import { ensureLedgerAccounts, getUserUsdtBalances, userAccountKey } from '../domain/ledger.js';
import { formatUsdt } from '../domain/money.js';
import {
  clearMemberCookies,
  createSessionTokens,
  MAX_ACTIVE_SESSIONS,
  requireMember,
  resolveOptionalMember,
  revokeAllUserSessions,
  revokeSession,
  rotateRefreshToken,
  setMemberCookies,
  type AuthedRequest,
} from '../auth/session.js';
import { MEMBER_REFRESH_COOKIE } from '../security/jwt.js';
import { createNotification, recordAuditLog } from '../modules/audit.js';
import { assertOnboardingAllowed } from '../modules/config.js';
import { sendOtpEmail } from '../modules/email.js';
import { OPEN_ORDER_STATES } from '../modules/orders.js';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';

export const authRouter = Router();

const registerSchema = z.object({
  email: z.string().trim().email('Enter a valid email address'),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128),
  display_name: z.string().min(2, 'Enter your name').max(80),
  consent_version: z.string().min(3).max(40).default('2026-12-v1'),
});

const loginSchema = z
  .object({
    identifier: z.string().trim().min(3).optional(),
    email: z.string().trim().email().optional(),
    phone: z.string().trim().min(3).optional(),
    password: z.string().min(1).max(128),
  })
  .refine((d) => Boolean((d.identifier ?? d.email ?? d.phone ?? '').trim()), {
    message: 'Email or phone number is required',
  });

authRouter.post(
  '/otp/send',
  asyncHandler(async (req, res) => {
    await assertOnboardingAllowed();
    const ip = extractClientIp(req);
    const deviceId = extractDeviceId(req);
    const parsed = z
      .object({
        email: z.string().trim().email('Enter a valid email address'),
      })
      .parse(req.body);
    const normEmail = parsed.email.toLowerCase();

    await enforceRateLimit([
      { key: `otp-send:ip:${ip}`, limit: 15, windowSeconds: 300 },
      { key: `otp-send:dev:${deviceId}`, limit: 6, windowSeconds: 300 },
      { key: `otp-send:acct:${normEmail}`, limit: 3, windowSeconds: 300 },
    ]);

    const existing = await prisma.user.findFirst({ where: { email: normEmail }, select: { id: true } });
    if (existing) {
      throw new ApiError(409, 'EMAIL_EXISTS', 'An account with this email already exists. Please sign in.');
    }

    const code = env.SANDBOX_MODE ? '123456' : String(crypto.randomInt(100000, 1000000));
    await prisma.idempotencyRecord.upsert({
      where: {
        actorId_operation_idempotencyKey: {
          actorId: normEmail,
          operation: 'EMAIL_OTP',
          idempotencyKey: 'latest',
        },
      },
      update: {
        requestHash: sha256Hex(code),
        statusCode: 0,
        responseBody: { attempts: 0 },
        expiresAt: new Date(Date.now() + 10 * 60_000),
      },
      create: {
        actorId: normEmail,
        operation: 'EMAIL_OTP',
        idempotencyKey: 'latest',
        requestHash: sha256Hex(code),
        statusCode: 0,
        responseBody: { attempts: 0 },
        expiresAt: new Date(Date.now() + 10 * 60_000),
      },
    });

    await sendOtpEmail({ to: normEmail, code, purpose: 'SIGNUP' });

    res.json({
      sent: true,
      expires_in_seconds: 600,
      sandbox_hint: env.SANDBOX_MODE ? 'Sandbox OTP is 123456' : undefined,
    });
  })
);

authRouter.post(
  '/register',
  asyncHandler(async (req, res) => {
    await assertOnboardingAllowed();
    const requestId = reqId(req);
    const ip = extractClientIp(req);
    const deviceId = extractDeviceId(req);
    const parsed = registerSchema.parse(req.body);
    const normEmail = parsed.email.toLowerCase();

    await enforceRateLimit([
      { key: `reg:ip:${ip}`, limit: 15, windowSeconds: 300 },
      { key: `reg:dev:${deviceId}`, limit: 10, windowSeconds: 300 },
      { key: `reg:acct:${normEmail}`, limit: 5, windowSeconds: 300 },
    ]);

    const existing = await prisma.user.findFirst({ where: { email: normEmail } });
    if (existing) throw new ApiError(409, 'EMAIL_EXISTS', 'Email address is already registered');

    const user = await prisma.$transaction(async (tx) => {
      // No phone required: generate unique placeholder stored in non-nullable User.phone column
      const syntheticPhone = `em_${crypto.randomBytes(8).toString('hex')}`;
      const created = await tx.user.create({
        data: {
          publicRef: generateOpaqueRef('USR', 5),
          email: normEmail,
          phone: syntheticPhone,
          phoneVerified: false,
          passwordHash: hashPassword(parsed.password),
          displayName: parsed.display_name.trim(),
          role: 'MEMBER',
          consentVersion: parsed.consent_version,
          kycStatus: env.REQUIRE_KYC ? 'NOT_STARTED' : 'APPROVED',
          totpSecretEnc: encryptString(generateTotpSecret()),
        },
      });
      await ensureLedgerAccounts(tx, [
        userAccountKey(created.id, 'AVAILABLE'),
        userAccountKey(created.id, 'RESERVED'),
        userAccountKey(created.id, 'PENDING_DEPOSIT'),
      ]);
      await recordAuditLog(tx, {
        requestId,
        actorRole: 'MEMBER',
        actorId: created.id,
        action: 'MEMBER_REGISTERED',
        targetType: 'User',
        targetId: created.id,
      });
      return created;
    });

    const tokens = await createSessionTokens({
      userId: user.id,
      role: user.role,
      tokenVersion: user.tokenVersion,
      audience: 'MEMBER',
      deviceLabel: deviceId,
      ipAddress: ip,
      userAgent: req.header('user-agent') ?? 'unknown',
    });
    setMemberCookies(res, tokens.accessToken, tokens.refreshToken);

    res.status(201).json({
      user: {
        id: user.id,
        public_ref: user.publicRef,
        email: user.email,
        display_name: user.displayName,
        role: user.role,
        kyc_status: user.kycStatus,
      },
      access_token: tokens.accessToken,
      refresh_token: tokens.refreshToken,
    });
  })
);

authRouter.post(
  '/login',
  asyncHandler(async (req, res) => {
    const requestId = reqId(req);
    const ip = extractClientIp(req);
    const deviceId = extractDeviceId(req);
    const parsed = loginSchema.parse(req.body);
    const rawIdentifier = (parsed.identifier ?? parsed.email ?? parsed.phone ?? '').trim();
    const normEmail = rawIdentifier.toLowerCase();

    const failedDims = [
      { key: `login:dev:${deviceId}`, limit: 20, windowSeconds: 300 },
      { key: `login:acct:${normEmail}`, limit: 10, windowSeconds: 300 },
    ];
    await enforceRateLimit([{ key: `login:ip:${ip}`, limit: 60, windowSeconds: 300 }]);
    await ensureNotRateLimited(failedDims);

    const user = await prisma.user.findFirst({
      where: {
        OR: [{ email: normEmail }, { phone: rawIdentifier }],
        role: { in: ['MEMBER', 'BUYER'] },
      },
    });
    if (!user || !verifyPassword(parsed.password, user.passwordHash)) {
      incrementRateLimit(failedDims);
      throw new ApiError(401, 'INVALID_CREDENTIALS', 'Invalid email/phone or password');
    }
    clearRateLimitKeys([`login:acct:${normEmail}`]);
    if (user.status === 'SUSPENDED') {
      throw new ApiError(403, 'ACCOUNT_SUSPENDED', 'Account is suspended');
    }

    const tokens = await createSessionTokens({
      userId: user.id,
      role: user.role,
      tokenVersion: user.tokenVersion,
      audience: 'MEMBER',
      deviceLabel: deviceId,
      ipAddress: ip,
      userAgent: req.header('user-agent') ?? 'unknown',
    });
    await recordAuditLog(prisma, {
      requestId,
      actorRole: user.role,
      actorId: user.id,
      action: 'MEMBER_LOGIN',
      targetType: 'User',
      targetId: user.id,
    });
    setMemberCookies(res, tokens.accessToken, tokens.refreshToken);

    res.json({
      user: {
        id: user.id,
        public_ref: user.publicRef,
        display_name: user.displayName,
        role: user.role,
        kyc_status: user.kycStatus,
        status: user.status,
      },
      access_token: tokens.accessToken,
      refresh_token: tokens.refreshToken,
    });
  })
);

authRouter.post(
  '/refresh',
  asyncHandler(async (req, res) => {
    const refreshToken =
      (req.body?.refresh_token as string | undefined) ??
      (req.cookies?.[MEMBER_REFRESH_COOKIE] as string | undefined) ??
      '';
    if (!refreshToken) {
      clearMemberCookies(res);
      throw new ApiError(401, 'MISSING_REFRESH_TOKEN', 'Refresh token required');
    }
    try {
      const rotated = await rotateRefreshToken(refreshToken, 'MEMBER');
      setMemberCookies(res, rotated.accessToken, rotated.refreshToken);
      res.json({ access_token: rotated.accessToken, refresh_token: rotated.refreshToken });
    } catch (err) {
      clearMemberCookies(res);
      throw err;
    }
  })
);

authRouter.post(
  '/logout',
  asyncHandler(async (req, res) => {
    const actor = await resolveOptionalMember(req);
    if (actor) await revokeSession(actor.sessionId);
    clearMemberCookies(res);
    res.json({ signed_out: true });
  })
);

authRouter.post(
  '/recovery',
  asyncHandler(async (req, res) => {
    const requestId = reqId(req);
    const ip = extractClientIp(req);
    const deviceId = extractDeviceId(req);

    if ('new_password' in (req.body ?? {})) {
      const parsed = z
        .object({
          phone: z.string().min(3).optional(),
          email: z.string().min(3).optional(),
          identifier: z.string().min(3).optional(),
          recovery_code: z.string().regex(/^\d{6}$/),
          new_password: z.string().min(8).max(128),
        })
        .parse(req.body);

      const idRaw = (parsed.identifier ?? parsed.email ?? parsed.phone ?? '').trim();
      if (!idRaw) throw new ApiError(422, 'IDENTIFIER_REQUIRED', 'Email or phone is required');

      await enforceRateLimit([
        { key: `rec-c:ip:${ip}`, limit: 10, windowSeconds: 300 },
        { key: `rec-c:acct:${idRaw.toLowerCase()}`, limit: 5, windowSeconds: 300 },
      ]);

      const user = await prisma.user.findFirst({
        where: { OR: [{ email: idRaw.toLowerCase() }, { phone: idRaw }] },
      });
      if (!user) throw new ApiError(400, 'RECOVERY_FAILED', 'Invalid recovery details');

      const challenge = await prisma.authChallenge.findFirst({
        where: { userId: user.id, purpose: 'PASSWORD_RECOVERY', status: 'PENDING', expiresAt: { gt: new Date() } },
        orderBy: { createdAt: 'desc' },
      });
      if (!challenge || challenge.codeHash !== sha256Hex(parsed.recovery_code)) {
        if (challenge) {
          await prisma.authChallenge.update({
            where: { id: challenge.id },
            data: { status: 'EXPIRED' },
          });
        }
        throw new ApiError(400, 'RECOVERY_FAILED', 'Invalid recovery details');
      }

      await prisma.$transaction(async (tx) => {
        await tx.authChallenge.update({
          where: { id: challenge.id },
          data: { status: 'CONSUMED', verifiedAt: new Date(), consumedAt: new Date() },
        });
        await tx.user.update({
          where: { id: user.id },
          data: {
            passwordHash: hashPassword(parsed.new_password),
            withdrawalHoldUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
          },
        });
        await createNotification(tx, {
          userId: user.id,
          title: 'Password reset & sessions revoked',
          body: 'All sessions signed out; 24h withdrawal protection hold active.',
          deepLink: '/account',
          category: 'SECURITY',
        });
        await recordAuditLog(tx, {
          requestId,
          actorRole: user.role,
          actorId: user.id,
          action: 'PASSWORD_RESET_COMPLETED',
          targetType: 'User',
          targetId: user.id,
        });
      });

      await revokeAllUserSessions(user.id);
      return res.json({ reset: true, sessions_revoked: true });
    }

    const startParsed = z
      .object({
        phone: z.string().min(3).optional(),
        email: z.string().min(3).optional(),
        identifier: z.string().min(3).optional(),
      })
      .parse(req.body ?? {});
    const idRaw = (startParsed.identifier ?? startParsed.email ?? startParsed.phone ?? '').trim();
    if (!idRaw) throw new ApiError(422, 'IDENTIFIER_REQUIRED', 'Email or phone is required');

    await enforceRateLimit([
      { key: `rec-s:ip:${ip}`, limit: 15, windowSeconds: 300 },
      { key: `rec-s:dev:${deviceId}`, limit: 10, windowSeconds: 300 },
    ]);

    const user = await prisma.user.findFirst({
      where: { OR: [{ email: idRaw.toLowerCase() }, { phone: idRaw }] },
    });
    if (user) {
      const code = env.SANDBOX_MODE ? '654321' : String(crypto.randomInt(100000, 1000000));
      await prisma.authChallenge.create({
        data: {
          userId: user.id,
          purpose: 'PASSWORD_RECOVERY',
          method: 'OTP',
          codeHash: sha256Hex(code),
          status: 'PENDING',
          expiresAt: new Date(Date.now() + 10 * 60_000),
        },
      });
      if (user.email) {
        await sendOtpEmail({ to: user.email, code, purpose: 'RECOVERY' }).catch((err) =>
          logger.error({ err, userId: user.id }, 'Recovery email OTP send failed')
        );
      }
    }
    return res.json({
      message: 'If an account matches those details, recovery instructions were sent.',
    });
  })
);

authRouter.get(
  '/me',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const [user, balances, activeOrders, notifications, paymentMethods, sessions, latestPendingKyc, latestPendingBank] = await Promise.all([
      prisma.user.findUnique({ where: { id: actor.userId } }),
      getUserUsdtBalances(prisma, actor.userId),
      prisma.order.findMany({
        where: {
          OR: [{ sellerId: actor.userId }, { buyerId: actor.userId }],
          state: { in: OPEN_ORDER_STATES },
        },
        orderBy: { createdAt: 'desc' },
        take: 10,
      }),
      prisma.notification.findMany({ where: { userId: actor.userId }, orderBy: { createdAt: 'desc' }, take: 20 }),
      prisma.paymentMethod.findMany({
        where: { ownerId: actor.userId, status: { in: ['ACTIVE', 'REVIEW_REQUIRED'] } },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.authSession.findMany({
        where: { userId: actor.userId, audience: 'MEMBER', revokedAt: null, expiresAt: { gt: new Date() } },
        orderBy: [{ lastSeenAt: 'desc' }, { createdAt: 'desc' }],
        take: MAX_ACTIVE_SESSIONS,
      }),
      prisma.kycCheck.findFirst({
        where: { userId: actor.userId, decision: 'PENDING' },
        orderBy: { createdAt: 'desc' },
        select: { providerRef: true },
      }),
      prisma.bankVerificationSession.findFirst({
        where: { userId: actor.userId, status: { in: ['PENDING', 'REVIEW_REQUIRED'] } },
        orderBy: { createdAt: 'desc' },
        select: { verificationId: true, status: true },
      }),
    ]);

    const requiredActions: string[] = [];
    if (env.REQUIRE_KYC && user?.kycStatus !== 'APPROVED') requiredActions.push('COMPLETE_KYC');
    if (paymentMethods.filter((m) => m.status === 'ACTIVE').length === 0) requiredActions.push('ADD_BANK_METHOD');

    res.json({
      require_kyc: env.REQUIRE_KYC,
      user: {
        id: actor.userId,
        public_ref: actor.publicRef,
        display_name: actor.displayName,
        public_alias: user?.publicAlias ?? actor.publicRef,
        phone_mask: actor.phone.startsWith('em_')
          ? (actor.email ? actor.email.replace(/(.).+(@.+)/, '$1***$2') : 'Email account')
          : maskPhone(actor.phone),
        role: actor.role,
        kyc_status: actor.kycStatus,
        pending_kyc_ref: latestPendingKyc?.providerRef ?? null,
        pending_bank_ref: latestPendingBank?.verificationId ?? null,
        status: actor.status,
        risk_tier: actor.riskTier,
        totp_enabled: user?.totpEnabled ?? false,
        passkey_registered: user?.passkeyRegistered ?? false,
        withdrawal_hold_until: user?.withdrawalHoldUntil?.toISOString() ?? null,
      },
      balances: {
        asset: 'USDT',
        available: formatUsdt(balances.availableUnits, 2),
        reserved: formatUsdt(balances.reservedUnits, 2),
        pending_deposits: formatUsdt(balances.pendingDepositUnits, 2),
      },
      required_actions: requiredActions,
      active_orders: activeOrders.map((o) => ({
        id: o.id,
        order_id: o.publicOrderId,
        state: o.state,
        role: o.sellerId === actor.userId ? 'SELLER' : 'BUYER',
        quantity: formatUsdt(o.quantityUnits, 2),
        deadline: o.deadline?.toISOString() ?? null,
      })),
      buyer_profile: user
        ? {
            approval_status: user.role === 'BUYER' || user.role === 'ADMIN' ? 'APPROVED' : 'NOT_APPLIED',
            daily_exposure_inr: (Number(user.dailyExposurePaise) / 100).toFixed(2),
            max_open_orders: user.maxOpenOrders,
            permitted_methods: user.permittedMethods,
          }
        : null,
      payment_methods: paymentMethods.map((m) => ({
        id: m.id,
        method_type: m.methodType,
        display_mask: m.maskedAccount,
        verified_owner_name: m.beneficiaryName,
        version: m.version,
        status: m.status,
      })),
      notifications: notifications.map((n) => ({
        id: n.id,
        title: n.title,
        body: n.body,
        deep_link: n.deepLink,
        category: n.category,
        read_at: n.readAt?.toISOString() ?? null,
        created_at: n.createdAt.toISOString(),
      })),
      sessions: sessions.map((s) => ({
        id: s.id,
        device_label: s.deviceLabel,
        user_agent: s.userAgent,
        ip_address: s.ipAddress,
        is_current: s.id === actor.sessionId,
        created_at: s.createdAt.toISOString(),
        last_seen_at: s.lastSeenAt.toISOString(),
      })),
    });
  })
);

authRouter.delete(
  '/me',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const sid = req.query.session_id as string | undefined;
    const revokeOthers = req.query.revoke_others === 'true';
    if (revokeOthers) {
      await prisma.authSession.updateMany({
        where: {
          userId: actor.userId,
          audience: 'MEMBER',
          id: { not: actor.sessionId },
          revokedAt: null,
        },
        data: { revokedAt: new Date() },
      });
      return res.json({ revoked: true, others_revoked: true });
    }
    if (sid) {
      await prisma.authSession.findFirstOrThrow({ where: { id: sid, userId: actor.userId } });
      await revokeSession(sid);
    }
    res.json({ revoked: true });
  })
);

authRouter.get(
  '/security',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const user = await prisma.user.findUnique({ where: { id: actor.userId } });
    if (!user) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found');
    let secret = user.totpSecretEnc ? decryptString(user.totpSecretEnc) : '';
    if (!secret) {
      secret = generateTotpSecret();
      await prisma.user.update({ where: { id: user.id }, data: { totpSecretEnc: encryptString(secret) } });
    }
    const uri = buildOtpAuthUri(user.publicRef, secret);
    const qrDataUrl = await QRCode.toDataURL(uri, { width: 200, margin: 1 });
    res.json({
      totp_enabled: user.totpEnabled,
      passkey_registered: user.passkeyRegistered,
      secret: user.totpEnabled ? null : secret,
      qr_data_url: user.totpEnabled ? null : qrDataUrl,
    });
  })
);

authRouter.post(
  '/security',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    if (req.body?.action === 'enroll_passkey_sim') {
      await prisma.user.update({ where: { id: actor.userId }, data: { passkeyRegistered: true } });
      return res.json({ passkey_registered: true });
    }
    const parsed = z.object({ code: z.string().regex(/^\d{6}$/) }).parse(req.body);
    const user = await prisma.user.findUnique({ where: { id: actor.userId } });
    if (!user?.totpSecretEnc) throw new ApiError(400, 'TOTP_NOT_INITIALIZED', 'TOTP not initialized');
    const secret = decryptString(user.totpSecretEnc);
    if (!verifyTotpCode(secret, parsed.code)) throw new ApiError(422, 'INVALID_TOTP', 'Code mismatch');
    await prisma.user.update({ where: { id: user.id }, data: { totpEnabled: true } });
    return res.json({ totp_enabled: true });
  })
);

authRouter.post(
  '/challenges',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const parsed = z
      .object({
        purpose: z.enum(['RELEASE_ORDER', 'WITHDRAWAL', 'CHANGE_BANK_METHOD', 'PASSWORD_RECOVERY']),
        order_id: z.string().optional(),
        method: z.enum(['TOTP', 'PASSKEY_SIM', 'OTP']).default('TOTP'),
        verification_code: z.string().optional(),
      })
      .parse(req.body);

    if (parsed.purpose === 'RELEASE_ORDER' && !parsed.order_id) {
      throw new ApiError(422, 'ORDER_ID_REQUIRED', 'Release challenge must bind order_id');
    }

    const user = await prisma.user.findUnique({ where: { id: actor.userId } });
    if (!user) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found');

    let verified = false;
    if (parsed.method === 'TOTP') {
      const code = parsed.verification_code?.trim() ?? '';
      const secret = user.totpSecretEnc ? decryptString(user.totpSecretEnc) : '';
      const validTotp = secret && verifyTotpCode(secret, code);
      const validSandbox = env.SANDBOX_MODE && code === '123456';
      if (!validTotp && !validSandbox) {
        throw new ApiError(
          403,
          'CHALLENGE_VERIFICATION_FAILED',
          env.SANDBOX_MODE ? 'Invalid authenticator code (sandbox: 123456)' : 'Invalid authenticator code'
        );
      }
      verified = true;
    } else if (parsed.method === 'PASSKEY_SIM') {
      if (!env.SANDBOX_MODE) {
        throw new ApiError(
          422,
          'PASSKEY_REQUIRES_TOTP_IN_PROD',
          'Use your 6-digit Authenticator TOTP code in live mode'
        );
      }
      verified = true;
    } else if (parsed.method === 'OTP') {
      if (!env.SANDBOX_MODE) {
        throw new ApiError(422, 'OTP_CHALLENGE_UNAVAILABLE', 'Use Authenticator TOTP for step-up challenges');
      }
      if (parsed.verification_code?.trim() !== '123456') {
        throw new ApiError(403, 'CHALLENGE_VERIFICATION_FAILED', 'Invalid OTP');
      }
      verified = true;
    }

    const ch = await prisma.authChallenge.create({
      data: {
        userId: actor.userId,
        purpose: parsed.purpose,
        orderId: parsed.order_id ?? null,
        method: parsed.method,
        status: verified ? 'VERIFIED' : 'PENDING',
        verifiedAt: verified ? new Date() : null,
        expiresAt: new Date(Date.now() + 5 * 60_000),
      },
    });

    res.status(201).json({
      challenge_id: ch.id,
      purpose: ch.purpose,
      order_id: ch.orderId,
      status: ch.status,
      expires_at: ch.expiresAt.toISOString(),
    });
  })
);

authRouter.post(
  '/notifications/read',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const nid = req.body?.notification_id as string | undefined;
    await prisma.notification.updateMany({
      where: { userId: actor.userId, readAt: null, ...(nid ? { id: nid } : {}) },
      data: { readAt: new Date() },
    });
    res.json({ marked_read: true });
  })
);
