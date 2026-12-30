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
  TOKEN_QUOTE_STEP_UNITS,
} from '../domain/money.js';
import { getUserUsdtBalances } from '../domain/ledger.js';
import { assertEligibleTrader, createQuoteService } from '../modules/orders.js';
import { getActivePlatformConfig } from '../modules/config.js';
import { recordAuditLog } from '../modules/audit.js';
import { generateOpaqueRef } from '../security/crypto.js';

export const marketRouter = Router();

function computeMaxSellableUnits(availUnits: bigint, sellerFeeBps: number): bigint {
  if (availUnits <= 0n) return 0n;
  const denom = BigInt(10_000 + sellerFeeBps);
  let qty = (((availUnits * 10_000n) / denom) / TOKEN_QUOTE_STEP_UNITS) * TOKEN_QUOTE_STEP_UNITS;
  while (qty > 0n) {
    const m = calculateQuoteAmounts({
      quantityUnits: qty,
      rateStr: '90.0000',
      sellerFeeBps,
      withholdingBps: 0,
    });
    if (m.requiredUnits <= availUnits) return qty;
    qty = qty > TOKEN_QUOTE_STEP_UNITS ? qty - TOKEN_QUOTE_STEP_UNITS : 0n;
  }
  return 0n;
}

async function computeActiveSellCommittedUnits(userId: string, sellerFeeBps: number, excludeBidId?: string): Promise<bigint> {
  const ads = await prisma.bid.findMany({
    where: {
      buyerId: userId,
      side: 'SELL',
      status: 'ACTIVE',
      expiresAt: { gt: new Date() },
      remainingUnits: { gt: 0n },
      ...(excludeBidId ? { id: { not: excludeBidId } } : {}),
    },
    select: { remainingUnits: true },
  });
  let total = 0n;
  for (const ad of ads) {
    const fee = (ad.remainingUnits * BigInt(sellerFeeBps) + 5_000n) / 10_000n;
    total += ad.remainingUnits + fee;
  }
  return total;
}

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

    if (asset !== 'USDT' || fiat !== 'INR' || (side !== 'buy' && side !== 'sell')) {
      throw new ApiError(422, 'UNSUPPORTED_MARKET', 'Supported market pairs: asset=USDT&fiat=INR&side=buy|sell');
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
          side: b.side,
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

    const isSellSide = side === 'sell';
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
      side: isSellSide ? 'SELL' : 'BUY',
      status: 'ACTIVE',
      expiresAt: { gt: now },
      remainingUnits: { gt: 0n },
      ...(viewer ? { buyerId: { not: viewer.userId } } : {}),
      ...methodWhere,
      buyer: {
        status: 'ACTIVE',
        kycStatus: 'APPROVED',
        tradingRestricted: false,
        ...(isSellSide ? {} : { role: { in: ['BUYER', 'ADMIN'] } }),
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

    const ownerIds = [...new Set(bids.map((b) => b.buyerId))];
    const since30d = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    const [orderStats, sellerAvailMap] = await Promise.all([
      ownerIds.length > 0
        ? prisma.order.groupBy({
            by: [isSellSide ? 'sellerId' : 'buyerId', 'state'],
            where: {
              ...(isSellSide ? { sellerId: { in: ownerIds } } : { buyerId: { in: ownerIds } }),
              createdAt: { gte: since30d },
              state: { in: ['COMPLETED', 'CANCELLED', 'EXPIRED', 'DISPUTED', 'FAILED'] },
            },
            _count: { _all: true },
          })
        : Promise.resolve([]),
      isSellSide && ownerIds.length > 0
        ? Promise.all(
            ownerIds.map(async (uid) => {
              const bal = await getUserUsdtBalances(prisma, uid);
              return [uid, computeMaxSellableUnits(bal.availableUnits, cfg.sellerFeeBps)] as const;
            })
          ).then((entries) => new Map(entries))
        : Promise.resolve(new Map<string, bigint>()),
    ]);

    const statsByOwner = new Map<string, { completed: number; finalized: number }>();
    for (const row of orderStats) {
      const uid = isSellSide
        ? (row as { sellerId?: string }).sellerId
        : (row as { buyerId?: string }).buyerId;
      if (!uid) continue;
      const cur = statsByOwner.get(uid) ?? { completed: 0, finalized: 0 };
      cur.finalized += row._count._all;
      if (row.state === 'COMPLETED') cur.completed += row._count._all;
      statsByOwner.set(uid, cur);
    }

    const reqUsdt = amountUsdtParam?.trim() ? parseUsdtToUnits(amountUsdtParam) : null;
    const reqInr = amountInrParam?.trim() ? parseInrToPaise(amountInrParam) : null;

    const enriched = bids
      .map((b) => {
        const sellerMax = isSellSide ? (sellerAvailMap.get(b.buyerId) ?? 0n) : b.remainingUnits;
        const effectiveCapacityUnits =
          b.remainingUnits < sellerMax ? b.remainingUnits : sellerMax;

        const rateStr = b.rate.toString();
        const stats = statsByOwner.get(b.buyerId) ?? { completed: 0, finalized: 0 };
        const completionPct =
          stats.finalized > 0 ? Math.round((stats.completed / stats.finalized) * 1000) / 10 : null;
        let estNetPaise = 0n;
        let computedQtyUnits = 0n;
        let matchesQuery = effectiveCapacityUnits > 0n;
        let requiredUnitsForViewer = 0n;

        if (matchesQuery && reqUsdt !== null) {
          computedQtyUnits = reqUsdt;
          const m = calculateQuoteAmounts({
            quantityUnits: reqUsdt,
            rateStr,
            sellerFeeBps: cfg.sellerFeeBps,
            withholdingBps: cfg.withholdingBps,
          });
          estNetPaise = m.expectedPaise;
          requiredUnitsForViewer = m.requiredUnits;
          if (reqUsdt > effectiveCapacityUnits || m.grossPaise < b.minPaise || m.grossPaise > b.maxPaise) {
            matchesQuery = false;
          }
        } else if (matchesQuery && reqInr !== null) {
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
              floored.quantityUnits > effectiveCapacityUnits ||
              m.grossPaise < b.minPaise ||
              m.grossPaise > b.maxPaise
            ) {
              matchesQuery = false;
            }
          } catch {
            matchesQuery = false;
          }
        } else if (matchesQuery) {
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
            !isSellSide &&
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
          effectiveCapacityUnits,
          stats,
          completionPct,
          isNewTrader: stats.finalized === 0,
          estNetPaise,
          computedQtyUnits,
          matchesQuery,
          viewerEligible,
          ineligibleReason,
        };
      })
      .filter((x) => x.matchesQuery && (!eligibleOnly || x.viewerEligible))
      .sort((a, b) => {
        if (a.estNetPaise !== b.estNetPaise) {
          if (isSellSide) {
            // Buy USDT tab: lowest INR price per USDT first (best deal for buyers)
            return a.estNetPaise < b.estNetPaise ? -1 : 1;
          }
          // Sell USDT tab: highest INR payout first (best deal for sellers)
          return b.estNetPaise > a.estNetPaise ? 1 : -1;
        }
        return (b.completionPct ?? -1) - (a.completionPct ?? -1);
      });

    const startIdx = cursor ? Math.max(0, enriched.findIndex((x) => x.bid.id === cursor) + 1) : 0;
    const page = enriched.slice(startIdx, startIdx + limit);
    const nextCursor =
      startIdx + limit < enriched.length && page.length > 0 ? page[page.length - 1].bid.id : null;

    res.json({
      side: isSellSide ? 'sell' : 'buy',
      bids: page.map((item) => ({
        id: item.bid.id,
        bid_id: item.bid.publicBidId,
        side: item.bid.side,
        version: item.bid.version,
        advertiser_ref: item.bid.buyer.publicRef,
        advertiser_name: item.bid.buyer.displayName,
        buyer_ref: item.bid.buyer.publicRef,
        buyer_name: item.bid.buyer.displayName,
        rate: item.bid.rate.toString(),
        available_capacity: formatUsdt(item.effectiveCapacityUnits, 2),
        min_inr: formatInrFromPaise(item.bid.minPaise),
        max_inr: formatInrFromPaise(item.bid.maxPaise),
        payment_method_type: item.bid.paymentMethodType,
        payment_window_minutes: item.bid.paymentWindowMin,
        completed_trades_30d: item.stats.completed,
        finalized_orders_30d: item.stats.finalized,
        completion_percentage: item.completionPct,
        is_new_buyer: item.isNewTrader,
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
    const parsed = z
      .object({
        side: z.enum(['BUY', 'SELL']).default('BUY'),
        rate: z.string().regex(/^\d+(\.\d{1,4})?$/),
        total_usdt: z.string().regex(/^\d+(\.\d{1,6})?$/),
        min_inr: z.string().regex(/^\d+(\.\d{1,2})?$/),
        max_inr: z.string().regex(/^\d+(\.\d{1,2})?$/),
        payment_method_id: z.string().min(4),
        payment_window_minutes: z.number().int().min(10).max(60).default(15),
        expires_in_hours: z.number().int().min(1).max(720).default(168),
      })
      .parse(req.body);

    const isSellAd = parsed.side === 'SELL';
    const adOwner = await assertEligibleTrader(actor.userId, isSellAd ? 'SELLER' : 'BUYER');
    const cfg = await getActivePlatformConfig();

    parseRateToScaled(parsed.rate);
    const totalUnits = parseUsdtToUnits(parsed.total_usdt);
    const minPaise = parseInrToPaise(parsed.min_inr);
    const maxPaise = parseInrToPaise(parsed.max_inr);
    if (minPaise > maxPaise) throw new ApiError(422, 'INVERTED_LIMITS', 'min_inr cannot exceed max_inr');

    const method = await prisma.paymentMethod.findUnique({ where: { id: parsed.payment_method_id } });
    if (!method || method.ownerId !== actor.userId || method.status !== 'ACTIVE') {
      throw new ApiError(422, 'INVALID_PAYMENT_METHOD', 'Active payment method required');
    }

    if (isSellAd) {
      const adMath = calculateQuoteAmounts({
        quantityUnits: totalUnits,
        rateStr: parsed.rate,
        sellerFeeBps: cfg.sellerFeeBps,
        withholdingBps: cfg.withholdingBps,
      });
      const [balances, committed] = await Promise.all([
        getUserUsdtBalances(prisma, actor.userId),
        computeActiveSellCommittedUnits(actor.userId, cfg.sellerFeeBps),
      ]);
      const freeUnits = balances.availableUnits > committed ? balances.availableUnits - committed : 0n;
      if (freeUnits < adMath.requiredUnits) {
        throw new ApiError(
          422,
          'INSUFFICIENT_BALANCE',
          `Need ${formatUsdt(adMath.requiredUnits, 2)} USDT (incl. escrow fee) free in wallet; currently ${formatUsdt(freeUnits, 2)} USDT available`
        );
      }
    } else {
      if (!adOwner.permittedMethods.includes(method.methodType)) {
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
          where: { buyerId: actor.userId, side: 'BUY', status: 'ACTIVE', expiresAt: { gt: new Date() } },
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
      if (usedTodayPaise + openBidsPaise + totalMath.grossPaise > adOwner.dailyExposurePaise) {
        throw new ApiError(422, 'EXPOSURE_LIMIT_EXCEEDED', 'Bid value exceeds remaining daily exposure limit');
      }
    }

    const bid = await prisma.bid.create({
      data: {
        publicBidId: generateOpaqueRef(isSellAd ? 'SELL' : 'BID', 5),
        buyerId: actor.userId,
        side: parsed.side,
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
      action: isSellAd ? 'SELL_AD_CREATED' : 'BID_CREATED',
      targetType: 'Bid',
      targetId: bid.id,
    });

    res.status(201).json({
      id: bid.id,
      bid_id: bid.publicBidId,
      side: bid.side,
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
    if (!existing) throw new ApiError(404, 'BID_NOT_FOUND', 'Offer not found');
    if (existing.buyerId !== actor.userId) throw new ApiError(403, 'FORBIDDEN', 'Not offer owner');
    if (existing.status === 'CLOSED') throw new ApiError(409, 'BID_CLOSED', 'Offer is closed');
    if (existing.version !== parsed.expected_version) {
      throw new ApiError(409, 'STATE_CHANGED', 'Offer version mismatch');
    }

    if (parsed.rate) parseRateToScaled(parsed.rate);
    const nextMin = parsed.min_inr ? parseInrToPaise(parsed.min_inr) : existing.minPaise;
    const nextMax = parsed.max_inr ? parseInrToPaise(parsed.max_inr) : existing.maxPaise;
    if (nextMin > nextMax) throw new ApiError(422, 'INVERTED_LIMITS', 'min_inr > max_inr');

    if (existing.side === 'SELL' && parsed.status === 'ACTIVE' && existing.status !== 'ACTIVE') {
      const cfg = await getActivePlatformConfig();
      const math = calculateQuoteAmounts({
        quantityUnits: existing.remainingUnits,
        rateStr: parsed.rate ?? existing.rate.toString(),
        sellerFeeBps: cfg.sellerFeeBps,
        withholdingBps: cfg.withholdingBps,
      });
      const [balances, committed] = await Promise.all([
        getUserUsdtBalances(prisma, actor.userId),
        computeActiveSellCommittedUnits(actor.userId, cfg.sellerFeeBps, existing.id),
      ]);
      const freeUnits = balances.availableUnits > committed ? balances.availableUnits - committed : 0n;
      if (freeUnits < math.requiredUnits) {
        throw new ApiError(422, 'INSUFFICIENT_BALANCE', 'Insufficient free USDT balance to reactivate this Sell ad');
      }
    }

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
    if (updated.count === 0) throw new ApiError(409, 'STATE_CHANGED', 'Concurrent offer update');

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
      side: fresh.side,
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
      actorUserId: actor.userId,
      bidId: parsed.bid_id,
      quantity: parsed.quantity,
      inrAmount: parsed.inr_amount,
    });
    res.status(201).json(quote);
  })
);
