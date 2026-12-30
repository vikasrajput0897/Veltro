import { Prisma } from '@prisma/client';
import QRCode from 'qrcode';
import { prisma } from '../db/prisma.js';
import { ApiError } from '../http/errors.js';
import { getActivePlatformConfig } from './config.js';
import { custodyPartner, isValidTronAddress } from './custody.js';
import { screenTronAddress } from './kyt.js';
import { getActiveUsdtContract, inspectTronAddressOnChain, verifyTronTrc20TransactionOnChain } from './tron.js';
import { getUserUsdtBalances, lockLedgerAccountsInOrder, postBalancedJournal, systemAccountKey, userAccountKey } from '../domain/ledger.js';
import { formatUsdt, parseUsdtToUnits } from '../domain/money.js';
import { consumeVerifiedChallenge } from '../auth/session.js';
import { createNotification, recordAuditLog } from './audit.js';
import { processOutboxEventById } from './outbox.js';
import { generateOpaqueRef } from '../security/crypto.js';
import { env } from '../config/env.js';

export async function getOrInitDepositDetails(userId: string, acknowledgeNetwork = false) {
  const cfg = await getActivePlatformConfig();
  const activeContract = getActiveUsdtContract();
  const useSharedTreasury =
    Boolean(env.APP_TREASURY_ADDRESS) &&
    isValidTronAddress(env.APP_TREASURY_ADDRESS) &&
    (env.CUSTODY_PROVIDER === 'sandbox' || env.CUSTODY_PROVIDER === 'tronweb');

  let depAddr = await prisma.depositAddress.findUnique({
    where: { userId_network: { userId, network: cfg.enabledNetwork } },
  });
  if (!depAddr) {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { publicRef: true } });
    const allocated = useSharedTreasury
      ? { address: env.APP_TREASURY_ADDRESS, provider: 'TREASURY_WALLET' }
      : await custodyPartner.allocateDepositAddress({
          userId,
          publicRef: user.publicRef,
          network: cfg.enabledNetwork,
          tokenContract: activeContract,
        });
    depAddr = await prisma.depositAddress.create({
      data: {
        userId,
        network: cfg.enabledNetwork,
        tokenContract: activeContract,
        address: allocated.address,
        acknowledgedAt: acknowledgeNetwork ? new Date() : null,
      },
    }).catch(async (err) => {
      // Shared treasury address may already exist in DepositAddress (unique address column); reuse gracefully
      if (useSharedTreasury && err && typeof err === 'object' && 'code' in err && (err as { code?: string }).code === 'P2002') {
        return {
          id: `treasury:${userId}`,
          userId,
          network: cfg.enabledNetwork,
          tokenContract: activeContract,
          address: env.APP_TREASURY_ADDRESS,
          acknowledgedAt: acknowledgeNetwork ? new Date() : null,
          createdAt: new Date(),
        };
      }
      throw err;
    });
  } else if (acknowledgeNetwork && !depAddr.acknowledgedAt && !depAddr.id.startsWith('treasury:')) {
    depAddr = await prisma.depositAddress.update({
      where: { id: depAddr.id },
      data: { acknowledgedAt: new Date() },
    });
  }

  const displayAddress = useSharedTreasury ? env.APP_TREASURY_ADDRESS : depAddr.address;
  const acknowledged = useSharedTreasury ? true : Boolean(depAddr.acknowledgedAt);
  const qrDataUrl = acknowledged ? await QRCode.toDataURL(displayAddress, { margin: 1, width: 220 }) : null;

  return {
    network: cfg.enabledNetwork,
    tron_network: env.TRON_NETWORK,
    deposit_mode: useSharedTreasury ? 'TREASURY_TX_HASH' : 'CUSTODY_WEBHOOK',
    asset: 'USDT',
    token_contract: activeContract,
    minimum_deposit: formatUsdt(cfg.minDepositUnits, 2),
    required_confirmations: cfg.requiredConfirmations,
    network_acknowledged: acknowledged,
    address: acknowledged ? displayAddress : null,
    qr_data_url: qrDataUrl,
  };
}

export async function verifyAndCreditUserTronDeposit(params: {
  userId: string;
  txHash: string;
  requestId: string;
}) {
  const cleanHash = params.txHash.trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{64}$/.test(cleanHash)) {
    throw new ApiError(422, 'INVALID_TX_HASH', 'Enter a valid 64-character TRON transaction hash');
  }
  const treasuryAddress = env.APP_TREASURY_ADDRESS;
  if (!treasuryAddress || !isValidTronAddress(treasuryAddress)) {
    throw new ApiError(422, 'TREASURY_NOT_CONFIGURED', 'APP_TREASURY_ADDRESS is not configured');
  }

  const cfg = await getActivePlatformConfig();
  const expectedContract = getActiveUsdtContract();

  const existing = await prisma.depositTransaction.findUnique({
    where: { chain_txHash_eventIndex: { chain: cfg.enabledNetwork, txHash: cleanHash, eventIndex: 0 } },
  });
  if (existing && existing.userId && existing.userId !== params.userId) {
    throw new ApiError(409, 'TX_ALREADY_CLAIMED', 'This transaction hash has already been claimed by another account');
  }
  if (existing && existing.status === 'CONFIRMED') {
    return { status: 'CONFIRMED', amount_usdt: formatUsdt(existing.units, 2), confirmations: existing.confirmations, required_confirmations: existing.requiredConfirmations, tx_hash: cleanHash };
  }

  const chainCheck = await verifyTronTrc20TransactionOnChain({
    txHash: cleanHash,
    expectedToAddress: treasuryAddress,
    expectedTokenContract: expectedContract,
  });
  if (!chainCheck.verified || chainCheck.amountUnits <= 0n) {
    throw new ApiError(
      422,
      'DEPOSIT_NOT_FOUND_ON_CHAIN',
      `No confirmed TRC-20 USDT transfer to ${treasuryAddress} found for this tx hash on ${env.TRON_NETWORK}. Wait ~1 minute after sending and retry.`
    );
  }

  const kyt = await screenTronAddress({
    address: chainCheck.fromAddress ?? treasuryAddress,
    direction: 'DEPOSIT',
    userId: params.userId,
    amountUsdt: formatUsdt(chainCheck.amountUnits, 6),
    txHash: cleanHash,
  });
  const screening = kyt.passed ? 'PASSED' : 'FLAGGED';
  const finalized = chainCheck.confirmations >= cfg.requiredConfirmations && screening === 'PASSED';

  return prisma.$transaction(async (tx) => {
    const dep = await tx.depositTransaction.upsert({
      where: { chain_txHash_eventIndex: { chain: cfg.enabledNetwork, txHash: cleanHash, eventIndex: 0 } },
      update: {
        userId: params.userId,
        confirmations: chainCheck.confirmations,
        screeningStatus: screening,
        status: finalized ? 'CONFIRMED' : 'PENDING',
      },
      create: {
        userId: params.userId,
        chain: cfg.enabledNetwork,
        txHash: cleanHash,
        eventIndex: 0,
        tokenContract: expectedContract,
        toAddress: treasuryAddress,
        units: chainCheck.amountUnits,
        confirmations: chainCheck.confirmations,
        requiredConfirmations: cfg.requiredConfirmations,
        screeningStatus: screening,
        status: finalized ? 'CONFIRMED' : 'PENDING',
      },
    });

    await postBalancedJournal(tx, {
      operationKey: `deposit-pending:${cfg.enabledNetwork}:${cleanHash}:0`,
      depositId: dep.id,
      kind: 'DEPOSIT_DETECTED',
      description: `On-chain TRC-20 deposit detected (${cleanHash.slice(0, 12)}...)`,
      createdByActor: 'TRONGRID_VERIFY',
      allowExistingOperation: true,
      postings: [
        { ownerKey: systemAccountKey('CUSTODY_PENDING'), signedUnits: -chainCheck.amountUnits },
        { ownerKey: userAccountKey(params.userId, 'PENDING_DEPOSIT'), signedUnits: chainCheck.amountUnits },
      ],
    });

    if (finalized) {
      await postBalancedJournal(tx, {
        operationKey: `deposit-confirm:${cfg.enabledNetwork}:${cleanHash}:0`,
        depositId: dep.id,
        kind: 'DEPOSIT_CONFIRMED',
        description: `Confirmed TRC-20 deposit (${cleanHash.slice(0, 12)}...)`,
        createdByActor: 'TRONGRID_VERIFY',
        allowExistingOperation: true,
        postings: [
          { ownerKey: userAccountKey(params.userId, 'PENDING_DEPOSIT'), signedUnits: -chainCheck.amountUnits },
          { ownerKey: userAccountKey(params.userId, 'AVAILABLE'), signedUnits: chainCheck.amountUnits },
          { ownerKey: systemAccountKey('CUSTODY_SETTLED'), signedUnits: -chainCheck.amountUnits },
          { ownerKey: systemAccountKey('CUSTODY_PENDING'), signedUnits: chainCheck.amountUnits },
        ],
      });
      await createNotification(tx, {
        userId: params.userId,
        title: 'USDT deposit credited',
        body: `${formatUsdt(chainCheck.amountUnits, 2)} USDT verified on TRON (${env.TRON_NETWORK}) and added to your wallet.`,
        deepLink: '/wallet',
        category: 'WALLET',
      });
    }

    await recordAuditLog(tx, {
      requestId: params.requestId,
      actorRole: 'MEMBER',
      actorId: params.userId,
      action: finalized ? 'DEPOSIT_VERIFIED_CONFIRMED' : 'DEPOSIT_VERIFIED_PENDING',
      targetType: 'DepositTransaction',
      targetId: dep.id,
      metadata: { txHash: cleanHash, confirmations: chainCheck.confirmations, network: env.TRON_NETWORK },
    });

    return {
      status: finalized ? 'CONFIRMED' : 'PENDING',
      amount_usdt: formatUsdt(chainCheck.amountUnits, 2),
      confirmations: chainCheck.confirmations,
      required_confirmations: cfg.requiredConfirmations,
      tx_hash: cleanHash,
      network: env.TRON_NETWORK,
    };
  });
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
  if (env.APP_TREASURY_ADDRESS && address === env.APP_TREASURY_ADDRESS) {
    throw new ApiError(422, 'INVALID_ADDRESS', 'Cannot withdraw to the platform treasury wallet address');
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
  const envFeeUnits = parseUsdtToUnits(env.WITHDRAWAL_FEE_USDT);
  const feeUnits = cfg.withdrawalFeeUnits > envFeeUnits ? cfg.withdrawalFeeUnits : envFeeUnits;
  const minUnits = parseUsdtToUnits(env.MIN_WITHDRAWAL_USDT);
  const maxUnits = parseUsdtToUnits(env.MAX_AUTO_WITHDRAWAL_USDT);
  const dailyLimitUnits = parseUsdtToUnits(env.DAILY_WITHDRAWAL_LIMIT_USDT);

  if (requestedUnits <= feeUnits) {
    throw new ApiError(422, 'WITHDRAWAL_TOO_SMALL', `Amount must exceed the withdrawal fee (${formatUsdt(feeUnits, 2)} USDT)`);
  }
  if (requestedUnits < minUnits) {
    throw new ApiError(422, 'WITHDRAWAL_BELOW_MIN', `Minimum withdrawal is ${formatUsdt(minUnits, 2)} USDT`);
  }
  if (requestedUnits > maxUnits) {
    throw new ApiError(
      422,
      'WITHDRAWAL_ABOVE_MAX',
      `Maximum withdrawal per transaction is ${formatUsdt(maxUnits, 2)} USDT`
    );
  }
  const netUnits = requestedUnits - feeUnits;

  const user = await prisma.user.findUnique({
    where: { id: params.userId },
    include: { riskHolds: { where: { status: 'ACTIVE' } } },
  });
  if (!user) throw new ApiError(401, 'USER_NOT_FOUND', 'User not found');
  if (env.REQUIRE_KYC && user.kycStatus !== 'APPROVED') throw new ApiError(403, 'KYC_REQUIRED', 'KYC approval required');
  if (user.withdrawalHoldUntil && user.withdrawalHoldUntil > new Date()) {
    throw new ApiError(403, 'WITHDRAWAL_HOLD_ACTIVE', `Withdrawals held until ${user.withdrawalHoldUntil.toISOString()}`);
  }
  const hold = user.riskHolds.find((h) => h.scope === 'WITHDRAWAL' || h.scope === 'ALL');
  if (hold) {
    throw new ApiError(403, 'RISK_HOLD_ACTIVE', `Withdrawals paused under hold (${hold.reasonCode})`);
  }

  const txResult = await prisma.$transaction(async (tx) => {
    // Lock user ledger rows in deterministic order to eliminate concurrent double-withdraw / daily-limit races
    const lockedAccts = await lockLedgerAccountsInOrder(tx, [
      userAccountKey(params.userId, 'AVAILABLE'),
      userAccountKey(params.userId, 'RESERVED'),
    ]);
    const availUnits = lockedAccts.get(userAccountKey(params.userId, 'AVAILABLE'))?.balanceUnits ?? 0n;

    const legacySellAds = await tx.bid.findMany({
      where: {
        buyerId: params.userId,
        side: 'SELL',
        status: 'ACTIVE',
        lockedPrincipalUnits: 0n,
        expiresAt: { gt: new Date() },
        remainingUnits: { gt: 0n },
      },
      select: { remainingUnits: true },
    });
    let committedSellUnits = 0n;
    for (const ad of legacySellAds) {
      const adFee = (ad.remainingUnits * BigInt(cfg.sellerFeeBps) + 5_000n) / 10_000n;
      committedSellUnits += ad.remainingUnits + adFee;
    }
    const withdrawableUnits = availUnits > committedSellUnits ? availUnits - committedSellUnits : 0n;
    if (withdrawableUnits < requestedUnits) {
      throw new ApiError(
        422,
        committedSellUnits > 0n ? 'SELL_AD_COMMITMENT' : 'INSUFFICIENT_BALANCE',
        committedSellUnits > 0n
          ? `Only ${formatUsdt(withdrawableUnits, 2)} USDT is free to withdraw (${formatUsdt(committedSellUnits, 2)} USDT is backing your active Sell ads)`
          : `Need ${formatUsdt(requestedUnits, 2)} USDT, have ${formatUsdt(availUnits, 2)} USDT`
      );
    }

    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    const recentHourCount = await tx.withdrawalRequest.count({
      where: { userId: params.userId, createdAt: { gte: oneHourAgo }, status: { notIn: ['FAILED', 'CANCELLED'] } },
    });
    if (recentHourCount >= 5) {
      throw new ApiError(429, 'WITHDRAWAL_RATE_LIMITED', 'Maximum 5 withdrawal requests per hour. Try again shortly.');
    }

    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const dailyRows = await tx.withdrawalRequest.findMany({
      where: { userId: params.userId, createdAt: { gte: oneDayAgo }, status: { notIn: ['FAILED', 'CANCELLED'] } },
      select: { requestedUnits: true },
    });
    const usedTodayUnits = dailyRows.reduce((acc, r) => acc + r.requestedUnits, 0n);
    if (usedTodayUnits + requestedUnits > dailyLimitUnits) {
      const remaining = dailyLimitUnits > usedTodayUnits ? dailyLimitUnits - usedTodayUnits : 0n;
      throw new ApiError(
        422,
        'DAILY_WITHDRAWAL_LIMIT_EXCEEDED',
        `24h withdrawal limit is ${formatUsdt(dailyLimitUnits, 2)} USDT. Remaining today: ${formatUsdt(remaining, 2)} USDT.`
      );
    }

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
      description: `Reserve ${formatUsdt(requestedUnits, 2)} USDT for ${publicRef} (fee ${formatUsdt(feeUnits, 2)} USDT)`,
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
      metadata: { publicRef, requestedUnits: requestedUnits.toString(), feeUnits: feeUnits.toString() },
    });

    return { withdrawal: wd, outboxId: outbox.id };
  });

  if (env.ENABLE_INLINE_OUTBOX_DISPATCH && !params.skipInlineDispatch) {
    await processOutboxEventById(txResult.outboxId, 'inline-withdrawal');
  }

  return (await prisma.withdrawalRequest.findUnique({ where: { id: txResult.withdrawal.id } })) ?? txResult.withdrawal;
}
