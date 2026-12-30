import { Router } from 'express';
import { z } from 'zod';
import { BidStatus, PaymentMethodType, Prisma } from '@prisma/client';
import { prisma } from '../db/prisma.js';
import { ApiError, asyncHandler, reqId } from '../http/errors.js';
import { buildPaginationMeta, parsePagination } from '../http/pagination.js';
import { requireMember, resolveOptionalMember, type AuthedRequest } from '../auth/session.js';
import {
  calculateBuyFeeUnits,
  calculateQuoteAmounts,
  ceilUsdtFromPaise,
  computeGrossPaise,
  divRoundHalfUp,
  formatInrFromPaise,
  formatUsdt,
  MIN_TRADE_USDT_UNITS,
  parseInrToPaise,
  parseRateToScaled,
  parseUsdtToUnits,
} from '../domain/money.js';
import {
  lockLedgerAccountsInOrder,
  postBalancedJournal,
  systemAccountKey,
  userAccountKey,
} from '../domain/ledger.js';
import { assertEligibleTrader, createQuoteService } from '../modules/orders.js';
import { getActivePlatformConfig } from '../modules/config.js';
import { recordAuditLog } from '../modules/audit.js';
import { generateOpaqueRef } from '../security/crypto.js';
import { env } from '../config/env.js';

export const marketRouter = Router();

const FORBIDDEN_TERMS_RE =
  /(telegram|whatsapp|t\.me\/|wa\.me\/|signal\s*app|outside\s+chat|different\s+account|extra\s+fee|convenience\s+fee|dm\s+me|contact\s+me\s+on|\b\d{10}\b|@gmail\.com|@yahoo\.com)/i;

function medianNumber(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) return Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  return sorted[mid];
}

async function loadSellerTrustMetrics(ownerIds: string[]) {
  const map = new Map<
    string,
    {
      completed: number;
      outcomes: number;
      completionPct: number | null;
      isNew: boolean;
      medianPaymentSeconds: number | null;
    }
  >();
  if (ownerIds.length === 0) return map;

  const since30d = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const orders = await prisma.order.findMany({
    where: {
      sellerId: { in: ownerIds },
      createdAt: { gte: since30d },
      state: { in: ['COMPLETED', 'CANCELLED'] },
    },
    select: {
      sellerId: true,
      state: true,
      cancelFault: true,
      holdConfirmedAt: true,
      paidReportedAt: true,
    },
  });

  const bucket = new Map<string, { completed: number; outcomes: number; payTimesSec: number[] }>();
  for (const o of orders) {
    const cur = bucket.get(o.sellerId) ?? { completed: 0, outcomes: 0, payTimesSec: [] };
    if (o.state === 'COMPLETED') {
      cur.completed += 1;
      cur.outcomes += 1;
      if (o.holdConfirmedAt && o.paidReportedAt) {
        const sec = Math.max(1, Math.round((o.paidReportedAt.getTime() - o.holdConfirmedAt.getTime()) / 1000));
        cur.payTimesSec.push(sec);
      }
    } else if (o.state === 'CANCELLED' && o.cancelFault === 'SELLER') {
      cur.outcomes += 1;
    }
    bucket.set(o.sellerId, cur);
  }

  for (const uid of ownerIds) {
    const cur = bucket.get(uid) ?? { completed: 0, outcomes: 0, payTimesSec: [] };
    const isNew = cur.outcomes < 10;
    const completionPct = cur.outcomes > 0 ? Math.round((cur.completed / cur.outcomes) * 1000) / 10 : null;
    map.set(uid, {
      completed: cur.completed,
      outcomes: cur.outcomes,
      completionPct,
      isNew,
      medianPaymentSeconds: medianNumber(cur.payTimesSec),
    });
  }
  return map;
}

async function removeAndUnlockSellBid(params: {
  bidId: string;
  actorUserId: string;
  expectedVersion?: number;
  requestId: string;
}) {
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "Bid"
      WHERE "id" = ${params.bidId} OR "publicBidId" = ${params.bidId}
      FOR UPDATE
    `;
    if (rows.length === 0) throw new ApiError(404, 'BID_NOT_FOUND', 'Sell bid not found');

    const bid = await tx.bid.findUniqueOrThrow({ where: { id: rows[0].id } });
    if (bid.buyerId !== params.actorUserId) {
      throw new ApiError(403, 'FORBIDDEN', 'Only the bid owner can remove this sell bid');
    }
    if (params.expectedVersion && bid.version !== params.expectedVersion) {
      throw new ApiError(409, 'STATE_CHANGED', 'Sell bid version mismatch; refresh and retry');
    }
    if (bid.status === 'ARCHIVED' || bid.status === 'CLOSED') {
      return { bid, unlockedUnits: 0n };
    }

    // Unlock only unsold remaining principal back to AVAILABLE.
    // Any USDT backing active open orders remains strictly locked in RESERVED until verified/resolved.
    const unlockUnits =
      bid.remainingUnits < bid.lockedPrincipalUnits ? bid.remainingUnits : bid.lockedPrincipalUnits;

    if (unlockUnits > 0n) {
      await postBalancedJournal(tx, {
        operationKey: `bid-unlock:${bid.id}`,
        kind: 'BID_UNLOCK_REMOVED',
        description: `Unlock ${formatUsdt(unlockUnits, 2)} USDT after removing ${bid.publicBidId}`,
        createdByActor: params.actorUserId,
        allowExistingOperation: true,
        postings: [
          { ownerKey: userAccountKey(bid.buyerId, 'RESERVED'), signedUnits: -unlockUnits },
          { ownerKey: userAccountKey(bid.buyerId, 'AVAILABLE'), signedUnits: unlockUnits },
        ],
      });
    }

    const fresh = await tx.bid.update({
      where: { id: bid.id },
      data: {
        status: 'ARCHIVED',
        remainingUnits: 0n,
        lockedPrincipalUnits:
          bid.lockedPrincipalUnits > unlockUnits ? bid.lockedPrincipalUnits - unlockUnits : 0n,
        version: { increment: 1 },
      },
    });

    await recordAuditLog(tx, {
      requestId: params.requestId,
      actorRole: 'MEMBER',
      actorId: params.actorUserId,
      action: 'SELL_BID_REMOVED_UNLOCKED',
      targetType: 'Bid',
      targetId: bid.id,
      metadata: {
        publicBidId: bid.publicBidId,
        unlockedUnits: unlockUnits.toString(),
        openOrderReservedUnits: bid.reservedUnits.toString(),
      },
    });

    return { bid: fresh, unlockedUnits: unlockUnits };
  });
}

// Public Binance P2P Buy USDT marketplace — strictly lists SELL USDT bids backed by locked crypto
marketRouter.get(
  '/bids',
  asyncHandler(async (req, res) => {
    const asset = String(req.query.asset ?? 'USDT').toUpperCase();
    const fiat = String(req.query.fiat ?? 'INR').toUpperCase();
    const rawMethod = (req.query.method as string | undefined)?.toUpperCase();
    const mine = req.query.mine === 'true';
    const eligibleOnly = req.query.eligible_only === 'true';
    const showUnavailable = req.query.show_unavailable === 'true';
    const availableOnly = req.query.available_only === 'true';
    const paymentWindowMax = req.query.payment_window_max ? Number(req.query.payment_window_max) : null;
    const amountUsdtParam = req.query.amount_usdt as string | undefined;
    const amountInrParam = req.query.amount_inr as string | undefined;
    const cursor = req.query.cursor as string | undefined;
    const { page: pageNum, limit, skip } = parsePagination(req.query, { limit: 10, maxLimit: 50 });

    if (asset !== 'USDT' || fiat !== 'INR') {
      throw new ApiError(422, 'UNSUPPORTED_MARKET', 'Supported market pair: asset=USDT&fiat=INR');
    }

    if (mine) {
      const actor = await resolveOptionalMember(req);
      if (!actor) throw new ApiError(401, 'UNAUTHORIZED', 'Authentication required');
      const mineWhere: Prisma.BidWhereInput = { buyerId: actor.userId, side: 'SELL' };
      const [myBids, totalMine] = await Promise.all([
        prisma.bid.findMany({
          where: mineWhere,
          include: { paymentMethod: true },
          orderBy: { createdAt: 'desc' },
          skip,
          take: limit,
        }),
        prisma.bid.count({ where: mineWhere }),
      ]);
      const pagination = buildPaginationMeta(pageNum, limit, totalMine);
      return res.json({
        bids: myBids.map((b) => ({
          id: b.id,
          bid_id: b.publicBidId,
          side: b.side,
          rate: b.rate.toString(),
          total_usdt: formatUsdt(b.totalUnits, 2),
          remaining_usdt: formatUsdt(b.remainingUnits, 2),
          reserved_usdt: formatUsdt(b.reservedUnits, 2),
          consumed_usdt: formatUsdt(b.consumedUnits, 2),
          locked_principal_usdt: formatUsdt(b.lockedPrincipalUnits, 2),
          fee_paid_usdt: formatUsdt(b.lockedFeeUnits, 2),
          min_inr: formatInrFromPaise(b.minPaise),
          max_inr: formatInrFromPaise(b.maxPaise),
          payment_method_type: b.paymentMethodType,
          payment_method_mask: b.paymentMethod.maskedAccount,
          payment_window_minutes: b.paymentWindowMin,
          opening_hours: b.openingHoursJson,
          terms: b.terms,
          available_now: b.availableNow,
          status: b.status,
          version: b.version,
          expires_at: b.expiresAt.toISOString(),
        })),
        next_cursor: null,
        pagination,
      });
    }

    const viewer = await resolveOptionalMember(req);
    const cfg = await getActivePlatformConfig();
    const now = new Date();

    let methodWhere: Prisma.BidWhereInput = {};
    if (rawMethod === 'BANK_TRANSFER') {
      methodWhere = { paymentMethodType: { in: ['IMPS', 'NEFT', 'RTGS'] } };
    } else if (rawMethod && ['UPI', 'IMPS', 'NEFT', 'RTGS'].includes(rawMethod)) {
      methodWhere = { paymentMethodType: rawMethod as PaymentMethodType };
    }

    let blockedUserIds: string[] = [];
    let viewerActiveMethodTypes = new Set<string>();
    if (viewer) {
      const [methods, blocks] = await Promise.all([
        prisma.paymentMethod.findMany({
          where: { ownerId: viewer.userId, status: 'ACTIVE' },
          select: { methodType: true },
        }),
        prisma.userBlock.findMany({
          where: { OR: [{ blockerId: viewer.userId }, { blockedId: viewer.userId }] },
          select: { blockerId: true, blockedId: true },
        }),
      ]);
      viewerActiveMethodTypes = new Set(methods.map((m) => m.methodType));
      blockedUserIds = blocks.map((blk) => (blk.blockerId === viewer.userId ? blk.blockedId : blk.blockerId));
    }

    const excludeOwnerIds = viewer ? [viewer.userId, ...blockedUserIds] : [];

    const where: Prisma.BidWhereInput = {
      asset: 'USDT',
      fiat: 'INR',
      side: 'SELL',
      status: 'ACTIVE',
      expiresAt: { gt: now },
      remainingUnits: { gt: 0n },
      ...(excludeOwnerIds.length > 0 ? { buyerId: { notIn: excludeOwnerIds } } : {}),
      ...(paymentWindowMax && Number.isFinite(paymentWindowMax)
        ? { paymentWindowMin: { lte: paymentWindowMax } }
        : {}),
      ...(availableOnly ? { availableNow: true } : {}),
      ...methodWhere,
      buyer: {
        status: 'ACTIVE',
        ...(env.REQUIRE_KYC ? { kycStatus: 'APPROVED' as const } : {}),
        tradingRestricted: false,
        riskTier: { not: 'FROZEN' },
        riskHolds: { none: { status: 'ACTIVE', scope: { in: ['ALL', 'TRADING'] } } },
      },
    };

    const bids = await prisma.bid.findMany({
      where,
      include: {
        buyer: {
          select: {
            id: true,
            publicRef: true,
            publicAlias: true,
            merchantVerificationScope: true,
          },
        },
      },
    });

    const ownerIds = [...new Set(bids.map((b) => b.buyerId))];
    const trustMap = await loadSellerTrustMetrics(ownerIds);

    const reqUsdt = amountUsdtParam?.trim() && Number(amountUsdtParam) > 0 ? parseUsdtToUnits(amountUsdtParam) : null;
    const reqInr = amountInrParam?.trim() && Number(amountInrParam) > 0 ? parseInrToPaise(amountInrParam) : null;

    const enriched = bids
      .map((b) => {
        // Principal is already locked on bid creation when lockedPrincipalUnits > 0
        const effectiveCapacityUnits =
          b.lockedPrincipalUnits > 0n
            ? b.remainingUnits < b.lockedPrincipalUnits
              ? b.remainingUnits
              : b.lockedPrincipalUnits
            : b.remainingUnits;

        const rateStr = b.rate.toString();
        const stats = trustMap.get(b.buyerId) ?? {
          completed: 0,
          outcomes: 0,
          completionPct: null,
          isNew: true,
          medianPaymentSeconds: null,
        };

        let estPayPaise = 0n;
        let computedQtyUnits = 0n;
        let unavailableReason: string | null = null;
        let unavailableLabel: string | null = null;

        if (!b.availableNow) {
          unavailableReason = 'SELLER_OFFLINE';
          unavailableLabel = 'Offline';
        } else if (effectiveCapacityUnits <= 0n) {
          unavailableReason = 'INSUFFICIENT_CAPACITY';
          unavailableLabel = 'Sold out';
        }

        if (reqUsdt !== null) {
          computedQtyUnits = reqUsdt;
          const m = calculateQuoteAmounts({
            quantityUnits: reqUsdt,
            rateStr,
            sellerFeeBps: 0,
            withholdingBps: 0,
          });
          estPayPaise = m.grossPaise;
          if (!unavailableReason) {
            if (reqUsdt < MIN_TRADE_USDT_UNITS) {
              unavailableReason = 'BELOW_MIN';
              unavailableLabel = 'Min 1 USDT';
            } else if (reqUsdt > effectiveCapacityUnits) {
              unavailableReason = 'INSUFFICIENT_CAPACITY';
              unavailableLabel = 'Exceeds avail.';
            }
          }
        } else if (reqInr !== null) {
          try {
            const ceiled = ceilUsdtFromPaise(reqInr, rateStr);
            computedQtyUnits = ceiled.quantityUnits;
            const m = calculateQuoteAmounts({
              quantityUnits: ceiled.quantityUnits,
              rateStr,
              sellerFeeBps: 0,
              withholdingBps: 0,
            });
            estPayPaise = m.grossPaise;
            if (!unavailableReason) {
              if (ceiled.quantityUnits < MIN_TRADE_USDT_UNITS) {
                unavailableReason = 'BELOW_MIN';
                unavailableLabel = 'Min 1 USDT';
              } else if (ceiled.quantityUnits > effectiveCapacityUnits) {
                unavailableReason = 'INSUFFICIENT_CAPACITY';
                unavailableLabel = 'Exceeds avail.';
              }
            }
          } catch {
            unavailableReason = 'BELOW_MIN';
            unavailableLabel = 'Min 1 USDT';
          }
        } else {
          const m = calculateQuoteAmounts({
            quantityUnits: 100_000_000n,
            rateStr,
            sellerFeeBps: 0,
            withholdingBps: 0,
          });
          estPayPaise = m.grossPaise;
        }

        const buyerFeeInfo =
          computedQtyUnits > 0n ? calculateBuyFeeUnits(computedQtyUnits, cfg.sellerFeeBps) : null;

        let viewerEligible = !unavailableReason;
        let ineligibleReason: string | null = unavailableReason;
        let ineligibleLabel: string | null = unavailableLabel;

        if (viewer && viewerEligible) {
          if (env.REQUIRE_KYC && viewer.kycStatus !== 'APPROVED') {
            viewerEligible = false;
            ineligibleReason = 'KYC_REQUIRED';
            ineligibleLabel = 'Verify KYC';
          } else if (viewer.tradingRestricted) {
            viewerEligible = false;
            ineligibleReason = 'TRADING_RESTRICTED';
            ineligibleLabel = 'Restricted';
          } else if (!viewerActiveMethodTypes.has(b.paymentMethodType)) {
            viewerEligible = false;
            ineligibleReason = `MISSING_${b.paymentMethodType}_METHOD`;
            ineligibleLabel = `Add ${b.paymentMethodType}`;
          }
        }

        const alias = b.buyer.publicAlias ?? b.buyer.publicRef;
        return {
          bid: b,
          alias,
          effectiveCapacityUnits,
          stats,
          estPayPaise,
          computedQtyUnits,
          buyerFeeInfo,
          matchesLimits: !unavailableReason,
          viewerEligible,
          ineligibleReason,
          ineligibleLabel,
        };
      })
      .filter((x) => {
        if (eligibleOnly) return x.viewerEligible;
        if (showUnavailable) return true;
        return x.matchesLimits;
      })
      .sort((a, b) => {
        if (a.matchesLimits !== b.matchesLimits) return a.matchesLimits ? -1 : 1;
        // Lowest INR price per USDT first (best deal for buyers)
        if (a.estPayPaise !== b.estPayPaise) return a.estPayPaise < b.estPayPaise ? -1 : 1;
        const aTime = a.stats.medianPaymentSeconds ?? Number.MAX_SAFE_INTEGER;
        const bTime = b.stats.medianPaymentSeconds ?? Number.MAX_SAFE_INTEGER;
        if (aTime !== bTime) return aTime - bTime;
        return a.bid.publicBidId.localeCompare(b.bid.publicBidId);
      });

    const totalOffers = enriched.length;
    const startIdx = cursor
      ? Math.max(0, enriched.findIndex((x) => x.bid.id === cursor) + 1)
      : skip;
    const page = enriched.slice(startIdx, startIdx + limit);
    const nextCursor =
      startIdx + limit < totalOffers && page.length > 0 ? page[page.length - 1].bid.id : null;
    const pagination = buildPaginationMeta(pageNum, limit, totalOffers);

    res.json({
      side: 'sell',
      bids: page.map((item) => ({
        id: item.bid.id,
        bid_id: item.bid.publicBidId,
        side: item.bid.side,
        version: item.bid.version,
        merchant_id: item.bid.buyer.id,
        advertiser_ref: item.bid.buyer.publicRef,
        advertiser_name: item.alias,
        buyer_ref: item.bid.buyer.publicRef,
        buyer_name: item.alias,
        verification_scope: item.bid.buyer.merchantVerificationScope ?? 'Verified identity & bank',
        rate: item.bid.rate.toString(),
        available_capacity: formatUsdt(item.effectiveCapacityUnits, 2),
        escrow_locked: item.bid.lockedPrincipalUnits > 0n,
        min_usdt: '1.00',
        min_inr: formatInrFromPaise(computeGrossPaise(MIN_TRADE_USDT_UNITS, item.bid.rate.toString())),
        max_inr: formatInrFromPaise(item.bid.maxPaise),
        payment_method_type: item.bid.paymentMethodType,
        payment_window_minutes: item.bid.paymentWindowMin,
        available_now: item.bid.availableNow,
        terms: item.bid.terms,
        completed_trades_30d: item.stats.completed,
        finalized_orders_30d: item.stats.outcomes,
        completion_percentage: item.stats.completionPct,
        is_new_buyer: item.stats.isNew,
        median_payment_seconds: item.stats.medianPaymentSeconds,
        matches_limits: item.matchesLimits,
        viewer_eligible: item.viewerEligible,
        ineligible_reason: item.ineligibleReason,
        ineligible_label: item.ineligibleLabel,
        estimated_net_inr: reqUsdt || reqInr ? formatInrFromPaise(item.estPayPaise) : null,
        recalculated_usdt: item.computedQtyUnits > 0n ? formatUsdt(item.computedQtyUnits, 2) : null,
        estimated_buyer_fee_usdt: item.buyerFeeInfo ? formatUsdt(item.buyerFeeInfo.buyerFeeUnits, 2) : null,
        estimated_net_receive_usdt: item.buyerFeeInfo ? formatUsdt(item.buyerFeeInfo.netReceiveUnits, 2) : null,
        expires_at: item.bid.expiresAt.toISOString(),
      })),
      next_cursor: nextCursor,
      pagination,
      fee_bps: cfg.sellerFeeBps,
      buyer_fee_bps: cfg.sellerFeeBps,
      min_trade_usdt: '1.00',
      withholding_bps: cfg.withholdingBps,
    });
  })
);

marketRouter.get(
  '/merchants/:id',
  asyncHandler(async (req, res) => {
    const idParam = String(req.params.id);
    const merchant = await prisma.user.findFirst({
      where: {
        OR: [{ id: idParam }, { publicRef: idParam }, { publicAlias: idParam }],
        status: 'ACTIVE',
      },
      select: {
        id: true,
        publicRef: true,
        publicAlias: true,
        merchantVerificationScope: true,
        kycStatus: true,
        createdAt: true,
      },
    });
    if (!merchant) throw new ApiError(404, 'MERCHANT_NOT_FOUND', 'Seller profile not found');

    const [trustMap, activeBids] = await Promise.all([
      loadSellerTrustMetrics([merchant.id]),
      prisma.bid.findMany({
        where: {
          buyerId: merchant.id,
          side: 'SELL',
          status: 'ACTIVE',
          expiresAt: { gt: new Date() },
          remainingUnits: { gt: 0n },
        },
        select: {
          id: true,
          publicBidId: true,
          side: true,
          rate: true,
          remainingUnits: true,
          minPaise: true,
          maxPaise: true,
          paymentMethodType: true,
          paymentWindowMin: true,
          availableNow: true,
        },
        orderBy: { rate: 'asc' },
      }),
    ]);

    const stats = trustMap.get(merchant.id) ?? {
      completed: 0,
      outcomes: 0,
      completionPct: null,
      isNew: true,
      medianPaymentSeconds: null,
    };

    res.json({
      merchant: {
        id: merchant.id,
        public_ref: merchant.publicRef,
        alias: merchant.publicAlias ?? merchant.publicRef,
        verification_scope: merchant.merchantVerificationScope ?? 'Verified identity & bank',
        kyc_verified: merchant.kycStatus === 'APPROVED',
        join_month: merchant.createdAt.toISOString().slice(0, 7),
        completed_trades_30d: stats.completed,
        outcomes_30d: stats.outcomes,
        completion_percentage: stats.completionPct,
        is_new_buyer: stats.isNew,
        median_payment_seconds: stats.medianPaymentSeconds,
        active_bids: activeBids.map((b) => ({
          id: b.id,
          bid_id: b.publicBidId,
          side: b.side,
          rate: b.rate.toString(),
          available_capacity: formatUsdt(b.remainingUnits, 2),
          min_inr: formatInrFromPaise(b.minPaise),
          max_inr: formatInrFromPaise(b.maxPaise),
          payment_method_type: b.paymentMethodType,
          payment_window_minutes: b.paymentWindowMin,
          available_now: b.availableNow,
        })),
      },
    });
  })
);

marketRouter.get(
  '/blocks',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const rows = await prisma.userBlock.findMany({
      where: { blockerId: actor.userId },
      include: { blocked: { select: { id: true, publicRef: true, publicAlias: true } } },
    });
    res.json({
      blocks: rows.map((r) => ({
        blocked_id: r.blocked.id,
        public_ref: r.blocked.publicRef,
        alias: r.blocked.publicAlias ?? r.blocked.publicRef,
        created_at: r.createdAt.toISOString(),
      })),
    });
  })
);

marketRouter.post(
  '/blocks',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const { blocked_id } = z.object({ blocked_id: z.string().min(4) }).parse(req.body);
    const target = await prisma.user.findFirst({
      where: { OR: [{ id: blocked_id }, { publicRef: blocked_id }] },
      select: { id: true },
    });
    if (!target || target.id === actor.userId) {
      throw new ApiError(422, 'INVALID_BLOCK_TARGET', 'Cannot block this account');
    }
    await prisma.userBlock.upsert({
      where: { blockerId_blockedId: { blockerId: actor.userId, blockedId: target.id } },
      update: {},
      create: { blockerId: actor.userId, blockedId: target.id },
    });
    res.status(201).json({ blocked_id: target.id });
  })
);

marketRouter.delete(
  '/blocks/:blockedId',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    await prisma.userBlock.deleteMany({
      where: { blockerId: actor.userId, blockedId: String(req.params.blockedId) },
    });
    res.json({ unblocked: true });
  })
);

// STRICT RULE: Users can ONLY create SELL USDT bids!
// Creating a bid IMMEDIATELY locks principal in RESERVED and deducts the 0.50% fee to PLATFORM_FEE.
marketRouter.post(
  '/bids',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const parsed = z
      .object({
        side: z.string().optional(),
        rate: z.string().regex(/^\d+(\.\d{1,4})?$/),
        total_usdt: z.string().regex(/^\d+(\.\d{1,6})?$/),
        min_inr: z.string().regex(/^\d+(\.\d{1,2})?$/).optional(),
        max_inr: z.string().regex(/^\d+(\.\d{1,2})?$/).optional(),
        payment_method_id: z.string().min(4),
        payment_window_minutes: z.number().int().min(10).max(60).default(15),
        expires_in_hours: z.number().int().min(1).max(720).default(168),
        terms: z.string().max(500).optional(),
        available_now: z.boolean().default(true),
      })
      .parse(req.body);

    if (parsed.side && parsed.side.toUpperCase() !== 'SELL') {
      throw new ApiError(
        422,
        'ONLY_SELL_BIDS_ALLOWED',
        'Only USDT sell bids can be created. To buy USDT, select a seller offer and pay with UPI/IMPS/NEFT.'
      );
    }

    if (parsed.terms && FORBIDDEN_TERMS_RE.test(parsed.terms)) {
      throw new ApiError(
        422,
        'PROHIBITED_TERMS',
        'Terms cannot request external messaging, different bank accounts, or extra fees'
      );
    }

    await assertEligibleTrader(actor.userId, 'SELLER');
    const cfg = await getActivePlatformConfig();
    const feeBps = cfg.sellerFeeBps; // 50 bps = 0.50%

    parseRateToScaled(parsed.rate);
    const totalUnits = parseUsdtToUnits(parsed.total_usdt);
    if (totalUnits < MIN_TRADE_USDT_UNITS) {
      throw new ApiError(422, 'MIN_SELL_USDT', 'Minimum sell bid quantity is 1.00 USDT.');
    }

    const totalMath = calculateQuoteAmounts({
      quantityUnits: totalUnits,
      rateStr: parsed.rate,
      sellerFeeBps: 0,
      withholdingBps: 0,
    });
    // No maximum limits; keep DB minPaise/maxPaise populated for backwards compatibility
    const minPaise = parsed.min_inr ? parseInrToPaise(parsed.min_inr) : computeGrossPaise(MIN_TRADE_USDT_UNITS, parsed.rate);
    const maxPaise = parsed.max_inr ? parseInrToPaise(parsed.max_inr) : totalMath.grossPaise;

    const method = await prisma.paymentMethod.findUnique({ where: { id: parsed.payment_method_id } });
    if (!method || method.ownerId !== actor.userId || method.status !== 'ACTIVE') {
      throw new ApiError(422, 'INVALID_PAYMENT_METHOD', 'Select an active verified payment method');
    }

    const feeUnits = divRoundHalfUp(totalUnits * BigInt(feeBps), 10_000n);
    const totalDebitUnits = totalUnits + feeUnits;

    const bid = await prisma.$transaction(async (tx) => {
      const accounts = await lockLedgerAccountsInOrder(tx, [
        userAccountKey(actor.userId, 'AVAILABLE'),
        userAccountKey(actor.userId, 'RESERVED'),
        systemAccountKey('PLATFORM_FEE'),
      ]);
      const avail = accounts.get(userAccountKey(actor.userId, 'AVAILABLE'))?.balanceUnits ?? 0n;
      if (avail < totalDebitUnits) {
        const shortfall = totalDebitUnits - avail;
        throw new ApiError(
          422,
          'INSUFFICIENT_BALANCE',
          `Need ${formatUsdt(totalDebitUnits, 2)} USDT (${formatUsdt(totalUnits, 2)} locked + ${formatUsdt(feeUnits, 2)} fee at ${(feeBps / 100).toFixed(2)}%). Shortfall: ${formatUsdt(shortfall, 2)} USDT.`,
          {
            required_usdt: formatUsdt(totalDebitUnits, 2),
            available_usdt: formatUsdt(avail, 2),
            fee_usdt: formatUsdt(feeUnits, 2),
            shortfall_usdt: formatUsdt(shortfall, 2),
          }
        );
      }

      const publicBidId = generateOpaqueRef('SELL', 5);
      const created = await tx.bid.create({
        data: {
          publicBidId,
          buyerId: actor.userId,
          side: 'SELL',
          rate: parsed.rate,
          totalUnits,
          remainingUnits: totalUnits,
          reservedUnits: 0n,
          consumedUnits: 0n,
          lockedPrincipalUnits: totalUnits,
          lockedFeeUnits: feeUnits,
          minPaise,
          maxPaise,
          paymentMethodId: method.id,
          paymentMethodType: method.methodType,
          paymentWindowMin: parsed.payment_window_minutes,
          terms: parsed.terms?.trim() || null,
          availableNow: parsed.available_now,
          status: 'ACTIVE',
          expiresAt: new Date(Date.now() + parsed.expires_in_hours * 3600_000),
        },
      });

      const postings: Array<{ ownerKey: string; signedUnits: bigint }> = [
        { ownerKey: userAccountKey(actor.userId, 'AVAILABLE'), signedUnits: -totalDebitUnits },
        { ownerKey: userAccountKey(actor.userId, 'RESERVED'), signedUnits: totalUnits },
      ];
      if (feeUnits > 0n) {
        postings.push({ ownerKey: systemAccountKey('PLATFORM_FEE'), signedUnits: feeUnits });
      }

      await postBalancedJournal(tx, {
        operationKey: `bid-lock:${created.id}`,
        kind: 'BID_LOCK_AND_FEE',
        description: `Lock ${formatUsdt(totalUnits, 2)} USDT & deduct ${(feeBps / 100).toFixed(2)}% creation fee (${formatUsdt(feeUnits, 2)} USDT) for ${publicBidId}`,
        createdByActor: actor.userId,
        postings,
      });

      await recordAuditLog(tx, {
        requestId,
        actorRole: actor.role,
        actorId: actor.userId,
        action: 'SELL_BID_CREATED_LOCKED',
        targetType: 'Bid',
        targetId: created.id,
        metadata: {
          publicBidId,
          lockedUnits: totalUnits.toString(),
          feeUnits: feeUnits.toString(),
          feeBps,
        },
      });

      return created;
    });

    res.status(201).json({
      id: bid.id,
      bid_id: bid.publicBidId,
      side: bid.side,
      version: bid.version,
      status: bid.status,
      rate: bid.rate.toString(),
      total_usdt: formatUsdt(bid.totalUnits, 2),
      locked_principal_usdt: formatUsdt(bid.lockedPrincipalUnits, 2),
      fee_deducted_usdt: formatUsdt(bid.lockedFeeUnits, 2),
      remaining_usdt: formatUsdt(bid.remainingUnits, 2),
      min_inr: formatInrFromPaise(bid.minPaise),
      max_inr: formatInrFromPaise(bid.maxPaise),
      payment_method_type: bid.paymentMethodType,
      payment_window_minutes: bid.paymentWindowMin,
      expires_at: bid.expiresAt.toISOString(),
    });
  })
);

marketRouter.patch(
  '/bids/:id',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const parsed = z
      .object({
        expected_version: z.number().int().positive(),
        status: z.enum(['ACTIVE', 'PAUSED', 'ARCHIVED', 'CLOSED']).optional(),
        rate: z.string().regex(/^\d+(\.\d{1,4})?$/).optional(),
        min_inr: z.string().regex(/^\d+(\.\d{1,2})?$/).optional(),
        max_inr: z.string().regex(/^\d+(\.\d{1,2})?$/).optional(),
        payment_window_minutes: z.number().int().min(10).max(60).optional(),
        available_now: z.boolean().optional(),
        terms: z.string().max(500).optional(),
      })
      .parse(req.body);

    if (parsed.terms && FORBIDDEN_TERMS_RE.test(parsed.terms)) {
      throw new ApiError(
        422,
        'PROHIBITED_TERMS',
        'Terms cannot request external messaging, different bank accounts, or extra fees'
      );
    }

    if (parsed.status === 'ARCHIVED' || parsed.status === 'CLOSED') {
      const removed = await removeAndUnlockSellBid({
        bidId: String(req.params.id),
        actorUserId: actor.userId,
        expectedVersion: parsed.expected_version,
        requestId,
      });
      return res.json({
        id: removed.bid.id,
        bid_id: removed.bid.publicBidId,
        side: removed.bid.side,
        status: removed.bid.status,
        unlocked_usdt: formatUsdt(removed.unlockedUnits, 2),
        remaining_usdt: formatUsdt(removed.bid.remainingUnits, 2),
        version: removed.bid.version,
      });
    }

    const existing = await prisma.bid.findFirst({
      where: { OR: [{ id: String(req.params.id) }, { publicBidId: String(req.params.id) }] },
    });
    if (!existing) throw new ApiError(404, 'BID_NOT_FOUND', 'Sell bid not found');
    if (existing.buyerId !== actor.userId) throw new ApiError(403, 'FORBIDDEN', 'Not bid owner');
    if (existing.status === 'CLOSED' || existing.status === 'ARCHIVED') {
      throw new ApiError(409, 'BID_ARCHIVED', 'This sell bid has already been removed');
    }
    if (existing.version !== parsed.expected_version) {
      throw new ApiError(409, 'STATE_CHANGED', 'Sell bid version mismatch');
    }

    const nextRate = parsed.rate ?? existing.rate.toString();
    parseRateToScaled(nextRate);
    const nextMin = parsed.min_inr ? parseInrToPaise(parsed.min_inr) : existing.minPaise;
    const nextMax = parsed.max_inr ? parseInrToPaise(parsed.max_inr) : existing.maxPaise;
    if (nextMin > nextMax) throw new ApiError(422, 'INVERTED_LIMITS', 'min_inr cannot exceed max_inr');

    const targetStatus: BidStatus = (parsed.status ?? existing.status) as BidStatus;
    if (targetStatus === 'ACTIVE' && existing.remainingUnits <= 0n) {
      throw new ApiError(422, 'BID_EXHAUSTED', 'Cannot resume an exhausted bid with 0 remaining USDT');
    }

    const updated = await prisma.bid.updateMany({
      where: { id: existing.id, version: parsed.expected_version },
      data: {
        status: targetStatus,
        rate: nextRate,
        minPaise: nextMin,
        maxPaise: nextMax,
        paymentWindowMin: parsed.payment_window_minutes ?? existing.paymentWindowMin,
        availableNow: parsed.available_now ?? existing.availableNow,
        terms: parsed.terms !== undefined ? parsed.terms.trim() || null : existing.terms,
        version: { increment: 1 },
      },
    });
    if (updated.count === 0) throw new ApiError(409, 'STATE_CHANGED', 'Concurrent bid update');

    const fresh = await prisma.bid.findUniqueOrThrow({ where: { id: existing.id } });
    res.json({
      id: fresh.id,
      bid_id: fresh.publicBidId,
      side: fresh.side,
      status: fresh.status,
      rate: fresh.rate.toString(),
      available_now: fresh.availableNow,
      version: fresh.version,
    });
  })
);

marketRouter.delete(
  '/bids/:id',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const removed = await removeAndUnlockSellBid({
      bidId: String(req.params.id),
      actorUserId: actor.userId,
      requestId,
    });
    res.json({
      removed: true,
      id: removed.bid.id,
      bid_id: removed.bid.publicBidId,
      status: removed.bid.status,
      unlocked_usdt: formatUsdt(removed.unlockedUnits, 2),
      open_orders_locked_usdt: formatUsdt(removed.bid.reservedUnits, 2),
    });
  })
);

marketRouter.post(
  '/quotes',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const raw = (req.body ?? {}) as Record<string, unknown>;
    const parsed = z
      .object({
        bid_id: z.string().min(4),
        quantity: z.string().regex(/^\d+(\.\d{1,6})?$/).optional(),
        inr_amount: z.string().regex(/^\d+(\.\d{1,2})?$/).optional(),
        bank_method_id: z.string().min(4).optional(),
      })
      .parse({
        bid_id: raw.bid_id ?? raw.bidId,
        quantity: raw.quantity ?? raw.quantityUsdt,
        inr_amount: raw.inr_amount ?? raw.targetInr,
        bank_method_id: raw.bank_method_id ?? raw.bankMethodId,
      });

    const quote = await createQuoteService({
      actorUserId: actor.userId,
      bidId: parsed.bid_id,
      quantity: parsed.quantity,
      inrAmount: parsed.inr_amount,
      bankMethodId: parsed.bank_method_id,
    });
    res.status(201).json(quote);
  })
);
