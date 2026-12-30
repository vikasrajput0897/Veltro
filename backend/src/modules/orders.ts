import { OrderState, Prisma } from '@prisma/client';
import { prisma } from '../db/prisma.js';
import { ApiError } from '../http/errors.js';
import {
  calculateBuyFeeUnits,
  calculateQuoteAmounts,
  ceilUsdtFromPaise,
  formatInrFromPaise,
  formatUsdt,
  MIN_TRADE_USDT_UNITS,
  parseInrToPaise,
  parseUsdtToUnits,
} from '../domain/money.js';
import { getUserUsdtBalances, lockLedgerAccountsInOrder, postBalancedJournal, userAccountKey } from '../domain/ledger.js';
import { assertReleasesAllowed, assertTradingAllowed } from './config.js';
import { createNotification, recordAuditLog } from './audit.js';
import { processOutboxEventById } from './outbox.js';
import { consumeVerifiedChallenge } from '../auth/session.js';
import { decryptString, encryptString, generateOpaqueRef, maskBankIdentifier, sha256Hex } from '../security/crypto.js';
import { formatUtcAndIst } from './receipts.js';
import { appendOrderEvent } from './order-events.js';
import { env } from '../config/env.js';
import type { CustodySimulationBehavior } from './custody.js';

export const OPEN_ORDER_STATES: OrderState[] = [
  'LOCK_PENDING',
  'AWAITING_PAYMENT',
  'PAYMENT_REVIEW',
  'PAID_CLAIMED',
  'RELEASE_PENDING',
  'UNLOCK_PENDING',
  'DISPUTED',
];

export async function assertEligibleTrader(userId: string, role: 'SELLER' | 'BUYER' | 'TAKER_BUYER') {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: { riskHolds: { where: { status: 'ACTIVE' } } },
  });
  if (!user) throw new ApiError(401, 'USER_NOT_FOUND', 'User account not found');
  if (env.REQUIRE_KYC && user.kycStatus !== 'APPROVED') {
    throw new ApiError(403, 'KYC_REQUIRED', `Identity verification must be approved before trading (current: ${user.kycStatus})`);
  }
  if (user.status !== 'ACTIVE' || user.tradingRestricted || user.riskTier === 'FROZEN') {
    throw new ApiError(403, 'TRADING_RESTRICTED', 'Your account is restricted from trading');
  }
  const blockingHold = user.riskHolds.find((h) => h.scope === 'ALL' || h.scope === 'TRADING');
  if (blockingHold) {
    throw new ApiError(403, 'RISK_HOLD_ACTIVE', `Trading paused under hold (${blockingHold.reasonCode})`);
  }
  if (role === 'BUYER' && user.role !== 'BUYER' && user.role !== 'ADMIN') {
    throw new ApiError(403, 'BUYER_APPROVAL_REQUIRED', 'Buyer approval is required to post buy bids');
  }
  return user;
}

async function assertNotBlocked(userA: string, userB: string) {
  const block = await prisma.userBlock.findFirst({
    where: {
      OR: [
        { blockerId: userA, blockedId: userB },
        { blockerId: userB, blockedId: userA },
      ],
    },
  });
  if (block) {
    throw new ApiError(403, 'COUNTERPARTY_BLOCKED', 'Trading between these accounts is blocked');
  }
}

export async function createQuoteService(params: {
  actorUserId?: string;
  sellerId?: string;
  bidId: string;
  quantity?: string;
  inrAmount?: string;
  bankMethodId?: string;
}) {
  const actorUserId = params.actorUserId ?? params.sellerId ?? '';
  const cfg = await assertTradingAllowed();

  // PRD Page 12 / 18: Reject ambiguous inputs (must supply exactly one authoritative input)
  const hasQty = Boolean(params.quantity?.trim());
  const hasInr = Boolean(params.inrAmount?.trim());
  if (hasQty && hasInr) {
    throw new ApiError(
      422,
      'AMBIGUOUS_INPUT',
      'Specify either quantity (USDT) or target INR amount, not both'
    );
  }
  if (!hasQty && !hasInr) {
    throw new ApiError(422, 'QUANTITY_REQUIRED', 'Either quantity or target INR amount is required');
  }

  const bid = await prisma.bid.findFirst({
    where: { OR: [{ id: params.bidId }, { publicBidId: params.bidId }] },
    include: {
      buyer: { include: { riskHolds: { where: { status: 'ACTIVE' } } } },
      paymentMethod: true,
    },
  });
  if (!bid) throw new ApiError(404, 'BID_NOT_FOUND', 'Sell bid not found');
  if (bid.side !== 'SELL') {
    throw new ApiError(422, 'ONLY_SELL_BIDS_ALLOWED', 'Buyers can only purchase USDT from active sell bids');
  }
  if (bid.status !== 'ACTIVE' || !bid.availableNow || bid.expiresAt <= new Date()) {
    throw new ApiError(409, 'BID_UNAVAILABLE', 'This sell bid is paused, sold out, removed, or expired');
  }
  if (bid.buyerId === actorUserId) {
    throw new ApiError(422, 'SELF_TRADE_FORBIDDEN', 'Self-trading is prohibited');
  }
  if (
    (env.REQUIRE_KYC && bid.buyer.kycStatus !== 'APPROVED') ||
    bid.buyer.status !== 'ACTIVE' ||
    bid.buyer.tradingRestricted ||
    bid.buyer.riskTier === 'FROZEN' ||
    bid.buyer.riskHolds.some((h) => h.scope === 'ALL' || h.scope === 'TRADING')
  ) {
    throw new ApiError(409, 'BUYER_UNAVAILABLE', 'Counterparty is currently ineligible to trade');
  }

  await assertNotBlocked(actorUserId, bid.buyerId);

  const isSellAd = bid.side === 'SELL';
  await assertEligibleTrader(actorUserId, isSellAd ? 'TAKER_BUYER' : 'SELLER');

  const sellerId = isSellAd ? bid.buyerId : actorUserId;
  const buyerId = isSellAd ? actorUserId : bid.buyerId;

  const actorMethod = params.bankMethodId
    ? await prisma.paymentMethod.findFirst({
        where: {
          id: params.bankMethodId,
          ownerId: actorUserId,
          methodType: bid.paymentMethodType,
          status: 'ACTIVE',
        },
      })
    : await prisma.paymentMethod.findFirst({
        where: { ownerId: actorUserId, methodType: bid.paymentMethodType, status: 'ACTIVE' },
        orderBy: { version: 'desc' },
      });

  if (!actorMethod) {
    throw new ApiError(
      422,
      'PAYMENT_METHOD_REQUIRED',
      `Select or add an active ${bid.paymentMethodType} bank/UPI method in Account before ${isSellAd ? 'buying' : 'selling'} on this offer`
    );
  }

  const rateStr = bid.rate.toString();
  let quantityUnits: bigint;
  let authoritativeInput: 'USDT' | 'INR';
  if (hasInr) {
    // PRD Page 12: Round required USDT UP to supported unit, then recompute actual INR
    const ceiled = ceilUsdtFromPaise(parseInrToPaise(params.inrAmount!), rateStr);
    quantityUnits = ceiled.quantityUnits;
    authoritativeInput = 'INR';
  } else {
    quantityUnits = parseUsdtToUnits(params.quantity!);
    authoritativeInput = 'USDT';
  }

  if (quantityUnits < MIN_TRADE_USDT_UNITS) {
    throw new ApiError(
      422,
      'MIN_BUY_USDT',
      'Minimum buy amount is 1.00 USDT.'
    );
  }

  const bidLocked = bid.lockedPrincipalUnits > 0n;
  const math = calculateQuoteAmounts({
    quantityUnits,
    rateStr,
    sellerFeeBps: bidLocked ? 0 : cfg.sellerFeeBps,
    withholdingBps: cfg.withholdingBps,
  });

  if (math.quantityUnits > bid.remainingUnits) {
    throw new ApiError(
      422,
      'INSUFFICIENT_BID_CAPACITY',
      `Requested ${formatUsdt(math.quantityUnits, 2)} USDT exceeds offer remaining capacity (${formatUsdt(bid.remainingUnits, 2)} USDT)`,
      { remaining_usdt: formatUsdt(bid.remainingUnits, 2) }
    );
  }

  // Buyer also pays 0.50% (cfg.sellerFeeBps) deducted from the bought USDT on release
  const buyerFeeBps = bidLocked ? cfg.sellerFeeBps : 0;
  const { buyerFeeUnits, netReceiveUnits } = calculateBuyFeeUnits(math.quantityUnits, buyerFeeBps);
  const quoteFeeUnits = bidLocked ? buyerFeeUnits : math.feeUnits;
  const quoteRequiredUnits = bidLocked ? math.quantityUnits : math.requiredUnits;

  const sellerBalances = await getUserUsdtBalances(prisma, sellerId);
  if (bidLocked) {
    if (bid.lockedPrincipalUnits < math.quantityUnits || sellerBalances.reservedUnits < math.quantityUnits) {
      throw new ApiError(409, 'INSUFFICIENT_BID_CAPACITY', 'Seller locked escrow balance is below requested quantity');
    }
  } else if (sellerBalances.availableUnits < math.requiredUnits) {
    const shortfall = math.requiredUnits - sellerBalances.availableUnits;
    if (isSellAd) {
      throw new ApiError(
        409,
        'SELLER_INSUFFICIENT_BALANCE',
        `Seller currently has ${formatUsdt(sellerBalances.availableUnits)} available USDT, which is below the ${formatUsdt(math.requiredUnits)} USDT required (incl. escrow fee)`,
        {
          required_usdt: formatUsdt(math.requiredUnits, 2),
          available_usdt: formatUsdt(sellerBalances.availableUnits, 2),
          shortfall_usdt: formatUsdt(shortfall, 2),
        }
      );
    }
    throw new ApiError(
      422,
      'INSUFFICIENT_BALANCE',
      `Insufficient available USDT: need ${formatUsdt(math.requiredUnits)} USDT (${formatUsdt(math.quantityUnits)} + ${formatUsdt(math.feeUnits)} fee), have ${formatUsdt(sellerBalances.availableUnits)} USDT — shortfall of ${formatUsdt(shortfall)} USDT.`,
      {
        required_usdt: formatUsdt(math.requiredUnits, 2),
        available_usdt: formatUsdt(sellerBalances.availableUnits, 2),
        fee_usdt: formatUsdt(math.feeUnits, 2),
        shortfall_usdt: formatUsdt(shortfall, 2),
      }
    );
  }

  const sellerMethod = isSellAd ? bid.paymentMethod : actorMethod;
  const netEffectiveRate = formatInrFromPaise(math.netEffectivePaisePerUsdt);
  const expiresAt = new Date(Date.now() + 30_000);
  const quote = await prisma.quote.create({
    data: {
      bidId: bid.id,
      bidVersion: bid.version,
      sellerId,
      buyerId,
      sellerMethodId: sellerMethod.id,
      netEffectiveRate,
      rate: bid.rate,
      quantityUnits: math.quantityUnits,
      feeUnits: quoteFeeUnits,
      requiredUnits: quoteRequiredUnits,
      grossPaise: math.grossPaise,
      withholdingPaise: math.withholdingPaise,
      expectedPaise: math.expectedPaise,
      feeConfigVersion: cfg.version,
      taxConfigVersion: cfg.version,
      expiresAt,
    },
  });

  const counterpartyAlias = bid.buyer.publicAlias ?? bid.buyer.publicRef;

  return {
    quote_id: quote.id,
    quoteId: quote.id,
    bid_id: bid.publicBidId,
    bid_internal_id: bid.id,
    bid_version: quote.bidVersion,
    bidVersion: quote.bidVersion,
    side: bid.side,
    role: isSellAd ? 'BUYER' : 'SELLER',
    authoritative_input: authoritativeInput,
    counterparty_name: counterpartyAlias,
    counterparty_alias: counterpartyAlias,
    counterparty_ref: bid.buyer.publicRef,
    bank_method_id: actorMethod.id,
    bank_method_mask: sellerMethod.maskedAccount,
    asset: 'USDT',
    fiat: 'INR',
    rate: rateStr,
    quantity: formatUsdt(quote.quantityUnits, 2),
    quantity_units: quote.quantityUnits.toString(),
    fee_bps: buyerFeeBps,
    buyer_fee_usdt: formatUsdt(buyerFeeUnits, 2),
    net_receive_usdt: formatUsdt(netReceiveUnits, 2),
    fee_units: formatUsdt(quote.feeUnits, 2),
    feeUsdt: formatUsdt(quote.feeUnits, 2),
    fee_base_units: quote.feeUnits.toString(),
    required_units: formatUsdt(quote.requiredUnits, 2),
    lockUsdt: formatUsdt(quote.requiredUnits, 2),
    required_base_units: quote.requiredUnits.toString(),
    gross_inr: formatInrFromPaise(quote.grossPaise),
    grossInr: formatInrFromPaise(quote.grossPaise),
    gross_paise: quote.grossPaise.toString(),
    withholding_inr: formatInrFromPaise(quote.withholdingPaise),
    deductions: formatInrFromPaise(quote.withholdingPaise),
    withholding_paise: quote.withholdingPaise.toString(),
    expected_inr: formatInrFromPaise(quote.expectedPaise),
    expectedInr: formatInrFromPaise(quote.expectedPaise),
    expected_paise: quote.expectedPaise.toString(),
    net_effective_rate: netEffectiveRate,
    payment_method_type: bid.paymentMethodType,
    payment_window_minutes: bid.paymentWindowMin,
    expires_at: quote.expiresAt.toISOString(),
    expiresAt: quote.expiresAt.toISOString(),
  };
}

export async function createOrderFromQuoteService(params: {
  actorUserId?: string;
  sellerId?: string;
  quoteId: string;
  consentVersion?: string;
  requestId: string;
  simulateBehavior?: CustodySimulationBehavior;
  skipInlineDispatch?: boolean;
}) {
  const actorUserId = params.actorUserId ?? params.sellerId ?? '';
  await assertTradingAllowed();
  await assertEligibleTrader(actorUserId, 'TAKER_BUYER');

  const txResult = await prisma.$transaction(async (tx) => {
    const lockedQuote = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "Quote" WHERE "id" = ${params.quoteId} FOR UPDATE
    `;
    if (lockedQuote.length === 0) throw new ApiError(404, 'QUOTE_NOT_FOUND', 'Quote not found');

    const quote = await tx.quote.findUnique({ where: { id: params.quoteId } });
    if (!quote) throw new ApiError(404, 'QUOTE_NOT_FOUND', 'Quote not found');

    // Lock Bid row first in deterministic order
    await tx.$queryRaw`SELECT "id" FROM "Bid" WHERE "id" = ${quote.bidId} FOR UPDATE`;
    const bid = await tx.bid.findUnique({
      where: { id: quote.bidId },
      include: {
        buyer: { include: { riskHolds: { where: { status: 'ACTIVE' } } } },
        paymentMethod: true,
      },
    });
    if (!bid) throw new ApiError(404, 'BID_NOT_FOUND', 'Offer not found');

    const isSellAd = bid.side === 'SELL';
    const expectedInitiatorId = isSellAd ? quote.buyerId : quote.sellerId;
    if (expectedInitiatorId !== actorUserId) {
      throw new ApiError(404, 'QUOTE_NOT_FOUND', 'Quote not found');
    }

    if (quote.usedAt) {
      const existingOrder = await tx.order.findUnique({ where: { quoteId: quote.id } });
      if (existingOrder) return { order: existingOrder, outboxId: null as string | null };
      throw new ApiError(409, 'QUOTE_ALREADY_USED', 'Quote already used');
    }
    if (quote.expiresAt <= new Date()) {
      throw new ApiError(409, 'QUOTE_EXPIRED', 'Quote expired; review and accept updated terms before locking');
    }

    if (bid.status !== 'ACTIVE' || !bid.availableNow || bid.expiresAt <= new Date()) {
      throw new ApiError(409, 'STATE_CHANGED', 'Offer is no longer active');
    }
    if (bid.version !== quote.bidVersion) {
      throw new ApiError(409, 'STATE_CHANGED', 'Offer terms changed; request and accept a fresh quote');
    }
    if (
      bid.buyer.status !== 'ACTIVE' ||
      (env.REQUIRE_KYC && bid.buyer.kycStatus !== 'APPROVED') ||
      bid.buyer.tradingRestricted ||
      bid.buyer.riskTier === 'FROZEN' ||
      bid.buyer.riskHolds.some((h) => h.scope === 'ALL' || h.scope === 'TRADING')
    ) {
      throw new ApiError(409, 'BUYER_UNAVAILABLE', 'Counterparty is no longer eligible');
    }

    const block = await tx.userBlock.findFirst({
      where: {
        OR: [
          { blockerId: quote.sellerId, blockedId: quote.buyerId },
          { blockerId: quote.buyerId, blockedId: quote.sellerId },
        ],
      },
    });
    if (block) throw new ApiError(403, 'COUNTERPARTY_BLOCKED', 'Trading between these accounts is blocked');

    if (bid.remainingUnits < quote.quantityUnits) {
      throw new ApiError(409, 'INSUFFICIENT_BID_CAPACITY', 'Remaining offer capacity is insufficient');
    }

    // No maximum open order or daily exposure cap on buying/selling (minimum 1 USDT enforced in quote creation)

    const actorMethod = !isSellAd && quote.sellerMethodId
      ? await tx.paymentMethod.findFirst({
          where: { id: quote.sellerMethodId, ownerId: actorUserId, status: 'ACTIVE' },
        })
      : await tx.paymentMethod.findFirst({
          where: { ownerId: actorUserId, methodType: bid.paymentMethodType, status: 'ACTIVE' },
          orderBy: { version: 'desc' },
        });
    if (!actorMethod) {
      throw new ApiError(422, 'PAYMENT_METHOD_REQUIRED', `No active ${bid.paymentMethodType} method found`);
    }

    const sellerMethod = isSellAd ? bid.paymentMethod : actorMethod;
    const buyerMethod = isSellAd ? actorMethod : bid.paymentMethod;
    if (sellerMethod.status !== 'ACTIVE' || buyerMethod.status !== 'ACTIVE') {
      throw new ApiError(409, 'STATE_CHANGED', 'A payment method on this trade is no longer active');
    }

    // Lock wallet ledger accounts in sorted fixed order
    const sellerAccounts = await lockLedgerAccountsInOrder(tx, [
      userAccountKey(quote.sellerId, 'AVAILABLE'),
      userAccountKey(quote.sellerId, 'RESERVED'),
    ]);
    const alreadyLockedByBid = bid.lockedPrincipalUnits >= quote.quantityUnits && bid.lockedPrincipalUnits > 0n;
    if (alreadyLockedByBid) {
      const reservedUnits = sellerAccounts.get(userAccountKey(quote.sellerId, 'RESERVED'))?.balanceUnits ?? 0n;
      if (reservedUnits < quote.quantityUnits) {
        throw new ApiError(409, 'SELLER_INSUFFICIENT_BALANCE', 'Seller locked escrow balance is insufficient');
      }
    } else {
      const availUnits = sellerAccounts.get(userAccountKey(quote.sellerId, 'AVAILABLE'))?.balanceUnits ?? 0n;
      if (availUnits < quote.requiredUnits) {
        throw new ApiError(
          isSellAd ? 409 : 422,
          isSellAd ? 'SELLER_INSUFFICIENT_BALANCE' : 'INSUFFICIENT_BALANCE',
          isSellAd
            ? 'Seller no longer has enough available USDT to lock for this order'
            : `Insufficient available USDT to lock ${formatUsdt(quote.requiredUnits)} USDT`
        );
      }
    }

    const publicOrderId = generateOpaqueRef('ORD', 5);
    const createdOrder = await tx.order.create({
      data: {
        publicOrderId,
        quoteId: quote.id,
        bidId: bid.id,
        bidVersion: bid.version,
        buyerId: quote.buyerId,
        sellerId: quote.sellerId,
        sellerMethodId: sellerMethod.id,
        sellerMethodVersion: sellerMethod.version,
        buyerMethodId: buyerMethod.id,
        buyerMethodVersion: buyerMethod.version,
        snapshotJson: {
          bidPublicId: bid.publicBidId,
          bidVersion: bid.version,
          side: bid.side,
          lockedByBid: alreadyLockedByBid,
          buyerFeeUnits: alreadyLockedByBid ? quote.feeUnits.toString() : '0',
          netReceiveUnits: alreadyLockedByBid
            ? (quote.quantityUnits - quote.feeUnits).toString()
            : quote.quantityUnits.toString(),
          paymentMethodType: bid.paymentMethodType,
          paymentWindowMinutes: bid.paymentWindowMin,
          sellerReceivingMask: sellerMethod.maskedAccount,
          sellerVerifiedName: sellerMethod.beneficiaryName,
          buyerPayingMask: buyerMethod.maskedAccount,
          buyerVerifiedName: buyerMethod.beneficiaryName,
          feeConfigVersion: quote.feeConfigVersion,
          taxConfigVersion: quote.taxConfigVersion,
          consentVersion: params.consentVersion ?? '2026-12-v1',
        } as Prisma.InputJsonValue,
        rate: quote.rate,
        quantityUnits: quote.quantityUnits,
        feeUnits: quote.feeUnits,
        reservedUnits: alreadyLockedByBid ? quote.quantityUnits : quote.requiredUnits,
        grossPaise: quote.grossPaise,
        withholdingPaise: quote.withholdingPaise,
        expectedPaise: quote.expectedPaise,
        state: 'LOCK_PENDING',
      },
    });

    if (!alreadyLockedByBid) {
      await postBalancedJournal(tx, {
        operationKey: `order-reserve:${createdOrder.id}`,
        orderId: createdOrder.id,
        kind: 'ORDER_RESERVATION',
        description: `Reserve ${formatUsdt(quote.requiredUnits)} USDT for ${publicOrderId}`,
        createdByActor: actorUserId,
        postings: [
          { ownerKey: userAccountKey(quote.sellerId, 'AVAILABLE'), signedUnits: -quote.requiredUnits },
          { ownerKey: userAccountKey(quote.sellerId, 'RESERVED'), signedUnits: quote.requiredUnits },
        ],
      });
    }

    const nextRemaining = bid.remainingUnits - quote.quantityUnits;
    await tx.bid.update({
      where: { id: bid.id },
      data: {
        remainingUnits: nextRemaining,
        reservedUnits: { increment: quote.quantityUnits },
        status: nextRemaining === 0n ? 'EXHAUSTED' : bid.status,
      },
    });
    await tx.quote.update({
      where: { id: quote.id },
      data: { usedAt: new Date(), consentVersion: params.consentVersion ?? '2026-12-v1' },
    });

    await appendOrderEvent(tx, {
      orderId: createdOrder.id,
      actorId: actorUserId,
      actorRole: isSellAd ? 'BUYER' : 'SELLER',
      eventType: 'ORDER_LOCK_PENDING',
      body: alreadyLockedByBid
        ? `Securing ${formatUsdt(quote.quantityUnits, 2)} USDT in custody (buyer fee 0.50%: ${formatUsdt(quote.feeUnits, 2)} USDT · net receive: ${formatUsdt(quote.quantityUnits - quote.feeUnits, 2)} USDT). Payment instructions stay hidden until the hold is confirmed.`
        : `Securing ${formatUsdt(quote.requiredUnits, 2)} USDT in custody (${formatUsdt(quote.quantityUnits, 2)} USDT + ${formatUsdt(quote.feeUnits, 2)} USDT fee). Payment instructions stay hidden until the hold is confirmed.`,
      mirrorToMessage: true,
    });

    const outbox = await tx.outboxEvent.create({
      data: {
        kind: 'CUSTODY_HOLD',
        payloadRef: createdOrder.id,
        payload: {
          orderId: createdOrder.id,
          simulateBehavior: params.simulateBehavior ?? 'NORMAL',
        } as Prisma.InputJsonValue,
      },
    });

    await recordAuditLog(tx, {
      requestId: params.requestId,
      actorRole: isSellAd ? 'BUYER' : 'MEMBER',
      actorId: actorUserId,
      action: 'ORDER_CREATED_LOCK_PENDING',
      targetType: 'Order',
      targetId: createdOrder.id,
      metadata: { publicOrderId, side: bid.side, quoteId: quote.id, reservedUnits: quote.requiredUnits.toString() },
    });

    return { order: createdOrder, outboxId: outbox.id };
  });

  if (txResult.outboxId && env.ENABLE_INLINE_OUTBOX_DISPATCH && !params.skipInlineDispatch) {
    await processOutboxEventById(txResult.outboxId, 'inline-order-create');
  }

  return (await prisma.order.findUnique({ where: { id: txResult.order.id } })) ?? txResult.order;
}

export async function reportOrderPaidService(params: {
  buyerId: string;
  orderId: string;
  bankRef: string;
  payerMethodId?: string;
  sentDeclaration?: boolean;
  expectedVersion: number;
  requestId: string;
}) {
  const cleanRef = params.bankRef.trim();
  if (cleanRef.length < 4 || cleanRef.length > 64) {
    throw new ApiError(422, 'INVALID_BANK_REF', 'Bank / UTR reference must be 4 to 64 characters');
  }

  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${params.orderId} FOR UPDATE`;
    const order = await tx.order.findUnique({
      where: { id: params.orderId },
      include: { sellerMethod: true, buyerMethod: true, paymentClaim: true },
    });
    if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (order.buyerId !== params.buyerId) {
      throw new ApiError(403, 'FORBIDDEN', 'Only the assigned buyer can report INR payment');
    }
    if (order.version !== params.expectedVersion) {
      throw new ApiError(409, 'STATE_CHANGED', 'Order state changed; refresh before retrying');
    }

    // Late claim after terminal closure (CANCELLED / COMPLETED) — PRD Page 8 & 15
    if (order.state === 'CANCELLED' || order.state === 'COMPLETED' || order.state === 'LOCK_FAILED') {
      const dispute = await tx.disputeCase.create({
        data: {
          caseRef: generateOpaqueRef('CASE', 5),
          orderId: order.id,
          openedById: params.buyerId,
          reason: 'LATE_TRANSFER',
          narrative: 'Buyer reported a bank transfer after order closure. Original receipt remains unchanged.',
          reference: maskBankIdentifier(cleanRef, 'IMPS'),
          isLinkedIncident: true,
          priority: 1,
          riskScore: 80,
          amountPaise: order.expectedPaise,
          responseDeadline: new Date(Date.now() + 15 * 60_000),
          nextUpdateAt: new Date(Date.now() + 4 * 60 * 60_000),
        },
      });
      await appendOrderEvent(tx, {
        orderId: order.id,
        actorId: params.buyerId,
        actorRole: 'SYSTEM',
        eventType: 'LATE_PAYMENT_CASE_LINKED',
        body: `Late payment claim opened linked case ${dispute.caseRef}. Original receipt unchanged; no wallet was debited automatically.`,
        mirrorToMessage: true,
      });
      return { order, lateClaimCase: dispute };
    }

    // Late evidence during PAYMENT_REVIEW -> opens DISPUTED and retains hold
    if (order.state === 'PAYMENT_REVIEW') {
      const mask = maskBankIdentifier(cleanRef, 'IMPS');
      if (!order.paymentClaim) {
        await tx.paymentClaim.create({
          data: {
            orderId: order.id,
            buyerId: params.buyerId,
            payerMethodId: params.payerMethodId ?? order.buyerMethodId,
            sentDeclaration: params.sentDeclaration ?? true,
            bankRef: encryptString(cleanRef),
            bankRefHash: sha256Hex(cleanRef),
            bankRefMask: mask,
            paymentRail: order.sellerMethod.methodType,
            claimedPaise: order.expectedPaise,
          },
        });
      }
      const updatedOrder = await tx.order.update({
        where: { id: order.id },
        data: {
          state: 'DISPUTED',
          frozenByDispute: true,
          paidReportedAt: new Date(),
          version: { increment: 1 },
        },
      });
      const dispute = await tx.disputeCase.create({
        data: {
          caseRef: generateOpaqueRef('CASE', 5),
          orderId: order.id,
          openedById: params.buyerId,
          reason: 'LATE_TRANSFER',
          narrative: `Buyer submitted late transfer reference (${mask}) during payment review.`,
          reference: mask,
          priority: 1,
          riskScore: 75,
          amountPaise: order.expectedPaise,
          responseDeadline: new Date(Date.now() + 15 * 60_000),
          nextUpdateAt: new Date(Date.now() + 4 * 60 * 60_000),
        },
      });
      await appendOrderEvent(tx, {
        orderId: order.id,
        actorId: params.buyerId,
        actorRole: 'SYSTEM',
        eventType: 'PAYMENT_REVIEW_DISPUTED',
        body: `Buyer submitted transfer reference ${mask} during payment review. Case ${dispute.caseRef} is open and USDT remains on hold.`,
        mirrorToMessage: true,
      });
      return { order: updatedOrder, lateClaimCase: dispute };
    }

    if (order.state !== 'AWAITING_PAYMENT') {
      throw new ApiError(409, 'STATE_CHANGED', `Cannot mark paid in state ${order.state}`);
    }
    if (order.paymentClaim) {
      throw new ApiError(409, 'PAYMENT_ALREADY_REPORTED', 'Payment already claimed');
    }

    // PRD Page 14: Require approved payer account, transfer reference, and sent declaration
    if (params.sentDeclaration !== true) {
      throw new ApiError(422, 'SENT_DECLARATION_REQUIRED', 'Confirm that you have actually sent the payment before claiming paid');
    }
    const chosenPayerMethodId = params.payerMethodId?.trim() || order.buyerMethodId;
    const payerMethod = await tx.paymentMethod.findFirst({
      where: {
        id: chosenPayerMethodId,
        ownerId: params.buyerId,
        status: 'ACTIVE',
        methodType: order.sellerMethod.methodType,
      },
    });
    if (!payerMethod) {
      throw new ApiError(
        422,
        'INVALID_PAYER_METHOD',
        `Payment must be declared from an approved active ${order.sellerMethod.methodType} payer account`
      );
    }

    const mask = maskBankIdentifier(cleanRef, 'IMPS');
    await tx.paymentClaim.create({
      data: {
        orderId: order.id,
        buyerId: params.buyerId,
        payerMethodId: payerMethod.id,
        sentDeclaration: true,
        bankRef: encryptString(cleanRef),
        bankRefHash: sha256Hex(cleanRef),
        bankRefMask: mask,
        paymentRail: order.sellerMethod.methodType,
        claimedPaise: order.expectedPaise,
      },
    });

    const updatedOrder = await tx.order.update({
      where: { id: order.id },
      data: {
        state: 'PAID_CLAIMED',
        paidReportedAt: new Date(),
        version: { increment: 1 },
      },
    });

    await tx.outboxEvent.updateMany({
      where: { kind: 'EXPIRE_ORDER', payloadRef: order.id, status: { in: ['PENDING', 'FAILED'] } },
      data: { status: 'COMPLETED', processedAt: new Date(), lastError: 'Stopped on buyer payment claim' },
    });

    // PRD Page 14: Distinct message for claim ("Buyer marked paid")
    await appendOrderEvent(tx, {
      orderId: order.id,
      actorId: params.buyerId,
      actorRole: 'SYSTEM',
      eventType: 'BUYER_MARKED_PAID',
      body: `Buyer marked paid (Ref ${mask} from ${payerMethod.maskedAccount}). This records a claim only—seller must open their banking app and check the posted credit before authorizing release.`,
      metadata: { bankRefMask: mask, payerMethodMask: payerMethod.maskedAccount },
      mirrorToMessage: true,
    });

    await createNotification(tx, {
      userId: order.sellerId,
      title: 'Action required: Check your bank credit',
      body: `Order ${order.publicOrderId} has a payment claim awaiting independent verification.`,
      deepLink: `/orders/${order.id}`,
      category: 'ORDER',
    });

    await recordAuditLog(tx, {
      requestId: params.requestId,
      actorRole: 'BUYER',
      actorId: params.buyerId,
      action: 'ORDER_PAID_CLAIMED',
      targetType: 'Order',
      targetId: order.id,
      metadata: { bankRefMask: mask, payerMethodId: payerMethod.id },
    });

    return { order: updatedOrder, lateClaimCase: null };
  });
}

export async function releaseOrderService(params: {
  sellerId: string;
  orderId: string;
  challengeId: string;
  expectedVersion: number;
  confirmedSettledAmount: boolean;
  confirmedPayerMatch: boolean;
  requestId: string;
  simulateBehavior?: CustodySimulationBehavior;
  skipInlineDispatch?: boolean;
}) {
  await assertReleasesAllowed();
  if (!params.confirmedSettledAmount || !params.confirmedPayerMatch) {
    throw new ApiError(422, 'CONFIRMATIONS_REQUIRED', 'Confirm settled INR amount and verified payer name match in your bank app');
  }

  const txRes = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${params.orderId} FOR UPDATE`;
    const order = await tx.order.findUnique({
      where: { id: params.orderId },
      include: {
        buyer: { include: { riskHolds: { where: { status: 'ACTIVE' } } } },
        seller: { include: { riskHolds: { where: { status: 'ACTIVE' } } } },
      },
    });
    if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (order.sellerId !== params.sellerId) {
      throw new ApiError(403, 'FORBIDDEN', 'Only the seller can release locked USDT');
    }
    if (order.frozenByDispute || order.state === 'DISPUTED') {
      throw new ApiError(409, 'ORDER_FROZEN_BY_DISPUTE', 'Order is frozen under an active dispute');
    }
    if (
      order.seller.riskTier === 'FROZEN' ||
      order.buyer.riskTier === 'FROZEN' ||
      order.seller.riskHolds.some((h) => h.scope === 'ALL') ||
      order.buyer.riskHolds.some((h) => h.scope === 'ALL')
    ) {
      throw new ApiError(409, 'RISK_FREEZE_ACTIVE', 'A risk freeze overrides release until cleared by Compliance');
    }
    if (order.version !== params.expectedVersion) {
      throw new ApiError(409, 'STATE_CHANGED', 'Order state changed; refresh and re-authorize before releasing');
    }
    if (order.state !== 'PAID_CLAIMED') {
      throw new ApiError(409, 'STATE_CHANGED', `Cannot release in state ${order.state}`);
    }

    await consumeVerifiedChallenge(tx, {
      userId: params.sellerId,
      challengeId: params.challengeId,
      purpose: 'RELEASE_ORDER',
      orderId: order.id,
    });

    const updated = await tx.order.update({
      where: { id: order.id },
      data: { state: 'RELEASE_PENDING', version: { increment: 1 } },
    });

    // PRD Page 14: Distinct message ("Seller confirmed receipt")
    await appendOrderEvent(tx, {
      orderId: order.id,
      actorId: params.sellerId,
      actorRole: 'SYSTEM',
      eventType: 'SELLER_CONFIRMED_RECEIPT',
      body: `Seller confirmed receipt and authorized release of ${formatUsdt(order.quantityUnits, 2)} USDT (fee ${formatUsdt(order.feeUnits, 2)} USDT). Awaiting final custody confirmation.`,
      mirrorToMessage: true,
    });

    const outbox = await tx.outboxEvent.create({
      data: {
        kind: 'CUSTODY_RELEASE',
        payloadRef: order.id,
        payload: {
          orderId: order.id,
          actorId: params.sellerId,
          simulateBehavior: params.simulateBehavior ?? 'NORMAL',
        } as Prisma.InputJsonValue,
      },
    });

    await recordAuditLog(tx, {
      requestId: params.requestId,
      actorRole: 'MEMBER',
      actorId: params.sellerId,
      action: 'ORDER_RELEASE_AUTHORIZED',
      targetType: 'Order',
      targetId: order.id,
    });

    return { order: updated, outboxId: outbox.id };
  });

  if (env.ENABLE_INLINE_OUTBOX_DISPATCH && !params.skipInlineDispatch) {
    await processOutboxEventById(txRes.outboxId, 'inline-order-release');
  }

  return (await prisma.order.findUnique({ where: { id: txRes.order.id } })) ?? txRes.order;
}

export async function cancelOrderService(params: {
  actorId: string;
  orderId: string;
  reason: string;
  expectedVersion: number;
  requestId: string;
  skipInlineDispatch?: boolean;
}) {
  if (!params.reason.trim()) {
    throw new ApiError(422, 'REASON_REQUIRED', 'Cancellation reason is required');
  }

  const txRes = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${params.orderId} FOR UPDATE`;
    const order = await tx.order.findUnique({
      where: { id: params.orderId },
      include: { paymentClaim: true },
    });
    if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (order.buyerId !== params.actorId && order.sellerId !== params.actorId) {
      throw new ApiError(403, 'FORBIDDEN', 'Not a participant of this order');
    }
    // PRD Page 15: Seller cannot cancel unilaterally
    if (order.sellerId === params.actorId) {
      throw new ApiError(
        403,
        'SELLER_CANNOT_CANCEL',
        'Sellers cannot cancel unilaterally. Open a payment issue or dispute if needed.'
      );
    }
    if (order.version !== params.expectedVersion) {
      throw new ApiError(409, 'STATE_CHANGED', 'Order state changed; refresh before requesting cancellation');
    }
    if (order.state !== 'LOCK_PENDING' && order.state !== 'AWAITING_PAYMENT') {
      throw new ApiError(409, 'STATE_CHANGED', `Cannot request cancellation in state ${order.state}`);
    }
    if (order.paymentClaim) {
      throw new ApiError(409, 'PAYMENT_ALREADY_REPORTED', 'Payment already claimed; open a dispute instead');
    }

    await tx.outboxEvent.updateMany({
      where: { kind: 'EXPIRE_ORDER', payloadRef: order.id, status: { in: ['PENDING', 'FAILED'] } },
      data: { status: 'COMPLETED', processedAt: new Date(), lastError: 'Stopped on cancellation request' },
    });

    // PRD Page 15: A cancellation request on AWAITING_PAYMENT enters PAYMENT_REVIEW (keeps funds held, hides instructions, requires no-payment check before UNLOCK_PENDING)
    const updated = await tx.order.update({
      where: { id: order.id },
      data: {
        state: 'PAYMENT_REVIEW',
        cancelReason: params.reason.trim(),
        cancelFault: 'BUYER',
        paymentReviewReason: `BUYER_CANCEL_REQUEST: ${params.reason.trim()}`,
        version: { increment: 1 },
      },
    });

    await appendOrderEvent(tx, {
      orderId: order.id,
      actorId: params.actorId,
      actorRole: 'SYSTEM',
      eventType: 'ORDER_PAYMENT_REVIEW',
      body: `Buyer requested cancellation (${params.reason.trim()}). Payment instructions are now hidden and USDT remains held pending documented no-payment checks.`,
      mirrorToMessage: true,
    });

    await createNotification(tx, {
      userId: order.sellerId,
      title: `Payment review started on ${order.publicOrderId}`,
      body: 'Buyer requested cancellation. USDT remains on hold until no-payment checks are approved.',
      deepLink: `/orders/${order.id}`,
      category: 'ORDER',
    });

    await recordAuditLog(tx, {
      requestId: params.requestId,
      actorRole: 'BUYER',
      actorId: params.actorId,
      action: 'ORDER_CANCEL_REQUESTED_REVIEW',
      targetType: 'Order',
      targetId: order.id,
      reason: params.reason.trim(),
    });

    return { order: updated };
  });

  return (await prisma.order.findUnique({ where: { id: txRes.order.id } })) ?? txRes.order;
}

export async function approveNoPaymentUnlockService(params: {
  orderId: string;
  staffId: string;
  staffRole: string;
  checkNotes: string;
  expectedVersion: number;
  requestId: string;
  skipInlineDispatch?: boolean;
}) {
  if (params.checkNotes.trim().length < 10) {
    throw new ApiError(422, 'CHECK_NOTES_REQUIRED', 'Document the no-payment rail check (min 10 characters) before unlocking');
  }

  const txRes = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${params.orderId} FOR UPDATE`;
    const order = await tx.order.findUnique({
      where: { id: params.orderId },
      include: {
        paymentClaim: true,
        buyer: { include: { riskHolds: { where: { status: 'ACTIVE' } } } },
        seller: { include: { riskHolds: { where: { status: 'ACTIVE' } } } },
      },
    });
    if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (order.version !== params.expectedVersion) {
      throw new ApiError(409, 'STATE_CHANGED', 'Order state changed; refresh before unlocking');
    }
    if (order.state !== 'PAYMENT_REVIEW') {
      throw new ApiError(409, 'INVALID_STATE', `No-payment unlock only permitted from PAYMENT_REVIEW (current: ${order.state})`);
    }
    if (order.paymentClaim) {
      throw new ApiError(409, 'PAYMENT_CLAIM_EXISTS', 'A payment claim exists; escalate via dispute resolution');
    }
    if (
      order.seller.riskTier === 'FROZEN' ||
      order.buyer.riskTier === 'FROZEN' ||
      order.seller.riskHolds.some((h) => h.scope === 'ALL') ||
      order.buyer.riskHolds.some((h) => h.scope === 'ALL')
    ) {
      throw new ApiError(409, 'RISK_FREEZE_ACTIVE', 'Risk freeze overrides unlock until cleared by Compliance');
    }

    const updated = await tx.order.update({
      where: { id: order.id },
      data: {
        state: 'UNLOCK_PENDING',
        cancelFault: order.cancelFault ?? 'BUYER',
        noPaymentCheckNotes: params.checkNotes.trim(),
        noPaymentCheckedById: params.staffId,
        noPaymentCheckedAt: new Date(),
        version: { increment: 1 },
      },
    });

    await appendOrderEvent(tx, {
      orderId: order.id,
      actorId: params.staffId,
      actorRole: 'SYSTEM',
      eventType: 'NO_PAYMENT_UNLOCK_APPROVED',
      body: `No-payment rail check documented and approved. Unlocking ${formatUsdt(order.reservedUnits, 2)} USDT back to seller.`,
      mirrorToMessage: true,
    });

    const outbox = await tx.outboxEvent.create({
      data: {
        kind: 'CUSTODY_UNLOCK',
        payloadRef: order.id,
        payload: { orderId: order.id, targetState: 'CANCELLED', actorId: params.staffId } as Prisma.InputJsonValue,
      },
    });

    await recordAuditLog(tx, {
      requestId: params.requestId,
      actorRole: params.staffRole,
      actorId: params.staffId,
      action: 'ORDER_NO_PAYMENT_UNLOCK_APPROVED',
      targetType: 'Order',
      targetId: order.id,
      reason: params.checkNotes.trim(),
    });

    return { order: updated, outboxId: outbox.id };
  });

  if (env.ENABLE_INLINE_OUTBOX_DISPATCH && !params.skipInlineDispatch) {
    await processOutboxEventById(txRes.outboxId, 'inline-no-pay-unlock');
  }

  return (await prisma.order.findUnique({ where: { id: txRes.order.id } })) ?? txRes.order;
}

export function serializeOrderForParticipant(
  order: {
    id: string;
    publicOrderId: string;
    quoteId: string;
    bidId: string;
    bidVersion: number;
    buyerId: string;
    sellerId: string;
    snapshotJson: unknown;
    rate: { toString(): string };
    quantityUnits: bigint;
    feeUnits: bigint;
    reservedUnits: bigint;
    grossPaise: bigint;
    withholdingPaise: bigint;
    expectedPaise: bigint;
    state: OrderState;
    deadline: Date | null;
    holdConfirmedAt: Date | null;
    holdPartnerRef: string | null;
    releasePartnerRef: string | null;
    paidReportedAt: Date | null;
    completedAt: Date | null;
    cancelledAt: Date | null;
    cancelReason: string | null;
    paymentReviewReason: string | null;
    frozenByDispute: boolean;
    nextSequence: number;
    version: number;
    createdAt: Date;
    updatedAt: Date;
  },
  viewerUserId: string,
  sellerMethod?: { methodType: string; beneficiaryName: string; accountDetailsEnc: string; maskedAccount: string } | null,
  paymentClaim?: { bankRef?: string; bankRefMask: string; payerMethodId?: string | null; reportedAt: Date } | null
) {
  const isBuyer = order.buyerId === viewerUserId;
  const isSeller = order.sellerId === viewerUserId;
  const snapshot = (order.snapshotJson ?? {}) as Record<string, unknown>;

  const allowedActions: string[] = [];
  if (isBuyer && order.state === 'AWAITING_PAYMENT') allowedActions.push('MARK_PAID', 'REQUEST_CANCEL');
  if (isBuyer && order.state === 'PAYMENT_REVIEW') allowedActions.push('REPORT_LATE_PAYMENT');
  if (isBuyer && order.state === 'CANCELLED') allowedActions.push('REPORT_LATE_PAYMENT');
  if (isSeller && order.state === 'PAID_CLAIMED' && !order.frozenByDispute) allowedActions.push('RELEASE');
  if (
    (isBuyer || isSeller) &&
    ['AWAITING_PAYMENT', 'PAYMENT_REVIEW', 'PAID_CLAIMED', 'RELEASE_PENDING', 'COMPLETED', 'CANCELLED'].includes(order.state)
  ) {
    allowedActions.push('OPEN_DISPUTE');
  }

  // PRD Page 5, 14, 15: Keep full bank instructions hidden until hold succeeds; hide again on expiry / review / cancel / closure
  let bankInstructions: Record<string, string> | null = null;
  if (isBuyer && sellerMethod && order.state === 'AWAITING_PAYMENT') {
    bankInstructions = {
      method_type: sellerMethod.methodType,
      beneficiary_name: sellerMethod.beneficiaryName,
      account_details: decryptString(sellerMethod.accountDetailsEnc),
      display_mask: sellerMethod.maskedAccount,
    };
  }

  const custodyState =
    order.state === 'LOCK_PENDING'
      ? 'LOCK_PENDING'
      : order.state === 'LOCK_FAILED'
        ? 'FAILED'
        : order.state === 'RELEASE_PENDING'
          ? 'RELEASE_PENDING'
          : order.state === 'UNLOCK_PENDING'
            ? 'UNLOCK_PENDING'
            : order.state === 'COMPLETED'
              ? 'RELEASED'
              : order.state === 'CANCELLED'
                ? 'UNLOCKED'
                : 'HELD';

  const netEffectiveRate =
    order.reservedUnits > 0n
      ? formatInrFromPaise((order.expectedPaise * 1_000_000n) / order.reservedUnits)
      : '0.00';

  const lockedByBid = Boolean(snapshot.lockedByBid);
  const buyerFeeUnits = lockedByBid ? order.feeUnits : 0n;
  const netReceiveUnits = lockedByBid ? order.quantityUnits - buyerFeeUnits : order.quantityUnits;

  return {
    id: order.id,
    orderId: order.publicOrderId,
    order_id: order.publicOrderId,
    quote_id: order.quoteId,
    bid_id: order.bidId,
    bid_version: order.bidVersion,
    role: isSeller ? 'SELLER' : isBuyer ? 'BUYER' : 'STAFF',
    asset: 'USDT',
    fiat: 'INR',
    rate: order.rate.toString(),
    net_effective_rate: netEffectiveRate,
    quantity: formatUsdt(order.quantityUnits, 2),
    fee: formatUsdt(order.feeUnits, 2),
    buyer_fee_usdt: formatUsdt(buyerFeeUnits, 2),
    net_receive_usdt: formatUsdt(netReceiveUnits, 2),
    reserved: formatUsdt(order.reservedUnits, 2),
    gross_inr: formatInrFromPaise(order.grossPaise),
    withholding_inr: formatInrFromPaise(order.withholdingPaise),
    expected_inr: formatInrFromPaise(order.expectedPaise),
    state: order.state,
    custody_state: custodyState,
    version: order.version,
    last_sequence: order.nextSequence,
    deadline: order.deadline?.toISOString() ?? null,
    hold_confirmed_at: order.holdConfirmedAt?.toISOString() ?? null,
    hold_partner_ref: order.holdPartnerRef,
    release_partner_ref: order.releasePartnerRef,
    paid_reported_at: order.paidReportedAt?.toISOString() ?? null,
    completed_at: order.completedAt?.toISOString() ?? null,
    cancelled_at: order.cancelledAt?.toISOString() ?? null,
    cancel_reason: order.cancelReason,
    payment_review_reason: order.paymentReviewReason,
    frozen_by_dispute: order.frozenByDispute,
    allowed_actions: allowedActions,
    allowedActions,
    snapshot: {
      side: snapshot.side ?? 'BUY',
      payment_method_type: snapshot.paymentMethodType ?? null,
      payment_window_minutes: snapshot.paymentWindowMinutes ?? 15,
      seller_receiving_mask: snapshot.sellerReceivingMask ?? null,
      seller_verified_name: snapshot.sellerVerifiedName ?? null,
      buyer_paying_mask: snapshot.buyerPayingMask ?? null,
      buyer_verified_name: snapshot.buyerVerifiedName ?? null,
      consent_version: snapshot.consentVersion ?? '2026-12-v1',
    },
    bank_instructions: bankInstructions,
    payment_claim: paymentClaim
      ? {
          bank_ref:
            (isBuyer || isSeller) && paymentClaim.bankRef
              ? decryptString(paymentClaim.bankRef)
              : null,
          bank_ref_mask: paymentClaim.bankRefMask,
          payer_method_id: paymentClaim.payerMethodId ?? null,
          reported_at: paymentClaim.reportedAt.toISOString(),
          reported_utc: formatUtcAndIst(paymentClaim.reportedAt).utc,
          reported_ist: formatUtcAndIst(paymentClaim.reportedAt).ist,
        }
      : null,
    created_at: order.createdAt.toISOString(),
    updated_at: order.updatedAt.toISOString(),
  };
}
