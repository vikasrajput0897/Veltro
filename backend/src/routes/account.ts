import { Router } from 'express';
import { PaymentMethodType, Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../db/prisma.js';
import { ApiError, asyncHandler, reqId } from '../http/errors.js';
import { consumeVerifiedChallenge, requireMember, type AuthedRequest } from '../auth/session.js';
import { encryptString, generateOpaqueRef, maskBankIdentifier, sha256Hex } from '../security/crypto.js';
import { createNotification, recordAuditLog } from '../modules/audit.js';
import { OPEN_ORDER_STATES } from '../modules/orders.js';
import { env } from '../config/env.js';
import {
  fetchCashfreeKycStatus,
  fetchCashfreeRpdStatus,
  initiateKycSessionWithProvider,
  initiateReversePennyDropWithProvider,
  verifyCashfreeOrSandboxWebhookSignature,
} from '../modules/verification-providers.js';

export const accountRouter = Router();

function computeNameMatchScore(approvedName: string, beneficiaryName: string): number {
  const a = approvedName.trim().toLowerCase().replace(/\s+/g, ' ');
  const b = beneficiaryName.trim().toLowerCase().replace(/\s+/g, ' ');
  if (a === b) return 100;
  const setA = new Set(a.split(' '));
  const setB = new Set(b.split(' '));
  let overlap = 0;
  for (const t of setA) if (setB.has(t)) overlap++;
  return Math.round((overlap / Math.max(setA.size, setB.size, 1)) * 100);
}

async function applyKycDecision(params: {
  provider: string;
  eventId: string;
  providerRef: string;
  decision: 'APPROVED' | 'ACTION_REQUIRED' | 'RESTRICTED';
  verifiedLegalName?: string;
  reasonCode?: string;
  rawPayload: Record<string, unknown>;
  requestId: string;
}) {
  return prisma.$transaction(async (tx) => {
    const dup = await tx.partnerEvent.findUnique({
      where: { provider_eventId: { provider: params.provider, eventId: params.eventId } },
    });
    if (dup) return { deduplicated: true, status: dup.status };

    await tx.partnerEvent.create({
      data: {
        provider: params.provider,
        eventId: params.eventId,
        eventType: 'KYC_DECISION',
        payload: params.rawPayload as Prisma.InputJsonValue,
      },
    });

    const check = await tx.kycCheck.findUnique({ where: { providerRef: params.providerRef } });
    if (!check) throw new ApiError(404, 'CHECK_NOT_FOUND', 'Identity check not found');

    await tx.kycCheck.update({
      where: { id: check.id },
      data: {
        decision: params.decision,
        verifiedLegalName: params.verifiedLegalName ?? check.verifiedLegalName,
        reasonCode: params.reasonCode ?? null,
        decidedAt: new Date(),
      },
    });
    await tx.user.update({
      where: { id: check.userId },
      data: { kycStatus: params.decision, tradingRestricted: params.decision === 'RESTRICTED' },
    });
    await createNotification(tx, {
      userId: check.userId,
      title: `Identity verification ${params.decision}`,
      body:
        params.decision === 'APPROVED'
          ? 'KYC approved. You may now verify bank methods and trade.'
          : 'Action required on identity verification.',
      deepLink: '/account',
      category: 'SECURITY',
    });
    await recordAuditLog(tx, {
      requestId: params.requestId,
      actorRole: 'WEBHOOK',
      actorId: params.provider,
      action: 'KYC_DECISION_APPLIED',
      targetType: 'KycCheck',
      targetId: check.id,
      metadata: { decision: params.decision },
    });
    return { deduplicated: false, status: params.decision };
  });
}

async function applyBankVerificationResult(params: {
  provider: string;
  eventId: string;
  verificationId: string;
  status: 'VERIFIED' | 'FAILED' | 'EXPIRED';
  registeredName?: string;
  bankAccount?: string;
  ifsc?: string;
  upi?: string;
  providerRefId?: string;
  rawPayload: Record<string, unknown>;
  requestId: string;
}) {
  return prisma.$transaction(async (tx) => {
    const dup = await tx.partnerEvent.findUnique({
      where: { provider_eventId: { provider: params.provider, eventId: params.eventId } },
    });
    if (dup) return { deduplicated: true, status: dup.status };

    await tx.partnerEvent.create({
      data: {
        provider: params.provider,
        eventId: params.eventId,
        eventType: 'BANK_RPD_RESULT',
        payload: params.rawPayload as Prisma.InputJsonValue,
      },
    });

    const session = await tx.bankVerificationSession.findUnique({
      where: { verificationId: params.verificationId },
      include: { user: true },
    });
    if (!session) throw new ApiError(404, 'VERIFICATION_NOT_FOUND', 'Bank verification session not found');

    if (params.status !== 'VERIFIED') {
      await tx.bankVerificationSession.update({
        where: { id: session.id },
        data: { status: params.status, completedAt: new Date() },
      });
      return { deduplicated: false, status: params.status, payment_method: null };
    }

    const approvedKyc = await tx.kycCheck.findFirst({
      where: { userId: session.userId, decision: 'APPROVED' },
      orderBy: { decidedAt: 'desc' },
    });
    const kycLegalName = approvedKyc?.verifiedLegalName ?? session.user.displayName;
    const registeredName = (params.registeredName ?? session.requestedName).trim();
    const score = computeNameMatchScore(kycLegalName, registeredName);
    const highConfidence = score >= 80 && session.user.kycStatus === 'APPROVED';

    const identifierRaw =
      session.methodType === 'UPI' && params.upi
        ? params.upi.trim()
        : params.bankAccount && params.ifsc
          ? `${params.ifsc.trim()} / ${params.bankAccount.trim()}`
          : params.bankAccount?.trim() ?? params.upi?.trim() ?? `VERIFIED-${session.verificationId}`;

    const maskedAccount =
      session.methodType === 'UPI' && params.upi
        ? maskBankIdentifier(params.upi, 'UPI')
        : params.bankAccount
          ? maskBankIdentifier(params.bankAccount, session.methodType)
          : maskBankIdentifier(identifierRaw, session.methodType);

    let nextVersion = 1;
    let replacingExistingId: string | null = null;
    if (session.replaceMethodId) {
      const existing = await tx.paymentMethod.findUnique({ where: { id: session.replaceMethodId } });
      if (existing && existing.ownerId === session.userId) {
        nextVersion = existing.version + 1;
        replacingExistingId = existing.id;
      }
    }

    const method = await tx.paymentMethod.create({
      data: {
        ownerId: session.userId,
        methodType: session.methodType,
        beneficiaryName: registeredName,
        maskedAccount,
        accountDetailsEnc: encryptString(identifierRaw),
        providerToken: `${params.provider}-${session.verificationId}`,
        nameMatchScore: score,
        version: nextVersion,
        status: highConfidence ? 'ACTIVE' : 'REVIEW_REQUIRED',
      },
    });

    if (replacingExistingId) {
      await tx.paymentMethod.update({
        where: { id: replacingExistingId },
        data: { status: 'REPLACED', replacedById: method.id },
      });
      await tx.user.update({
        where: { id: session.userId },
        data: { withdrawalHoldUntil: new Date(Date.now() + 24 * 60 * 60 * 1000) },
      });
    }

    await tx.bankVerificationSession.update({
      where: { id: session.id },
      data: {
        status: highConfidence ? 'VERIFIED' : 'REVIEW_REQUIRED',
        providerRefId: params.providerRefId ?? session.providerRefId,
        verifiedBankAccountMask: params.bankAccount
          ? maskBankIdentifier(params.bankAccount, 'IMPS')
          : null,
        verifiedIfsc: params.ifsc ?? null,
        verifiedUpiMask: params.upi ? maskBankIdentifier(params.upi, 'UPI') : null,
        registeredName,
        nameMatchScore: score,
        paymentMethodId: method.id,
        completedAt: new Date(),
      },
    });

    await createNotification(tx, {
      userId: session.userId,
      title: highConfidence ? 'Bank method verified via ₹1 UPI QR' : 'Bank method queued for Ops review',
      body: highConfidence
        ? `${session.methodType} ${maskedAccount} verified (${registeredName}).`
        : `Name match score ${score}% requires Ops review in /ops.`,
      deepLink: '/account',
      category: 'SECURITY',
    });

    await recordAuditLog(tx, {
      requestId: params.requestId,
      actorRole: 'WEBHOOK',
      actorId: params.provider,
      action: 'BANK_RPD_COMPLETED',
      targetType: 'PaymentMethod',
      targetId: method.id,
      metadata: { verificationId: session.verificationId, score, status: method.status },
    });

    return {
      deduplicated: false,
      status: highConfidence ? 'VERIFIED' : 'REVIEW_REQUIRED',
      name_match_score: score,
      payment_method: {
        id: method.id,
        method_type: method.methodType,
        display_mask: method.maskedAccount,
        verified_owner_name: method.beneficiaryName,
        version: method.version,
        status: method.status,
      },
    };
  });
}

// KYC
accountRouter.get(
  '/kyc',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const checks = await prisma.kycCheck.findMany({
      where: { userId: actor.userId },
      orderBy: { createdAt: 'desc' },
    });
    res.json({
      kyc_status: actor.kycStatus,
      kyc_provider: env.KYC_PROVIDER,
      checks: checks.map((c) => ({
        id: c.id,
        provider: c.provider,
        provider_ref: c.providerRef,
        decision: c.decision,
        verified_legal_name: c.verifiedLegalName,
        reason_code: c.reasonCode,
        session_url: c.sessionUrl,
        created_at: c.createdAt.toISOString(),
        decided_at: c.decidedAt?.toISOString() ?? null,
      })),
    });
  })
);

accountRouter.post(
  '/kyc/session',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: actor.userId } });
    const parsed = z.object({ redirect_url: z.string().url().optional() }).parse(req.body ?? {});

    // PRD Page 11 Resilience: Do not create another verification session on repeated clicks
    const existingPending = await prisma.kycCheck.findFirst({
      where: { userId: actor.userId, decision: 'PENDING' },
      orderBy: { createdAt: 'desc' },
    });
    if (existingPending) {
      return res.status(200).json({
        check_id: existingPending.id,
        provider: existingPending.provider,
        provider_ref: existingPending.providerRef,
        status: 'PENDING',
        session_url: existingPending.sessionUrl,
        reused: true,
      });
    }

    const session = await initiateKycSessionWithProvider({
      userId: user.id,
      displayName: user.displayName,
      phone: user.phone,
      redirectUrl: parsed.redirect_url,
    });

    const check = await prisma.$transaction(async (tx) => {
      const created = await tx.kycCheck.create({
        data: {
          userId: actor.userId,
          provider: session.provider,
          providerRef: session.providerRef,
          sessionUrl: session.sessionUrl,
          redirectUrl: session.redirectUrl,
          decision: 'PENDING',
        },
      });
      await tx.user.update({ where: { id: actor.userId }, data: { kycStatus: 'PENDING' } });
      await recordAuditLog(tx, {
        requestId,
        actorRole: actor.role,
        actorId: actor.userId,
        action: 'KYC_SESSION_STARTED',
        targetType: 'KycCheck',
        targetId: created.id,
        metadata: { provider: session.provider },
      });
      return created;
    });
    res.status(201).json({
      check_id: check.id,
      provider: check.provider,
      provider_ref: check.providerRef,
      status: 'PENDING',
      session_url: check.sessionUrl,
    });
  })
);

accountRouter.get(
  '/kyc/status/:providerRef',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const check = await prisma.kycCheck.findUnique({
      where: { providerRef: String(req.params.providerRef) },
    });
    if (!check || check.userId !== actor.userId) {
      throw new ApiError(404, 'CHECK_NOT_FOUND', 'KYC check not found');
    }

    if (check.decision === 'PENDING' && check.provider === 'CASHFREE_DIGILOCKER') {
      const remote = await fetchCashfreeKycStatus(check.providerRef);
      if (remote.decision !== 'PENDING') {
        await applyKycDecision({
          provider: 'CASHFREE_DIGILOCKER',
          eventId: `poll_kyc_${check.providerRef}_${remote.decision}`,
          providerRef: check.providerRef,
          decision: remote.decision,
          verifiedLegalName: remote.verifiedLegalName,
          reasonCode: remote.reasonCode,
          rawPayload: remote as unknown as Record<string, unknown>,
          requestId,
        });
      }
    }

    const latest = await prisma.kycCheck.findUniqueOrThrow({ where: { id: check.id } });
    res.json({
      provider_ref: latest.providerRef,
      provider: latest.provider,
      decision: latest.decision,
      verified_legal_name: latest.verifiedLegalName,
      decided_at: latest.decidedAt?.toISOString() ?? null,
    });
  })
);

accountRouter.post(
  ['/kyc/simulate-approval', '/mock/kyc'],
  requireMember,
  asyncHandler(async (req, res) => {
    if (!env.SANDBOX_MODE) throw new ApiError(403, 'SANDBOX_ONLY', 'Disabled in production');
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const parsed = z
      .object({
        provider_ref: z.string(),
        decision: z.enum(['APPROVED', 'ACTION_REQUIRED', 'RESTRICTED']).default('APPROVED'),
        verified_legal_name: z.string().optional(),
      })
      .parse(req.body);

    const check = await prisma.kycCheck.findUnique({ where: { providerRef: parsed.provider_ref } });
    if (!check || check.userId !== actor.userId) {
      throw new ApiError(404, 'CHECK_NOT_FOUND', 'KYC session not found');
    }

    await prisma.$transaction(async (tx) => {
      await tx.kycCheck.update({
        where: { id: check.id },
        data: {
          decision: parsed.decision,
          verifiedLegalName: parsed.verified_legal_name ?? actor.displayName,
          decidedAt: new Date(),
        },
      });
      await tx.user.update({
        where: { id: actor.userId },
        data: { kycStatus: parsed.decision, tradingRestricted: parsed.decision === 'RESTRICTED' },
      });
      await recordAuditLog(tx, {
        requestId,
        actorRole: 'SANDBOX',
        actorId: actor.userId,
        action: 'KYC_SIMULATED',
        targetType: 'KycCheck',
        targetId: check.id,
        metadata: { decision: parsed.decision },
      });
    });

    res.json({ status: parsed.decision, provider_ref: parsed.provider_ref });
  })
);

accountRouter.post(
  ['/callbacks/kyc', '/webhooks/kyc'],
  asyncHandler(async (req, res) => {
    const requestId = reqId(req);
    const ts = req.header('x-webhook-timestamp');
    const sig = req.header('x-webhook-signature');
    const rawBody = (req as typeof req & { rawBody?: string }).rawBody ?? JSON.stringify(req.body);

    if (
      !verifyCashfreeOrSandboxWebhookSignature({
        timestamp: ts,
        signature: sig,
        rawBody,
        fallbackSecret: env.KYC_WEBHOOK_SECRET,
      })
    ) {
      throw new ApiError(401, 'INVALID_WEBHOOK_SIGNATURE', 'KYC callback verification failed');
    }

    const body = req.body as Record<string, unknown>;
    // Support Cashfree DigiLocker webhook envelope as well as flat payload
    if (typeof body.event_type === 'string' && body.data && typeof body.data === 'object') {
      const cfData = body.data as Record<string, unknown>;
      const verificationId = String(cfData.verification_id ?? '');
      const eventId = `cf_kyc_${String(cfData.reference_id ?? cfData.ref_id ?? verificationId)}_${body.event_type}`;
      const evt = body.event_type.toUpperCase();
      const decision: 'APPROVED' | 'ACTION_REQUIRED' | 'RESTRICTED' = evt.includes('SUCCESS')
        ? 'APPROVED'
        : 'ACTION_REQUIRED';
      const userDetails = (cfData.user_details ?? {}) as Record<string, unknown>;
      const legalName = typeof userDetails.name === 'string' ? userDetails.name : undefined;

      const out = await applyKycDecision({
        provider: 'CASHFREE_DIGILOCKER',
        eventId,
        providerRef: verificationId,
        decision,
        verifiedLegalName: legalName,
        reasonCode: evt,
        rawPayload: body,
        requestId,
      });
      return res.json(out);
    }

    const parsed = z
      .object({
        event_id: z.string(),
        provider_ref: z.string(),
        decision: z.enum(['APPROVED', 'ACTION_REQUIRED', 'RESTRICTED']),
        verified_legal_name: z.string().optional(),
      })
      .parse(body);

    const out = await applyKycDecision({
      provider: 'SANDBOX_KYC',
      eventId: parsed.event_id,
      providerRef: parsed.provider_ref,
      decision: parsed.decision,
      verifiedLegalName: parsed.verified_legal_name,
      rawPayload: parsed,
      requestId,
    });
    res.json(out);
  })
);

// Payment methods
accountRouter.get(
  '/payment-methods',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const methods = await prisma.paymentMethod.findMany({
      where: { ownerId: actor.userId },
      orderBy: { createdAt: 'desc' },
    });
    res.json({
      payment_methods: methods.map((m) => ({
        id: m.id,
        method_type: m.methodType,
        display_mask: m.maskedAccount,
        verified_owner_name: m.beneficiaryName,
        name_match_score: m.nameMatchScore,
        version: m.version,
        status: m.status,
      })),
    });
  })
);

accountRouter.post(
  '/payment-methods',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const parsed = z
      .object({
        method_type: z.enum(['UPI', 'IMPS', 'NEFT', 'RTGS']),
        beneficiary_name: z.string().min(2).max(100),
        account_details: z.string().min(4).max(120),
      })
      .parse(req.body);

    const check = await prisma.kycCheck.findFirst({
      where: { userId: actor.userId, decision: 'APPROVED' },
      orderBy: { decidedAt: 'desc' },
    });
    const score = computeNameMatchScore(check?.verifiedLegalName ?? actor.displayName, parsed.beneficiary_name);
    const status =
      !env.REQUIRE_KYC || (score >= 80 && actor.kycStatus === 'APPROVED')
        ? 'ACTIVE'
        : 'REVIEW_REQUIRED';

    const created = await prisma.paymentMethod.create({
      data: {
        ownerId: actor.userId,
        methodType: parsed.method_type,
        beneficiaryName: parsed.beneficiary_name.trim(),
        maskedAccount: maskBankIdentifier(parsed.account_details, parsed.method_type),
        accountDetailsEnc: encryptString(parsed.account_details.trim()),
        providerToken: generateOpaqueRef('PM', 6),
        nameMatchScore: score,
        version: 1,
        status,
      },
    });
    await recordAuditLog(prisma, {
      requestId,
      actorRole: actor.role,
      actorId: actor.userId,
      action: 'PAYMENT_METHOD_ADDED',
      targetType: 'PaymentMethod',
      targetId: created.id,
      metadata: { status, score },
    });

    res.status(201).json({
      payment_method: {
        id: created.id,
        method_type: created.methodType,
        display_mask: created.maskedAccount,
        verified_owner_name: created.beneficiaryName,
        version: created.version,
        status: created.status,
      },
    });
  })
);

// Reverse Penny Drop (RPD ₹1 UPI QR) Bank Verification
accountRouter.post(
  '/payment-methods/verify-init',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const parsed = z
      .object({
        method_type: z.enum(['UPI', 'IMPS', 'NEFT', 'RTGS']).default('UPI'),
        beneficiary_name: z.string().min(2).max(100).optional(),
        replace_method_id: z.string().optional(),
        challenge_id: z.string().optional(),
        redirect_url: z.string().url().optional(),
      })
      .parse(req.body ?? {});

    if (parsed.replace_method_id) {
      if (!parsed.challenge_id) {
        throw new ApiError(422, 'CHALLENGE_REQUIRED', 'Fresh security challenge required when replacing a bank method');
      }
      await prisma.$transaction(async (tx) => {
        await consumeVerifiedChallenge(tx, {
          userId: actor.userId,
          challengeId: parsed.challenge_id!,
          purpose: 'CHANGE_BANK_METHOD',
        });
      });
    }

    const user = await prisma.user.findUniqueOrThrow({ where: { id: actor.userId } });
    const verificationId = generateOpaqueRef('RPD', 6);
    const expectedName = parsed.beneficiary_name?.trim() || user.displayName;

    const rpd = await initiateReversePennyDropWithProvider({
      verificationId,
      expectedName,
      phone: user.phone,
      redirectUrl: parsed.redirect_url,
    });

    const expiresAt = new Date(Date.now() + 10 * 60_000);
    const session = await prisma.bankVerificationSession.create({
      data: {
        userId: actor.userId,
        verificationId,
        provider: rpd.provider,
        providerRefId: rpd.providerRefId,
        methodType: parsed.method_type as PaymentMethodType,
        requestedName: expectedName,
        replaceMethodId: parsed.replace_method_id ?? null,
        qrDataUrl: rpd.qrDataUrl,
        upiIntentUrl: rpd.upiIntentUrl,
        pennyDropUrl: rpd.pennyDropUrl,
        status: 'PENDING',
        expiresAt,
      },
    });

    await recordAuditLog(prisma, {
      requestId,
      actorRole: actor.role,
      actorId: actor.userId,
      action: 'BANK_RPD_INITIATED',
      targetType: 'BankVerificationSession',
      targetId: session.id,
      metadata: { verificationId, provider: rpd.provider, methodType: parsed.method_type },
    });

    res.status(201).json({
      id: session.id,
      verification_id: session.verificationId,
      provider: session.provider,
      method_type: session.methodType,
      status: session.status,
      qr_data_url: session.qrDataUrl,
      upi_intent_url: session.upiIntentUrl,
      penny_drop_url: session.pennyDropUrl,
      expires_at: session.expiresAt.toISOString(),
    });
  })
);

accountRouter.get(
  '/payment-methods/verify-status/:verificationId',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const session = await prisma.bankVerificationSession.findUnique({
      where: { verificationId: String(req.params.verificationId) },
    });
    if (!session || session.userId !== actor.userId) {
      throw new ApiError(404, 'VERIFICATION_NOT_FOUND', 'Verification session not found');
    }

    if (session.status === 'PENDING' && session.provider === 'CASHFREE_RPD') {
      const remote = await fetchCashfreeRpdStatus(session.verificationId);
      if (remote.status !== 'PENDING') {
        await applyBankVerificationResult({
          provider: 'CASHFREE_RPD',
          eventId: `poll_rpd_${session.verificationId}_${remote.status}`,
          verificationId: session.verificationId,
          status: remote.status,
          registeredName: remote.nameAtBank,
          bankAccount: remote.bankAccount,
          ifsc: remote.ifsc,
          upi: remote.upi,
          providerRefId: remote.refId,
          rawPayload: remote as unknown as Record<string, unknown>,
          requestId,
        });
      }
    }

    const latest = await prisma.bankVerificationSession.findUniqueOrThrow({ where: { id: session.id } });
    res.json({
      verification_id: latest.verificationId,
      provider: latest.provider,
      method_type: latest.methodType,
      status: latest.status,
      registered_name: latest.registeredName,
      name_match_score: latest.nameMatchScore,
      verified_bank_mask: latest.verifiedBankAccountMask,
      verified_ifsc: latest.verifiedIfsc,
      verified_upi_mask: latest.verifiedUpiMask,
      payment_method_id: latest.paymentMethodId,
      expires_at: latest.expiresAt.toISOString(),
    });
  })
);

accountRouter.post(
  '/mock/bank-verify',
  requireMember,
  asyncHandler(async (req, res) => {
    if (!env.SANDBOX_MODE) throw new ApiError(403, 'SANDBOX_ONLY', 'Sandbox mode only');
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const parsed = z
      .object({
        verification_id: z.string().min(4),
        registered_name: z.string().min(2).max(100).optional(),
        upi: z.string().optional(),
        bank_account: z.string().optional(),
        ifsc: z.string().optional(),
        outcome: z.enum(['VERIFIED', 'FAILED']).default('VERIFIED'),
      })
      .parse(req.body);

    const session = await prisma.bankVerificationSession.findUnique({
      where: { verificationId: parsed.verification_id },
    });
    if (!session || session.userId !== actor.userId) {
      throw new ApiError(404, 'VERIFICATION_NOT_FOUND', 'Verification session not found');
    }

    const out = await applyBankVerificationResult({
      provider: 'SANDBOX_RPD',
      eventId: `mock_rpd_${session.verificationId}_${Date.now()}`,
      verificationId: session.verificationId,
      status: parsed.outcome,
      registeredName: parsed.registered_name ?? session.requestedName,
      upi:
        parsed.upi ??
        (session.methodType === 'UPI'
          ? `${actor.displayName.toLowerCase().replace(/[^a-z0-9]/g, '.').replace(/\.+/g, '.')}@okaxis`
          : undefined),
      bankAccount: parsed.bank_account ?? '50100987654321',
      ifsc: parsed.ifsc ?? 'HDFC0000240',
      providerRefId: session.providerRefId ?? undefined,
      rawPayload: parsed,
      requestId,
    });
    res.json(out);
  })
);

accountRouter.post(
  '/webhooks/bank-verification',
  asyncHandler(async (req, res) => {
    const requestId = reqId(req);
    const ts = req.header('x-webhook-timestamp');
    const sig = req.header('x-webhook-signature');
    const rawBody = (req as typeof req & { rawBody?: string }).rawBody ?? JSON.stringify(req.body);

    if (
      !verifyCashfreeOrSandboxWebhookSignature({
        timestamp: ts,
        signature: sig,
        rawBody,
        fallbackSecret: env.KYC_WEBHOOK_SECRET,
      })
    ) {
      throw new ApiError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Bank verification webhook signature invalid');
    }

    const body = req.body as Record<string, unknown>;
    if (typeof body.event_type === 'string' && body.data && typeof body.data === 'object') {
      const cf = body.data as Record<string, unknown>;
      const evt = body.event_type.toUpperCase();
      const status: 'VERIFIED' | 'FAILED' | 'EXPIRED' = evt.includes('SUCCESS')
        ? 'VERIFIED'
        : evt.includes('EXPIRED')
          ? 'EXPIRED'
          : 'FAILED';
      const verificationId = String(cf.verification_id ?? '');
      const eventId = `cf_rpd_${String(cf.ref_id ?? verificationId)}_${evt}`;

      const out = await applyBankVerificationResult({
        provider: 'CASHFREE_RPD',
        eventId,
        verificationId,
        status,
        registeredName: typeof cf.name_at_bank === 'string' ? cf.name_at_bank : undefined,
        bankAccount: typeof cf.bank_account === 'string' ? cf.bank_account : undefined,
        ifsc: typeof cf.ifsc === 'string' ? cf.ifsc : undefined,
        upi: typeof cf.upi === 'string' ? cf.upi : undefined,
        providerRefId: cf.ref_id ? String(cf.ref_id) : undefined,
        rawPayload: body,
        requestId,
      });
      return res.json(out);
    }

    const parsed = z
      .object({
        event_id: z.string(),
        verification_id: z.string(),
        status: z.enum(['VERIFIED', 'FAILED', 'EXPIRED']),
        registered_name: z.string().optional(),
        bank_account: z.string().optional(),
        ifsc: z.string().optional(),
        upi: z.string().optional(),
      })
      .parse(body);

    const out = await applyBankVerificationResult({
      provider: 'BANK_VERIFY_WEBHOOK',
      eventId: parsed.event_id,
      verificationId: parsed.verification_id,
      status: parsed.status,
      registeredName: parsed.registered_name,
      bankAccount: parsed.bank_account,
      ifsc: parsed.ifsc,
      upi: parsed.upi,
      rawPayload: body,
      requestId,
    });
    res.json(out);
  })
);

accountRouter.post(
  '/payment-methods/:id/replace',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const parsed = z
      .object({
        beneficiary_name: z.string().min(2).max(100),
        account_details: z.string().min(4).max(120),
        challenge_id: z.string().min(4),
      })
      .parse(req.body);

    const existing = await prisma.paymentMethod.findUnique({ where: { id: String(req.params.id) } });
    if (!existing || existing.ownerId !== actor.userId) {
      throw new ApiError(404, 'PAYMENT_METHOD_NOT_FOUND', 'Payment method not found');
    }

    const approvedKyc = await prisma.kycCheck.findFirst({
      where: { userId: actor.userId, decision: 'APPROVED' },
      orderBy: { decidedAt: 'desc' },
    });
    const score = computeNameMatchScore(approvedKyc?.verifiedLegalName ?? actor.displayName, parsed.beneficiary_name);
    const replacement = await prisma.$transaction(async (tx) => {
      await consumeVerifiedChallenge(tx, {
        userId: actor.userId,
        challengeId: parsed.challenge_id,
        purpose: 'CHANGE_BANK_METHOD',
      });
      const next = await tx.paymentMethod.create({
        data: {
          ownerId: actor.userId,
          methodType: existing.methodType,
          beneficiaryName: parsed.beneficiary_name.trim(),
          maskedAccount: maskBankIdentifier(parsed.account_details, existing.methodType),
          accountDetailsEnc: encryptString(parsed.account_details.trim()),
          providerToken: generateOpaqueRef('PM', 6),
          nameMatchScore: score,
          version: existing.version + 1,
          status:
            !env.REQUIRE_KYC || (score >= 80 && actor.kycStatus === 'APPROVED')
              ? 'ACTIVE'
              : 'REVIEW_REQUIRED',
        },
      });
      await tx.paymentMethod.update({
        where: { id: existing.id },
        data: { status: 'REPLACED', replacedById: next.id },
      });
      await tx.user.update({
        where: { id: actor.userId },
        data: { withdrawalHoldUntil: new Date(Date.now() + 24 * 60 * 60 * 1000) },
      });
      await createNotification(tx, {
        userId: actor.userId,
        title: 'Bank method replaced',
        body: `Method ${existing.maskedAccount} replaced with ${next.maskedAccount}. Existing orders unchanged; 24h withdrawal hold applied.`,
        deepLink: '/account',
        category: 'SECURITY',
      });
      await recordAuditLog(tx, {
        requestId,
        actorRole: actor.role,
        actorId: actor.userId,
        action: 'PAYMENT_METHOD_REPLACED',
        targetType: 'PaymentMethod',
        targetId: next.id,
        metadata: { oldId: existing.id, oldVer: existing.version, newVer: next.version },
      });
      return next;
    });

    res.json({
      replaced_id: existing.id,
      payment_method: {
        id: replacement.id,
        method_type: replacement.methodType,
        display_mask: replacement.maskedAccount,
        version: replacement.version,
        status: replacement.status,
      },
    });
  })
);

accountRouter.post(
  '/payment-methods/:id/compromise',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const { reason } = z.object({ reason: z.string().min(4).max(200) }).parse(req.body);

    const method = await prisma.paymentMethod.findUnique({ where: { id: String(req.params.id) } });
    if (!method || method.ownerId !== actor.userId) {
      throw new ApiError(404, 'PAYMENT_METHOD_NOT_FOUND', 'Payment method not found');
    }

    const frozenCount = await prisma.$transaction(async (tx) => {
      await tx.paymentMethod.update({
        where: { id: method.id },
        data: { status: 'COMPROMISED', compromiseReason: reason.trim() },
      });
      const affected = await tx.order.findMany({
        where: {
          OR: [{ sellerMethodId: method.id }, { buyerMethodId: method.id }],
          state: { in: ['LOCK_PENDING', 'AWAITING_PAYMENT', 'PAYMENT_REVIEW', 'PAID_CLAIMED'] },
        },
      });
      for (const ord of affected) {
        await tx.order.update({
          where: { id: ord.id },
          data: { state: 'DISPUTED', frozenByDispute: true, version: { increment: 1 } },
        });
        await tx.orderMessage.create({
          data: {
            orderId: ord.id,
            senderRole: 'SYSTEM',
            body: `Order frozen for review after participant reported bank method compromise.`,
          },
        });
        const counterpartyId = ord.buyerId === actor.userId ? ord.sellerId : ord.buyerId;
        await createNotification(tx, {
          userId: counterpartyId,
          title: `Order ${ord.publicOrderId} frozen for review`,
          body: 'Counterparty reported a compromised payment method; operations review required.',
          deepLink: `/orders/${ord.id}`,
          category: 'SECURITY',
        });
      }
      await recordAuditLog(tx, {
        requestId,
        actorRole: actor.role,
        actorId: actor.userId,
        action: 'PAYMENT_METHOD_COMPROMISED',
        targetType: 'PaymentMethod',
        targetId: method.id,
        reason,
      });
      return affected.length;
    });

    res.json({ status: 'COMPROMISED', frozen_orders: frozenCount });
  })
);

// Buyer limits & onboarding
accountRouter.get(
  '/buyer-profile',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const user = await prisma.user.findUniqueOrThrow({ where: { id: actor.userId } });
    const startOfDay = new Date();
    startOfDay.setUTCHours(0, 0, 0, 0);

    const [todayOrders, openCount] = await Promise.all([
      prisma.order.findMany({
        where: {
          buyerId: user.id,
          createdAt: { gte: startOfDay },
          state: { notIn: ['CANCELLED', 'LOCK_FAILED'] },
        },
        select: { grossPaise: true },
      }),
      prisma.order.count({
        where: {
          buyerId: user.id,
          state: { in: OPEN_ORDER_STATES },
        },
      }),
    ]);

    const usedPaise = todayOrders.reduce((a, o) => a + o.grossPaise, 0n);
    const remPaise = user.dailyExposurePaise > usedPaise ? user.dailyExposurePaise - usedPaise : 0n;

    res.json({
      buyer_profile: {
        approval_status: user.role === 'BUYER' || user.role === 'ADMIN' ? 'APPROVED' : 'NOT_APPLIED',
        daily_exposure_inr: (Number(user.dailyExposurePaise) / 100).toFixed(2),
        used_exposure_inr: (Number(usedPaise) / 100).toFixed(2),
        remaining_exposure_inr: (Number(remPaise) / 100).toFixed(2),
        max_open_orders: user.maxOpenOrders,
        current_open_orders: openCount,
        permitted_methods: user.permittedMethods,
      },
    });
  })
);

accountRouter.post(
  '/buyer-profile/apply',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    if (env.REQUIRE_KYC && actor.kycStatus !== 'APPROVED') {
      throw new ApiError(403, 'KYC_REQUIRED', 'Approve KYC before applying for Buyer status');
    }
    const { permitted_methods } = z
      .object({ permitted_methods: z.array(z.enum(['UPI', 'IMPS', 'NEFT', 'RTGS'])).min(1) })
      .parse(req.body);
    await prisma.user.update({
      where: { id: actor.userId },
      data: { permittedMethods: permitted_methods },
    });
    res.status(201).json({ approval_status: 'PENDING_REVIEW', permitted_methods });
  })
);

accountRouter.post(
  '/profile/alias',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const { alias } = z
      .object({
        alias: z
          .string()
          .trim()
          .min(3)
          .max(24)
          .regex(/^[a-zA-Z0-9_-]+$/, 'Alias may contain letters, numbers, underscores, or hyphens'),
      })
      .parse(req.body);
    await prisma.user.update({
      where: { id: actor.userId },
      data: { publicAlias: alias },
    });
    res.json({ public_alias: alias });
  })
);
