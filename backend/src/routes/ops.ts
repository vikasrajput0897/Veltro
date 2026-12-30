import { Router } from 'express';
import { OrderState, Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../db/prisma.js';
import { ApiError, asyncHandler, reqId } from '../http/errors.js';
import { buildPaginationMeta, parsePagination } from '../http/pagination.js';
import {
  clearStaffCookies,
  createSessionTokens,
  requireStaff,
  revokeSession,
  rotateRefreshToken,
  setStaffCookies,
  STAFF_ROLES,
  type AuthedRequest,
} from '../auth/session.js';
import { STAFF_REFRESH_COOKIE } from '../security/jwt.js';
import {
  clearRateLimitKeys,
  enforceRateLimit,
  ensureNotRateLimited,
  extractClientIp,
  extractDeviceId,
  incrementRateLimit,
} from '../http/rate-limit.js';
import { generateOpaqueRef, signHmacSha256, verifyHmacSha256, verifyPassword } from '../security/crypto.js';
import { createNotification, recordAuditLog } from '../modules/audit.js';
import { areAllLaunchGatesSigned, getActivePlatformConfig, type LaunchGate } from '../modules/config.js';
import { getProviderReadinessSummary, env } from '../config/env.js';
import { formatInrFromPaise, formatUsdt, parseUsdtToUnits } from '../domain/money.js';
import { postBalancedJournal, systemAccountKey, userAccountKey } from '../domain/ledger.js';
import { approveCaseOutcomeService, proposeCaseOutcomeService } from '../modules/disputes.js';
import { approveNoPaymentUnlockService, OPEN_ORDER_STATES } from '../modules/orders.js';
import { computeReconciliationSnapshot } from '../modules/outbox.js';
import { getTronWalletBalances } from '../modules/tron.js';
import { buildCsv } from '../modules/csv.js';
import { formatUtcAndIst } from '../modules/receipts.js';

export const opsRouter = Router();

// Staff Auth
opsRouter.post(
  '/auth/login',
  asyncHandler(async (req, res) => {
    const requestId = reqId(req);
    const ip = extractClientIp(req);
    const deviceId = extractDeviceId(req);
    const parsed = z
      .object({ identifier: z.string().min(3), password: z.string().min(1) })
      .parse({
        identifier: req.body?.email ?? req.body?.phone ?? req.body?.identifier,
        password: req.body?.password,
      });

    const idNorm = parsed.identifier.trim().toLowerCase();
    const failedDims = [
      { key: `staff-login:dev:${deviceId}`, limit: 15, windowSeconds: 300 },
      { key: `staff-login:id:${idNorm}`, limit: 10, windowSeconds: 300 },
    ];
    await enforceRateLimit([{ key: `staff-login:ip:${ip}`, limit: 60, windowSeconds: 300 }]);
    await ensureNotRateLimited(failedDims);

    const user = await prisma.user.findFirst({
      where: {
        OR: [{ email: idNorm }, { phone: parsed.identifier.trim() }],
        role: { in: STAFF_ROLES },
      },
    });
    if (!user || user.status !== 'ACTIVE' || !verifyPassword(parsed.password, user.passwordHash)) {
      incrementRateLimit(failedDims);
      throw new ApiError(401, 'INVALID_STAFF_CREDENTIALS', 'Invalid staff credentials');
    }
    clearRateLimitKeys([`staff-login:id:${idNorm}`]);

    const tokens = await createSessionTokens({
      userId: user.id,
      role: user.role,
      tokenVersion: user.tokenVersion,
      audience: 'OPS',
      deviceLabel: deviceId,
      ipAddress: ip,
      userAgent: req.header('user-agent') ?? 'unknown',
    });
    await recordAuditLog(prisma, {
      requestId,
      actorRole: user.role,
      actorId: user.id,
      action: 'STAFF_LOGIN',
      targetType: 'User',
      targetId: user.id,
    });
    setStaffCookies(res, tokens.accessToken, tokens.refreshToken);

    res.json({
      staff: {
        id: user.id,
        staff_ref: user.publicRef,
        email: user.email,
        display_name: user.displayName,
        role: user.role,
      },
      access_token: tokens.accessToken,
      refresh_token: tokens.refreshToken,
    });
  })
);

opsRouter.post(
  '/auth/refresh',
  asyncHandler(async (req, res) => {
    const rt = (req.body?.refresh_token as string | undefined) ?? (req.cookies?.[STAFF_REFRESH_COOKIE] as string | undefined) ?? '';
    if (!rt) {
      clearStaffCookies(res);
      throw new ApiError(401, 'MISSING_REFRESH_TOKEN', 'Staff refresh token required');
    }
    try {
      const rotated = await rotateRefreshToken(rt, 'OPS');
      setStaffCookies(res, rotated.accessToken, rotated.refreshToken);
      res.json({ access_token: rotated.accessToken, refresh_token: rotated.refreshToken, role: rotated.user.role });
    } catch (err) {
      clearStaffCookies(res);
      throw err;
    }
  })
);

opsRouter.post(
  '/auth/logout',
  requireStaff(),
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    await revokeSession(actor.sessionId);
    clearStaffCookies(res);
    res.json({ signed_out: true });
  })
);

opsRouter.get(
  '/auth/me',
  requireStaff(),
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    res.json({
      staff: {
        id: actor.userId,
        staff_ref: actor.publicRef,
        email: actor.email,
        display_name: actor.displayName,
        role: actor.role,
      },
    });
  })
);

// Overview KPIs
opsRouter.get(
  '/overview',
  requireStaff(),
  asyncHandler(async (_req, res) => {
    const now = new Date();
    const cfg = await getActivePlatformConfig();

    const [
      activeOrders,
      overduePayments,
      disputedOrders,
      withdrawalBacklog,
      openExceptions,
      allOrders,
      completedOrders,
      disputesTotal,
      releasedOrders,
      agedHolds,
      outboxBacklog,
      quotesTotal,
      confirmedHoldsTotal,
      oldestOpenCase,
      latestRecon,
    ] = await Promise.all([
      prisma.order.count({
        where: { state: { in: OPEN_ORDER_STATES } },
      }),
      prisma.order.count({ where: { state: { in: ['AWAITING_PAYMENT', 'PAYMENT_REVIEW'] }, deadline: { lt: now } } }),
      prisma.order.findMany({ where: { state: 'DISPUTED' }, select: { expectedPaise: true, reservedUnits: true } }),
      prisma.withdrawalRequest.count({ where: { status: { in: ['RESERVED', 'DISPATCHING', 'BROADCAST'] } } }),
      prisma.treasuryException.count({ where: { status: { in: ['OPEN', 'INVESTIGATING'] } } }),
      prisma.order.count(),
      prisma.order.count({ where: { state: 'COMPLETED' } }),
      prisma.disputeCase.count(),
      prisma.order.findMany({
        where: { state: 'COMPLETED', paidReportedAt: { not: null }, completedAt: { not: null } },
        select: { paidReportedAt: true, completedAt: true },
        take: 100,
      }),
      prisma.order.count({
        where: {
          state: { in: OPEN_ORDER_STATES },
          createdAt: { lt: new Date(now.getTime() - 60 * 60_000) },
        },
      }),
      prisma.outboxEvent.count({ where: { status: { in: ['PENDING', 'FAILED'] } } }),
      prisma.quote.count(),
      prisma.order.count({ where: { holdConfirmedAt: { not: null } } }),
      prisma.disputeCase.findFirst({
        where: { status: { in: ['OPEN', 'UNDER_REVIEW', 'PENDING_APPROVAL', 'ESCALATED'] } },
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true },
      }),
      prisma.reconciliationSnapshot.findFirst({ orderBy: { createdAt: 'desc' } }),
    ]);

    const disputedPaise = disputedOrders.reduce((a, o) => a + o.expectedPaise, 0n);
    const disputedUnits = disputedOrders.reduce((a, o) => a + o.reservedUnits, 0n);
    const durations = releasedOrders
      .map((o) => Math.max(0, Math.round((o.completedAt!.getTime() - o.paidReportedAt!.getTime()) / 1000)))
      .sort((a, b) => a - b);

    res.json({
      cards: {
        active_orders: activeOrders,
        overdue_payments: overduePayments,
        disputed_value_inr: formatInrFromPaise(disputedPaise),
        disputed_usdt: formatUsdt(disputedUnits, 2),
        withdrawal_backlog: withdrawalBacklog,
        unmatched_balances: openExceptions,
      },
      pilot_metrics: {
        completion_ratio_pct: allOrders > 0 ? Math.round((completedOrders / allOrders) * 1000) / 10 : 0,
        disputes_per_100_orders: allOrders > 0 ? Math.round((disputesTotal / allOrders) * 1000) / 10 : 0,
        disputes_per_100_holds: confirmedHoldsTotal > 0 ? Math.round((disputesTotal / confirmedHoldsTotal) * 1000) / 10 : 0,
        median_reported_to_release_sec: durations.length > 0 ? durations[Math.floor(durations.length / 2)] : 0,
        aged_holds_gt_1h: agedHolds,
        quotes_created: quotesTotal,
        confirmed_holds: confirmedHoldsTotal,
        completed_trades: completedOrders,
        oldest_open_case_minutes: oldestOpenCase
          ? Math.max(0, Math.round((now.getTime() - oldestOpenCase.createdAt.getTime()) / 60_000))
          : 0,
        ledger_diff_usdt: latestRecon ? formatUsdt(latestRecon.differenceUnits, 6) : '0.000000',
      },
      system_health: {
        data_freshness: now.toISOString(),
        postgres: 'HEALTHY',
        custody_partner: cfg.sandboxMode ? 'SANDBOX_HEALTHY' : 'LIVE_HEALTHY',
        outbox_backlog: outboxBacklog,
        onboarding_paused: cfg.onboardingPaused,
        trading_paused: cfg.tradingPaused,
        deposits_paused: cfg.depositsPaused,
        releases_paused: cfg.releasesPaused,
        withdrawals_paused: cfg.withdrawalsPaused,
        sandbox_mode: cfg.sandboxMode,
        live_trading_enabled: cfg.liveTradingEnabled,
      },
      providers: getProviderReadinessSummary(),
    });
  })
);

// Support & Orders (Read-only masked view + resend alert + create case, NO release)
opsRouter.get(
  '/orders',
  requireStaff(),
  asyncHandler(async (req, res) => {
    const q = String(req.query.q ?? '').trim();
    const filter = String(req.query.filter ?? '');
    const { page, limit, skip } = parsePagination(req.query, { limit: 20, maxLimit: 50 });
    const now = new Date();

    const whereClause: Prisma.OrderWhereInput = {
      ...(filter === 'overdue'
        ? { state: { in: ['AWAITING_PAYMENT', 'PAYMENT_REVIEW'] }, deadline: { lt: now } }
        : filter === 'review'
          ? { state: 'PAYMENT_REVIEW' }
          : filter === 'active'
            ? { state: { in: OPEN_ORDER_STATES } }
            : {}),
      ...(q
        ? {
            OR: [
              { publicOrderId: { contains: q, mode: 'insensitive' } },
              { id: { contains: q, mode: 'insensitive' } },
              { buyer: { publicRef: { contains: q, mode: 'insensitive' } } },
              { seller: { publicRef: { contains: q, mode: 'insensitive' } } },
            ],
          }
        : {}),
    };

    const [orders, totalOrders] = await Promise.all([
      prisma.order.findMany({
        where: whereClause,
        include: {
          buyer: { select: { publicRef: true, kycStatus: true } },
          seller: { select: { publicRef: true, kycStatus: true } },
          paymentClaim: { select: { bankRefMask: true, reportedAt: true } },
          messages: { orderBy: { createdAt: 'asc' }, take: 30 },
          disputes: { select: { id: true, caseRef: true, status: true, reason: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      prisma.order.count({ where: whereClause }),
    ]);

    res.json({
      orders: orders.map((o) => {
        const snap = (o.snapshotJson ?? {}) as Record<string, unknown>;
        return {
          id: o.id,
          order_id: o.publicOrderId,
          state: o.state,
          version: o.version,
          buyer_ref: o.buyer.publicRef,
          buyer_kyc: o.buyer.kycStatus,
          seller_ref: o.seller.publicRef,
          seller_kyc: o.seller.kycStatus,
          quantity: formatUsdt(o.quantityUnits, 2),
          expected_inr: formatInrFromPaise(o.expectedPaise),
          payment_method_type: snap.paymentMethodType ?? null,
          seller_bank_mask: snap.sellerReceivingMask ?? null,
          buyer_bank_mask: snap.buyerPayingMask ?? null,
          payment_ref_mask: o.paymentClaim?.bankRefMask ?? null,
          payment_reported_at: o.paymentClaim?.reportedAt?.toISOString() ?? null,
          deadline: o.deadline?.toISOString() ?? null,
          disputes: o.disputes,
          events: o.messages.map((m) => ({
            id: m.id,
            sender_role: m.senderRole,
            body: m.body,
            created_at: m.createdAt.toISOString(),
          })),
          created_at: o.createdAt.toISOString(),
        };
      }),
      pagination: buildPaginationMeta(page, limit, totalOrders),
    });
  })
);

opsRouter.post(
  '/orders',
  requireStaff(),
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const parsed = z
      .object({
        action: z.enum(['RESEND_ALERT', 'CREATE_CASE']),
        order_id: z.string().min(4),
        reason: z.string().min(4).max(400),
        category: z
          .enum(['MISSING_CREDIT', 'WRONG_AMOUNT', 'NAME_MISMATCH', 'PAID_UNRELEASED', 'LATE_TRANSFER', 'SUSPECTED_FRAUD', 'OTHER'])
          .default('OTHER'),
      })
      .parse(req.body);

    const order = await prisma.order.findFirst({
      where: { OR: [{ id: parsed.order_id }, { publicOrderId: parsed.order_id }] },
    });
    if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');

    if (parsed.action === 'RESEND_ALERT') {
      await createNotification(prisma, {
        userId: order.state === 'AWAITING_PAYMENT' ? order.buyerId : order.sellerId,
        title: `Action reminder on ${order.publicOrderId}`,
        body: parsed.reason,
        deepLink: `/orders/${order.id}`,
        category: 'SUPPORT',
      });
      await recordAuditLog(prisma, {
        requestId,
        actorRole: actor.role,
        actorId: actor.userId,
        action: 'SUPPORT_RESENT_ALERT',
        targetType: 'Order',
        targetId: order.id,
        reason: parsed.reason,
      });
      return res.json({ alert_sent: true });
    }

    const dispute = await prisma.disputeCase.create({
      data: {
        caseRef: generateOpaqueRef('CASE', 5),
        orderId: order.id,
        openedById: actor.userId,
        reason: parsed.category,
        narrative: parsed.reason,
        isLinkedIncident: ['COMPLETED', 'CANCELLED', 'RELEASE_PENDING', 'UNLOCK_PENDING'].includes(order.state),
        amountPaise: order.expectedPaise,
        responseDeadline: new Date(Date.now() + 15 * 60_000),
        nextUpdateAt: new Date(Date.now() + 4 * 60 * 60_000),
      },
    });
    await recordAuditLog(prisma, {
      requestId,
      actorRole: actor.role,
      actorId: actor.userId,
      action: 'SUPPORT_CREATED_CASE',
      targetType: 'DisputeCase',
      targetId: dispute.id,
      reason: parsed.reason,
    });
    res.status(201).json({ case_ref: dispute.caseRef, id: dispute.id });
  })
);

// Documented no-payment check unlock (PAYMENT_REVIEW -> UNLOCK_PENDING -> CANCELLED; Support gets 403)
opsRouter.post(
  '/orders/:id/no-payment-unlock',
  requireStaff(['COMPLIANCE', 'TREASURY', 'ADMIN']),
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const parsed = z
      .object({
        check_notes: z.string().min(10).max(1000),
        expected_version: z.number().int().positive(),
      })
      .parse(req.body);

    const target = await prisma.order.findFirst({
      where: { OR: [{ id: String(req.params.id) }, { publicOrderId: String(req.params.id) }] },
      select: { id: true },
    });
    if (!target) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');

    const updated = await approveNoPaymentUnlockService({
      orderId: target.id,
      staffId: actor.userId,
      staffRole: actor.role,
      checkNotes: parsed.check_notes,
      expectedVersion: parsed.expected_version,
      requestId,
    });
    res.json({ id: updated.id, order_id: updated.publicOrderId, state: updated.state, version: updated.version });
  })
);

// Disputes Queue & Dual-Control
opsRouter.get(
  '/cases',
  requireStaff(),
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const sort = String(req.query.sort ?? 'age');
    const { page, limit, skip } = parsePagination(req.query, { limit: 20, maxLimit: 50 });
    const now = new Date();

    await prisma.disputeCase.updateMany({
      where: { status: { in: ['OPEN', 'UNDER_REVIEW'] }, responseDeadline: { lt: now }, escalatedAt: null },
      data: { status: 'ESCALATED', escalatedAt: now, priority: 1 },
    });

    const orderBy =
      sort === 'amount'
        ? [{ amountPaise: 'desc' as const }, { createdAt: 'asc' as const }]
        : sort === 'risk'
          ? [{ riskScore: 'desc' as const }, { priority: 'asc' as const }]
          : [{ priority: 'asc' as const }, { createdAt: 'asc' as const }];

    const [cases, totalCases] = await Promise.all([
      prisma.disputeCase.findMany({
        orderBy,
        include: {
          order: {
            select: {
              id: true,
              publicOrderId: true,
              state: true,
              version: true,
              quantityUnits: true,
              reservedUnits: true,
              holdPartnerRef: true,
              releasePartnerRef: true,
              frozenByDispute: true,
              paidReportedAt: true,
              createdAt: true,
              buyer: { select: { publicRef: true } },
              seller: { select: { publicRef: true } },
              paymentClaim: { select: { bankRefMask: true, reportedAt: true } },
              paymentProofs: {
                orderBy: { createdAt: 'desc' },
                select: {
                  id: true,
                  originalFilename: true,
                  mimeType: true,
                  sizeBytes: true,
                  scanState: true,
                  createdAt: true,
                },
              },
              messages: { orderBy: { createdAt: 'asc' }, take: 40 },
            },
          },
          reviewer: { select: { id: true, publicRef: true, displayName: true } },
          approver: { select: { id: true, publicRef: true, displayName: true } },
          evidenceFiles: {
            select: {
              id: true,
              originalFilename: true,
              mimeType: true,
              sizeBytes: true,
              scanState: true,
              createdAt: true,
            },
          },
        },
        skip,
        take: limit,
      }),
      prisma.disputeCase.count(),
    ]);

    res.json({
      cases: cases.map((c) => {
        const createdTimes = formatUtcAndIst(c.createdAt);
        return {
          id: c.id,
          case_ref: c.caseRef,
          reason: c.reason,
          status: c.status,
          priority: c.priority,
          risk_score: c.riskScore,
          is_linked_incident: c.isLinkedIncident,
          narrative: c.narrative,
          reference: c.reference,
          amount_inr: formatInrFromPaise(c.amountPaise),
          created_at: c.createdAt.toISOString(),
          created_utc: createdTimes.utc,
          created_ist: createdTimes.ist,
          response_deadline: c.responseDeadline.toISOString(),
          next_update_at: c.nextUpdateAt?.toISOString() ?? null,
          proposal_invalidated_at: c.proposalInvalidatedAt?.toISOString() ?? null,
          invalidation_reason: c.invalidationReason,
          escalated_at: c.escalatedAt?.toISOString() ?? null,
          proposed_outcome: c.proposedOutcome,
          proposed_notes: c.proposedNotes,
          reviewer: c.reviewer ? { id: c.reviewer.id, ref: c.reviewer.publicRef, name: c.reviewer.displayName } : null,
          approver: c.approver ? { id: c.approver.id, ref: c.approver.publicRef, name: c.approver.displayName } : null,
          resolution_summary: c.resolutionSummary,
          appeal_instructions: c.appealInstructions,
          payment_state: c.order.paymentClaim
            ? {
                status: 'REPORTED',
                bank_ref_mask: c.order.paymentClaim.bankRefMask,
                reported_at: c.order.paymentClaim.reportedAt.toISOString(),
              }
            : { status: 'NOT_REPORTED', bank_ref_mask: null, reported_at: null },
          custody_state: {
            hold_partner_ref: c.order.holdPartnerRef,
            release_partner_ref: c.order.releasePartnerRef,
            frozen_by_dispute: c.order.frozenByDispute,
            reserved_usdt: formatUsdt(c.order.reservedUnits, 2),
          },
          order: {
            id: c.order.id,
            order_id: c.order.publicOrderId,
            state: c.order.state,
            version: c.order.version,
            quantity: formatUsdt(c.order.quantityUnits, 2),
            custody_ref: c.order.holdPartnerRef,
            buyer_ref: c.order.buyer.publicRef,
            seller_ref: c.order.seller.publicRef,
          },
          timeline: c.order.messages.map((m) => ({
            id: m.id,
            sender_role: m.senderRole,
            body: m.body,
            created_at: m.createdAt.toISOString(),
          })),
          payment_proofs:
            actor.role === 'SUPPORT'
              ? c.order.paymentProofs.map((p) => ({
                  id: p.id,
                  originalFilename: '[HIDDEN_FOR_SUPPORT]',
                  mimeType: p.mimeType,
                  sizeBytes: p.sizeBytes,
                  scanState: p.scanState,
                  restricted: true,
                }))
              : c.order.paymentProofs.map((p) => ({
                  ...p,
                  createdAt: p.createdAt.toISOString(),
                  restricted: false,
                })),
          evidence:
            actor.role === 'SUPPORT'
              ? c.evidenceFiles.map((e) => ({
                  id: e.id,
                  originalFilename: '[HIDDEN_FOR_SUPPORT]',
                  mimeType: e.mimeType,
                  sizeBytes: e.sizeBytes,
                  scanState: e.scanState,
                  restricted: true,
                }))
              : c.evidenceFiles.map((e) => ({
                  ...e,
                  createdAt: e.createdAt.toISOString(),
                  restricted: false,
                })),
        };
      }),
      pagination: buildPaginationMeta(page, limit, totalCases),
    });
  })
);

opsRouter.post(
  '/cases',
  requireStaff(),
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const parsed = z
      .discriminatedUnion('action', [
        z.object({
          action: z.literal('PROPOSE'),
          case_id: z.string(),
          proposed_outcome: z.enum(['RELEASE', 'UNLOCK', 'CONTINUE_INVESTIGATION']),
          notes: z.string().min(5).max(1000),
        }),
        z.object({
          action: z.literal('APPROVE'),
          case_id: z.string(),
          expected_order_version: z.number().int().positive(),
          resolution_summary: z.string().min(5).max(1000),
        }),
      ])
      .parse(req.body);

    if (parsed.action === 'PROPOSE') {
      if (!['SUPPORT', 'COMPLIANCE', 'ADMIN'].includes(actor.role)) {
        throw new ApiError(403, 'FORBIDDEN_ROLE', 'Not authorized to propose dispute outcomes');
      }
      const updated = await proposeCaseOutcomeService({
        caseId: parsed.case_id,
        reviewerId: actor.userId,
        reviewerRole: actor.role,
        proposedOutcome: parsed.proposed_outcome,
        notes: parsed.notes,
        requestId,
      });
      return res.json({ status: updated.status, proposed_outcome: updated.proposedOutcome });
    }

    if (!['COMPLIANCE', 'ADMIN'].includes(actor.role)) {
      throw new ApiError(403, 'FORBIDDEN_ROLE', 'Only Compliance or Admin can approve financial dispute outcomes');
    }
    const updated = await approveCaseOutcomeService({
      caseId: parsed.case_id,
      approverId: actor.userId,
      approverRole: actor.role,
      expectedOrderVersion: parsed.expected_order_version,
      resolutionSummary: parsed.resolution_summary,
      requestId,
    });
    return res.json({ status: updated?.status, resolution_summary: updated?.resolutionSummary });
  })
);

// PRD Page 18 contract aliases: POST /cases/:id/proposals & POST /cases/:id/approvals
opsRouter.post(
  '/cases/:id/proposals',
  requireStaff(['SUPPORT', 'COMPLIANCE', 'ADMIN']),
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const parsed = z
      .object({
        proposed_outcome: z.enum(['RELEASE', 'UNLOCK', 'CONTINUE_INVESTIGATION']),
        notes: z.string().min(5).max(1000),
      })
      .parse(req.body);
    const updated = await proposeCaseOutcomeService({
      caseId: String(req.params.id),
      reviewerId: actor.userId,
      reviewerRole: actor.role,
      proposedOutcome: parsed.proposed_outcome,
      notes: parsed.notes,
      requestId,
    });
    res.status(201).json({ id: updated.id, status: updated.status, proposed_outcome: updated.proposedOutcome });
  })
);

opsRouter.post(
  '/cases/:id/approvals',
  requireStaff(['COMPLIANCE', 'ADMIN']),
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const parsed = z
      .object({
        expected_order_version: z.number().int().positive(),
        resolution_summary: z.string().min(5).max(1000),
      })
      .parse(req.body);
    const updated = await approveCaseOutcomeService({
      caseId: String(req.params.id),
      approverId: actor.userId,
      approverRole: actor.role,
      expectedOrderVersion: parsed.expected_order_version,
      resolutionSummary: parsed.resolution_summary,
      requestId,
    });
    res.json({ status: updated?.status, resolution_summary: updated?.resolutionSummary });
  })
);

// Risk & Compliance
opsRouter.get(
  '/risk',
  requireStaff(['COMPLIANCE', 'ADMIN']),
  asyncHandler(async (_req, res) => {
    const [methodReviews, buyers, activeHolds] = await Promise.all([
      prisma.paymentMethod.findMany({
        where: { status: { in: ['REVIEW_REQUIRED', 'COMPROMISED'] } },
        include: { owner: { select: { publicRef: true, displayName: true } } },
        take: 30,
      }),
      prisma.user.findMany({
        where: { role: { in: ['MEMBER', 'BUYER'] }, kycStatus: 'APPROVED' },
        select: { id: true, publicRef: true, displayName: true, role: true, dailyExposurePaise: true },
        take: 30,
      }),
      prisma.riskHold.findMany({
        where: { status: 'ACTIVE' },
        include: { user: { select: { publicRef: true, displayName: true } } },
        orderBy: { createdAt: 'desc' },
        take: 30,
      }),
    ]);

    res.json({
      method_reviews: methodReviews.map((m) => ({
        id: m.id,
        owner_ref: m.owner.publicRef,
        owner_name: m.owner.displayName,
        beneficiary_name: m.beneficiaryName,
        method_type: m.methodType,
        display_mask: m.maskedAccount,
        name_match_score: m.nameMatchScore,
        status: m.status,
      })),
      buyer_profiles: buyers.map((b) => ({
        id: b.id,
        user_id: b.id,
        user_ref: b.publicRef,
        display_name: b.displayName,
        approval_status: b.role === 'BUYER' ? 'APPROVED' : 'MEMBER',
        daily_exposure_inr: (Number(b.dailyExposurePaise) / 100).toFixed(2),
      })),
      active_holds: activeHolds.map((h) => ({
        id: h.id,
        user_ref: h.user.publicRef,
        scope: h.scope,
        reason_code: h.reasonCode,
        notes: h.notes,
        review_date: h.reviewDate.toISOString(),
        created_at: h.createdAt.toISOString(),
      })),
    });
  })
);

opsRouter.post(
  '/risk',
  requireStaff(['COMPLIANCE', 'ADMIN']),
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const parsed = z
      .discriminatedUnion('action', [
        z.object({
          action: z.literal('APPLY_HOLD'),
          user_ref: z.string(),
          scope: z.enum(['TRADING', 'WITHDRAWAL', 'ALL']),
          reason_code: z.string().min(2),
          notes: z.string().min(4),
          review_days: z.number().int().min(1).max(90).default(7),
        }),
        z.object({
          action: z.literal('LIFT_HOLD'),
          hold_id: z.string(),
          reason: z.string().min(4),
        }),
        z.object({
          action: z.literal('REVIEW_BUYER'),
          user_id: z.string(),
          decision: z.enum(['APPROVED', 'SUSPENDED']),
          reason: z.string().min(3),
        }),
        z.object({
          action: z.literal('REVIEW_METHOD'),
          method_id: z.string(),
          decision: z.enum(['ACTIVE', 'SUSPENDED']),
          reason: z.string().min(3),
        }),
      ])
      .parse(req.body);

    if (parsed.action === 'APPLY_HOLD') {
      const user = await prisma.user.findFirst({
        where: { OR: [{ id: parsed.user_ref }, { publicRef: parsed.user_ref }] },
      });
      if (!user) throw new ApiError(404, 'USER_NOT_FOUND', 'Member not found');
      const hold = await prisma.$transaction(async (tx) => {
        const created = await tx.riskHold.create({
          data: {
            userId: user.id,
            scope: parsed.scope,
            reasonCode: parsed.reason_code,
            notes: parsed.notes,
            reviewDate: new Date(Date.now() + parsed.review_days * 24 * 3600_000),
            createdById: actor.userId,
          },
        });
        if (parsed.scope === 'TRADING' || parsed.scope === 'ALL') {
          await tx.user.update({ where: { id: user.id }, data: { tradingRestricted: true } });
        }
        await recordAuditLog(tx, {
          requestId,
          actorRole: actor.role,
          actorId: actor.userId,
          action: 'RISK_HOLD_APPLIED',
          targetType: 'RiskHold',
          targetId: created.id,
          reason: parsed.notes,
          metadata: { scope: parsed.scope, reasonCode: parsed.reason_code },
        });
        return created;
      });
      return res.status(201).json({ hold_id: hold.id, status: hold.status });
    }

    if (parsed.action === 'LIFT_HOLD') {
      await prisma.$transaction(async (tx) => {
        const hold = await tx.riskHold.update({
          where: { id: parsed.hold_id },
          data: { status: 'LIFTED', liftedById: actor.userId },
        });
        const rem = await tx.riskHold.count({ where: { userId: hold.userId, status: 'ACTIVE' } });
        if (rem === 0) {
          await tx.user.update({ where: { id: hold.userId }, data: { tradingRestricted: false } });
        }
        await recordAuditLog(tx, {
          requestId,
          actorRole: actor.role,
          actorId: actor.userId,
          action: 'RISK_HOLD_LIFTED',
          targetType: 'RiskHold',
          targetId: hold.id,
          reason: parsed.reason,
        });
      });
      return res.json({ lifted: true });
    }

    if (parsed.action === 'REVIEW_METHOD') {
      const updated = await prisma.paymentMethod.update({
        where: { id: parsed.method_id },
        data: { status: parsed.decision },
      });
      await recordAuditLog(prisma, {
        requestId,
        actorRole: actor.role,
        actorId: actor.userId,
        action: 'PAYMENT_METHOD_REVIEWED',
        targetType: 'PaymentMethod',
        targetId: updated.id,
        reason: parsed.reason,
        metadata: { decision: parsed.decision },
      });
      return res.json({ id: updated.id, status: updated.status });
    }

    await prisma.user.update({
      where: { id: parsed.user_id },
      data: { role: parsed.decision === 'APPROVED' ? 'BUYER' : 'MEMBER' },
    });
    await recordAuditLog(prisma, {
      requestId,
      actorRole: actor.role,
      actorId: actor.userId,
      action: 'BUYER_PROFILE_REVIEWED',
      targetType: 'User',
      targetId: parsed.user_id,
      reason: parsed.reason,
      metadata: { decision: parsed.decision },
    });
    return res.json({ approval_status: parsed.decision });
  })
);

opsRouter.post(
  '/treasury/reconcile',
  requireStaff(['TREASURY', 'ADMIN']),
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const snap = await computeReconciliationSnapshot('MANUAL', actor.publicRef);
    res.status(201).json({
      id: snap.id,
      kind: snap.kind,
      custody_total: formatUsdt(snap.custodyTotalUnits, 2),
      internal_total: formatUsdt(snap.internalTotalUnits, 2),
      difference: formatUsdt(snap.differenceUnits, 6),
      paused_movements: snap.pausedMovements,
      created_at: snap.createdAt.toISOString(),
    });
  })
);

// Treasury — SUPPORT receives 403
opsRouter.get(
  '/treasury',
  requireStaff(['TREASURY', 'ADMIN']),
  asyncHandler(async (_req, res) => {
    const cfg = await getActivePlatformConfig();
    const [accounts, exceptions, withdrawalBacklog, unbalanced, sums, snapshots] = await Promise.all([
      prisma.ledgerAccount.findMany(),
      prisma.treasuryException.findMany({ orderBy: { createdAt: 'desc' }, take: 40 }),
      prisma.withdrawalRequest.findMany({
        where: { status: { in: ['RESERVED', 'DISPATCHING', 'BROADCAST'] } },
        include: { user: { select: { publicRef: true } } },
        orderBy: { createdAt: 'asc' },
        take: 40,
      }),
      prisma.$queryRaw<Array<{ journalId: string }>>`
        SELECT "journalId" FROM "Posting" GROUP BY "journalId", "asset" HAVING SUM("signedUnits") <> 0
      `,
      prisma.$queryRaw<Array<{ accountId: string; computed: bigint }>>`
        SELECT "accountId", COALESCE(SUM("signedUnits"), 0) as computed FROM "Posting" GROUP BY "accountId"
      `,
      prisma.reconciliationSnapshot.findMany({ orderBy: { createdAt: 'desc' }, take: 12 }),
    ]);

    const map = new Map(sums.map((r) => [r.accountId, BigInt(r.computed)]));
    let avail = 0n;
    let resv = 0n;
    let pend = 0n;
    let fees = 0n;
    let custodySettled = 0n;
    let custodyPending = 0n;
    let outbound = 0n;
    let mismatches = 0;

    for (const a of accounts) {
      if ((map.get(a.id) ?? 0n) !== a.balanceUnits) mismatches++;
      if (a.ownerType === 'USER' && a.accountKind === 'AVAILABLE') avail += a.balanceUnits;
      if (a.ownerType === 'USER' && a.accountKind === 'RESERVED') resv += a.balanceUnits;
      if (a.ownerType === 'USER' && a.accountKind === 'PENDING_DEPOSIT') pend += a.balanceUnits;
      if (a.ownerType === 'PLATFORM_FEE') fees += a.balanceUnits;
      if (a.ownerType === 'CUSTODY_SETTLED') custodySettled += a.balanceUnits;
      if (a.ownerType === 'CUSTODY_PENDING') custodyPending += a.balanceUnits;
      if (a.ownerType === 'WITHDRAWAL_OUTBOUND') outbound += a.balanceUnits;
    }

    const custodyTotal = -(custodySettled + custodyPending) - outbound;
    const internalTotal = avail + resv + pend + fees;
    const diff = custodyTotal - internalTotal;
    const treasuryWallet = env.APP_TREASURY_ADDRESS
      ? {
          address: env.APP_TREASURY_ADDRESS,
          ...(await getTronWalletBalances(env.APP_TREASURY_ADDRESS)),
        }
      : null;

    res.json({
      treasury_wallet: treasuryWallet,
      reconciliation: {
        asset: 'USDT',
        custody_held_total: formatUsdt(custodyTotal, 2),
        internal_user_available: formatUsdt(avail, 2),
        internal_user_reserved: formatUsdt(resv, 2),
        internal_pending_deposits: formatUsdt(pend, 2),
        platform_fees: formatUsdt(fees, 2),
        internal_total: formatUsdt(internalTotal, 2),
        difference: formatUsdt(diff, 6),
        unbalanced_journals_count: unbalanced.length,
        balance_rebuild_mismatches: mismatches,
        withdrawals_paused: cfg.withdrawalsPaused,
      },
      withdrawal_backlog: withdrawalBacklog.map((w) => ({
        id: w.id,
        public_ref: w.publicRef,
        user_ref: w.user.publicRef,
        network: w.network,
        requested_amount: formatUsdt(w.requestedUnits, 2),
        fee: formatUsdt(w.feeUnits, 2),
        net_received: formatUsdt(w.netUnits, 2),
        status: w.status,
        partner_ref: w.partnerRef,
        tx_hash: w.txHash,
        created_at: w.createdAt.toISOString(),
      })),
      exceptions: exceptions.map((e) => ({
        id: e.id,
        kind: e.kind,
        reference: e.reference,
        amount: formatUsdt(e.amountUnits, 2),
        status: e.status,
        notes: e.notes,
        created_at: e.createdAt.toISOString(),
      })),
      snapshots: snapshots.map((s) => ({
        id: s.id,
        kind: s.kind,
        custody_total: formatUsdt(s.custodyTotalUnits, 2),
        internal_total: formatUsdt(s.internalTotalUnits, 2),
        difference: formatUsdt(s.differenceUnits, 6),
        paused_movements: s.pausedMovements,
        owner_ref: s.ownerRef,
        created_at: s.createdAt.toISOString(),
      })),
    });
  })
);

opsRouter.post(
  '/treasury',
  requireStaff(['TREASURY', 'ADMIN']),
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const parsed = z
      .discriminatedUnion('action', [
        z.object({ action: z.literal('PAUSE_WITHDRAWALS'), paused: z.boolean(), reason: z.string().min(4) }),
        z.object({ action: z.literal('RESOLVE_EXCEPTION'), exception_id: z.string(), notes: z.string().min(4) }),
        z.object({
          action: z.literal('APPROVED_JOURNAL_CORRECTION'),
          user_ref: z.string(),
          signed_usdt: z.string().regex(/^-?\d+(\.\d{1,6})?$/),
          reason: z.string().min(6),
        }),
      ])
      .parse(req.body);

    if (parsed.action === 'PAUSE_WITHDRAWALS') {
      const cfg = await getActivePlatformConfig();
      await prisma.platformConfig.update({ where: { id: cfg.id }, data: { withdrawalsPaused: parsed.paused } });
      await recordAuditLog(prisma, {
        requestId,
        actorRole: actor.role,
        actorId: actor.userId,
        action: 'TREASURY_WITHDRAWAL_FLAG',
        targetType: 'PlatformConfig',
        targetId: cfg.id,
        reason: parsed.reason,
      });
      return res.json({ withdrawals_paused: parsed.paused });
    }

    if (parsed.action === 'RESOLVE_EXCEPTION') {
      const ex = await prisma.treasuryException.update({
        where: { id: parsed.exception_id },
        data: { status: 'RESOLVED', notes: parsed.notes, resolvedById: actor.userId },
      });
      await recordAuditLog(prisma, {
        requestId,
        actorRole: actor.role,
        actorId: actor.userId,
        action: 'TREASURY_EXCEPTION_RESOLVED',
        targetType: 'TreasuryException',
        targetId: ex.id,
        reason: parsed.notes,
      });
      return res.json({ status: ex.status });
    }

    const user = await prisma.user.findFirst({
      where: { OR: [{ id: parsed.user_ref }, { publicRef: parsed.user_ref }] },
    });
    if (!user) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found');
    const neg = parsed.signed_usdt.startsWith('-');
    const units = parseUsdtToUnits(neg ? parsed.signed_usdt.slice(1) : parsed.signed_usdt);
    const signed = neg ? -units : units;

    await prisma.$transaction(async (tx) => {
      await postBalancedJournal(tx, {
        operationKey: `treasury-adj:${requestId}`,
        kind: 'TREASURY_ADJUSTMENT',
        description: parsed.reason,
        createdByActor: actor.userId,
        postings: [
          { ownerKey: userAccountKey(user.id, 'AVAILABLE'), signedUnits: signed },
          { ownerKey: systemAccountKey('ADJUSTMENT'), signedUnits: -signed },
        ],
      });
      await recordAuditLog(tx, {
        requestId,
        actorRole: actor.role,
        actorId: actor.userId,
        action: 'TREASURY_JOURNAL_CORRECTION',
        targetType: 'User',
        targetId: user.id,
        reason: parsed.reason,
        metadata: { signedUsdt: parsed.signed_usdt },
      });
    });
    return res.status(201).json({ adjusted: true });
  })
);

// Provider Readiness Summary (No secrets exposed)
opsRouter.get(
  '/providers',
  requireStaff(),
  asyncHandler(async (_req, res) => {
    res.json({ providers: getProviderReadinessSummary() });
  })
);

// Admin config & Launch Checklist
opsRouter.get(
  '/admin',
  requireStaff(['ADMIN']),
  asyncHandler(async (_req, res) => {
    const active = await getActivePlatformConfig();
    const history = await prisma.platformConfig.findMany({
      orderBy: { version: 'desc' },
      include: {
        proposedBy: { select: { id: true, displayName: true } },
        approvedBy: { select: { id: true, displayName: true } },
      },
      take: 15,
    });
    res.json({
      active_config: {
        id: active.id,
        version: active.version,
        seller_fee_bps: active.sellerFeeBps,
        withholding_bps: active.withholdingBps,
        withdrawal_fee_usdt: formatUsdt(active.withdrawalFeeUnits, 2),
        min_deposit_usdt: formatUsdt(active.minDepositUnits, 2),
        required_confirmations: active.requiredConfirmations,
        enabled_network: active.enabledNetwork,
        enabled_payment_methods: active.enabledPaymentMethods,
        onboarding_paused: active.onboardingPaused,
        trading_paused: active.tradingPaused,
        deposits_paused: active.depositsPaused,
        releases_paused: active.releasesPaused,
        withdrawals_paused: active.withdrawalsPaused,
        sandbox_mode: active.sandboxMode,
        live_trading_enabled: active.liveTradingEnabled,
        tax_config_approved: active.taxConfigApproved,
        effective_at: active.effectiveAt.toISOString(),
        launch_checklist: active.launchChecklistJson,
        all_launch_gates_signed: areAllLaunchGatesSigned(active.launchChecklistJson),
      },
      history: history.map((c) => ({
        id: c.id,
        version: c.version,
        status: c.status,
        seller_fee_bps: c.sellerFeeBps,
        withholding_bps: c.withholdingBps,
        withdrawal_fee_usdt: formatUsdt(c.withdrawalFeeUnits, 2),
        enabled_payment_methods: c.enabledPaymentMethods,
        trading_paused: c.tradingPaused,
        withdrawals_paused: c.withdrawalsPaused,
        effective_at: c.effectiveAt.toISOString(),
        proposed_by_id: c.proposedBy?.id ?? null,
        proposed_by: c.proposedBy?.displayName ?? 'SEED',
        approved_by: c.approvedBy?.displayName ?? null,
      })),
    });
  })
);

opsRouter.post(
  '/admin',
  requireStaff(['ADMIN']),
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const active = await getActivePlatformConfig();
    const parsed = z
      .discriminatedUnion('action', [
        z.object({
          action: z.literal('PROPOSE_CONFIG'),
          seller_fee_bps: z.number().int().min(0).max(500),
          withholding_bps: z.number().int().min(0).max(500),
          withdrawal_fee_usdt: z.string().regex(/^\d+(\.\d{1,6})?$/),
          min_deposit_usdt: z.string().regex(/^\d+(\.\d{1,6})?$/).optional(),
          required_confirmations: z.number().int().min(1).max(64).optional(),
          enabled_network: z.string().min(3).max(40).optional(),
          enabled_payment_methods: z.array(z.enum(['UPI', 'IMPS', 'NEFT', 'RTGS'])).min(1).optional(),
          onboarding_paused: z.boolean().optional(),
          trading_paused: z.boolean(),
          deposits_paused: z.boolean().optional(),
          releases_paused: z.boolean().optional(),
          withdrawals_paused: z.boolean(),
          sandbox_mode: z.boolean(),
          live_trading_enabled: z.boolean(),
          tax_config_approved: z.boolean(),
          effective_at: z.string().datetime().optional(),
          reason: z.string().min(4),
        }),
        z.object({
          action: z.literal('SET_INCIDENT_SWITCH'),
          switch_name: z.enum(['onboarding', 'trading', 'deposits', 'releases', 'withdrawals']),
          paused: z.boolean(),
          reason: z.string().min(4),
        }),
        z.object({ action: z.literal('APPROVE_CONFIG'), config_id: z.string(), reason: z.string().min(4) }),
        z.object({
          action: z.literal('SIGN_LAUNCH_GATE'),
          gate_key: z.enum(['founderCounsel', 'complianceOwner', 'financeOwner', 'partnershipsEngineering']),
          owner_name: z.string().min(2),
          evidence_ref: z.string().min(4),
          signed_off: z.boolean(),
        }),
      ])
      .parse(req.body);

    if (parsed.action === 'SIGN_LAUNCH_GATE') {
      const checklist = Array.isArray(active.launchChecklistJson)
        ? ([...active.launchChecklistJson] as unknown as LaunchGate[])
        : [];
      const updated = checklist.map((g) =>
        g.key === parsed.gate_key
          ? {
              ...g,
              ownerName: parsed.owner_name,
              evidenceRef: parsed.evidence_ref,
              signedOff: parsed.signed_off,
              signedAt: parsed.signed_off ? new Date().toISOString() : null,
            }
          : g
      );
      await prisma.platformConfig.update({
        where: { id: active.id },
        data: { launchChecklistJson: updated as unknown as object },
      });
      await recordAuditLog(prisma, {
        requestId,
        actorRole: actor.role,
        actorId: actor.userId,
        action: 'ADMIN_LAUNCH_GATE_SIGNED',
        targetType: 'PlatformConfig',
        targetId: active.id,
        metadata: { gateKey: parsed.gate_key, signedOff: parsed.signed_off },
      });
      return res.json({ launch_checklist: updated, all_launch_gates_signed: areAllLaunchGatesSigned(updated) });
    }

    if (parsed.action === 'SET_INCIDENT_SWITCH') {
      const patch =
        parsed.switch_name === 'onboarding'
          ? { onboardingPaused: parsed.paused }
          : parsed.switch_name === 'deposits'
            ? { depositsPaused: parsed.paused }
            : parsed.switch_name === 'releases'
              ? { releasesPaused: parsed.paused }
              : parsed.switch_name === 'withdrawals'
                ? { withdrawalsPaused: parsed.paused }
                : { tradingPaused: parsed.paused };
      await prisma.platformConfig.update({ where: { id: active.id }, data: patch });
      await recordAuditLog(prisma, {
        requestId,
        actorRole: actor.role,
        actorId: actor.userId,
        action: 'ADMIN_INCIDENT_SWITCH_SET',
        targetType: 'PlatformConfig',
        targetId: active.id,
        reason: parsed.reason,
        metadata: { switch_name: parsed.switch_name, paused: parsed.paused },
      });
      return res.json({ switch_name: parsed.switch_name, paused: parsed.paused });
    }

    if (parsed.action === 'PROPOSE_CONFIG') {
      if (parsed.live_trading_enabled && !areAllLaunchGatesSigned(active.launchChecklistJson)) {
        throw new ApiError(422, 'LAUNCH_CHECKLIST_INCOMPLETE', 'All 4 launch checklist gates must be signed first');
      }
      const effectiveAt = parsed.effective_at ? new Date(parsed.effective_at) : new Date();
      const maxVer = await prisma.platformConfig.aggregate({ _max: { version: true } });
      const prop = await prisma.platformConfig.create({
        data: {
          version: (maxVer._max.version ?? 1) + 1,
          sellerFeeBps: parsed.seller_fee_bps,
          withholdingBps: parsed.withholding_bps,
          withdrawalFeeUnits: parseUsdtToUnits(parsed.withdrawal_fee_usdt),
          minDepositUnits: parsed.min_deposit_usdt
            ? parseUsdtToUnits(parsed.min_deposit_usdt)
            : active.minDepositUnits,
          requiredConfirmations: parsed.required_confirmations ?? active.requiredConfirmations,
          enabledNetwork: parsed.enabled_network ?? active.enabledNetwork,
          enabledPaymentMethods: parsed.enabled_payment_methods ?? active.enabledPaymentMethods,
          onboardingPaused: parsed.onboarding_paused ?? active.onboardingPaused,
          tradingPaused: parsed.trading_paused,
          depositsPaused: parsed.deposits_paused ?? active.depositsPaused,
          releasesPaused: parsed.releases_paused ?? active.releasesPaused,
          withdrawalsPaused: parsed.withdrawals_paused,
          sandboxMode: parsed.sandbox_mode,
          liveTradingEnabled: parsed.live_trading_enabled,
          taxConfigApproved: parsed.tax_config_approved,
          effectiveAt,
          launchChecklistJson: active.launchChecklistJson as object,
          status: 'PENDING_APPROVAL',
          proposedById: actor.userId,
        },
      });
      await recordAuditLog(prisma, {
        requestId,
        actorRole: actor.role,
        actorId: actor.userId,
        action: 'ADMIN_CONFIG_PROPOSED',
        targetType: 'PlatformConfig',
        targetId: prop.id,
        reason: parsed.reason,
        metadata: { version: prop.version, effectiveAt: effectiveAt.toISOString() },
      });
      return res.status(201).json({ proposal_id: prop.id, version: prop.version, status: prop.status });
    }

    const prop = await prisma.platformConfig.findUnique({ where: { id: parsed.config_id } });
    if (!prop || prop.status !== 'PENDING_APPROVAL') throw new ApiError(404, 'PROPOSAL_NOT_FOUND', 'Proposal not found');
    if (prop.proposedById === actor.userId) {
      throw new ApiError(403, 'SELF_APPROVAL_FORBIDDEN', 'Independent second admin approval required');
    }
    const now = new Date();
    await prisma.$transaction(async (tx) => {
      if (prop.effectiveAt <= now) {
        await tx.platformConfig.updateMany({
          where: { status: 'ACTIVE', effectiveAt: { lte: now } },
          data: { status: 'SUPERSEDED' },
        });
      }
      await tx.platformConfig.update({
        where: { id: prop.id },
        data: { status: 'ACTIVE', approvedById: actor.userId },
      });
      await recordAuditLog(tx, {
        requestId,
        actorRole: actor.role,
        actorId: actor.userId,
        action: 'ADMIN_CONFIG_APPROVED',
        targetType: 'PlatformConfig',
        targetId: prop.id,
        reason: parsed.reason,
        metadata: { version: prop.version, effectiveAt: prop.effectiveAt.toISOString() },
      });
    });
    return res.json({ approved_version: prop.version, status: 'ACTIVE' });
  })
);

// Formula-safe CSV export (Orders, Fees, Withholding, Disputes, Reconciliation)
opsRouter.get(
  '/reports',
  requireStaff(['TREASURY', 'ADMIN', 'COMPLIANCE']),
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const dataset = String(req.query.dataset ?? 'orders');
    const from = (req.query.from as string | undefined)?.trim();
    const to = (req.query.to as string | undefined)?.trim();
    const statusFilter = (req.query.status as string | undefined)?.trim().toUpperCase();
    const token = req.query.token as string | undefined;
    const expires = req.query.expires as string | undefined;

    const dateRange: Prisma.DateTimeFilter = {};
    if (from) dateRange.gte = new Date(from);
    if (to) {
      const end = new Date(to);
      end.setUTCHours(23, 59, 59, 999);
      dateRange.lte = end;
    }
    const createdWhere = from || to ? { createdAt: dateRange } : {};

    const buildFilteredDataset = async () => {
      if (dataset === 'disputes') {
        const rows = await prisma.disputeCase.findMany({
          where: {
            ...createdWhere,
            ...(statusFilter ? { status: statusFilter as never } : {}),
          },
          include: { order: { select: { publicOrderId: true } } },
          orderBy: { createdAt: 'desc' },
          take: 500,
        });
        return {
          rowCount: rows.length,
          csv: buildCsv(
            ['case_ref', 'order_id', 'reason', 'status', 'amount_inr', 'created_utc'],
            rows.map((c) => [
              c.caseRef,
              c.order.publicOrderId,
              c.reason,
              c.status,
              formatInrFromPaise(c.amountPaise),
              c.createdAt.toISOString(),
            ])
          ),
        };
      }
      if (dataset === 'reconciliation') {
        const rows = await prisma.treasuryException.findMany({
          where: {
            ...createdWhere,
            ...(statusFilter ? { status: statusFilter as never } : {}),
          },
          orderBy: { createdAt: 'desc' },
          take: 500,
        });
        return {
          rowCount: rows.length,
          csv: buildCsv(
            ['reference', 'kind', 'asset', 'amount_usdt', 'status', 'notes', 'created_utc'],
            rows.map((e) => [
              e.reference,
              e.kind,
              e.asset,
              formatUsdt(e.amountUnits, 6),
              e.status,
              e.notes ?? '',
              e.createdAt.toISOString(),
            ])
          ),
        };
      }
      const validOrderState =
        statusFilter && Object.values(OrderState).includes(statusFilter as OrderState)
          ? (statusFilter as OrderState)
          : undefined;
      const rows = await prisma.order.findMany({
        where: {
          ...createdWhere,
          ...(validOrderState ? { state: validOrderState } : {}),
        },
        orderBy: { createdAt: 'desc' },
        take: 500,
      });

      if (dataset === 'fees') {
        return {
          rowCount: rows.length,
          csv: buildCsv(
            ['order_id', 'state', 'quantity_usdt', 'seller_fee_usdt', 'reserved_usdt', 'created_utc'],
            rows.map((o) => [
              o.publicOrderId,
              o.state,
              formatUsdt(o.quantityUnits, 6),
              formatUsdt(o.feeUnits, 6),
              formatUsdt(o.reservedUnits, 6),
              o.createdAt.toISOString(),
            ])
          ),
        };
      }

      if (dataset === 'withholding') {
        return {
          rowCount: rows.length,
          csv: buildCsv(
            ['order_id', 'state', 'gross_inr', 'withholding_inr', 'expected_inr', 'created_utc'],
            rows.map((o) => [
              o.publicOrderId,
              o.state,
              formatInrFromPaise(o.grossPaise),
              formatInrFromPaise(o.withholdingPaise),
              formatInrFromPaise(o.expectedPaise),
              o.createdAt.toISOString(),
            ])
          ),
        };
      }

      return {
        rowCount: rows.length,
        csv: buildCsv(
          ['order_id', 'state', 'rate', 'quantity_usdt', 'seller_fee_usdt', 'withholding_inr', 'expected_inr', 'created_utc'],
          rows.map((o) => [
            o.publicOrderId,
            o.state,
            o.rate.toString(),
            formatUsdt(o.quantityUnits, 6),
            formatUsdt(o.feeUnits, 6),
            formatInrFromPaise(o.withholdingPaise),
            formatInrFromPaise(o.expectedPaise),
            o.createdAt.toISOString(),
          ])
        ),
      };
    };

    if (!token) {
      const preview = await buildFilteredDataset();
      const exp = Math.floor(Date.now() / 1000) + 120;
      const sigPayload = `${actor.userId}:${dataset}:${from ?? ''}:${to ?? ''}:${statusFilter ?? ''}:${exp}`;
      const sig = signHmacSha256(env.JWT_STAFF_SECRET, sigPayload);
      const qs = new URLSearchParams({
        dataset,
        expires: String(exp),
        token: sig,
      });
      if (from) qs.set('from', from);
      if (to) qs.set('to', to);
      if (statusFilter) qs.set('status', statusFilter);

      return res.json({
        dataset,
        preview_count: preview.rowCount,
        filters: { from: from ?? null, to: to ?? null, status: statusFilter ?? null },
        download_url: `/v1/ops/reports?${qs.toString()}`,
        expires_at: new Date(exp * 1000).toISOString(),
      });
    }

    const expSec = Number(expires);
    if (!Number.isFinite(expSec) || expSec < Math.floor(Date.now() / 1000)) {
      throw new ApiError(403, 'DOWNLOAD_LINK_EXPIRED', 'Export link expired');
    }
    const expectedPayload = `${actor.userId}:${dataset}:${from ?? ''}:${to ?? ''}:${statusFilter ?? ''}:${expSec}`;
    if (!verifyHmacSha256(env.JWT_STAFF_SECRET, expectedPayload, token)) {
      throw new ApiError(403, 'INVALID_DOWNLOAD_TOKEN', 'Invalid export token');
    }

    const built = await buildFilteredDataset();

    await recordAuditLog(prisma, {
      requestId,
      actorRole: actor.role,
      actorId: actor.userId,
      action: 'OPS_REPORT_EXPORTED',
      targetType: 'Report',
      targetId: dataset,
      metadata: {
        rowCount: built.rowCount,
        filters: { from: from ?? null, to: to ?? null, status: statusFilter ?? null },
      },
    });

    res.setHeader('content-type', 'text/csv; charset=utf-8');
    res.setHeader('content-disposition', `attachment; filename="veltro-${dataset}.csv"`);
    res.setHeader('cache-control', 'no-store');
    res.send(built.csv);
  })
);
