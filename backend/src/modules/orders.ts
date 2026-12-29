import { OrderState, Prisma } from '@prisma/client';
import { prisma } from '../db/prisma.js';
import { ApiError } from '../http/errors.js';
import {
  calculateQuoteAmounts,
  floorUsdtFromPaise,
  formatInrFromPaise,
  formatUsdt,
  parseInrToPaise,
  parseUsdtToUnits,
} from '../domain/money.js';
import { getUserUsdtBalances, postBalancedJournal, userAccountKey } from '../domain/ledger.js';
import { assertTradingAllowed } from './config.js';
import { createNotification, recordAuditLog } from './audit.js';
import { processOutboxEventById } from './outbox.js';
import { consumeVerifiedChallenge } from '../auth/session.js';
import { decryptString, encryptString, generateOpaqueRef, maskBankIdentifier, sha256Hex } from '../security/crypto.js';
import { formatUtcAndIst } from './receipts.js';
import { env } from '../config/env.js';
import type { CustodySimulationBehavior } from './custody.js';

export async function assertEligibleTrader(userId: string, role: 'SELLER' | 'BUYER') {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: { riskHolds: { where: { status: 'ACTIVE' } } },
  });
  if (!user) throw new ApiError(401, 'USER_NOT_FOUND', 'User account not found');
  if (user.kycStatus !== 'APPROVED') {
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
    throw new ApiError(403, 'BUYER_APPROVAL_REQUIRED', 'Buyer approval is required to post bids');
  }
  return user;
}

export async function createQuoteService(params: {
  sellerId: string;
  bidId: string;
  quantity?: string;
  inrAmount?: string;
}) {
  const cfg = await assertTradingAllowed();
  await assertEligibleTrader(params.sellerId, 'SELLER');

  const bid = await prisma.bid.findFirst({
    where: { OR: [{ id: params.bidId }, { publicBidId: params.bidId }] },
    include: { buyer: true, paymentMethod: true },
  });
  if (!bid) throw new ApiError(404, 'BID_NOT_FOUND', 'Buyer bid not found');
  if (bid.status !== 'ACTIVE' || bid.expiresAt <= new Date()) {
    throw new ApiError(409, 'BID_UNAVAILABLE', 'Buyer bid is paused, closed, or expired');
  }
  if (bid.buyerId === params.sellerId) {
    throw new ApiError(422, 'SELF_TRADE_FORBIDDEN', 'Self-trading is prohibited');
  }
  if (bid.buyer.kycStatus !== 'APPROVED' || bid.buyer.status !== 'ACTIVE') {
    throw new ApiError(409, 'BUYER_UNAVAILABLE', 'Counterparty is ineligible');
  }

  const sellerMethod = await prisma.paymentMethod.findFirst({
    where: { ownerId: params.sellerId, methodType: bid.paymentMethodType, status: 'ACTIVE' },
    orderBy: { version: 'desc' },
  });
  if (!sellerMethod) {
    throw new ApiError(
      422,
      'PAYMENT_METHOD_REQUIRED',
      `Add an active ${bid.paymentMethodType} bank/UPI method before quoting this bid`
    );
  }

  const rateStr = bid.rate.toString();
  let quantityUnits: bigint;
  if (params.inrAmount) {
    const floored = floorUsdtFromPaise(parseInrToPaise(params.inrAmount), rateStr);
    quantityUnits = floored.quantityUnits;
  } else if (params.quantity) {
    quantityUnits = parseUsdtToUnits(params.quantity);
  } else {
    throw new ApiError(422, 'QUANTITY_REQUIRED', 'Either quantity or inr_amount is required');
  }

  const math = calculateQuoteAmounts({
    quantityUnits,
    rateStr,
    sellerFeeBps: cfg.sellerFeeBps,
    withholdingBps: cfg.withholdingBps,
  });

  if (math.grossPaise < bid.minPaise || math.grossPaise > bid.maxPaise) {
    throw new ApiError(
      422,
      'OUTSIDE_BID_LIMITS',
      `Order value ₹${formatInrFromPaise(math.grossPaise)} must be between ₹${formatInrFromPaise(bid.minPaise)} and ₹${formatInrFromPaise(bid.maxPaise)}`
    );
  }
  if (math.quantityUnits > bid.remainingUnits) {
    throw new ApiError(422, 'INSUFFICIENT_BID_CAPACITY', 'Requested quantity exceeds bid remaining capacity');
  }

  const balances = await getUserUsdtBalances(prisma, params.sellerId);
  if (balances.availableUnits < math.requiredUnits) {
    throw new ApiError(
      422,
      'INSUFFICIENT_BALANCE',
      `Insufficient available USDT: need ${formatUsdt(math.requiredUnits)} USDT (incl. ${formatUsdt(math.feeUnits)} fee), have ${formatUsdt(balances.availableUnits)} USDT`
    );
  }

  const expiresAt = new Date(Date.now() + 30_000);
  const quote = await prisma.quote.create({
    data: {
      bidId: bid.id,
      bidVersion: bid.version,
      sellerId: params.sellerId,
      buyerId: bid.buyerId,
      rate: bid.rate,
      quantityUnits: math.quantityUnits,
      feeUnits: math.feeUnits,
      requiredUnits: math.requiredUnits,
      grossPaise: math.grossPaise,
      withholdingPaise: math.withholdingPaise,
      expectedPaise: math.expectedPaise,
      feeConfigVersion: cfg.version,
      taxConfigVersion: cfg.version,
      expiresAt,
    },
  });

  return {
    quote_id: quote.id,
    bid_id: bid.publicBidId,
    bid_version: quote.bidVersion,
    asset: 'USDT',
    fiat: 'INR',
    rate: rateStr,
    quantity: formatUsdt(quote.quantityUnits, 2),
    quantity_units: quote.quantityUnits.toString(),
    fee_units: formatUsdt(quote.feeUnits, 2),
    fee_base_units: quote.feeUnits.toString(),
    required_units: formatUsdt(quote.requiredUnits, 2),
    required_base_units: quote.requiredUnits.toString(),
    gross_inr: formatInrFromPaise(quote.grossPaise),
    gross_paise: quote.grossPaise.toString(),
    withholding_inr: formatInrFromPaise(quote.withholdingPaise),
    withholding_paise: quote.withholdingPaise.toString(),
    expected_inr: formatInrFromPaise(quote.expectedPaise),
    expected_paise: quote.expectedPaise.toString(),
    payment_method_type: bid.paymentMethodType,
    payment_window_minutes: bid.paymentWindowMin,
    expires_at: quote.expiresAt.toISOString(),
  };
}

export async function createOrderFromQuoteService(params: {
  sellerId: string;
  quoteId: string;
  requestId: string;
  simulateBehavior?: CustodySimulationBehavior;
  skipInlineDispatch?: boolean;
}) {
  await assertTradingAllowed();
  await assertEligibleTrader(params.sellerId, 'SELLER');

  const txResult = await prisma.$transaction(async (tx) => {
    const lockedQuote = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "Quote" WHERE "id" = ${params.quoteId} FOR UPDATE
    `;
    if (lockedQuote.length === 0) throw new ApiError(404, 'QUOTE_NOT_FOUND', 'Quote not found');

    const quote = await tx.quote.findUnique({ where: { id: params.quoteId } });
    if (!quote || quote.sellerId !== params.sellerId) {
      throw new ApiError(404, 'QUOTE_NOT_FOUND', 'Quote not found');
    }
    if (quote.usedAt) {
      const existingOrder = await tx.order.findUnique({ where: { quoteId: quote.id } });
      if (existingOrder) return { order: existingOrder, outboxId: null as string | null };
      throw new ApiError(409, 'QUOTE_ALREADY_USED', 'Quote already used');
    }
    if (quote.expiresAt <= new Date()) {
      throw new ApiError(409, 'QUOTE_EXPIRED', 'Quote expired; request a fresh review');
    }

    // Lock Bid row first in deterministic order (PRD 09.05)
    await tx.$queryRaw`SELECT "id" FROM "Bid" WHERE "id" = ${quote.bidId} FOR UPDATE`;
    const bid = await tx.bid.findUnique({
      where: { id: quote.bidId },
      include: { buyer: true, paymentMethod: true },
    });
    if (!bid || bid.status !== 'ACTIVE' || bid.expiresAt <= new Date()) {
      throw new ApiError(409, 'STATE_CHANGED', 'Buyer bid is no longer active');
    }
    if (bid.version !== quote.bidVersion) {
      throw new ApiError(409, 'STATE_CHANGED', 'Bid terms changed; request a fresh quote');
    }
    if (bid.remainingUnits < quote.quantityUnits) {
      throw new ApiError(409, 'INSUFFICIENT_BID_CAPACITY', 'Remaining bid capacity is insufficient');
    }

    const buyerOpenCount = await tx.order.count({
      where: {
        buyerId: bid.buyerId,
        state: { in: ['RESERVING', 'AWAITING_PAYMENT', 'PAYMENT_REPORTED', 'RELEASING', 'DISPUTED'] },
      },
    });
    if (buyerOpenCount >= bid.buyer.maxOpenOrders) {
      throw new ApiError(409, 'BUYER_OPEN_LIMIT_REACHED', 'Buyer reached max open orders');
    }

    const sellerMethod = await tx.paymentMethod.findFirst({
      where: { ownerId: params.sellerId, methodType: bid.paymentMethodType, status: 'ACTIVE' },
      orderBy: { version: 'desc' },
    });
    if (!sellerMethod) {
      throw new ApiError(422, 'PAYMENT_METHOD_REQUIRED', `No active ${bid.paymentMethodType} method found`);
    }

    const publicOrderId = generateOpaqueRef('ORD', 5);
    const createdOrder = await tx.order.create({
      data: {
        publicOrderId,
        quoteId: quote.id,
        bidId: bid.id,
        bidVersion: bid.version,
        buyerId: bid.buyerId,
        sellerId: params.sellerId,
        sellerMethodId: sellerMethod.id,
        sellerMethodVersion: sellerMethod.version,
        buyerMethodId: bid.paymentMethodId,
        buyerMethodVersion: bid.paymentMethod.version,
        snapshotJson: {
          bidPublicId: bid.publicBidId,
          bidVersion: bid.version,
          paymentMethodType: bid.paymentMethodType,
          paymentWindowMinutes: bid.paymentWindowMin,
          sellerReceivingMask: sellerMethod.maskedAccount,
          sellerVerifiedName: sellerMethod.beneficiaryName,
          buyerPayingMask: bid.paymentMethod.maskedAccount,
          buyerVerifiedName: bid.paymentMethod.beneficiaryName,
          feeConfigVersion: quote.feeConfigVersion,
          taxConfigVersion: quote.taxConfigVersion,
        } as Prisma.InputJsonValue,
        rate: quote.rate,
        quantityUnits: quote.quantityUnits,
        feeUnits: quote.feeUnits,
        reservedUnits: quote.requiredUnits,
        grossPaise: quote.grossPaise,
        withholdingPaise: quote.withholdingPaise,
        expectedPaise: quote.expectedPaise,
        state: 'RESERVING',
      },
    });

    await postBalancedJournal(tx, {
      operationKey: `order-reserve:${createdOrder.id}`,
      orderId: createdOrder.id,
      kind: 'ORDER_RESERVATION',
      description: `Reserve ${formatUsdt(quote.requiredUnits)} USDT for ${publicOrderId}`,
      createdByActor: params.sellerId,
      postings: [
        { ownerKey: userAccountKey(params.sellerId, 'AVAILABLE'), signedUnits: -quote.requiredUnits },
        { ownerKey: userAccountKey(params.sellerId, 'RESERVED'), signedUnits: quote.requiredUnits },
      ],
    });

    await tx.bid.update({
      where: { id: bid.id },
      data: { remainingUnits: bid.remainingUnits - quote.quantityUnits },
    });
    await tx.quote.update({ where: { id: quote.id }, data: { usedAt: new Date() } });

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
      actorRole: 'MEMBER',
      actorId: params.sellerId,
      action: 'ORDER_CREATED_RESERVING',
      targetType: 'Order',
      targetId: createdOrder.id,
      metadata: { publicOrderId, quoteId: quote.id, reservedUnits: quote.requiredUnits.toString() },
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
      include: { sellerMethod: true, paymentClaim: true },
    });
    if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (order.buyerId !== params.buyerId) {
      throw new ApiError(403, 'FORBIDDEN', 'Only the assigned buyer can report INR payment');
    }
    if (order.version !== params.expectedVersion) {
      throw new ApiError(409, 'STATE_CHANGED', 'Order state changed; refresh before retrying');
    }

    if (order.state === 'CANCELLED' || order.state === 'EXPIRED') {
      const dispute = await tx.disputeCase.create({
        data: {
          caseRef: generateOpaqueRef('CASE', 5),
          orderId: order.id,
          openedById: params.buyerId,
          reason: 'LATE_TRANSFER',
          narrative: 'Buyer reported a bank transfer after order cancellation/expiry.',
          priority: 1,
          riskScore: 80,
          amountPaise: order.expectedPaise,
          responseDeadline: new Date(Date.now() + 30 * 60_000),
        },
      });
      await tx.orderMessage.create({
        data: {
          orderId: order.id,
          senderRole: 'SYSTEM',
          body: `Late payment claim opened urgent case ${dispute.caseRef}.`,
        },
      });
      return { order, lateClaimCase: dispute };
    }

    if (order.state !== 'AWAITING_PAYMENT') {
      throw new ApiError(409, 'STATE_CHANGED', `Cannot report payment in state ${order.state}`);
    }
    if (order.paymentClaim) {
      throw new ApiError(409, 'PAYMENT_ALREADY_REPORTED', 'Payment already reported');
    }

    const mask = maskBankIdentifier(cleanRef, 'IMPS');
    await tx.paymentClaim.create({
      data: {
        orderId: order.id,
        buyerId: params.buyerId,
        bankRef: encryptString(cleanRef),
        bankRefHash: sha256Hex(cleanRef),
        bankRefMask: mask,
        paymentRail: order.sellerMethod.methodType,
        claimedPaise: order.expectedPaise,
      },
    });

    const updatedOrder = await tx.order.update({
      where: { id: order.id },
      data: { state: 'PAYMENT_REPORTED', paidReportedAt: new Date(), version: { increment: 1 } },
    });

    await tx.outboxEvent.updateMany({
      where: { kind: 'EXPIRE_ORDER', payloadRef: order.id, status: { in: ['PENDING', 'FAILED'] } },
      data: { status: 'COMPLETED', processedAt: new Date(), lastError: 'Stopped on payment report' },
    });

    await tx.orderMessage.create({
      data: {
        orderId: order.id,
        senderRole: 'SYSTEM',
        body: `Buyer reported payment (Ref ${mask}). Automatic expiry stopped; seller must inspect bank statement before releasing.`,
      },
    });

    await createNotification(tx, {
      userId: order.sellerId,
      title: 'Inspect bank statement & release USDT',
      body: `Buyer reported payment for ${order.publicOrderId}.`,
      deepLink: `/orders/${order.id}`,
      category: 'ORDER',
    });

    await recordAuditLog(tx, {
      requestId: params.requestId,
      actorRole: 'BUYER',
      actorId: params.buyerId,
      action: 'ORDER_PAYMENT_REPORTED',
      targetType: 'Order',
      targetId: order.id,
      metadata: { bankRefMask: mask },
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
  if (!params.confirmedSettledAmount || !params.confirmedPayerMatch) {
    throw new ApiError(422, 'CONFIRMATIONS_REQUIRED', 'Confirm settled INR amount and verified payer name match');
  }

  const txRes = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${params.orderId} FOR UPDATE`;
    const order = await tx.order.findUnique({ where: { id: params.orderId } });
    if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (order.sellerId !== params.sellerId) {
      throw new ApiError(403, 'FORBIDDEN', 'Only the seller can release locked tokens');
    }
    if (order.frozenByDispute || order.state === 'DISPUTED') {
      throw new ApiError(409, 'ORDER_FROZEN_BY_DISPUTE', 'Order is frozen under an active dispute');
    }
    if (order.version !== params.expectedVersion) {
      throw new ApiError(409, 'STATE_CHANGED', 'Order state changed; refresh before releasing');
    }
    if (order.state !== 'PAYMENT_REPORTED') {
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
      data: { state: 'RELEASING', version: { increment: 1 } },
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
    if (order.sellerId === params.actorId && order.state === 'PAYMENT_REPORTED') {
      throw new ApiError(403, 'CANNOT_CANCEL_REPORTED_PAYMENT', 'Seller cannot cancel after payment is reported');
    }
    if (order.buyerId !== params.actorId) {
      throw new ApiError(403, 'FORBIDDEN', 'Only the buyer can cancel before payment is reported');
    }
    if (order.version !== params.expectedVersion) {
      throw new ApiError(409, 'STATE_CHANGED', 'Order state changed; refresh before cancelling');
    }
    if (order.state !== 'RESERVING' && order.state !== 'AWAITING_PAYMENT') {
      throw new ApiError(409, 'STATE_CHANGED', `Cannot cancel in state ${order.state}`);
    }
    if (order.paymentClaim) {
      throw new ApiError(409, 'PAYMENT_ALREADY_REPORTED', 'Payment already reported');
    }

    const updated = await tx.order.update({
      where: { id: order.id },
      data: {
        state: 'CANCELLED',
        cancelReason: params.reason.trim(),
        cancelledAt: new Date(),
        version: { increment: 1 },
      },
    });

    await tx.outboxEvent.updateMany({
      where: { kind: 'EXPIRE_ORDER', payloadRef: order.id, status: { in: ['PENDING', 'FAILED'] } },
      data: { status: 'COMPLETED', processedAt: new Date(), lastError: 'Cancelled by buyer' },
    });

    const outbox = await tx.outboxEvent.create({
      data: {
        kind: 'CUSTODY_UNLOCK',
        payloadRef: order.id,
        payload: { orderId: order.id, targetState: 'CANCELLED', actorId: params.actorId } as Prisma.InputJsonValue,
      },
    });

    await tx.orderMessage.create({
      data: { orderId: order.id, senderRole: 'SYSTEM', body: `Buyer cancelled order (${params.reason.trim()}).` },
    });

    await recordAuditLog(tx, {
      requestId: params.requestId,
      actorRole: 'BUYER',
      actorId: params.actorId,
      action: 'ORDER_CANCELLED',
      targetType: 'Order',
      targetId: order.id,
      reason: params.reason.trim(),
    });

    return { order: updated, outboxId: outbox.id };
  });

  if (env.ENABLE_INLINE_OUTBOX_DISPATCH && !params.skipInlineDispatch) {
    await processOutboxEventById(txRes.outboxId, 'inline-order-cancel');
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
    holdPartnerRef: string | null;
    releasePartnerRef: string | null;
    paidReportedAt: Date | null;
    completedAt: Date | null;
    cancelledAt: Date | null;
    cancelReason: string | null;
    frozenByDispute: boolean;
    version: number;
    createdAt: Date;
    updatedAt: Date;
  },
  viewerUserId: string,
  sellerMethod?: { methodType: string; beneficiaryName: string; accountDetailsEnc: string; maskedAccount: string } | null,
  paymentClaim?: { bankRef?: string; bankRefMask: string; reportedAt: Date } | null
) {
  const isBuyer = order.buyerId === viewerUserId;
  const isSeller = order.sellerId === viewerUserId;
  const snapshot = (order.snapshotJson ?? {}) as Record<string, unknown>;

  const allowedActions: string[] = [];
  if (isBuyer && order.state === 'AWAITING_PAYMENT') allowedActions.push('MARK_PAID', 'CANCEL');
  if (isBuyer && order.state === 'RESERVING') allowedActions.push('CANCEL');
  if (isSeller && order.state === 'PAYMENT_REPORTED' && !order.frozenByDispute) allowedActions.push('RELEASE');
  if (
    (isBuyer || isSeller) &&
    ['AWAITING_PAYMENT', 'PAYMENT_REPORTED', 'RELEASING', 'COMPLETED', 'CANCELLED', 'EXPIRED'].includes(order.state)
  ) {
    allowedActions.push('OPEN_DISPUTE');
  }

  let bankInstructions: Record<string, string> | null = null;
  if (isBuyer && sellerMethod && ['AWAITING_PAYMENT', 'PAYMENT_REPORTED', 'DISPUTED'].includes(order.state)) {
    bankInstructions = {
      method_type: sellerMethod.methodType,
      beneficiary_name: sellerMethod.beneficiaryName,
      account_details: decryptString(sellerMethod.accountDetailsEnc),
      display_mask: sellerMethod.maskedAccount,
    };
  }

  return {
    id: order.id,
    order_id: order.publicOrderId,
    quote_id: order.quoteId,
    bid_id: order.bidId,
    bid_version: order.bidVersion,
    role: isSeller ? 'SELLER' : isBuyer ? 'BUYER' : 'STAFF',
    asset: 'USDT',
    fiat: 'INR',
    rate: order.rate.toString(),
    quantity: formatUsdt(order.quantityUnits, 2),
    fee: formatUsdt(order.feeUnits, 2),
    reserved: formatUsdt(order.reservedUnits, 2),
    gross_inr: formatInrFromPaise(order.grossPaise),
    withholding_inr: formatInrFromPaise(order.withholdingPaise),
    expected_inr: formatInrFromPaise(order.expectedPaise),
    state: order.state,
    version: order.version,
    deadline: order.deadline?.toISOString() ?? null,
    hold_partner_ref: order.holdPartnerRef,
    release_partner_ref: order.releasePartnerRef,
    paid_reported_at: order.paidReportedAt?.toISOString() ?? null,
    completed_at: order.completedAt?.toISOString() ?? null,
    cancelled_at: order.cancelledAt?.toISOString() ?? null,
    cancel_reason: order.cancelReason,
    frozen_by_dispute: order.frozenByDispute,
    allowed_actions: allowedActions,
    snapshot: {
      payment_method_type: snapshot.paymentMethodType ?? null,
      payment_window_minutes: snapshot.paymentWindowMinutes ?? 15,
      seller_receiving_mask: snapshot.sellerReceivingMask ?? null,
      seller_verified_name: snapshot.sellerVerifiedName ?? null,
      buyer_paying_mask: snapshot.buyerPayingMask ?? null,
      buyer_verified_name: snapshot.buyerVerifiedName ?? null,
    },
    bank_instructions: bankInstructions,
    payment_claim: paymentClaim
      ? {
          bank_ref:
            (isBuyer || isSeller) && paymentClaim.bankRef
              ? decryptString(paymentClaim.bankRef)
              : null,
          bank_ref_mask: paymentClaim.bankRefMask,
          reported_at: paymentClaim.reportedAt.toISOString(),
          reported_utc: formatUtcAndIst(paymentClaim.reportedAt).utc,
          reported_ist: formatUtcAndIst(paymentClaim.reportedAt).ist,
        }
      : null,
    created_at: order.createdAt.toISOString(),
    updated_at: order.updatedAt.toISOString(),
  };
}
