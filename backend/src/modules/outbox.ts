import { Prisma } from '@prisma/client';
import { prisma } from '../db/prisma.js';
import { postBalancedJournal, systemAccountKey, userAccountKey } from '../domain/ledger.js';
import { custodyPartner, type CustodySimulationBehavior } from './custody.js';
import { createNotification, recordAuditLog } from './audit.js';
import { appendOrderEvent, recordOperationStatus } from './order-events.js';
import { generateOpaqueRef } from '../security/crypto.js';
import { logger } from '../config/logger.js';
import { env } from '../config/env.js';
import { getTronTxReceiptStatus, verifyTronTrc20TransactionOnChain } from './tron.js';

let lastReconciliationMs = 0;
let lastDailyCloseDate = '';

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

export async function computeReconciliationSnapshot(kind: 'SCHEDULED_5M' | 'DAILY_CLOSE' | 'MANUAL', ownerRef = 'TREASURY_ONCALL') {
  const [accounts, unbalanced, sums] = await Promise.all([
    prisma.ledgerAccount.findMany(),
    prisma.$queryRaw<Array<{ journalId: string }>>`
      SELECT "journalId" FROM "Posting" GROUP BY "journalId", "asset" HAVING SUM("signedUnits") <> 0
    `,
    prisma.$queryRaw<Array<{ accountId: string; computed: bigint }>>`
      SELECT "accountId", COALESCE(SUM("signedUnits"), 0) as computed FROM "Posting" GROUP BY "accountId"
    `,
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
  const hasIssue = diff !== 0n || unbalanced.length > 0 || mismatches > 0;

  const snap = await prisma.reconciliationSnapshot.create({
    data: {
      asset: 'USDT',
      kind,
      custodyTotalUnits: custodyTotal,
      internalTotalUnits: internalTotal,
      differenceUnits: diff,
      unbalancedJournals: unbalanced.length,
      rebuildMismatches: mismatches,
      pausedMovements: hasIssue,
      ownerRef: hasIssue ? ownerRef : null,
      notes: hasIssue
        ? `Unexplained reconciliation variance detected (diff=${diff.toString()}, unbalanced=${unbalanced.length}, rebuild=${mismatches}). Affected movements paused.`
        : 'Reconciliation balanced cleanly.',
    },
  });

  if (hasIssue) {
    const activeCfg = await prisma.platformConfig.findFirst({
      where: { status: 'ACTIVE', effectiveAt: { lte: new Date() } },
      orderBy: { version: 'desc' },
    });
    if (activeCfg) {
      await prisma.platformConfig.update({
        where: { id: activeCfg.id },
        data: { tradingPaused: true, withdrawalsPaused: true },
      });
    }
    const ref = `RECON-${snap.id.slice(-8).toUpperCase()}`;
    await prisma.treasuryException.upsert({
      where: { reference: ref },
      update: {},
      create: {
        kind: 'RECONCILIATION_VARIANCE',
        reference: ref,
        asset: 'USDT',
        amountUnits: diff < 0n ? -diff : diff,
        status: 'OPEN',
        notes: `Owner: ${ownerRef}. Snapshot ${snap.id}. Auto-paused new trading & withdrawals.`,
      },
    });
    logger.error({ snapId: snap.id, diff: diff.toString(), unbalanced: unbalanced.length, mismatches }, 'Reconciliation variance auto-paused movements');
  }

  return snap;
}

export async function sweepScheduledExpirations(): Promise<void> {
  const now = new Date();
  await Promise.all([
    // PRD Page 19: 15-min acknowledgment SLA for live cases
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

  // Scheduled 5-minute reconciliation & daily close check (PRD Page 16)
  if (Date.now() - lastReconciliationMs >= 5 * 60_000) {
    lastReconciliationMs = Date.now();
    await computeReconciliationSnapshot('SCHEDULED_5M').catch((err) =>
      logger.error({ err }, 'Scheduled reconciliation snapshot failed')
    );
  }
  const todayUtc = now.toISOString().slice(0, 10);
  if (lastDailyCloseDate !== todayUtc && now.getUTCHours() === 23 && now.getUTCMinutes() >= 55) {
    lastDailyCloseDate = todayUtc;
    await computeReconciliationSnapshot('DAILY_CLOSE').catch((err) =>
      logger.error({ err }, 'Daily close reconciliation snapshot failed')
    );
  }

  // Auto-promote PENDING on-chain TRON deposits once they reach required confirmations
  if (env.APP_TREASURY_ADDRESS && env.TRONGRID_API_KEY) {
    const pendingDeps = await prisma.depositTransaction.findMany({
      where: { status: 'PENDING', screeningStatus: 'PASSED', userId: { not: null } },
      take: 10,
    });
    for (const dep of pendingDeps) {
      try {
        const check = await verifyTronTrc20TransactionOnChain({
          txHash: dep.txHash,
          expectedToAddress: dep.toAddress,
          expectedTokenContract: dep.tokenContract,
        });
        if (!check.verified) continue;
        if (check.confirmations >= dep.requiredConfirmations && dep.userId) {
          await prisma.$transaction(async (tx) => {
            const locked = await tx.depositTransaction.findUnique({ where: { id: dep.id } });
            if (!locked || locked.status === 'CONFIRMED' || !locked.userId) return;
            await tx.depositTransaction.update({
              where: { id: dep.id },
              data: { confirmations: check.confirmations, status: 'CONFIRMED' },
            });
            await postBalancedJournal(tx, {
              operationKey: `deposit-confirm:${dep.chain}:${dep.txHash}:${dep.eventIndex}`,
              depositId: dep.id,
              kind: 'DEPOSIT_CONFIRMED',
              description: `Confirmed TRC-20 deposit (${dep.txHash.slice(0, 12)}...)`,
              createdByActor: 'TRONGRID_POLLER',
              allowExistingOperation: true,
              postings: [
                { ownerKey: userAccountKey(locked.userId, 'PENDING_DEPOSIT'), signedUnits: -locked.units },
                { ownerKey: userAccountKey(locked.userId, 'AVAILABLE'), signedUnits: locked.units },
                { ownerKey: systemAccountKey('CUSTODY_SETTLED'), signedUnits: -locked.units },
                { ownerKey: systemAccountKey('CUSTODY_PENDING'), signedUnits: locked.units },
              ],
            });
            await createNotification(tx, {
              userId: locked.userId,
              title: 'USDT deposit credited',
              body: `${(Number(locked.units) / 1_000_000).toFixed(2)} USDT confirmed on TRON and added to your wallet.`,
              deepLink: '/wallet',
              category: 'WALLET',
            });
          });
        } else if (check.confirmations !== dep.confirmations) {
          await prisma.depositTransaction.update({
            where: { id: dep.id },
            data: { confirmations: check.confirmations },
          });
        }
      } catch (err) {
        logger.warn({ err, depId: dep.id }, 'Pending TRON deposit confirmation check failed');
      }
    }
  }

  // Auto-settle or refund BROADCAST withdrawals once TRON solidity receipt finalizes
  if (env.CUSTODY_PROVIDER === 'tronweb' && env.TRONGRID_API_KEY) {
    const broadcastWds = await prisma.withdrawalRequest.findMany({
      where: { status: 'BROADCAST', txHash: { not: null } },
      take: 10,
    });
    for (const wd of broadcastWds) {
      if (!wd.txHash || wd.txHash.startsWith('PENDING-')) continue;
      try {
        const rcpt = await getTronTxReceiptStatus(wd.txHash);
        if (!rcpt.mined) continue;

        if (rcpt.succeeded) {
          await prisma.$transaction(async (tx) => {
            const fresh = await tx.withdrawalRequest.findUnique({ where: { id: wd.id } });
            if (!fresh || fresh.status !== 'BROADCAST') return;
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
              description: `On-chain confirmed withdrawal ${fresh.publicRef}`,
              createdByActor: 'TRONGRID_POLLER',
              allowExistingOperation: true,
              postings,
            });
            await tx.withdrawalRequest.update({ where: { id: fresh.id }, data: { status: 'SETTLED' } });
            await createNotification(tx, {
              userId: fresh.userId,
              title: 'Withdrawal confirmed on TRON',
              body: `${(Number(fresh.netUnits) / 1_000_000).toFixed(2)} USDT sent (${fresh.txHash?.slice(0, 12)}...).`,
              deepLink: '/wallet?tab=withdraw',
              category: 'WALLET',
            });
          });
        } else if (rcpt.failed) {
          await prisma.$transaction(async (tx) => {
            const fresh = await tx.withdrawalRequest.findUnique({ where: { id: wd.id } });
            if (!fresh || fresh.status !== 'BROADCAST') return;
            await postBalancedJournal(tx, {
              operationKey: `withdrawal-fail:${fresh.id}`,
              withdrawalId: fresh.id,
              kind: 'WITHDRAWAL_FAILED_REFUND',
              description: `Refund reverted on-chain withdrawal ${fresh.publicRef} (${rcpt.result})`,
              createdByActor: 'TRONGRID_POLLER',
              allowExistingOperation: true,
              postings: [
                { ownerKey: userAccountKey(fresh.userId, 'RESERVED'), signedUnits: -fresh.requestedUnits },
                { ownerKey: userAccountKey(fresh.userId, 'AVAILABLE'), signedUnits: fresh.requestedUnits },
              ],
            });
            await tx.withdrawalRequest.update({
              where: { id: fresh.id },
              data: { status: 'FAILED', failureReason: `On-chain receipt: ${rcpt.result}` },
            });
          });
        }
      } catch (err) {
        logger.warn({ err, wdId: wd.id }, 'Broadcast TRON withdrawal check failed');
      }
    }
  }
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
        await handleCustodyUnlock(claimed.id, payload, claimed.attempts);
        break;
      case 'CUSTODY_WITHDRAW':
        await handleCustodyWithdraw(claimed.id, payload, claimed.attempts);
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
  if (!order || order.state !== 'LOCK_PENDING') {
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
    await prisma.$transaction(async (tx) => {
      await tx.order.update({ where: { id: order.id }, data: { holdPartnerRef: outcome.partnerRef } });
      await recordOperationStatus(tx, {
        partnerRef: outcome.partnerRef,
        orderId: order.id,
        kind: 'HOLD',
        amountUnits: order.reservedUnits,
        status: 'PENDING',
        lastError: outcome.message,
      });
    });
    await prisma.outboxEvent.update({
      where: { id: outboxId },
      data: { status: 'FAILED', lastError: outcome.message, nextRunAt: new Date(Date.now() + backoffMs), lockedBy: null, lockedAt: null },
    });
    return;
  }

  if (outcome.outcome === 'FAILED') {
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${order.id} FOR UPDATE`;
      const fresh = await tx.order.findUnique({ where: { id: order.id }, include: { bid: true } });
      if (!fresh || fresh.state !== 'LOCK_PENDING') return;
      const snap = (fresh.snapshotJson ?? {}) as Record<string, unknown>;
      const lockedByBid = Boolean(snap.lockedByBid);
      const bidStillLive = ['ACTIVE', 'PAUSED', 'EXHAUSTED'].includes(fresh.bid.status) && fresh.bid.expiresAt > new Date();

      if (!lockedByBid || !bidStillLive) {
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
      }
      await tx.bid.update({
        where: { id: fresh.bidId },
        data: {
          remainingUnits: bidStillLive ? { increment: fresh.quantityUnits } : fresh.bid.remainingUnits,
          reservedUnits: fresh.bid.reservedUnits >= fresh.quantityUnits ? { decrement: fresh.quantityUnits } : 0n,
          lockedPrincipalUnits:
            lockedByBid && !bidStillLive && fresh.bid.lockedPrincipalUnits >= fresh.quantityUnits
              ? { decrement: fresh.quantityUnits }
              : fresh.bid.lockedPrincipalUnits,
          status: fresh.bid.status === 'EXHAUSTED' && fresh.bid.expiresAt > new Date() ? 'ACTIVE' : fresh.bid.status,
          version: { increment: 1 },
        },
      });
      await recordOperationStatus(tx, {
        partnerRef: outcome.partnerRef,
        orderId: fresh.id,
        kind: 'HOLD',
        amountUnits: fresh.reservedUnits,
        status: 'FAILED',
        lastError: outcome.message,
      });
      await tx.order.update({
        where: { id: fresh.id },
        data: {
          state: 'LOCK_FAILED',
          holdPartnerRef: outcome.partnerRef,
          cancelReason: 'Custody partner rejected hold',
          cancelFault: 'SYSTEM',
          version: { increment: 1 },
        },
      });
      await appendOrderEvent(tx, {
        orderId: fresh.id,
        actorRole: 'SYSTEM',
        eventType: 'HOLD_FAILED',
        body: 'Custody partner could not place the hold. Reservation reversed and returned to available balance.',
        mirrorToMessage: true,
      });
    });
    await prisma.outboxEvent.update({
      where: { id: outboxId },
      data: { status: 'COMPLETED', processedAt: new Date(), lockedBy: null, lockedAt: null },
    });
    return;
  }

  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${order.id} FOR UPDATE`;
    const fresh = await tx.order.findUnique({ where: { id: order.id }, include: { bid: true } });
    if (!fresh || fresh.state !== 'LOCK_PENDING') return;
    const windowMin = fresh.bid.paymentWindowMin || 15;
    const confirmedAt = new Date();
    const deadline = new Date(confirmedAt.getTime() + windowMin * 60_000);

    await recordOperationStatus(tx, {
      partnerRef: outcome.partnerRef,
      orderId: fresh.id,
      kind: 'HOLD',
      amountUnits: fresh.reservedUnits,
      status: 'CONFIRMED',
    });
    await tx.order.update({
      where: { id: fresh.id },
      data: {
        state: 'AWAITING_PAYMENT',
        holdPartnerRef: outcome.partnerRef,
        holdConfirmedAt: confirmedAt,
        deadline,
        version: { increment: 1 },
      },
    });
    await appendOrderEvent(tx, {
      orderId: fresh.id,
      actorRole: 'SYSTEM',
      eventType: 'HOLD_CONFIRMED',
      body: `Custody hold ${outcome.partnerRef} confirmed. Buyer may now view verified bank instructions and send exactly ₹${(Number(fresh.expectedPaise) / 100).toFixed(2)} before the deadline. Ignore any different account details sent in chat.`,
      metadata: { partnerRef: outcome.partnerRef, deadline: deadline.toISOString() },
      mirrorToMessage: true,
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
      body: `Order ${fresh.publicOrderId} hold confirmed and awaiting your INR transfer.`,
      deepLink: `/orders/${fresh.id}`,
      category: 'ORDER',
    });
    await createNotification(tx, {
      userId: fresh.sellerId,
      title: 'USDT held in custody',
      body: `Order ${fresh.publicOrderId} hold confirmed; waiting for buyer payment.`,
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
  if (!order || order.state !== 'RELEASE_PENDING') {
    await prisma.outboxEvent.update({
      where: { id: outboxId },
      data: { status: 'COMPLETED', processedAt: new Date(), lockedBy: null },
    });
    return;
  }

  // Enforce single disposition per hold (never dispatch both release and unlock)
  const conflictingUnlock = await prisma.operation.findFirst({
    where: { orderId: order.id, kind: 'UNLOCK', status: { in: ['PENDING', 'CONFIRMED'] } },
  });
  if (conflictingUnlock) {
    await prisma.outboxEvent.update({
      where: { id: outboxId },
      data: { status: 'DEAD_LETTER', lastError: 'Blocked: UNLOCK operation already exists for this order', lockedBy: null, lockedAt: null },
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
    await prisma.$transaction(async (tx) => {
      await recordOperationStatus(tx, {
        partnerRef: outcome.partnerRef,
        orderId: order.id,
        kind: 'RELEASE',
        amountUnits: order.reservedUnits,
        status: 'PENDING',
        lastError: outcome.message,
      });
      await tx.treasuryException.upsert({
        where: { reference: `TIMEOUT-REL-${order.id}` },
        update: { notes: `Partner transfer timeout on attempt ${attempts}` },
        create: {
          kind: 'AMBIGUOUS_TIMEOUT',
          reference: `TIMEOUT-REL-${order.id}`,
          asset: 'USDT',
          amountUnits: order.reservedUnits,
          status: 'OPEN',
          notes: `Release for ${order.publicOrderId} timed out at partner; funds remain held pending lookup.`,
        },
      });
    });
    const backoffMs = Math.min(30_000, 2000 * attempts);
    await prisma.outboxEvent.update({
      where: { id: outboxId },
      data: { status: 'FAILED', lastError: outcome.message, nextRunAt: new Date(Date.now() + backoffMs), lockedBy: null, lockedAt: null },
    });
    return;
  }

  if (outcome.outcome === 'FAILED') {
    // PRD Page 15: On rejection keep the hold and enter DISPUTED
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${order.id} FOR UPDATE`;
      await recordOperationStatus(tx, {
        partnerRef: outcome.partnerRef,
        orderId: order.id,
        kind: 'RELEASE',
        amountUnits: order.reservedUnits,
        status: 'FAILED',
        lastError: outcome.message,
      });
      await tx.order.update({
        where: { id: order.id },
        data: { state: 'DISPUTED', frozenByDispute: true, version: { increment: 1 } },
      });
      await tx.disputeCase.create({
        data: {
          caseRef: generateOpaqueRef('CASE', 5),
          orderId: order.id,
          openedById: order.sellerId,
          reason: 'OTHER',
          narrative: `Custody partner rejected release instruction (${outcome.message}). Funds remain held for review.`,
          priority: 1,
          riskScore: 85,
          amountPaise: order.expectedPaise,
          responseDeadline: new Date(Date.now() + 15 * 60_000),
          nextUpdateAt: new Date(Date.now() + 4 * 60 * 60_000),
        },
      });
      await tx.treasuryException.upsert({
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
      await appendOrderEvent(tx, {
        orderId: order.id,
        actorRole: 'SYSTEM',
        eventType: 'RELEASE_REJECTED_DISPUTED',
        body: 'Custody partner rejected the release. Your USDT remains on hold and a review case has been opened.',
        mirrorToMessage: true,
      });
    });
    await prisma.outboxEvent.update({
      where: { id: outboxId },
      data: { status: 'COMPLETED', processedAt: new Date(), lastError: outcome.message, lockedBy: null, lockedAt: null },
    });
    return;
  }

  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${order.id} FOR UPDATE`;
    const fresh = await tx.order.findUnique({ where: { id: order.id }, include: { bid: true } });
    if (!fresh || fresh.state === 'COMPLETED') return;

    const snap = (fresh.snapshotJson ?? {}) as Record<string, unknown>;
    const lockedByBid = Boolean(snap.lockedByBid);
    // For locked SELL bids, seller paid 0.50% fee on bid creation and buyer pays 0.50% fee deducted on release.
    // Sum: -reservedUnits + (quantityUnits - feeUnits) + feeUnits === 0 (since reservedUnits === quantityUnits).
    // For legacy orders (not lockedByBid), reservedUnits === quantityUnits + sellerFeeUnits.
    const buyerCreditUnits = lockedByBid
      ? fresh.quantityUnits - fresh.feeUnits
      : fresh.quantityUnits;

    const postings: Array<{ ownerKey: string; signedUnits: bigint }> = [
      { ownerKey: userAccountKey(fresh.sellerId, 'RESERVED'), signedUnits: -fresh.reservedUnits },
      { ownerKey: userAccountKey(fresh.buyerId, 'AVAILABLE'), signedUnits: buyerCreditUnits },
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

    await recordOperationStatus(tx, {
      partnerRef: outcome.partnerRef,
      orderId: fresh.id,
      kind: 'RELEASE',
      amountUnits: fresh.reservedUnits,
      status: 'CONFIRMED',
    });

    await tx.bid.update({
      where: { id: fresh.bidId },
      data: {
        reservedUnits: fresh.bid.reservedUnits >= fresh.quantityUnits ? { decrement: fresh.quantityUnits } : 0n,
        consumedUnits: { increment: fresh.quantityUnits },
        lockedPrincipalUnits:
          lockedByBid && fresh.bid.lockedPrincipalUnits >= fresh.quantityUnits
            ? { decrement: fresh.quantityUnits }
            : fresh.bid.lockedPrincipalUnits,
      },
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
    await appendOrderEvent(tx, {
      orderId: fresh.id,
      actorRole: 'SYSTEM',
      eventType: 'ORDER_COMPLETED',
      body: `Completed. Custody confirmed release (${outcome.partnerRef}). Receipts are now ready for both parties.`,
      metadata: { releasePartnerRef: outcome.partnerRef },
      mirrorToMessage: true,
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

async function handleCustodyUnlock(outboxId: string, payload: Record<string, unknown>, attempts: number) {
  const orderId = String(payload.orderId);
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order || order.state === 'COMPLETED' || order.state === 'CANCELLED') {
    await prisma.outboxEvent.update({ where: { id: outboxId }, data: { status: 'COMPLETED', processedAt: new Date(), lockedBy: null } });
    return;
  }

  // Enforce single disposition per hold (never dispatch both release and unlock)
  const conflictingRelease = await prisma.operation.findFirst({
    where: { orderId: order.id, kind: 'RELEASE', status: { in: ['PENDING', 'CONFIRMED'] } },
  });
  if (conflictingRelease) {
    await prisma.outboxEvent.update({
      where: { id: outboxId },
      data: { status: 'DEAD_LETTER', lastError: 'Blocked: RELEASE operation already exists for this order', lockedBy: null, lockedAt: null },
    });
    return;
  }

  const unlock = await custodyPartner.unlockHold({
    orderId: order.id,
    holdPartnerRef: order.holdPartnerRef,
    amountUnits: order.reservedUnits,
  });

  if (unlock.outcome !== 'CONFIRMED') {
    await prisma.$transaction(async (tx) => {
      await recordOperationStatus(tx, {
        partnerRef: unlock.partnerRef,
        orderId: order.id,
        kind: 'UNLOCK',
        amountUnits: order.reservedUnits,
        status: 'FAILED',
        lastError: unlock.message,
      });
      await tx.order.update({
        where: { id: order.id },
        data: { state: 'DISPUTED', frozenByDispute: true, version: { increment: 1 } },
      });
      await tx.treasuryException.upsert({
        where: { reference: `FAIL-UNL-${order.id}` },
        update: { notes: `Unlock attempt ${attempts} failed: ${unlock.message}` },
        create: {
          kind: 'CUSTODY_MISMATCH',
          reference: `FAIL-UNL-${order.id}`,
          asset: 'USDT',
          amountUnits: order.reservedUnits,
          status: 'OPEN',
          notes: unlock.message,
        },
      });
    });
    await prisma.outboxEvent.update({
      where: { id: outboxId },
      data: { status: 'COMPLETED', processedAt: new Date(), lastError: unlock.message, lockedBy: null, lockedAt: null },
    });
    return;
  }

  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${order.id} FOR UPDATE`;
    const fresh = await tx.order.findUnique({ where: { id: order.id }, include: { bid: true } });
    if (!fresh || fresh.state === 'COMPLETED' || fresh.state === 'CANCELLED') return;

    const snap = (fresh.snapshotJson ?? {}) as Record<string, unknown>;
    const lockedByBid = Boolean(snap.lockedByBid);
    const bidStillLive = ['ACTIVE', 'PAUSED', 'EXHAUSTED'].includes(fresh.bid.status) && fresh.bid.expiresAt > new Date();

    // If the order came from a locked SELL bid that is STILL live, keep principal locked in RESERVED backing the bid.
    // Only unlock back to seller's AVAILABLE if the bid was already removed/expired (or wasn't locked-by-bid).
    if (!lockedByBid || !bidStillLive) {
      await postBalancedJournal(tx, {
        operationKey: `order-unlock:${fresh.id}`,
        orderId: fresh.id,
        kind: 'ORDER_UNLOCK_REFUND',
        description: `Unlock reserved USDT for ${fresh.publicOrderId} (CANCELLED)`,
        createdByActor: String(payload.actorId ?? 'SYSTEM'),
        allowExistingOperation: true,
        postings: [
          { ownerKey: userAccountKey(fresh.sellerId, 'RESERVED'), signedUnits: -fresh.reservedUnits },
          { ownerKey: userAccountKey(fresh.sellerId, 'AVAILABLE'), signedUnits: fresh.reservedUnits },
        ],
      });
    }
    await recordOperationStatus(tx, {
      partnerRef: unlock.partnerRef,
      orderId: fresh.id,
      kind: 'UNLOCK',
      amountUnits: fresh.reservedUnits,
      status: 'CONFIRMED',
    });
    await tx.bid.update({
      where: { id: fresh.bidId },
      data: {
        remainingUnits: bidStillLive ? { increment: fresh.quantityUnits } : fresh.bid.remainingUnits,
        reservedUnits: fresh.bid.reservedUnits >= fresh.quantityUnits ? { decrement: fresh.quantityUnits } : 0n,
        lockedPrincipalUnits:
          lockedByBid && !bidStillLive && fresh.bid.lockedPrincipalUnits >= fresh.quantityUnits
            ? { decrement: fresh.quantityUnits }
            : fresh.bid.lockedPrincipalUnits,
        status: fresh.bid.status === 'EXHAUSTED' && fresh.bid.expiresAt > new Date() ? 'ACTIVE' : fresh.bid.status,
        version: { increment: 1 },
      },
    });
    await tx.order.update({
      where: { id: fresh.id },
      data: {
        state: 'CANCELLED',
        cancelledAt: fresh.cancelledAt ?? new Date(),
        frozenByDispute: false,
        version: { increment: 1 },
      },
    });
    await appendOrderEvent(tx, {
      orderId: fresh.id,
      actorRole: 'SYSTEM',
      eventType: 'ORDER_CANCELLED_UNLOCKED',
      body: `Custody confirmed unlock (${unlock.partnerRef}). Full hold returned to seller with no trading fee.`,
      mirrorToMessage: true,
    });
  });

  await prisma.outboxEvent.update({
    where: { id: outboxId },
    data: { status: 'COMPLETED', processedAt: new Date(), lockedBy: null, lockedAt: null },
  });
}

async function handleCustodyWithdraw(outboxId: string, payload: Record<string, unknown>, attempts: number) {
  const withdrawalId = String(payload.withdrawalId);
  const wd = await prisma.withdrawalRequest.findUnique({ where: { id: withdrawalId } });
  if (!wd || wd.status === 'SETTLED' || wd.status === 'CANCELLED') {
    await prisma.outboxEvent.update({ where: { id: outboxId }, data: { status: 'COMPLETED', processedAt: new Date(), lockedBy: null } });
    return;
  }

  // PRD Page 16: On retry/timeout, look up the existing operation before re-dispatching
  if (attempts > 1 && wd.partnerRef) {
    const existing = await custodyPartner.lookupStatus(wd.partnerRef);
    if (existing.found && existing.status === 'RELEASED') {
      await prisma.outboxEvent.update({ where: { id: outboxId }, data: { status: 'COMPLETED', processedAt: new Date(), lockedBy: null, lockedAt: null } });
      return;
    }
  }

  let dispatch;
  try {
    dispatch = await custodyPartner.dispatchWithdrawal({
      withdrawalId: wd.id,
      toAddress: wd.toAddress,
      netUnits: wd.netUnits,
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'PermanentWithdrawError') {
      await prisma.$transaction(async (tx) => {
        const fresh = await tx.withdrawalRequest.findUnique({ where: { id: wd.id } });
        if (!fresh || fresh.status === 'SETTLED' || fresh.status === 'FAILED' || fresh.status === 'CANCELLED') return;
        await postBalancedJournal(tx, {
          operationKey: `withdrawal-fail:${fresh.id}`,
          withdrawalId: fresh.id,
          kind: 'WITHDRAWAL_FAILED_REFUND',
          description: `Refund failed withdrawal ${fresh.publicRef}`,
          createdByActor: 'SYSTEM',
          allowExistingOperation: true,
          postings: [
            { ownerKey: userAccountKey(fresh.userId, 'RESERVED'), signedUnits: -fresh.requestedUnits },
            { ownerKey: userAccountKey(fresh.userId, 'AVAILABLE'), signedUnits: fresh.requestedUnits },
          ],
        });
        await tx.withdrawalRequest.update({
          where: { id: fresh.id },
          data: { status: 'FAILED', failureReason: err.message },
        });
      });
      await prisma.outboxEvent.update({
        where: { id: outboxId },
        data: { status: 'COMPLETED', processedAt: new Date(), lastError: err.message, lockedBy: null, lockedAt: null },
      });
      return;
    }
    throw err;
  }

  await prisma.$transaction(async (tx) => {
    const fresh = await tx.withdrawalRequest.findUnique({ where: { id: wd.id } });
    if (!fresh || fresh.status === 'SETTLED' || fresh.status === 'FAILED') return;

    // Only finalize WITHDRAWAL_SETTLEMENT immediately in sandbox ('SETTLED').
    // For live 'BROADCAST' payouts, keep funds in RESERVED until webhook / TronGrid confirms on-chain SUCCESS!
    if (dispatch.status === 'SETTLED') {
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
        description: `Settled withdrawal ${fresh.publicRef}`,
        createdByActor: 'SYSTEM',
        allowExistingOperation: true,
        postings,
      });
    }
    await recordOperationStatus(tx, {
      partnerRef: dispatch.partnerRef,
      withdrawalId: fresh.id,
      kind: 'WITHDRAW',
      amountUnits: fresh.requestedUnits,
      status: dispatch.status === 'SETTLED' ? 'CONFIRMED' : 'PENDING',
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
      deepLink: '/wallet?tab=withdraw',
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
      await tx.order.update({
        where: { id: order.id },
        data: { state: 'DISPUTED', frozenByDispute: true, version: { increment: 1 } },
      });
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
          responseDeadline: new Date(Date.now() + 15 * 60_000),
          nextUpdateAt: new Date(Date.now() + 4 * 60 * 60_000),
        },
      });
      return;
    }

    if (order.deadline && order.deadline > new Date()) return;

    // PRD Page 8 & Page 15: NO timer-only unlock! Transition to PAYMENT_REVIEW, hide instructions, keep funds held.
    await tx.order.update({
      where: { id: order.id },
      data: {
        state: 'PAYMENT_REVIEW',
        cancelFault: 'BUYER',
        paymentReviewReason: 'PAYMENT_WINDOW_EXPIRED',
        version: { increment: 1 },
      },
    });
    await appendOrderEvent(tx, {
      orderId: order.id,
      actorRole: 'SYSTEM',
      eventType: 'PAYMENT_WINDOW_EXPIRED_REVIEW',
      body: 'Payment deadline ended. Payment instructions are hidden and USDT stays on hold. No automatic unlock occurs—tell us if a transfer was initiated, or wait for staff no-payment checks.',
      mirrorToMessage: true,
    });
    await createNotification(tx, {
      userId: order.buyerId,
      title: `Payment timer ended on ${order.publicOrderId}`,
      body: 'Instructions hidden. If you sent INR, submit your reference immediately.',
      deepLink: `/orders/${order.id}`,
      category: 'ORDER',
    });
    await createNotification(tx, {
      userId: order.sellerId,
      title: `Payment review started on ${order.publicOrderId}`,
      body: 'Timer ended with no claim. USDT remains held pending documented no-payment checks.',
      deepLink: `/orders/${order.id}`,
      category: 'ORDER',
    });
    await recordAuditLog(tx, {
      requestId: `sys_exp_${order.id}`,
      actorRole: 'SYSTEM',
      actorId: 'SYSTEM_EXPIRY',
      action: 'ORDER_ENTERED_PAYMENT_REVIEW',
      targetType: 'Order',
      targetId: order.id,
    });
  });

  await prisma.outboxEvent.update({
    where: { id: outboxId },
    data: { status: 'COMPLETED', processedAt: new Date(), lockedBy: null, lockedAt: null },
  });
}
