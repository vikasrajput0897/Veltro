import { Prisma, LedgerAccountKind, LedgerOwnerType, PrismaClient } from '@prisma/client';
import { ApiError } from '../http/errors.js';

export type TxClient = Prisma.TransactionClient;

export function userAccountKey(
  userId: string,
  kind: 'AVAILABLE' | 'RESERVED' | 'PENDING_DEPOSIT',
  asset = 'USDT'
): string {
  return `USER:${userId}:${asset}:${kind}`;
}

export function systemAccountKey(
  ownerType:
    | 'PLATFORM_FEE'
    | 'CUSTODY_PENDING'
    | 'CUSTODY_SETTLED'
    | 'WITHDRAWAL_OUTBOUND'
    | 'ADJUSTMENT',
  asset = 'USDT'
): string {
  return `SYSTEM:${ownerType}:${asset}:SYSTEM`;
}

export function descriptorFromOwnerKey(ownerKey: string): {
  ownerKey: string;
  ownerType: LedgerOwnerType;
  userId: string | null;
  asset: string;
  accountKind: LedgerAccountKind;
} {
  const parts = ownerKey.split(':');
  if (parts[0] === 'USER' && parts.length === 4) {
    return {
      ownerKey,
      ownerType: 'USER',
      userId: parts[1],
      asset: parts[2],
      accountKind: parts[3] as LedgerAccountKind,
    };
  }
  if (parts[0] === 'SYSTEM' && parts.length === 4) {
    return {
      ownerKey,
      ownerType: parts[1] as LedgerOwnerType,
      userId: null,
      asset: parts[2],
      accountKind: 'SYSTEM',
    };
  }
  throw new Error(`Invalid ledger ownerKey: ${ownerKey}`);
}

export async function ensureLedgerAccounts(tx: TxClient, ownerKeys: string[]): Promise<void> {
  const uniqueKeys = [...new Set(ownerKeys)].sort();
  for (const key of uniqueKeys) {
    const desc = descriptorFromOwnerKey(key);
    await tx.ledgerAccount.upsert({
      where: { ownerKey: key },
      update: {},
      create: {
        ownerKey: key,
        ownerType: desc.ownerType,
        userId: desc.userId,
        asset: desc.asset,
        accountKind: desc.accountKind,
        balanceUnits: 0n,
        version: 1,
      },
    });
  }
}

export async function lockLedgerAccountsInOrder(tx: TxClient, ownerKeys: string[]) {
  const sorted = [...new Set(ownerKeys)].sort();
  await ensureLedgerAccounts(tx, sorted);

  const lockedRows = await tx.$queryRaw<
    Array<{ id: string; ownerKey: string; balanceUnits: bigint; ownerType: LedgerOwnerType }>
  >`
    SELECT "id", "ownerKey", "balanceUnits", "ownerType"
    FROM "LedgerAccount"
    WHERE "ownerKey" IN (${Prisma.join(sorted)})
    ORDER BY "ownerKey" ASC
    FOR UPDATE
  `;

  const map = new Map<
    string,
    { id: string; ownerKey: string; balanceUnits: bigint; ownerType: LedgerOwnerType }
  >();
  for (const row of lockedRows) {
    map.set(row.ownerKey, {
      ...row,
      balanceUnits: BigInt(row.balanceUnits),
    });
  }
  return map;
}

export interface PostingSpec {
  ownerKey: string;
  asset?: string;
  signedUnits: bigint;
}

export async function postBalancedJournal(
  tx: TxClient,
  input: {
    operationKey: string;
    orderId?: string | null;
    withdrawalId?: string | null;
    depositId?: string | null;
    kind: string;
    description: string;
    createdByActor: string;
    postings: PostingSpec[];
    allowExistingOperation?: boolean;
  }
): Promise<{ journalId: string; idempotentSkip: boolean }> {
  if (input.postings.length === 0) {
    throw new Error('Journal must contain at least one posting');
  }

  const sumsByAsset = new Map<string, bigint>();
  for (const p of input.postings) {
    const asset = p.asset ?? 'USDT';
    sumsByAsset.set(asset, (sumsByAsset.get(asset) ?? 0n) + p.signedUnits);
  }
  for (const [asset, sum] of sumsByAsset.entries()) {
    if (sum !== 0n) {
      throw new Error(
        `Unbalanced journal for ${asset}: sum=${sum.toString()} op=${input.operationKey}`
      );
    }
  }

  if (input.allowExistingOperation) {
    const existing = await tx.journal.findUnique({
      where: { operationKey: input.operationKey },
      select: { id: true },
    });
    if (existing) {
      return { journalId: existing.id, idempotentSkip: true };
    }
  }

  const ownerKeys = input.postings.map((p) => p.ownerKey);
  const accountMap = await lockLedgerAccountsInOrder(tx, ownerKeys);

  const netDeltaByOwner = new Map<string, bigint>();
  for (const p of input.postings) {
    netDeltaByOwner.set(p.ownerKey, (netDeltaByOwner.get(p.ownerKey) ?? 0n) + p.signedUnits);
  }

  for (const [ownerKey, delta] of netDeltaByOwner.entries()) {
    const acct = accountMap.get(ownerKey);
    if (!acct) throw new Error(`Missing locked ledger account ${ownerKey}`);
    if (acct.ownerType === 'USER' && acct.balanceUnits + delta < 0n) {
      throw new ApiError(422, 'INSUFFICIENT_BALANCE', 'Insufficient USDT balance for this operation');
    }
  }

  const journal = await tx.journal.create({
    data: {
      operationKey: input.operationKey,
      orderId: input.orderId ?? null,
      withdrawalId: input.withdrawalId ?? null,
      depositId: input.depositId ?? null,
      kind: input.kind,
      description: input.description,
      createdByActor: input.createdByActor,
    },
  });

  for (const p of input.postings) {
    const acct = accountMap.get(p.ownerKey)!;
    await tx.posting.create({
      data: {
        journalId: journal.id,
        accountId: acct.id,
        asset: p.asset ?? 'USDT',
        signedUnits: p.signedUnits,
      },
    });
  }

  for (const [ownerKey, delta] of netDeltaByOwner.entries()) {
    const acct = accountMap.get(ownerKey)!;
    await tx.ledgerAccount.update({
      where: { id: acct.id },
      data: {
        balanceUnits: acct.balanceUnits + delta,
        version: { increment: 1 },
      },
    });
  }

  return { journalId: journal.id, idempotentSkip: false };
}

export async function getUserUsdtBalances(db: Prisma.TransactionClient | PrismaClient, userId: string) {
  const keys = [
    userAccountKey(userId, 'AVAILABLE'),
    userAccountKey(userId, 'RESERVED'),
    userAccountKey(userId, 'PENDING_DEPOSIT'),
  ];
  const accounts = await db.ledgerAccount.findMany({
    where: { ownerKey: { in: keys } },
  });
  const byKey = new Map(accounts.map((a) => [a.ownerKey, a.balanceUnits]));
  return {
    availableUnits: byKey.get(keys[0]) ?? 0n,
    reservedUnits: byKey.get(keys[1]) ?? 0n,
    pendingDepositUnits: byKey.get(keys[2]) ?? 0n,
  };
}
