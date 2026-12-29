import { Prisma } from '@prisma/client';
import { prisma } from '../db/prisma.js';
import { postBalancedJournal, systemAccountKey, userAccountKey } from '../domain/ledger.js';
import { custodyPartner, type CustodySimulationBehavior } from './custody.js';
import { createNotification, recordAuditLog } from './audit.js';
import { generateOpaqueRef } from '../security/crypto.js';
import { logger } from '../config/logger.js';

export async function recoverStaleOutboxLocks(): Promise<number> {
  const stale = new Date(Date.now() - 60_000);
  const res = await prisma.outboxEvent.updateMany({
    where: { status: 'PROCESSING', lockedAt: { lt: stale } },
    data: {
      status: 'FAILED',
      lockedBy: null,
      lockedAt: null,
      lastError: 'Recovered stale lock after worker restart',
      nextRunAt: new Date(),
    },
  });
  if (res.count > 0) {
    logger.warn({ count: res.count }, 'Recovered stale outbox locks');
  }
  return res.count;
}

export async function sweepScheduledExpirations(): Promise<void> {
  const now = new Date();
  await Promise.all([
    prisma.disputeCase.updateMany({
      where: { status: { in: ['OPEN', 'UNDER_REVIEW'] }, responseDeadline: { lt: now }, escalatedAt: null },
      data: { status: 'ESCALATED', escalatedAt: now, priority: 1 },
    }),
    prisma.bid.updateMany({
      where: { status: 'ACTIVE', expiresAt: { lt: now } },
      data: { status: 'EXPIRED' },
    }),
    prisma.bankVerificationSession.updateMany({
      where: { status: 'PENDING', expiresAt: { lt: now } },
      data: { status: 'EXPIRED' },
    }),
  ]);
}

export async function runOutboxWorkerCycle(workerId: string): Promise<number> {
  const processed = await processOutboxBatch(workerId, 25);
  await sweepScheduledExpirations();
  return processed;
}

export async function processOutboxEventById(eventId: string, workerId = 'inline-worker'): Promise<boolean> {
  const claimed = await prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id"
      FROM "OutboxEvent"
      WHERE "id" = ${eventId}
        AND "status" IN ('PENDING', 'FAILED')
        AND "nextRunAt" <= NOW()
      FOR UPDATE SKIP LOCKED
    `;
    if (rows.length === 0) return null;

    return tx.outboxEvent.update({
      where: { id: eventId },
      data: {
        status: 'PROCESSING',
        lockedBy: workerId,
        lockedAt: new Date(),
        attempts: { increment: 1 },
      },
    });
  });

  if (!claimed) return false;

  try {
    const payload = (claimed.payload ?? {}) as Record<string, unknown>;
    switch (claimed.kind) {
      case 'CUSTODY_HOLD':
        await handleCustodyHold(claimed.id, payload, claimed.attempts);
        break;
      case 'CUSTODY_RELEASE':
        await handleCustodyRelease(claimed.id, payload, claimed.attempts);
        break;
      case 'CUSTODY_UNLOCK':
        await handleCustodyUnlock(claimed.id, payload);
        break;
      case 'CUSTODY_WITHDRAW':
        await handleCustodyWithdraw(claimed.id, payload);
        break;
      case 'EXPIRE_ORDER':
        await handleExpireOrder(claimed.id, payload);
        break;
      default:
        await prisma.outboxEvent.update({
          where: { id: claimed.id },
          data: { status: 'COMPLETED', processedAt: new Date(), lockedBy: null, lockedAt: null },
        });
    }
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Outbox error';
    const nextDelayMs = Math.min(60_000, 1000 * Math.pow(2, claimed.attempts));
    await prisma.outboxEvent.update({
      where: { id: claimed.id },
      data: {
        status: claimed.attempts >= 8 ? 'DEAD_LETTER' : 'FAILED',
        lastError: msg,
        nextRunAt: new Date(Date.now() + nextDelayMs),
        lockedBy: null,
        lockedAt: null,
      },
    });
    return false;
  }
}

export async function processOutboxBatch(workerId = 'bg-worker', limit = 25): Promise<number> {
  const candidates = await prisma.outboxEvent.findMany({
    where: { status: { in: ['PENDING', 'FAILED'] }, nextRunAt: { lte: new Date() } },
    orderBy: { nextRunAt: 'asc' },
    take: limit,
    select: { id: true },
  });
  let count = 0;
  for (const row of candidates) {
    if (await processOutboxEventById(row.id, workerId)) count++;
  }
  return count;
}

export async function processOutboxForPayloadRef(
  payloadRef: string,
  workerId = 'inline-ref'
): Promise<void> {
  const ready = await prisma.outboxEvent.findMany({
    where: {
      payloadRef,
      status: { in: ['PENDING', 'FAILED'] },
      nextRunAt: { lte: new Date() },
    },
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  });
  for (const row of ready) {
    await processOutboxEventById(row.id, workerId);
  }

  // Wait briefly if another inline/worker runner is mid-flight on this payloadRef
  for (let i = 0; i < 20; i++) {
    const active = await prisma.outboxEvent.count({
      where: { payloadRef, status: 'PROCESSING' },
    });
    if (active === 0) break;
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function handleCustodyHold(outboxId: string, payload: Record<string, unknown>, attempts: number) {
  const orderId = String(payload.orderId);
  const simulateBehavior = (payload.simulateBehavior as CustodySimulationBehavior) ?? 'NORMAL';

  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order || order.state !== 'RESERVING') {
    await prisma.outboxEvent.update({
      where: { id: outboxId },
      data: { status: 'COMPLETED', processedAt: new Date(), lockedBy: null },
    });
    return;
  }

  const outcome = await custodyPartner.createHold({
    orderId: order.id,
    amountUnits: order.reservedUnits,
    simulateBehavior,
  });

  if (outcome.outcome === 'TIMEOUT') {
    const backoffMs = Math.min(30_000, 1500 * attempts);
    await prisma.order.update({ where: { id: order.id }, data: { holdPartnerRef: outcome.partnerRef } });
    await prisma.outboxEvent.update({
      where: { id: outboxId },
      data: { status: 'FAILED', lastError: outcome.message, nextRunAt: new Date(Date.now() + backoffMs), lockedBy: null, lockedAt: null },
    });
    return;
  }

  if (outcome.outcome === 'FAILED') {
    await prisma.$transaction(async (tx) => {
      const fresh = await tx.order.findUnique({ where: { id: order.id } });
      if (!fresh || fresh.state !== 'RESERVING') return;
      await postBalancedJournal(tx, {
        operationKey: `hold-fail-compensate:${fresh.id}`,
        orderId: fresh.id,
        kind: 'ORDER_HOLD_FAILED_COMPENSATION',
        description: `Compensate reservation after hold rejection for ${fresh.publicOrderId}`,
        createdByActor: 'SYSTEM',
        allowExistingOperation: true,
        postings: [
          { ownerKey: userAccountKey(fresh.sellerId, 'RESERVED'), signedUnits: -fresh.reservedUnits },
          { ownerKey: userAccountKey(fresh.sellerId, 'AVAILABLE'), signedUnits: fresh.reservedUnits },
        ],
      });
      await tx.bid.update({
        where: { id: fresh.bidId },
        data: { remainingUnits: { increment: fresh.quantityUnits }, version: { increment: 1 } },
      });
      await tx.order.update({
        where: { id: fresh.id },
        data: { state: 'FAILED', holdPartnerRef: outcome.partnerRef, cancelReason: 'Custody partner rejected hold', version: { increment: 1 } },
      });
    });
    await prisma.outboxEvent.update({
      where: { id: outboxId },
      data: { status: 'COMPLETED', processedAt: new Date(), lockedBy: null, lockedAt: null },
    });
    return;
  }

  await prisma.$transaction(async (tx) => {
    const fresh = await tx.order.findUnique({ where: { id: order.id }, include: { bid: true } });
    if (!fresh || fresh.state !== 'RESERVING') return;
    const windowMin = fresh.bid.paymentWindowMin || 15;
    const deadline = new Date(Date.now() + windowMin * 60_000);

    await tx.order.update({
      where: { id: fresh.id },
      data: { state: 'AWAITING_PAYMENT', holdPartnerRef: outcome.partnerRef, deadline, version: { increment: 1 } },
    });
    await tx.orderMessage.create({
      data: {
        orderId: fresh.id,
        senderRole: 'SYSTEM',
        body: `Escrow hold ${outcome.partnerRef} confirmed. Buyer may remit ₹${(Number(fresh.expectedPaise) / 100).toFixed(2)} before deadline. Never change payment destinations in chat.`,
      },
    });
    await tx.outboxEvent.create({
      data: {
        kind: 'EXPIRE_ORDER',
        payloadRef: fresh.id,
        payload: { orderId: fresh.id } as Prisma.InputJsonValue,
        nextRunAt: deadline,
      },
    });
    await createNotification(tx, {
      userId: fresh.buyerId,
      title: 'Action required: Pay for order',
      body: `Order ${fresh.publicOrderId} is awaiting your INR transfer.`,
      deepLink: `/orders/${fresh.id}`,
      category: 'ORDER',
    });
    await createNotification(tx, {
      userId: fresh.sellerId,
      title: 'USDT locked in custody',
      body: `Order ${fresh.publicOrderId} is awaiting buyer payment.`,
      deepLink: `/orders/${fresh.id}`,
      category: 'ORDER',
    });
  });

  await prisma.outboxEvent.update({
    where: { id: outboxId },
    data: { status: 'COMPLETED', processedAt: new Date(), lockedBy: null, lockedAt: null },
  });
}

async function handleCustodyRelease(outboxId: string, payload: Record<string, unknown>, attempts: number) {
  const orderId = String(payload.orderId);
  const simulateBehavior = (payload.simulateBehavior as CustodySimulationBehavior) ?? 'NORMAL';

  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order || (order.state !== 'RELEASING' && order.state !== 'DISPUTED')) {
    await prisma.outboxEvent.update({
      where: { id: outboxId },
      data: { status: 'COMPLETED', processedAt: new Date(), lockedBy: null },
    });
    return;
  }

  const outcome = await custodyPartner.transferRelease({
    orderId: order.id,
    holdPartnerRef: order.holdPartnerRef,
    amountUnits: order.reservedUnits,
    simulateBehavior,
  });

  if (outcome.outcome === 'TIMEOUT') {
    await prisma.treasuryException.upsert({
      where: { reference: `TIMEOUT-REL-${order.id}` },
      update: { notes: `Partner transfer timeout on attempt ${attempts}` },
      create: {
        kind: 'AMBIGUOUS_TIMEOUT',
        reference: `TIMEOUT-REL-${order.id}`,
        asset: 'USDT',
        amountUnits: order.reservedUnits,
        status: 'OPEN',
        notes: `Release for ${order.publicOrderId} timed out at partner; funds remain locked in reconciliation.`,
      },
    });
    const backoffMs = Math.min(30_000, 2000 * attempts);
    await prisma.outboxEvent.update({
      where: { id: outboxId },
      data: { status: 'FAILED', lastError: outcome.message, nextRunAt: new Date(Date.now() + backoffMs), lockedBy: null, lockedAt: null },
    });
    return;
  }

  if (outcome.outcome === 'FAILED') {
    await prisma.treasuryException.upsert({
      where: { reference: `FAIL-REL-${order.id}` },
      update: { notes: outcome.message },
      create: {
        kind: 'CUSTODY_MISMATCH',
        reference: `FAIL-REL-${order.id}`,
        asset: 'USDT',
        amountUnits: order.reservedUnits,
        status: 'OPEN',
        notes: outcome.message,
      },
    });
    await prisma.outboxEvent.update({
      where: { id: outboxId },
      data: { status: 'DEAD_LETTER', lastError: outcome.message, lockedBy: null, lockedAt: null },
    });
    return;
  }

  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${order.id} FOR UPDATE`;
    const fresh = await tx.order.findUnique({ where: { id: order.id } });
    if (!fresh || fresh.state === 'COMPLETED') return;

    const postings: Array<{ ownerKey: string; signedUnits: bigint }> = [
      { ownerKey: userAccountKey(fresh.sellerId, 'RESERVED'), signedUnits: -fresh.reservedUnits },
      { ownerKey: userAccountKey(fresh.buyerId, 'AVAILABLE'), signedUnits: fresh.quantityUnits },
    ];
    if (fresh.feeUnits > 0n) {
      postings.push({ ownerKey: systemAccountKey('PLATFORM_FEE'), signedUnits: fresh.feeUnits });
    }

    await postBalancedJournal(tx, {
      operationKey: `order-release:${fresh.id}`,
      orderId: fresh.id,
      kind: 'ORDER_RELEASE_SETTLEMENT',
      description: `Settle order ${fresh.publicOrderId} (${outcome.partnerRef})`,
      createdByActor: String(payload.actorId ?? 'SYSTEM'),
      allowExistingOperation: true,
      postings,
    });

    await tx.order.update({
      where: { id: fresh.id },
      data: {
        state: 'COMPLETED',
        releasePartnerRef: outcome.partnerRef,
        completedAt: new Date(),
        frozenByDispute: false,
        version: { increment: 1 },
      },
    });
    await tx.treasuryException.updateMany({
      where: { reference: `TIMEOUT-REL-${fresh.id}`, status: 'OPEN' },
      data: { status: 'RESOLVED', notes: `Resolved automatically via ${outcome.partnerRef}` },
    });
    await tx.orderMessage.create({
      data: {
        orderId: fresh.id,
        senderRole: 'SYSTEM',
        body: `USDT released and settled (${outcome.partnerRef}). Receipt available.`,
      },
    });
    await createNotification(tx, {
      userId: fresh.buyerId,
      title: 'USDT credited to wallet',
      body: `Order ${fresh.publicOrderId} completed.`,
      deepLink: `/orders/${fresh.id}`,
      category: 'ORDER',
    });
    await createNotification(tx, {
      userId: fresh.sellerId,
      title: 'Order completed',
      body: `Order ${fresh.publicOrderId} settled cleanly.`,
      deepLink: `/orders/${fresh.id}`,
      category: 'ORDER',
    });
  });

  await prisma.outboxEvent.update({
    where: { id: outboxId },
    data: { status: 'COMPLETED', processedAt: new Date(), lockedBy: null, lockedAt: null },
  });
}

async function handleCustodyUnlock(outboxId: string, payload: Record<string, unknown>) {
  const orderId = String(payload.orderId);
  const targetState = (payload.targetState as 'CANCELLED' | 'EXPIRED') ?? 'CANCELLED';

  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) {
    await prisma.outboxEvent.update({ where: { id: outboxId }, data: { status: 'COMPLETED', processedAt: new Date(), lockedBy: null } });
    return;
  }

  const unlock = await custodyPartner.unlockHold({
    orderId: order.id,
    holdPartnerRef: order.holdPartnerRef,
    amountUnits: order.reservedUnits,
  });
  if (unlock.outcome !== 'CONFIRMED') throw new Error('Custody unlock failed');

  await prisma.$transaction(async (tx) => {
    const fresh = await tx.order.findUnique({ where: { id: order.id } });
    if (!fresh || fresh.state === 'COMPLETED') return;

    await postBalancedJournal(tx, {
      operationKey: `order-unlock:${fresh.id}`,
      orderId: fresh.id,
      kind: 'ORDER_UNLOCK_REFUND',
      description: `Unlock reserved USDT for ${fresh.publicOrderId} (${targetState})`,
      createdByActor: String(payload.actorId ?? 'SYSTEM'),
      allowExistingOperation: true,
      postings: [
        { ownerKey: userAccountKey(fresh.sellerId, 'RESERVED'), signedUnits: -fresh.reservedUnits },
        { ownerKey: userAccountKey(fresh.sellerId, 'AVAILABLE'), signedUnits: fresh.reservedUnits },
      ],
    });
    await tx.bid.update({
      where: { id: fresh.bidId },
      data: { remainingUnits: { increment: fresh.quantityUnits }, version: { increment: 1 } },
    });
    await tx.order.update({
      where: { id: fresh.id },
      data: { state: targetState, cancelledAt: fresh.cancelledAt ?? new Date(), frozenByDispute: false, version: { increment: 1 } },
    });
  });

  await prisma.outboxEvent.update({
    where: { id: outboxId },
    data: { status: 'COMPLETED', processedAt: new Date(), lockedBy: null, lockedAt: null },
  });
}

async function handleCustodyWithdraw(outboxId: string, payload: Record<string, unknown>) {
  const withdrawalId = String(payload.withdrawalId);
  const wd = await prisma.withdrawalRequest.findUnique({ where: { id: withdrawalId } });
  if (!wd || wd.status === 'SETTLED' || wd.status === 'CANCELLED') {
    await prisma.outboxEvent.update({ where: { id: outboxId }, data: { status: 'COMPLETED', processedAt: new Date(), lockedBy: null } });
    return;
  }

  const dispatch = await custodyPartner.dispatchWithdrawal({
    withdrawalId: wd.id,
    toAddress: wd.toAddress,
    netUnits: wd.netUnits,
  });

  await prisma.$transaction(async (tx) => {
    const fresh = await tx.withdrawalRequest.findUnique({ where: { id: wd.id } });
    if (!fresh || fresh.status === 'SETTLED') return;

    const postings: Array<{ ownerKey: string; signedUnits: bigint }> = [
      { ownerKey: userAccountKey(fresh.userId, 'RESERVED'), signedUnits: -fresh.requestedUnits },
      { ownerKey: systemAccountKey('WITHDRAWAL_OUTBOUND'), signedUnits: fresh.netUnits },
    ];
    if (fresh.feeUnits > 0n) {
      postings.push({ ownerKey: systemAccountKey('PLATFORM_FEE'), signedUnits: fresh.feeUnits });
    }

    await postBalancedJournal(tx, {
      operationKey: `withdrawal-settle:${fresh.id}`,
      withdrawalId: fresh.id,
      kind: 'WITHDRAWAL_SETTLEMENT',
      description: `Broadcast withdrawal ${fresh.publicRef}`,
      createdByActor: 'SYSTEM',
      allowExistingOperation: true,
      postings,
    });
    await tx.withdrawalRequest.update({
      where: { id: fresh.id },
      data: {
        status: dispatch.status,
        partnerRef: dispatch.partnerRef,
        txHash: dispatch.txHash,
      },
    });
    await createNotification(tx, {
      userId: fresh.userId,
      title: dispatch.status === 'SETTLED' ? 'Withdrawal settled' : 'Withdrawal broadcast',
      body: `Withdrawal ${fresh.publicRef} (${dispatch.txHash.slice(0, 12)}...).`,
      deepLink: '/wallet',
      category: 'WALLET',
    });
  });

  await prisma.outboxEvent.update({
    where: { id: outboxId },
    data: { status: 'COMPLETED', processedAt: new Date(), lockedBy: null, lockedAt: null },
  });
}

async function handleExpireOrder(outboxId: string, payload: Record<string, unknown>) {
  const orderId = String(payload.orderId);
  await prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "Order" WHERE "id" = ${orderId} FOR UPDATE`;
    if (rows.length === 0) return;
    const order = await tx.order.findUnique({ where: { id: orderId }, include: { paymentClaim: true } });
    if (!order || order.state !== 'AWAITING_PAYMENT') return;

    if (order.paymentClaim) {
      await tx.order.update({ where: { id: order.id }, data: { state: 'DISPUTED', frozenByDispute: true, version: { increment: 1 } } });
      await tx.disputeCase.create({
        data: {
          caseRef: generateOpaqueRef('CASE', 5),
          orderId: order.id,
          openedById: order.buyerId,
          reason: 'LATE_TRANSFER',
          narrative: 'Racing payment claim detected at deadline expiry',
          priority: 1,
          riskScore: 70,
          amountPaise: order.expectedPaise,
          responseDeadline: new Date(Date.now() + 30 * 60_000),
        },
      });
      return;
    }

    if (order.deadline && order.deadline > new Date()) return;

    await tx.order.update({
      where: { id: order.id },
      data: { state: 'EXPIRED', cancelReason: 'Payment window expired', cancelledAt: new Date(), version: { increment: 1 } },
    });
    await tx.outboxEvent.create({
      data: {
        kind: 'CUSTODY_UNLOCK',
        payloadRef: order.id,
        payload: { orderId: order.id, targetState: 'EXPIRED', actorId: 'SYSTEM_EXPIRY' } as Prisma.InputJsonValue,
      },
    });
    await recordAuditLog(tx, {
      requestId: `sys_exp_${order.id}`,
      actorRole: 'SYSTEM',
      actorId: 'SYSTEM_EXPIRY',
      action: 'ORDER_EXPIRED',
      targetType: 'Order',
      targetId: order.id,
    });
  });

  await prisma.outboxEvent.update({
    where: { id: outboxId },
    data: { status: 'COMPLETED', processedAt: new Date(), lockedBy: null, lockedAt: null },
  });
}
