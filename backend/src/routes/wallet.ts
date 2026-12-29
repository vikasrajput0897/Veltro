import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../db/prisma.js';
import { ApiError, asyncHandler, reqId } from '../http/errors.js';
import { requireMember, type AuthedRequest } from '../auth/session.js';
import { executeIdempotent, sendIdempotentJson } from '../http/idempotency.js';
import { getUserUsdtBalances, userAccountKey } from '../domain/ledger.js';
import { formatUsdt } from '../domain/money.js';
import { getActivePlatformConfig } from '../modules/config.js';
import { formatUtcAndIst } from '../modules/receipts.js';
import {
  applyCustodyWithdrawalStatusEvent,
  createWithdrawalService,
  getOrInitDepositDetails,
  ingestCustodyDepositEvent,
} from '../modules/wallet.js';
import { verifyIncomingCustodyWebhook } from '../modules/custody.js';
import { env } from '../config/env.js';

export const walletRouter = Router();

walletRouter.get(
  '/wallet',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const bucketParam = String(req.query.bucket ?? 'ALL').toUpperCase();
    const cfg = await getActivePlatformConfig();
    const [balances, accounts, deposits, withdrawals] = await Promise.all([
      getUserUsdtBalances(prisma, actor.userId),
      prisma.ledgerAccount.findMany({
        where: {
          ownerKey: {
            in: [
              userAccountKey(actor.userId, 'AVAILABLE'),
              userAccountKey(actor.userId, 'RESERVED'),
              userAccountKey(actor.userId, 'PENDING_DEPOSIT'),
            ],
          },
        },
        select: { id: true, accountKind: true },
      }),
      prisma.depositTransaction.findMany({
        where: { userId: actor.userId },
        orderBy: { createdAt: 'desc' },
        take: 25,
      }),
      prisma.withdrawalRequest.findMany({
        where: { userId: actor.userId },
        orderBy: { createdAt: 'desc' },
        take: 25,
      }),
    ]);

    const availAcct = accounts.find((a) => a.accountKind === 'AVAILABLE');
    const reservedAcct = accounts.find((a) => a.accountKind === 'RESERVED');
    const pendingAcct = accounts.find((a) => a.accountKind === 'PENDING_DEPOSIT');

    const [availPostings, reservedPostings, pendingPostings] = await Promise.all([
      availAcct
        ? prisma.posting.findMany({
            where: { accountId: availAcct.id },
            include: { journal: { include: { order: { select: { id: true, publicOrderId: true } } } } },
            orderBy: { createdAt: 'desc' },
            take: 50,
          })
        : Promise.resolve([]),
      reservedAcct
        ? prisma.posting.findMany({
            where: { accountId: reservedAcct.id },
            include: { journal: { include: { order: { select: { id: true, publicOrderId: true } } } } },
            orderBy: { createdAt: 'desc' },
            take: 50,
          })
        : Promise.resolve([]),
      pendingAcct
        ? prisma.posting.findMany({
            where: { accountId: pendingAcct.id },
            include: { journal: true },
            orderBy: { createdAt: 'desc' },
            take: 25,
          })
        : Promise.resolve([]),
    ]);

    const depById = new Map(deposits.map((d) => [d.id, d]));
    const wdById = new Map(withdrawals.map((w) => [w.id, w]));

    const mapPosting = (
      p: {
        id: string;
        signedUnits: bigint;
        asset: string;
        createdAt: Date;
        journal: {
          kind: string;
          operationKey: string;
          description: string;
          depositId: string | null;
          withdrawalId: string | null;
          order?: { id: string; publicOrderId: string } | null;
        };
      },
      bucket: 'AVAILABLE' | 'RESERVED' | 'PENDING_DEPOSIT',
      status: string
    ) => {
      const times = formatUtcAndIst(p.createdAt);
      const dep = p.journal.depositId ? depById.get(p.journal.depositId) : undefined;
      const wd = p.journal.withdrawalId ? wdById.get(p.journal.withdrawalId) : undefined;
      return {
        id: p.id,
        type: p.journal.kind,
        bucket,
        signed_amount: `${p.signedUnits >= 0n ? '+' : ''}${formatUsdt(p.signedUnits, 2)}`,
        asset: p.asset,
        status,
        internal_ref: p.journal.operationKey,
        description: p.journal.description,
        order_id: p.journal.order?.id ?? null,
        public_order_id: p.journal.order?.publicOrderId ?? null,
        tx_hash: dep?.txHash ?? wd?.txHash ?? null,
        withdrawal_ref: wd?.publicRef ?? null,
        time: p.createdAt.toISOString(),
        time_utc: times.utc,
        time_ist: times.ist,
      };
    };

    const allStatement = [
      ...availPostings.map((p) => mapPosting(p, 'AVAILABLE', 'POSTED')),
      ...reservedPostings.map((p) => mapPosting(p, 'RESERVED', 'RESERVED_LEDGER')),
      ...pendingPostings.map((p) =>
        mapPosting(p, 'PENDING_DEPOSIT', p.signedUnits >= 0n ? 'PENDING_FINALITY' : 'CONFIRMED_PROMOTED')
      ),
    ]
      .filter((row) => bucketParam === 'ALL' || row.bucket === bucketParam)
      .sort((a, b) => b.time.localeCompare(a.time));

    res.json({
      asset: 'USDT',
      network: cfg.enabledNetwork,
      token_contract: cfg.tokenContract,
      withdrawal_fee: formatUsdt(cfg.withdrawalFeeUnits, 2),
      min_deposit: formatUsdt(cfg.minDepositUnits, 2),
      withdrawal_hold_until: actor.withdrawalHoldUntil?.toISOString() ?? null,
      balances: {
        available: formatUsdt(balances.availableUnits, 2),
        reserved: formatUsdt(balances.reservedUnits, 2),
        pending_deposits: formatUsdt(balances.pendingDepositUnits, 2),
      },
      statement: allStatement,
      deposits: deposits.map((d) => {
        const times = formatUtcAndIst(d.createdAt);
        return {
          id: d.id,
          chain: d.chain,
          tx_hash: d.txHash,
          event_index: d.eventIndex,
          amount: formatUsdt(d.units, 2),
          confirmations: d.confirmations,
          required_confirmations: d.requiredConfirmations,
          status: d.status,
          exception_ref: d.exceptionRef,
          created_at: d.createdAt.toISOString(),
          created_utc: times.utc,
          created_ist: times.ist,
        };
      }),
      withdrawals: withdrawals.map((w) => {
        const times = formatUtcAndIst(w.createdAt);
        return {
          id: w.id,
          public_ref: w.publicRef,
          network: w.network,
          to_address: w.toAddress,
          requested_amount: formatUsdt(w.requestedUnits, 2),
          fee: formatUsdt(w.feeUnits, 2),
          net_received: formatUsdt(w.netUnits, 2),
          status: w.status,
          tx_hash: w.txHash,
          created_at: w.createdAt.toISOString(),
          created_utc: times.utc,
          created_ist: times.ist,
        };
      }),
    });
  })
);

walletRouter.get(
  '/wallet/deposit-address',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    res.json(await getOrInitDepositDetails(actor.userId, false));
  })
);

walletRouter.post(
  '/wallet/deposit-address',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    res.json(await getOrInitDepositDetails(actor.userId, true));
  })
);

walletRouter.post(
  '/wallet/simulate-deposit',
  requireMember,
  asyncHandler(async (req, res) => {
    if (!env.SANDBOX_MODE) throw new ApiError(403, 'SANDBOX_ONLY', 'Sandbox mode only');
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const parsed = z
      .object({
        amount_usdt: z.string().regex(/^\d+(\.\d{1,6})?$/).default('100.00'),
        mode: z.enum(['CONFIRMED', 'PENDING', 'WRONG_ASSET', 'REORG']).default('CONFIRMED'),
        tx_hash: z.string().optional(),
        event_index: z.number().int().min(0).default(0),
        event_id: z.string().optional(),
      })
      .parse(req.body ?? {});

    const idem = await executeIdempotent({
      actorId: actor.userId,
      operation: 'SIMULATE_DEPOSIT',
      idempotencyKey: req.header('idempotency-key'),
      requireKey: false,
      requestBody: parsed,
      handler: async () => {
        const cfg = await getActivePlatformConfig();
        const dep = await getOrInitDepositDetails(actor.userId, true);
        const txHash = parsed.tx_hash?.trim() || crypto.randomBytes(32).toString('hex');
        const eventId = parsed.event_id ?? `evt_dep_${crypto.randomUUID()}`;

        const result = await ingestCustodyDepositEvent({
          provider: 'SANDBOX_CUSTODY',
          eventId,
          chain: parsed.mode === 'WRONG_ASSET' ? 'ETH_ERC20' : cfg.enabledNetwork,
          txHash,
          eventIndex: parsed.event_index,
          tokenContract:
            parsed.mode === 'WRONG_ASSET'
              ? '0xdAC17F958D2ee523a2206206994597C13D831ec7'
              : cfg.tokenContract,
          toAddress: dep.address!,
          amountUsdt: parsed.amount_usdt,
          confirmations: parsed.mode === 'CONFIRMED' ? cfg.requiredConfirmations : 3,
          isReorg: parsed.mode === 'REORG',
          screeningStatus: 'PASSED',
          rawPayload: { eventId, txHash, mode: parsed.mode },
          requestId,
        });
        return { status: 201, body: { ...result, tx_hash: txHash } };
      },
    });
    return sendIdempotentJson(res, idem);
  })
);

walletRouter.post(
  '/withdrawals',
  requireMember,
  asyncHandler(async (req, res) => {
    const actor = (req as AuthedRequest).actor!;
    const requestId = reqId(req);
    const parsed = z
      .object({
        address: z.string().min(20).max(64),
        network: z.string().default('TRON_TRC20'),
        units: z.string().regex(/^\d+(\.\d{1,6})?$/),
        challenge_id: z.string().min(4),
      })
      .parse(req.body);

    const idem = await executeIdempotent({
      actorId: actor.userId,
      operation: 'CREATE_WITHDRAWAL',
      idempotencyKey: req.header('idempotency-key'),
      requestBody: parsed,
      handler: async () => {
        const w = await createWithdrawalService({
          userId: actor.userId,
          network: parsed.network,
          toAddress: parsed.address,
          unitsStr: parsed.units,
          challengeId: parsed.challenge_id,
          requestId,
        });
        return {
          status: 201,
          body: {
            id: w.id,
            public_ref: w.publicRef,
            network: w.network,
            to_address: w.toAddress,
            requested_amount: formatUsdt(w.requestedUnits, 2),
            fee: formatUsdt(w.feeUnits, 2),
            net_received: formatUsdt(w.netUnits, 2),
            status: w.status,
            tx_hash: w.txHash,
          },
        };
      },
    });
    return sendIdempotentJson(res, idem);
  })
);

walletRouter.post(
  ['/callbacks/custody', '/webhooks/custody'],
  asyncHandler(async (req, res) => {
    const requestId = reqId(req);
    const rawBody = (req as typeof req & { rawBody?: string }).rawBody ?? JSON.stringify(req.body);
    const auth = await verifyIncomingCustodyWebhook({
      rawBody,
      headers: {
        'x-webhook-timestamp': req.header('x-webhook-timestamp'),
        'x-webhook-signature': req.header('x-webhook-signature'),
        'x-signature': req.header('x-signature'),
        'fireblocks-webhook-signature': req.header('fireblocks-webhook-signature'),
        'fireblocks-signature': req.header('fireblocks-signature'),
      },
    });
    if (!auth.verified) {
      throw new ApiError(401, 'INVALID_CALLBACK_SIGNATURE', 'Custody webhook signature verification failed');
    }

    const cfg = await getActivePlatformConfig();
    const body = req.body as Record<string, unknown>;

    // 1. Fireblocks Webhook (TRANSACTION_STATUS_UPDATED)
    if (auth.provider === 'FIREBLOCKS' || (typeof body.type === 'string' && body.data && typeof body.data === 'object')) {
      const fb = (body.data ?? {}) as Record<string, unknown>;
      const fbStatus = String(fb.status ?? '').toUpperCase();
      const txId = String(fb.id ?? '');
      const txHash = typeof fb.txHash === 'string' && fb.txHash ? fb.txHash : `FB-${txId}`;
      const extId = typeof fb.externalTxId === 'string' ? fb.externalTxId : '';
      const destAddr = typeof fb.destinationAddress === 'string' ? fb.destinationAddress : '';
      const amount = String(fb.amount ?? fb.netAmount ?? '0');

      if (extId || String(fb.operation ?? '') === 'TRANSFER') {
        const wd = extId
          ? await prisma.withdrawalRequest.findFirst({ where: { OR: [{ id: extId }, { partnerRef: txId }] } })
          : await prisma.withdrawalRequest.findFirst({ where: { partnerRef: txId } });
        if (wd) {
          const mapped =
            fbStatus === 'COMPLETED'
              ? 'SETTLED'
              : fbStatus === 'FAILED' || fbStatus === 'REJECTED' || fbStatus === 'BLOCKED' || fbStatus === 'CANCELLED'
                ? 'FAILED'
                : 'BROADCAST';
          const out = await applyCustodyWithdrawalStatusEvent({
            provider: 'FIREBLOCKS',
            eventId: `fb_${txId}_${fbStatus}`,
            partnerRefOrWithdrawalId: wd.id,
            status: mapped,
            txHash: typeof fb.txHash === 'string' ? fb.txHash : undefined,
            failureReason: typeof fb.subStatus === 'string' ? fb.subStatus : fbStatus,
            rawPayload: body,
            requestId,
          });
          return res.json(out);
        }
      }

      const confirmations =
        fbStatus === 'COMPLETED' ? cfg.requiredConfirmations : Number(fb.numOfConfirmations ?? 1);
      const out = await ingestCustodyDepositEvent({
        provider: 'FIREBLOCKS',
        eventId: `fb_dep_${txId}_${fbStatus}_${confirmations}`,
        chain: cfg.enabledNetwork,
        txHash,
        eventIndex: 0,
        tokenContract: cfg.tokenContract,
        toAddress: destAddr,
        amountUsdt: amount,
        confirmations,
        rawPayload: body,
        requestId,
      });
      return res.json(out);
    }

    // 2. Crypto APIs Webhook (data.item)
    if (auth.provider === 'CRYPTO_APIS' || (typeof body.apiVersion === 'string' && body.data)) {
      const dataObj = (body.data ?? {}) as Record<string, unknown>;
      const item = (dataObj.item ?? {}) as Record<string, unknown>;
      const eventName = String(dataObj.event ?? '').toUpperCase();
      const txHash = String(item.transactionId ?? item.txHash ?? '');
      const addr = String(item.address ?? '');
      const tokenAmt = String(item.amount ?? ((item.token as Record<string, unknown> | undefined)?.amount ?? '0'));
      const contract = String(item.contract ?? ((item.token as Record<string, unknown> | undefined)?.contract ?? cfg.tokenContract));
      const minConf = eventName.includes('CONFIRMED') ? cfg.requiredConfirmations : 1;

      const out = await ingestCustodyDepositEvent({
        provider: 'CRYPTO_APIS',
        eventId: String(body.idempotencyKey ?? `ca_${txHash}_${addr}_${minConf}`),
        chain: cfg.enabledNetwork,
        txHash,
        eventIndex: Number(item.index ?? 0),
        tokenContract: contract,
        toAddress: addr,
        amountUsdt: tokenAmt,
        confirmations: minConf,
        rawPayload: body,
        requestId,
      });
      return res.json(out);
    }

    // 3. Sandbox / Standard Custody Callback
    const parsed = z
      .object({
        event_id: z.string().min(4),
        provider: z.string().default('SANDBOX_CUSTODY'),
        chain: z.string().min(2),
        tx_hash: z.string().min(8),
        event_index: z.number().int().min(0),
        token_contract: z.string().min(4),
        to_address: z.string().min(8),
        amount_usdt: z.string().regex(/^\d+(\.\d{1,6})?$/),
        confirmations: z.number().int().min(0),
        is_reorg: z.boolean().optional(),
        screening_status: z.enum(['PENDING', 'PASSED', 'FLAGGED']).optional(),
      })
      .parse(body);

    const out = await ingestCustodyDepositEvent({
      provider: parsed.provider,
      eventId: parsed.event_id,
      chain: parsed.chain,
      txHash: parsed.tx_hash,
      eventIndex: parsed.event_index,
      tokenContract: parsed.token_contract,
      toAddress: parsed.to_address,
      amountUsdt: parsed.amount_usdt,
      confirmations: parsed.confirmations,
      isReorg: parsed.is_reorg,
      screeningStatus: parsed.screening_status,
      rawPayload: parsed,
      requestId,
    });
    res.json(out);
  })
);
