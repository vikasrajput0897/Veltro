import { Prisma } from '@prisma/client';
import QRCode from 'qrcode';
import { prisma } from '../db/prisma.js';
import { ApiError } from '../http/errors.js';
import { getActivePlatformConfig } from './config.js';
import { custodyPartner, isValidTronAddress } from './custody.js';
import { screenTronAddress } from './kyt.js';
import { inspectTronAddressOnChain, verifyTronTrc20TransactionOnChain } from './tron.js';
import { getUserUsdtBalances, postBalancedJournal, systemAccountKey, userAccountKey } from '../domain/ledger.js';
import { formatUsdt, parseUsdtToUnits } from '../domain/money.js';
import { consumeVerifiedChallenge } from '../auth/session.js';
import { createNotification, recordAuditLog } from './audit.js';
import { processOutboxEventById } from './outbox.js';
import { generateOpaqueRef } from '../security/crypto.js';
import { env } from '../config/env.js';

export async function getOrInitDepositDetails(userId: string, acknowledgeNetwork = false) {
  const cfg = await getActivePlatformConfig();
  let depAddr = await prisma.depositAddress.findUnique({
    where: { userId_network: { userId, network: cfg.enabledNetwork } },
  });
  if (!depAddr) {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { publicRef: true } });
    const allocated = await custodyPartner.allocateDepositAddress({
      userId,
      publicRef: user.publicRef,
      network: cfg.enabledNetwork,
      tokenContract: cfg.tokenContract,
    });
    depAddr = await prisma.depositAddress.create({
      data: {
        userId,
        network: cfg.enabledNetwork,
        tokenContract: cfg.tokenContract,
        address: allocated.address,
        acknowledgedAt: acknowledgeNetwork ? new Date() : null,
      },
    });
  } else if (acknowledgeNetwork && !depAddr.acknowledgedAt) {
    depAddr = await prisma.depositAddress.update({
      where: { id: depAddr.id },
      data: { acknowledgedAt: new Date() },
    });
  }

  const acknowledged = Boolean(depAddr.acknowledgedAt);
  const qrDataUrl = acknowledged ? await QRCode.toDataURL(depAddr.address, { margin: 1, width: 220 }) : null;

  return {
    network: depAddr.network,
    asset: 'USDT',
    token_contract: depAddr.tokenContract,
    minimum_deposit: formatUsdt(cfg.minDepositUnits, 2),
    required_confirmations: cfg.requiredConfirmations,
    network_acknowledged: acknowledged,
    address: acknowledged ? depAddr.address : null,
    qr_data_url: qrDataUrl,
  };
}

export async function ingestCustodyDepositEvent(params: {
  provider: string;
  eventId: string;
  chain: string;
  txHash: string;
  eventIndex: number;
  tokenContract: string;
  toAddress: string;
  amountUsdt: string;
  confirmations: number;
  isReorg?: boolean;
  screeningStatus?: 'PENDING' | 'PASSED' | 'FLAGGED';
  rawPayload: Record<string, unknown>;
  requestId: string;
}) {
  const cfg = await getActivePlatformConfig();
  let confirmations = params.confirmations;
  let units = parseUsdtToUnits(params.amountUsdt);
  let screeningStatus = params.screeningStatus;

  if (env.CUSTODY_PROVIDER !== 'sandbox' && env.TRONGRID_API_KEY && params.chain === cfg.enabledNetwork) {
    const chainCheck = await verifyTronTrc20TransactionOnChain({
      txHash: params.txHash,
      expectedToAddress: params.toAddress,
      expectedTokenContract: params.tokenContract,
    });
    if (chainCheck.verified) {
      confirmations = chainCheck.confirmations;
      if (chainCheck.amountUnits > 0n) units = chainCheck.amountUnits;
    }
  }

  if (!screeningStatus) {
    const kyt = await screenTronAddress({
      address: params.toAddress,
      direction: 'DEPOSIT',
      userId: 'custody-deposit',
      amountUsdt: params.amountUsdt,
      txHash: params.txHash,
    });
    screeningStatus = kyt.passed ? 'PASSED' : 'FLAGGED';
  }

  return prisma.$transaction(async (tx) => {
    const existingEvent = await tx.partnerEvent.findUnique({
      where: { provider_eventId: { provider: params.provider, eventId: params.eventId } },
    });
    if (existingEvent) {
      return { deduplicated: true, status: existingEvent.status, depositId: null };
    }

    await tx.partnerEvent.create({
      data: {
        provider: params.provider,
        eventId: params.eventId,
        eventType: 'DEPOSIT_NOTIFICATION',
        payload: params.rawPayload as Prisma.InputJsonValue,
        status: 'PROCESSED',
      },
    });

    const existingTransfer = await tx.depositTransaction.findUnique({
      where: { chain_txHash_eventIndex: { chain: params.chain, txHash: params.txHash, eventIndex: params.eventIndex } },
    });
    if (existingTransfer?.status === 'CONFIRMED') {
      return { deduplicated: true, status: 'ALREADY_CONFIRMED', depositId: existingTransfer.id };
    }

    const depAddr = await tx.depositAddress.findUnique({ where: { address: params.toAddress } });

    if (params.isReorg) {
      const ref = generateOpaqueRef('EX-REORG', 5);
      const dep = await tx.depositTransaction.upsert({
        where: { chain_txHash_eventIndex: { chain: params.chain, txHash: params.txHash, eventIndex: params.eventIndex } },
        update: { status: 'EXCEPTION_REORG', exceptionRef: ref, confirmations: params.confirmations },
        create: {
          userId: depAddr?.userId ?? null,
          chain: params.chain,
          txHash: params.txHash,
          eventIndex: params.eventIndex,
          tokenContract: params.tokenContract,
          toAddress: params.toAddress,
          units,
          confirmations: params.confirmations,
          requiredConfirmations: cfg.requiredConfirmations,
          screeningStatus: 'FLAGGED',
          status: 'EXCEPTION_REORG',
          exceptionRef: ref,
        },
      });
      await tx.treasuryException.upsert({
        where: { reference: ref },
        update: {},
        create: { kind: 'CHAIN_REORG', reference: ref, asset: 'USDT', amountUnits: units, status: 'OPEN', notes: `Reorg on ${params.txHash}` },
      });
      return { deduplicated: false, status: 'EXCEPTION_REORG', supportRef: ref, depositId: dep.id };
    }

    if (params.chain !== cfg.enabledNetwork || params.tokenContract !== cfg.tokenContract) {
      const ref = generateOpaqueRef('EX-ASSET', 5);
      const dep = await tx.depositTransaction.upsert({
        where: { chain_txHash_eventIndex: { chain: params.chain, txHash: params.txHash, eventIndex: params.eventIndex } },
        update: { status: 'EXCEPTION_WRONG_ASSET', exceptionRef: ref },
        create: {
          userId: depAddr?.userId ?? null,
          chain: params.chain,
          txHash: params.txHash,
          eventIndex: params.eventIndex,
          tokenContract: params.tokenContract,
          toAddress: params.toAddress,
          units,
          confirmations: params.confirmations,
          requiredConfirmations: cfg.requiredConfirmations,
          screeningStatus: 'FLAGGED',
          status: 'EXCEPTION_WRONG_ASSET',
          exceptionRef: ref,
        },
      });
      await tx.treasuryException.upsert({
        where: { reference: ref },
        update: {},
        create: { kind: 'WRONG_ASSET', reference: ref, asset: 'USDT', amountUnits: units, status: 'OPEN', notes: `Wrong asset ${params.chain}/${params.tokenContract}` },
      });
      return { deduplicated: false, status: 'EXCEPTION_WRONG_ASSET', supportRef: ref, depositId: dep.id };
    }

    if (!depAddr) {
      const ref = generateOpaqueRef('EX-UNMATCH', 5);
      const dep = await tx.depositTransaction.upsert({
        where: { chain_txHash_eventIndex: { chain: params.chain, txHash: params.txHash, eventIndex: params.eventIndex } },
        update: { status: 'EXCEPTION_UNMATCHED', exceptionRef: ref },
        create: {
          userId: null,
          chain: params.chain,
          txHash: params.txHash,
          eventIndex: params.eventIndex,
          tokenContract: params.tokenContract,
          toAddress: params.toAddress,
          units,
          confirmations: params.confirmations,
          requiredConfirmations: cfg.requiredConfirmations,
          screeningStatus: 'PENDING',
          status: 'EXCEPTION_UNMATCHED',
          exceptionRef: ref,
        },
      });
      await tx.treasuryException.upsert({
        where: { reference: ref },
        update: {},
        create: { kind: 'UNMATCHED_ADDRESS', reference: ref, asset: 'USDT', amountUnits: units, status: 'OPEN', notes: `Unmatched address ${params.toAddress}` },
      });
      return { deduplicated: false, status: 'EXCEPTION_UNMATCHED', supportRef: ref, depositId: dep.id };
    }

    const screening = screeningStatus ?? 'PASSED';
    const finalized =
      confirmations >= cfg.requiredConfirmations &&
      screening === 'PASSED' &&
      units >= cfg.minDepositUnits;

    const dep = await tx.depositTransaction.upsert({
      where: { chain_txHash_eventIndex: { chain: params.chain, txHash: params.txHash, eventIndex: params.eventIndex } },
      update: { confirmations, screeningStatus: screening, status: finalized ? 'CONFIRMED' : 'PENDING' },
      create: {
        userId: depAddr.userId,
        chain: params.chain,
        txHash: params.txHash,
        eventIndex: params.eventIndex,
        tokenContract: params.tokenContract,
        toAddress: params.toAddress,
        units,
        confirmations,
        requiredConfirmations: cfg.requiredConfirmations,
        screeningStatus: screening,
        status: finalized ? 'CONFIRMED' : 'PENDING',
      },
    });

    await postBalancedJournal(tx, {
      operationKey: `deposit-pending:${params.chain}:${params.txHash}:${params.eventIndex}`,
      depositId: dep.id,
      kind: 'DEPOSIT_DETECTED',
      description: `Pending TRC-20 deposit (${params.txHash.slice(0, 12)}...)`,
      createdByActor: 'CUSTODY_WEBHOOK',
      allowExistingOperation: true,
      postings: [
        { ownerKey: systemAccountKey('CUSTODY_PENDING'), signedUnits: -units },
        { ownerKey: userAccountKey(depAddr.userId, 'PENDING_DEPOSIT'), signedUnits: units },
      ],
    });

    if (finalized) {
      await postBalancedJournal(tx, {
        operationKey: `deposit-confirm:${params.chain}:${params.txHash}:${params.eventIndex}`,
        depositId: dep.id,
        kind: 'DEPOSIT_CONFIRMED',
        description: `Confirmed TRC-20 deposit (${params.txHash.slice(0, 12)}...)`,
        createdByActor: 'CUSTODY_WEBHOOK',
        allowExistingOperation: true,
        postings: [
          { ownerKey: userAccountKey(depAddr.userId, 'PENDING_DEPOSIT'), signedUnits: -units },
          { ownerKey: userAccountKey(depAddr.userId, 'AVAILABLE'), signedUnits: units },
          { ownerKey: systemAccountKey('CUSTODY_SETTLED'), signedUnits: -units },
          { ownerKey: systemAccountKey('CUSTODY_PENDING'), signedUnits: units },
        ],
      });
      await createNotification(tx, {
        userId: depAddr.userId,
        title: 'USDT deposit credited',
        body: `${formatUsdt(units, 2)} USDT confirmed and added to available balance.`,
        deepLink: '/wallet',
        category: 'WALLET',
      });
    }

    await recordAuditLog(tx, {
      requestId: params.requestId,
      actorRole: 'WEBHOOK',
      actorId: params.provider,
      action: finalized ? 'DEPOSIT_CONFIRMED' : 'DEPOSIT_PENDING',
      targetType: 'DepositTransaction',
      targetId: dep.id,
      metadata: { txHash: params.txHash, eventIndex: params.eventIndex, confirmations },
    });

    return { deduplicated: false, status: finalized ? 'CONFIRMED' : 'PENDING', depositId: dep.id };
  });
}

export async function applyCustodyWithdrawalStatusEvent(params: {
  provider: string;
  eventId: string;
  partnerRefOrWithdrawalId: string;
  status: 'BROADCAST' | 'SETTLED' | 'FAILED';
  txHash?: string;
  failureReason?: string;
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
        eventType: 'WITHDRAWAL_STATUS',
        payload: params.rawPayload as Prisma.InputJsonValue,
        status: 'PROCESSED',
      },
    });

    const wd = await tx.withdrawalRequest.findFirst({
      where: {
        OR: [{ partnerRef: params.partnerRefOrWithdrawalId }, { id: params.partnerRefOrWithdrawalId }],
      },
    });
    if (!wd) return { deduplicated: false, status: 'WITHDRAWAL_NOT_FOUND' };
    if (wd.status === 'SETTLED' || wd.status === 'FAILED' || wd.status === 'CANCELLED') {
      return { deduplicated: false, status: wd.status };
    }

    if (params.status === 'BROADCAST' && params.txHash) {
      await tx.withdrawalRequest.update({
        where: { id: wd.id },
        data: { status: 'BROADCAST', txHash: params.txHash },
      });
      return { deduplicated: false, status: 'BROADCAST' };
    }

    if (params.status === 'SETTLED') {
      const settlePostings: Array<{ ownerKey: string; signedUnits: bigint }> = [
        { ownerKey: userAccountKey(wd.userId, 'RESERVED'), signedUnits: -wd.requestedUnits },
        { ownerKey: systemAccountKey('WITHDRAWAL_OUTBOUND'), signedUnits: wd.netUnits },
      ];
      if (wd.feeUnits > 0n) {
        settlePostings.push({ ownerKey: systemAccountKey('PLATFORM_FEE'), signedUnits: wd.feeUnits });
      }
      await postBalancedJournal(tx, {
        operationKey: `withdrawal-settle:${wd.id}`,
        withdrawalId: wd.id,
        kind: 'WITHDRAWAL_SETTLEMENT',
        description: `Confirmed on-chain withdrawal ${wd.publicRef}`,
        createdByActor: params.provider,
        allowExistingOperation: true,
        postings: settlePostings,
      });
      await tx.withdrawalRequest.update({
        where: { id: wd.id },
        data: { status: 'SETTLED', txHash: params.txHash ?? wd.txHash },
      });
      return { deduplicated: false, status: 'SETTLED' };
    }

    // FAILED -> compensate reserved funds back to AVAILABLE
    await postBalancedJournal(tx, {
      operationKey: `withdrawal-fail:${wd.id}`,
      withdrawalId: wd.id,
      kind: 'WITHDRAWAL_FAILED_REFUND',
      description: `Refund failed withdrawal ${wd.publicRef}`,
      createdByActor: params.provider,
      allowExistingOperation: true,
      postings: [
        { ownerKey: userAccountKey(wd.userId, 'RESERVED'), signedUnits: -wd.requestedUnits },
        { ownerKey: userAccountKey(wd.userId, 'AVAILABLE'), signedUnits: wd.requestedUnits },
      ],
    });
    await tx.withdrawalRequest.update({
      where: { id: wd.id },
      data: { status: 'FAILED', failureReason: params.failureReason ?? 'Rejected by custody partner' },
    });
    await recordAuditLog(tx, {
      requestId: params.requestId,
      actorRole: 'WEBHOOK',
      actorId: params.provider,
      action: 'WITHDRAWAL_FAILED_REFUNDED',
      targetType: 'WithdrawalRequest',
      targetId: wd.id,
    });
    return { deduplicated: false, status: 'FAILED' };
  });
}

export async function createWithdrawalService(params: {
  userId: string;
  network: string;
  toAddress: string;
  unitsStr: string;
  challengeId: string;
  requestId: string;
  skipInlineDispatch?: boolean;
}) {
  const cfg = await getActivePlatformConfig();
  if (cfg.withdrawalsPaused) {
    throw new ApiError(403, 'WITHDRAWALS_PAUSED', 'Withdrawals paused by treasury');
  }
  if (!cfg.sandboxMode && !cfg.liveTradingEnabled) {
    throw new ApiError(403, 'LIVE_TRADING_DISABLED', 'Withdrawals disabled prior to launch sign-off');
  }
  if (params.network !== cfg.enabledNetwork) {
    throw new ApiError(422, 'UNSUPPORTED_NETWORK', `Only ${cfg.enabledNetwork} is supported`);
  }
  const address = params.toAddress.trim();
  if (!isValidTronAddress(address)) {
    throw new ApiError(422, 'INVALID_ADDRESS', 'Enter a valid Base58Check TRON (TRC-20) address starting with T');
  }

  if (env.TRONGRID_API_KEY && !env.SANDBOX_MODE) {
    const chainAccount = await inspectTronAddressOnChain(address);
    if (chainAccount.checked && chainAccount.isContract) {
      throw new ApiError(422, 'INVALID_ADDRESS', 'Cannot withdraw USDT directly to a TRON smart contract address');
    }
  }

  const kyt = await screenTronAddress({
    address,
    direction: 'WITHDRAWAL',
    userId: params.userId,
    amountUsdt: params.unitsStr,
  });
  if (!kyt.passed) {
    throw new ApiError(403, 'DESTINATION_SCREENING_FAILED', kyt.reason);
  }

  const requestedUnits = parseUsdtToUnits(params.unitsStr);
  const feeUnits = cfg.withdrawalFeeUnits;
  if (requestedUnits <= feeUnits) {
    throw new ApiError(422, 'WITHDRAWAL_TOO_SMALL', `Amount must exceed network fee (${formatUsdt(feeUnits, 2)} USDT)`);
  }
  const netUnits = requestedUnits - feeUnits;

  const user = await prisma.user.findUnique({
    where: { id: params.userId },
    include: { riskHolds: { where: { status: 'ACTIVE' } } },
  });
  if (!user) throw new ApiError(401, 'USER_NOT_FOUND', 'User not found');
  if (user.kycStatus !== 'APPROVED') throw new ApiError(403, 'KYC_REQUIRED', 'KYC approval required');
  if (user.withdrawalHoldUntil && user.withdrawalHoldUntil > new Date()) {
    throw new ApiError(403, 'WITHDRAWAL_HOLD_ACTIVE', `Withdrawals held until ${user.withdrawalHoldUntil.toISOString()}`);
  }
  const hold = user.riskHolds.find((h) => h.scope === 'WITHDRAWAL' || h.scope === 'ALL');
  if (hold) {
    throw new ApiError(403, 'RISK_HOLD_ACTIVE', `Withdrawals paused under hold (${hold.reasonCode})`);
  }

  const balances = await getUserUsdtBalances(prisma, params.userId);
  const activeSellAds = await prisma.bid.findMany({
    where: {
      buyerId: params.userId,
      side: 'SELL',
      status: 'ACTIVE',
      expiresAt: { gt: new Date() },
      remainingUnits: { gt: 0n },
    },
    select: { remainingUnits: true },
  });
  let committedSellUnits = 0n;
  for (const ad of activeSellAds) {
    const adFee = (ad.remainingUnits * BigInt(cfg.sellerFeeBps) + 5_000n) / 10_000n;
    committedSellUnits += ad.remainingUnits + adFee;
  }
  const withdrawableUnits =
    balances.availableUnits > committedSellUnits ? balances.availableUnits - committedSellUnits : 0n;
  if (withdrawableUnits < requestedUnits) {
    throw new ApiError(
      422,
      committedSellUnits > 0n ? 'SELL_AD_COMMITMENT' : 'INSUFFICIENT_BALANCE',
      committedSellUnits > 0n
        ? `Only ${formatUsdt(withdrawableUnits, 2)} USDT is free to withdraw (${formatUsdt(committedSellUnits, 2)} USDT is backing your active Sell ads)`
        : `Need ${formatUsdt(requestedUnits, 2)} USDT, have ${formatUsdt(balances.availableUnits, 2)} USDT`
    );
  }

  const txResult = await prisma.$transaction(async (tx) => {
    await consumeVerifiedChallenge(tx, {
      userId: params.userId,
      challengeId: params.challengeId,
      purpose: 'WITHDRAWAL',
    });

    const publicRef = generateOpaqueRef('WDR', 5);
    const wd = await tx.withdrawalRequest.create({
      data: {
        publicRef,
        userId: params.userId,
        network: params.network,
        toAddress: address,
        requestedUnits,
        feeUnits,
        netUnits,
        challengeId: params.challengeId,
        status: 'RESERVED',
      },
    });

    await postBalancedJournal(tx, {
      operationKey: `withdrawal-reserve:${wd.id}`,
      withdrawalId: wd.id,
      kind: 'WITHDRAWAL_RESERVATION',
      description: `Reserve ${formatUsdt(requestedUnits, 2)} USDT for ${publicRef}`,
      createdByActor: params.userId,
      postings: [
        { ownerKey: userAccountKey(params.userId, 'AVAILABLE'), signedUnits: -requestedUnits },
        { ownerKey: userAccountKey(params.userId, 'RESERVED'), signedUnits: requestedUnits },
      ],
    });

    const outbox = await tx.outboxEvent.create({
      data: {
        kind: 'CUSTODY_WITHDRAW',
        payloadRef: wd.id,
        payload: { withdrawalId: wd.id } as Prisma.InputJsonValue,
      },
    });

    await recordAuditLog(tx, {
      requestId: params.requestId,
      actorRole: 'MEMBER',
      actorId: params.userId,
      action: 'WITHDRAWAL_REQUESTED',
      targetType: 'WithdrawalRequest',
      targetId: wd.id,
      metadata: { publicRef, requestedUnits: requestedUnits.toString() },
    });

    return { withdrawal: wd, outboxId: outbox.id };
  });

  if (env.ENABLE_INLINE_OUTBOX_DISPATCH && !params.skipInlineDispatch) {
    await processOutboxEventById(txResult.outboxId, 'inline-withdrawal');
  }

  return (await prisma.withdrawalRequest.findUnique({ where: { id: txResult.withdrawal.id } })) ?? txResult.withdrawal;
}
