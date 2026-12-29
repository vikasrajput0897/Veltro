import { Router } from 'express';
import { z } from 'zod';
import { PaymentMethodType, Prisma } from '@prisma/client';
import { prisma } from '../db/prisma.js';
import { ApiError, asyncHandler, reqId } from '../http/errors.js';
import { requireMember, resolveOptionalMember, type AuthedRequest } from '../auth/session.js';
import {
  calculateQuoteAmounts,
  floorUsdtFromPaise,
  formatInrFromPaise,
  formatUsdt,
  parseInrToPaise,
  parseRateToScaled,
  parseUsdtToUnits,
} from '../domain/money.js';
import { getUserUsdtBalances } from '../domain/ledger.js';
import { assertEligibleTrader, createQuoteService } from '../modules/orders.js';
import { getActivePlatformConfig } from '../modules/config.js';
import { recordAuditLog } from '../modules/audit.js';
import { generateOpaqueRef } from '../security/crypto.js';

export const marketRouter = Router();

marketRouter.get(
  '/bids',
  asyncHandler(async (req, res) => {
    const asset = String(req.query.asset ?? 'USDT').toUpperCase();
    const fiat = String(req.query.fiat ?? 'INR').toUpperCase();
    const side = String(req.query.side ?? 'buy').toLowerCase();
    const rawMethod = (req.query.method as string | undefined)?.toUpperCase();
    const mine = req.query.mine === 'true';
    const eligibleOnly = req.query.eligible_only === 'true';
    const amountUsdtParam = req.query.amount_usdt as string | undefined;
    const amountInrParam = req.query.amount_inr as string | undefined;
    const cursor = req.query.cursor as string | undefined;
    const limit = Math.min(50, Math.max(1, Number(req.query.limit ?? 20) || 20));

    if (asset !== 'USDT' || fiat !== 'INR' || side !== 'buy') {
      throw new ApiError(422, 'UNSUPPORTED_MARKET', 'First release supports asset=USDT&fiat=INR&side=buy');
    }

    if (mine) {
      const actor = await resolveOptionalMember(req);
      if (!actor) throw new ApiError(401, 'UNAUTHORIZED', 'Authentication required');
      const myBids = await prisma.bid.findMany({
        where: { buyerId: actor.userId },
        include: { paymentMethod: true },
        orderBy: { createdAt: 'desc' },
      });
      return res.json({
        bids: myBids.map((b) => ({
          id: b.id,
          bid_id: b.publicBidId,
          rate: b.rate.toString(),
          total_usdt: formatUsdt(b.totalUnits, 2),
          remaining_usdt: formatUsdt(b.remainingUnits, 2),
          min_inr: formatInrFromPaise(b.minPaise),
          max_inr: formatInrFromPaise(b.maxPaise),
          payment_method_type: b.paymentMethodType,
          payment_method_mask: b.paymentMethod.maskedAccount,
          payment_window_minutes: b.paymentWindowMin,
          status: b.status,
          version: b.version,
          expires_at: b.expiresAt.toISOString(),
        })),
        next_cursor: null,
      });
    }

    const viewer = await resolveOptionalMember(req);
    const cfg = await getActivePlatformConfig();
    const now = new Date();

    let methodWhere: Prisma.BidWhereInput = {};
    if (rawMethod === 'BANK_TRANSFER') {
      methodWhere = { paymentMethodType: { in: ['NEFT', 'RTGS'] } };
    } else if (rawMethod && ['UPI', 'IMPS', 'NEFT', 'RTGS'].includes(rawMethod)) {
      methodWhere = { paymentMethodType: rawMethod as PaymentMethodType };
    }

    const where: Prisma.BidWhereInput = {
      asset: 'USDT',
      fiat: 'INR',
      side: 'BUY',
      status: 'ACTIVE',
      expiresAt: { gt: now },
      remainingUnits: { gt: 0n },
      ...(viewer ? { buyerId: { not: viewer.userId } } : {}),
      ...methodWhere,
      buyer: {
        status: 'ACTIVE',
        kycStatus: 'APPROVED',
        tradingRestricted: false,
        role: { in: ['BUYER', 'ADMIN'] },
      },
    };

    let viewerActiveMethodTypes = new Set<string>();
    let viewerAvailUnits: bigint | null = null;
    if (viewer) {
      const [methods, balances] = await Promise.all([
        prisma.paymentMethod.findMany({
          where: { ownerId: viewer.userId, status: 'ACTIVE' },
          select: { methodType: true },
        }),
        getUserUsdtBalances(prisma, viewer.userId),
      ]);
      viewerActiveMethodTypes = new Set(methods.map((m) => m.methodType));
      viewerAvailUnits = balances.availableUnits;
    }

    const bids = await prisma.bid.findMany({
      where,
      include: {
        buyer: { select: { id: true, publicRef: true, displayName: true } },
        paymentMethod: { select: { maskedAccount: true, methodType: true } },
      },
    });

    const since30d = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const buyerIds = [...new Set(bids.map((b) => b.buyerId))];
    const orderStats =
      buyerIds.length > 0
        ? await prisma.order.groupBy({
            by: ['buyerId', 'state'],
            where: {
              buyerId: { in: buyerIds },
              createdAt: { gte: since30d },
              state: { in: ['COMPLETED', 'CANCELLED', 'EXPIRED', 'DISPUTED', 'FAILED'] },
            },
            _count: { _all: true },
          })
        : [];

    const statsByBuyer = new Map<string, { completed: number; finalized: number }>();
    for (const row of orderStats) {
      const cur = statsByBuyer.get(row.buyerId) ?? { completed: 0, finalized: 0 };
      cur.finalized += row._count._all;
      if (row.state === 'COMPLETED') cur.completed += row._count._all;
      statsByBuyer.set(row.buyerId, cur);
    }

    const reqUsdt = amountUsdtParam?.trim() ? parseUsdtToUnits(amountUsdtParam) : null;
    const reqInr = amountInrParam?.trim() ? parseInrToPaise(amountInrParam) : null;

    const enriched = bids
      .map((b) => {
        const rateStr = b.rate.toString();
        const stats = statsByBuyer.get(b.buyerId) ?? { completed: 0, finalized: 0 };
        const completionPct =
          stats.finalized > 0 ? Math.round((stats.completed / stats.finalized) * 1000) / 10 : null;
        let estNetPaise = 0n;
        let computedQtyUnits = 0n;
        let matchesQuery = true;
        let requiredUnitsForViewer = 0n;

        if (reqUsdt !== null) {
          computedQtyUnits = reqUsdt;
          const m = calculateQuoteAmounts({
            quantityUnits: reqUsdt,
            rateStr,
            sellerFeeBps: cfg.sellerFeeBps,
            withholdingBps: cfg.withholdingBps,
          });
          estNetPaise = m.expectedPaise;
          requiredUnitsForViewer = m.requiredUnits;
          if (reqUsdt > b.remainingUnits || m.grossPaise < b.minPaise || m.grossPaise > b.maxPaise) {
            matchesQuery = false;
          }
        } else if (reqInr !== null) {
          try {
            const floored = floorUsdtFromPaise(reqInr, rateStr);
            computedQtyUnits = floored.quantityUnits;
            const m = calculateQuoteAmounts({
              quantityUnits: floored.quantityUnits,
              rateStr,
              sellerFeeBps: cfg.sellerFeeBps,
              withholdingBps: cfg.withholdingBps,
            });
            estNetPaise = m.expectedPaise;
            requiredUnitsForViewer = m.requiredUnits;
            if (
              floored.quantityUnits > b.remainingUnits ||
              m.grossPaise < b.minPaise ||
              m.grossPaise > b.maxPaise
            ) {
              matchesQuery = false;
            }
          } catch {
            matchesQuery = false;
          }
        } else {
          const m = calculateQuoteAmounts({
            quantityUnits: 100_000_000n,
            rateStr,
            sellerFeeBps: cfg.sellerFeeBps,
            withholdingBps: cfg.withholdingBps,
          });
          estNetPaise = m.expectedPaise;
        }

        let viewerEligible = true;
        let ineligibleReason: string | null = null;
        if (viewer) {
          if (viewer.kycStatus !== 'APPROVED') {
            viewerEligible = false;
            ineligibleReason = 'KYC_REQUIRED';
          } else if (viewer.tradingRestricted) {
            viewerEligible = false;
            ineligibleReason = 'TRADING_RESTRICTED';
          } else if (!viewerActiveMethodTypes.has(b.paymentMethodType)) {
            viewerEligible = false;
            ineligibleReason = `MISSING_${b.paymentMethodType}_METHOD`;
          } else if (
            requiredUnitsForViewer > 0n &&
            viewerAvailUnits !== null &&
            viewerAvailUnits < requiredUnitsForViewer
          ) {
            viewerEligible = false;
            ineligibleReason = 'INSUFFICIENT_BALANCE';
          }
        }

        return {
          bid: b,
          stats,
          completionPct,
          isNewBuyer: stats.finalized === 0,
          estNetPaise,
          computedQtyUnits,
          matchesQuery,
          viewerEligible,
          ineligibleReason,
        };
      })
      .filter((x) => x.matchesQuery && (!eligibleOnly || x.viewerEligible))
      .sort((a, b) => {
        if (b.estNetPaise !== a.estNetPaise) return b.estNetPaise > a.estNetPaise ? 1 : -1;
        return (b.completionPct ?? -1) - (a.completionPct ?? -1);
      });

    const startIdx = cursor ? Math.max(0, enriched.findIndex((x) => x.bid.id === cursor) + 1) : 0;
    const page = enriched.slice(startIdx, startIdx + limit);
    const nextCursor =
      startIdx + limit < enriched.length && page.length > 0 ? page[page.length - 1].bid.id : null;

    res.json({
      bids: page.map((item) => ({
        id: item.bid.id,
        bid_id: item.bid.publicBidId,
        version: item.bid.version,
        buyer_ref: item.bid.buyer.publicRef,
        buyer_name: item.bid.buyer.displayName,
        rate: item.bid.rate.toString(),
        available_capacity: formatUsdt(item.bid.remainingUnits, 2),
        min_inr: formatInrFromPaise(item.bid.minPaise),
        max_inr: formatInrFromPaise(item.bid.maxPaise),
        payment_method_type: item.bid.paymentMethodType,
        payment_window_minutes: item.bid.paymentWindowMin,
        completed_trades_30d: item.stats.completed,
        finalized_orders_30d: item.stats.finalized,
        completion_percentage: item.completionPct,
        is_new_buyer: item.isNewBuyer,
        viewer_eligible: item.viewerEligible,
        ineligible_reason: item.ineligibleReason,
        estimated_net_inr: reqUsdt || reqInr ? formatInrFromPaise(item.estNetPaise) : null,
        recalculated_usdt: item.computedQtyUnits > 0n ? formatUsdt(item.computedQtyUnits, 2) : null,
        expires_at: item.bid.expiresAt.toISOString(),
      })),
      next_cursor: nextCursor,
      fee_bps: cfg.sellerFeeBps,
      withholding_bps: cfg.withholdingBps,
    });
  })
);

marketRouter.post(
  '/bids',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const buyerUser = await assertEligibleTrader(actor.userId, 'BUYER');
    const parsed = z
      .object({
        rate: z.string().regex(/^\d+(\.\d{1,4})?$/),
        total_usdt: z.string().regex(/^\d+(\.\d{1,6})?$/),
        min_inr: z.string().regex(/^\d+(\.\d{1,2})?$/),
        max_inr: z.string().regex(/^\d+(\.\d{1,2})?$/),
        payment_method_id: z.string().min(4),
        payment_window_minutes: z.number().int().min(10).max(60).default(15),
        expires_in_hours: z.number().int().min(1).max(720).default(168),
      })
      .parse(req.body);

    parseRateToScaled(parsed.rate);
    const totalUnits = parseUsdtToUnits(parsed.total_usdt);
    const minPaise = parseInrToPaise(parsed.min_inr);
    const maxPaise = parseInrToPaise(parsed.max_inr);
    if (minPaise > maxPaise) throw new ApiError(422, 'INVERTED_LIMITS', 'min_inr cannot exceed max_inr');

    const method = await prisma.paymentMethod.findUnique({ where: { id: parsed.payment_method_id } });
    if (!method || method.ownerId !== actor.userId || method.status !== 'ACTIVE') {
      throw new ApiError(422, 'INVALID_PAYMENT_METHOD', 'Active payment method required');
    }
    if (!buyerUser.permittedMethods.includes(method.methodType)) {
      throw new ApiError(422, 'METHOD_NOT_PERMITTED', `${method.methodType} is not permitted for your buyer profile`);
    }

    const totalMath = calculateQuoteAmounts({
      quantityUnits: totalUnits,
      rateStr: parsed.rate,
      sellerFeeBps: 0,
      withholdingBps: 0,
    });

    const startOfDay = new Date();
    startOfDay.setUTCHours(0, 0, 0, 0);
    const [todayOrders, activeBids] = await Promise.all([
      prisma.order.findMany({
        where: {
          buyerId: actor.userId,
          createdAt: { gte: startOfDay },
          state: { notIn: ['CANCELLED', 'EXPIRED', 'FAILED'] },
        },
        select: { grossPaise: true },
      }),
      prisma.bid.findMany({
        where: { buyerId: actor.userId, status: 'ACTIVE', expiresAt: { gt: new Date() } },
        select: { remainingUnits: true, rate: true },
      }),
    ]);
    const usedTodayPaise = todayOrders.reduce((acc, o) => acc + o.grossPaise, 0n);
    const openBidsPaise = activeBids.reduce(
      (acc, b) =>
        acc +
        calculateQuoteAmounts({
          quantityUnits: b.remainingUnits,
          rateStr: b.rate.toString(),
          sellerFeeBps: 0,
          withholdingBps: 0,
        }).grossPaise,
      0n
    );
    if (usedTodayPaise + openBidsPaise + totalMath.grossPaise > buyerUser.dailyExposurePaise) {
      throw new ApiError(422, 'EXPOSURE_LIMIT_EXCEEDED', 'Bid value exceeds remaining daily exposure limit');
    }

    const bid = await prisma.bid.create({
      data: {
        publicBidId: generateOpaqueRef('BID', 5),
        buyerId: actor.userId,
        rate: parsed.rate,
        totalUnits,
        remainingUnits: totalUnits,
        minPaise,
        maxPaise,
        paymentMethodId: method.id,
        paymentMethodType: method.methodType,
        paymentWindowMin: parsed.payment_window_minutes,
        status: 'ACTIVE',
        expiresAt: new Date(Date.now() + parsed.expires_in_hours * 3600_000),
      },
    });
    await recordAuditLog(prisma, {
      requestId,
      actorRole: actor.role,
      actorId: actor.userId,
      action: 'BID_CREATED',
      targetType: 'Bid',
      targetId: bid.id,
    });

    res.status(201).json({
      id: bid.id,
      bid_id: bid.publicBidId,
      version: bid.version,
      status: bid.status,
      rate: bid.rate.toString(),
      remaining_usdt: formatUsdt(bid.remainingUnits, 2),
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
        status: z.enum(['ACTIVE', 'PAUSED', 'CLOSED']).optional(),
        rate: z.string().regex(/^\d+(\.\d{1,4})?$/).optional(),
        min_inr: z.string().regex(/^\d+(\.\d{1,2})?$/).optional(),
        max_inr: z.string().regex(/^\d+(\.\d{1,2})?$/).optional(),
        payment_window_minutes: z.number().int().min(10).max(60).optional(),
      })
      .parse(req.body);

    const existing = await prisma.bid.findFirst({
      where: { OR: [{ id: String(req.params.id) }, { publicBidId: String(req.params.id) }] },
    });
    if (!existing) throw new ApiError(404, 'BID_NOT_FOUND', 'Bid not found');
    if (existing.buyerId !== actor.userId) throw new ApiError(403, 'FORBIDDEN', 'Not bid owner');
    if (existing.status === 'CLOSED') throw new ApiError(409, 'BID_CLOSED', 'Bid is closed');
    if (existing.version !== parsed.expected_version) {
      throw new ApiError(409, 'STATE_CHANGED', 'Bid version mismatch');
    }

    if (parsed.rate) parseRateToScaled(parsed.rate);
    const nextMin = parsed.min_inr ? parseInrToPaise(parsed.min_inr) : existing.minPaise;
    const nextMax = parsed.max_inr ? parseInrToPaise(parsed.max_inr) : existing.maxPaise;
    if (nextMin > nextMax) throw new ApiError(422, 'INVERTED_LIMITS', 'min_inr > max_inr');

    const updated = await prisma.bid.updateMany({
      where: { id: existing.id, version: parsed.expected_version },
      data: {
        status: parsed.status ?? existing.status,
        rate: parsed.rate ?? existing.rate,
        minPaise: nextMin,
        maxPaise: nextMax,
        paymentWindowMin: parsed.payment_window_minutes ?? existing.paymentWindowMin,
        version: { increment: 1 },
      },
    });
    if (updated.count === 0) throw new ApiError(409, 'STATE_CHANGED', 'Concurrent bid update');

    const fresh = await prisma.bid.findUniqueOrThrow({ where: { id: existing.id } });
    await recordAuditLog(prisma, {
      requestId,
      actorRole: actor.role,
      actorId: actor.userId,
      action: 'BID_UPDATED',
      targetType: 'Bid',
      targetId: fresh.id,
      metadata: { status: fresh.status, version: fresh.version },
    });

    res.json({
      id: fresh.id,
      bid_id: fresh.publicBidId,
      status: fresh.status,
      rate: fresh.rate.toString(),
      version: fresh.version,
    });
  })
);

marketRouter.post(
  '/quotes',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const parsed = z
      .object({
        bid_id: z.string().min(4),
        quantity: z.string().regex(/^\d+(\.\d{1,6})?$/).optional(),
        inr_amount: z.string().regex(/^\d+(\.\d{1,2})?$/).optional(),
      })
      .parse(req.body);

    const quote = await createQuoteService({
      sellerId: actor.userId,
      bidId: parsed.bid_id,
      quantity: parsed.quantity,
      inrAmount: parsed.inr_amount,
    });
    res.status(201).json(quote);
  })
);
