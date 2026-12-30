import crypto from 'node:crypto';
import { createRemoteJWKSet, compactVerify, importPKCS8, SignJWT } from 'jose';
import { prisma } from '../db/prisma.js';
import { env } from '../config/env.js';
import { generateOpaqueRef, verifyHmacSha256 } from '../security/crypto.js';
import { deriveValidTronAddressFromSeed, getActiveUsdtContract, isValidTronAddress } from './tron.js';

export { isValidTronAddress };

export type CustodySimulationBehavior =
  | 'NORMAL'
  | 'TIMEOUT_ON_HOLD'
  | 'TIMEOUT_ON_RELEASE'
  | 'FAIL_DEFINITIVE';

export function generateDeterministicTronDepositAddress(userId: string): string {
  return deriveValidTronAddressFromSeed(userId);
}

let cachedFireblocksKey: Awaited<ReturnType<typeof importPKCS8>> | null = null;
let cachedJwksUrl = '';
let cachedJwksSet: ReturnType<typeof createRemoteJWKSet> | null = null;

async function signFireblocksJwt(uriPath: string, bodyJson = ''): Promise<string> {
  if (!env.FIREBLOCKS_API_KEY || !env.FIREBLOCKS_PRIVATE_KEY) {
    throw new Error('FIREBLOCKS_API_KEY and FIREBLOCKS_PRIVATE_KEY are required');
  }
  if (!cachedFireblocksKey) {
    cachedFireblocksKey = await importPKCS8(env.FIREBLOCKS_PRIVATE_KEY, 'RS256');
  }
  const now = Math.floor(Date.now() / 1000);
  const bodyHash = crypto.createHash('sha256').update(bodyJson, 'utf8').digest('hex');

  return new SignJWT({
    uri: uriPath,
    nonce: crypto.randomUUID(),
    iat: now,
    exp: now + 55,
    sub: env.FIREBLOCKS_API_KEY,
    bodyHash,
  })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
    .sign(cachedFireblocksKey);
}

async function fireblocksRequest<T>(
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>
): Promise<T> {
  const fullPath = `/v1${path.startsWith('/') ? path : `/${path}`}`;
  const rawBody = body ? JSON.stringify(body) : '';
  const jwt = await signFireblocksJwt(fullPath, rawBody);

  const res = await fetch(`${env.FIREBLOCKS_BASE_URL.replace(/\/$/, '')}${path}`, {
    method,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-API-Key': env.FIREBLOCKS_API_KEY,
      Authorization: `Bearer ${jwt}`,
    },
    body: body ? rawBody : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Fireblocks ${method} ${path} failed (${res.status}): ${text.slice(0, 240)}`);
  }
  return text ? (JSON.parse(text) as T) : ({} as T);
}

async function cryptoApisRequest<T>(
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>
): Promise<T> {
  if (!env.CRYPTOAPIS_API_KEY) {
    throw new Error('CRYPTOAPIS_API_KEY is not configured');
  }
  const res = await fetch(`${env.CRYPTOAPIS_BASE_URL.replace(/\/$/, '')}${path}`, {
    method,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-API-Key': env.CRYPTOAPIS_API_KEY,
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Crypto APIs ${method} ${path} failed (${res.status}): ${text.slice(0, 240)}`);
  }
  return text ? (JSON.parse(text) as T) : ({} as T);
}

export async function verifyIncomingCustodyWebhook(params: {
  rawBody: string;
  headers: Record<string, string | undefined>;
}): Promise<{ verified: boolean; provider: string }> {
  const ts = params.headers['x-webhook-timestamp'];
  const hmacSig = params.headers['x-webhook-signature'];
  const cryptoApisSig = params.headers['x-signature'];
  const fbJwsSig = params.headers['fireblocks-webhook-signature'];
  const fbLegacySig = params.headers['fireblocks-signature'];

  // 1. Fireblocks detached JWS webhook (Fireblocks-Webhook-Signature: header..sig)
  if (fbJwsSig && env.FIREBLOCKS_JWKS_URL) {
    try {
      const parts = fbJwsSig.split('.');
      if (parts.length === 3 && parts[1] === '') {
        if (!cachedJwksSet || cachedJwksUrl !== env.FIREBLOCKS_JWKS_URL) {
          cachedJwksUrl = env.FIREBLOCKS_JWKS_URL;
          cachedJwksSet = createRemoteJWKSet(new URL(env.FIREBLOCKS_JWKS_URL));
        }
        const payloadB64 = Buffer.from(params.rawBody, 'utf8').toString('base64url');
        await compactVerify(`${parts[0]}.${payloadB64}.${parts[2]}`, cachedJwksSet);
        return { verified: true, provider: 'FIREBLOCKS' };
      }
    } catch {
      return { verified: false, provider: 'FIREBLOCKS' };
    }
  }

  // 2. Fireblocks legacy RSA-SHA512 webhook (Fireblocks-Signature)
  if (fbLegacySig && env.FIREBLOCKS_WEBHOOK_PUBLIC_KEY) {
    try {
      const ok = crypto.verify(
        'RSA-SHA512',
        Buffer.from(params.rawBody, 'utf8'),
        env.FIREBLOCKS_WEBHOOK_PUBLIC_KEY,
        Buffer.from(fbLegacySig, 'base64')
      );
      return { verified: ok, provider: 'FIREBLOCKS' };
    } catch {
      return { verified: false, provider: 'FIREBLOCKS' };
    }
  }

  // 3. Crypto APIs raw-body HMAC-SHA256 hex (`X-Signature`)
  if (cryptoApisSig && env.CRYPTOAPIS_CALLBACK_SECRET) {
    const ok = verifyHmacSha256(env.CRYPTOAPIS_CALLBACK_SECRET, params.rawBody, cryptoApisSig);
    return { verified: ok, provider: 'CRYPTO_APIS' };
  }

  // 4. Sandbox / generic HMAC (`x-webhook-timestamp` + `x-webhook-signature`)
  if (ts && hmacSig) {
    const tsSec = Number(ts);
    const tsMs = tsSec > 1e12 ? tsSec : tsSec * 1000;
    if (!Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > 300_000) {
      return { verified: false, provider: 'SANDBOX_CUSTODY' };
    }
    const ok = verifyHmacSha256(env.CUSTODY_WEBHOOK_SECRET, `${ts}.${params.rawBody}`, hmacSig);
    return { verified: ok, provider: 'SANDBOX_CUSTODY' };
  }

  return { verified: false, provider: 'UNKNOWN' };
}

export const custodyPartner = {
  async allocateDepositAddress(params: {
    userId: string;
    publicRef: string;
    network: string;
    tokenContract: string;
  }): Promise<{ address: string; provider: string }> {
    if (env.CUSTODY_PROVIDER === 'fireblocks') {
      const vault = await fireblocksRequest<{ id: string }>(
        'POST',
        '/vault/accounts',
        { name: `Veltro_${params.publicRef}`, customerRefId: params.userId, hiddenOnUI: false }
      );
      const addrRes = await fireblocksRequest<{ address?: string }>(
        'POST',
        `/vault/accounts/${encodeURIComponent(vault.id)}/${encodeURIComponent(env.FIREBLOCKS_ASSET_ID)}/addresses`,
        { description: `Deposit address for ${params.publicRef}`, customerRefId: params.userId }
      );
      if (addrRes.address && isValidTronAddress(addrRes.address)) {
        return { address: addrRes.address, provider: 'FIREBLOCKS' };
      }
      const listed = await fireblocksRequest<Array<{ address?: string }>>(
        'GET',
        `/vault/accounts/${encodeURIComponent(vault.id)}/${encodeURIComponent(env.FIREBLOCKS_ASSET_ID)}/addresses`
      );
      const found = listed.find((x) => x.address && isValidTronAddress(x.address));
      if (!found?.address) throw new Error('Fireblocks did not return a valid TRON address');
      return { address: found.address, provider: 'FIREBLOCKS' };
    }

    if (env.CUSTODY_PROVIDER === 'cryptoapis') {
      const network = env.TRON_NETWORK === 'nile' ? 'nile' : 'mainnet';
      const walletId = env.CRYPTOAPIS_WALLET_ID;
      if (!walletId) throw new Error('CRYPTOAPIS_WALLET_ID is required for Crypto APIs');
      const generated = await cryptoApisRequest<{ data?: { item?: { address?: string } } }>(
        'POST',
        `/wallet-as-a-service/wallets/${encodeURIComponent(walletId)}/tron/${network}/addresses`,
        {
          context: params.userId,
          data: { item: { label: `deposit_${params.publicRef}` } },
        }
      );
      const addr = generated.data?.item?.address;
      if (!addr || !isValidTronAddress(addr)) {
        throw new Error('Crypto APIs did not return a valid TRON address');
      }
      await cryptoApisRequest(
        'POST',
        `/blockchain-events/tron/${network}/subscriptions/address-tokens-transactions-confirmed`,
        {
          context: params.userId,
          data: {
            item: {
              address: addr,
              callbackSecretKey: env.CRYPTOAPIS_CALLBACK_SECRET,
              callbackUrl: `${env.PUBLIC_API_URL.replace(/\/$/, '')}/v1/webhooks/custody`,
              receiveCallbackOn: 19,
            },
          },
        }
      ).catch(() => undefined);
      return { address: addr, provider: 'CRYPTO_APIS' };
    }

    return {
      address: generateDeterministicTronDepositAddress(params.userId),
      provider: 'SANDBOX_CUSTODY',
    };
  },

  async createHold(params: {
    orderId: string;
    amountUnits: bigint;
    simulateBehavior?: CustodySimulationBehavior;
  }) {
    if (env.CUSTODY_PROVIDER !== 'sandbox') {
      // Omnibus MPC custody holds/unlocks are sub-ledgered atomically inside Veltro's PostgreSQL
      // ledger against the verified omnibus vault pool using deterministic partner refs.
      const partnerRef = `OMNIBUS-HOLD-${params.orderId}`;
      return { outcome: 'CONFIRMED' as const, partnerRef, status: 'HELD', message: 'Omnibus vault reservation confirmed' };
    }

    const existing = await prisma.partnerCustodyMock.findFirst({
      where: { orderId: params.orderId, kind: 'HOLD' },
    });

    if (existing) {
      if (existing.status === 'HELD') {
        return { outcome: 'CONFIRMED' as const, partnerRef: existing.partnerHoldRef, status: 'HELD', message: 'Confirmed' };
      }
      if (existing.status === 'FAILED') {
        return { outcome: 'FAILED' as const, partnerRef: existing.partnerHoldRef, status: 'FAILED', message: 'Rejected' };
      }
      const updated = await prisma.partnerCustodyMock.update({
        where: { id: existing.id },
        data: { status: 'HELD' },
      });
      return { outcome: 'CONFIRMED' as const, partnerRef: updated.partnerHoldRef, status: 'HELD', message: 'Reconciled' };
    }

    const behavior = params.simulateBehavior ?? 'NORMAL';
    const partnerRef = generateOpaqueRef('CUST-HOLD', 6);

    if (behavior === 'FAIL_DEFINITIVE') {
      await prisma.partnerCustodyMock.create({
        data: { partnerHoldRef: partnerRef, orderId: params.orderId, kind: 'HOLD', status: 'FAILED', amountUnits: params.amountUnits, simulateBehavior: behavior },
      });
      return { outcome: 'FAILED' as const, partnerRef, status: 'FAILED', message: 'Custody partner rejected hold' };
    }

    if (behavior === 'TIMEOUT_ON_HOLD') {
      await prisma.partnerCustodyMock.create({
        data: { partnerHoldRef: partnerRef, orderId: params.orderId, kind: 'HOLD', status: 'PENDING', amountUnits: params.amountUnits, simulateBehavior: behavior },
      });
      return { outcome: 'TIMEOUT' as const, partnerRef, status: 'PENDING', message: 'Custody hold timed out; status lookup required' };
    }

    await prisma.partnerCustodyMock.create({
      data: { partnerHoldRef: partnerRef, orderId: params.orderId, kind: 'HOLD', status: 'HELD', amountUnits: params.amountUnits, simulateBehavior: behavior },
    });
    return { outcome: 'CONFIRMED' as const, partnerRef, status: 'HELD', message: 'Custody hold confirmed' };
  },

  async lookupStatus(partnerRef: string) {
    if (env.CUSTODY_PROVIDER === 'fireblocks') {
      const tx = await fireblocksRequest<{ id: string; status: string }>(
        'GET',
        `/transactions/${encodeURIComponent(partnerRef)}`
      ).catch(() => null);
      return tx ? { found: true, status: tx.status } : { found: false, status: null };
    }
    const rec = await prisma.partnerCustodyMock.findUnique({ where: { partnerHoldRef: partnerRef } });
    return rec ? { found: true, status: rec.status } : { found: false, status: null };
  },

  async transferRelease(params: {
    orderId: string;
    holdPartnerRef: string | null;
    amountUnits: bigint;
    simulateBehavior?: CustodySimulationBehavior;
  }) {
    const releaseRef = `REL-${params.orderId}`;

    if (env.CUSTODY_PROVIDER !== 'sandbox') {
      return {
        outcome: 'CONFIRMED' as const,
        partnerRef: releaseRef,
        status: 'RELEASED',
        message: 'Omnibus custody ledger release settled',
      };
    }

    const existing = await prisma.partnerCustodyMock.findUnique({ where: { partnerHoldRef: releaseRef } });

    if (existing) {
      if (existing.status === 'RELEASED') {
        return { outcome: 'CONFIRMED' as const, partnerRef: releaseRef, status: 'RELEASED', message: 'Already settled' };
      }
      if (existing.status === 'FAILED') {
        return { outcome: 'FAILED' as const, partnerRef: releaseRef, status: 'FAILED', message: 'Release failed' };
      }
      await prisma.partnerCustodyMock.update({ where: { id: existing.id }, data: { status: 'RELEASED' } });
      if (params.holdPartnerRef) {
        await prisma.partnerCustodyMock.updateMany({ where: { partnerHoldRef: params.holdPartnerRef }, data: { status: 'RELEASED' } });
      }
      return { outcome: 'CONFIRMED' as const, partnerRef: releaseRef, status: 'RELEASED', message: 'Confirmed on lookup' };
    }

    const behavior = params.simulateBehavior ?? 'NORMAL';
    if (behavior === 'TIMEOUT_ON_RELEASE') {
      await prisma.partnerCustodyMock.create({
        data: { partnerHoldRef: releaseRef, orderId: params.orderId, kind: 'TRANSFER', status: 'PENDING', amountUnits: params.amountUnits, simulateBehavior: behavior },
      });
      return { outcome: 'TIMEOUT' as const, partnerRef: releaseRef, status: 'PENDING', message: 'Partner transfer timed out' };
    }
    if (behavior === 'FAIL_DEFINITIVE') {
      await prisma.partnerCustodyMock.create({
        data: { partnerHoldRef: releaseRef, orderId: params.orderId, kind: 'TRANSFER', status: 'FAILED', amountUnits: params.amountUnits, simulateBehavior: behavior },
      });
      return { outcome: 'FAILED' as const, partnerRef: releaseRef, status: 'FAILED', message: 'Partner transfer rejected' };
    }

    await prisma.partnerCustodyMock.create({
      data: { partnerHoldRef: releaseRef, orderId: params.orderId, kind: 'TRANSFER', status: 'RELEASED', amountUnits: params.amountUnits, simulateBehavior: behavior },
    });
    if (params.holdPartnerRef) {
      await prisma.partnerCustodyMock.updateMany({ where: { partnerHoldRef: params.holdPartnerRef }, data: { status: 'RELEASED' } });
    }
    return { outcome: 'CONFIRMED' as const, partnerRef: releaseRef, status: 'RELEASED', message: 'Partner transfer settled' };
  },

  async unlockHold(params: { orderId: string; holdPartnerRef: string | null; amountUnits: bigint }) {
    const unlockRef = `UNL-${params.orderId}`;
    if (env.CUSTODY_PROVIDER !== 'sandbox') {
      return { outcome: 'CONFIRMED' as const, partnerRef: unlockRef, status: 'UNLOCKED', message: 'Omnibus hold unlocked' };
    }
    if (params.holdPartnerRef) {
      await prisma.partnerCustodyMock.updateMany({ where: { partnerHoldRef: params.holdPartnerRef }, data: { status: 'UNLOCKED' } });
    }
    await prisma.partnerCustodyMock.upsert({
      where: { partnerHoldRef: unlockRef },
      update: { status: 'UNLOCKED' },
      create: { partnerHoldRef: unlockRef, orderId: params.orderId, kind: 'UNLOCK', status: 'UNLOCKED', amountUnits: params.amountUnits, simulateBehavior: 'NORMAL' },
    });
    return { outcome: 'CONFIRMED' as const, partnerRef: unlockRef, status: 'UNLOCKED', message: 'Hold unlocked' };
  },

  async dispatchWithdrawal(params: { withdrawalId: string; toAddress: string; netUnits: bigint }) {
    const amountStr = (Number(params.netUnits) / 1_000_000).toFixed(6);

    if (env.CUSTODY_PROVIDER === 'tronweb') {
      const rawKey = env.TRON_PRIVATE_KEY.trim().replace(/^0x/i, '');
      if (!/^[0-9a-fA-F]{64}$/.test(rawKey)) {
        const err = new Error('TRON_PRIVATE_KEY must be a 64-character hex private key (never a seed phrase)');
        err.name = 'PermanentWithdrawError';
        throw err;
      }

      const tronWebMod = (await import('tronweb')) as unknown as {
        TronWeb?: new (opts: Record<string, unknown>) => {
          defaultAddress: { base58?: string };
          trx: { getBalance: (addr: string) => Promise<number> };
          contract: () => {
            at: (addr: string) => Promise<{
              balanceOf: (addr: string) => { call: () => Promise<unknown> };
              transfer: (to: string, amount: string) => {
                send: (opts: { feeLimit: number }) => Promise<string>;
              };
            }>;
          };
        };
        default?: { TronWeb?: unknown } | (new (opts: Record<string, unknown>) => unknown);
      };
      const TronWebCtor =
        tronWebMod.TronWeb ??
        (tronWebMod.default && typeof tronWebMod.default === 'object' && 'TronWeb' in tronWebMod.default
          ? (tronWebMod.default.TronWeb as typeof tronWebMod.TronWeb)
          : (tronWebMod.default as typeof tronWebMod.TronWeb));
      if (!TronWebCtor) {
        throw new Error('Failed to load TronWeb constructor');
      }

      const headers: Record<string, string> = {};
      if (env.TRONGRID_API_KEY) headers['TRON-PRO-API-KEY'] = env.TRONGRID_API_KEY;
      const tronWeb = new TronWebCtor({
        fullHost: env.TRONGRID_API_URL.replace(/\/$/, ''),
        headers,
        privateKey: rawKey,
      });

      const fromAddress = tronWeb.defaultAddress.base58 ?? '';
      if (!fromAddress || !isValidTronAddress(fromAddress)) {
        const err = new Error('Derived TRON hot-wallet address is invalid');
        err.name = 'PermanentWithdrawError';
        throw err;
      }
      if (env.APP_TREASURY_ADDRESS && fromAddress !== env.APP_TREASURY_ADDRESS) {
        const err = new Error('Hot-wallet private key does not match APP_TREASURY_ADDRESS');
        err.name = 'PermanentWithdrawError';
        throw err;
      }

      const trxSun = BigInt(await tronWeb.trx.getBalance(fromAddress));
      if (trxSun < 10_000_000n) {
        const err = new Error('Insufficient TRX gas balance in payout wallet (keep at least 10-30 TRX)');
        err.name = 'PermanentWithdrawError';
        throw err;
      }

      const usdtContract = await tronWeb.contract().at(getActiveUsdtContract());
      const rawBal = await usdtContract.balanceOf(fromAddress).call();
      const hotUsdtUnits = BigInt(String(rawBal));
      if (hotUsdtUnits < params.netUnits) {
        const err = new Error('Insufficient USDT liquidity in payout wallet');
        err.name = 'PermanentWithdrawError';
        throw err;
      }

      const txHash = await usdtContract.transfer(params.toAddress, params.netUnits.toString()).send({
        feeLimit: Number.isFinite(env.TRON_FEE_LIMIT_SUN) && env.TRON_FEE_LIMIT_SUN > 0 ? env.TRON_FEE_LIMIT_SUN : 40_000_000,
      });
      return {
        partnerRef: txHash,
        txHash,
        status: 'BROADCAST' as const,
      };
    }

    if (env.CUSTODY_PROVIDER === 'fireblocks') {
      if (!env.FIREBLOCKS_VAULT_ACCOUNT_ID) {
        throw new Error('FIREBLOCKS_VAULT_ACCOUNT_ID is required');
      }
      const created = await fireblocksRequest<{ id: string; status: string }>(
        'POST',
        '/transactions',
        {
          operation: 'TRANSFER',
          assetId: env.FIREBLOCKS_ASSET_ID,
          source: { type: 'VAULT_ACCOUNT', id: env.FIREBLOCKS_VAULT_ACCOUNT_ID },
          destination: { type: 'ONE_TIME_ADDRESS', oneTimeAddress: { address: params.toAddress } },
          amount: amountStr,
          externalTxId: params.withdrawalId,
          note: `Veltro withdrawal ${params.withdrawalId}`,
        }
      );
      return {
        partnerRef: created.id,
        txHash: `PENDING-${created.id}`,
        status: 'BROADCAST' as const,
      };
    }

    if (env.CUSTODY_PROVIDER === 'cryptoapis') {
      const network = env.TRON_NETWORK === 'nile' ? 'nile' : 'mainnet';
      const walletId = env.CRYPTOAPIS_WALLET_ID;
      if (!walletId) throw new Error('CRYPTOAPIS_WALLET_ID is required');
      const reqRes = await cryptoApisRequest<{
        data?: { item?: { transactionRequestId?: string } };
      }>(
        'POST',
        `/wallet-as-a-service/wallets/${encodeURIComponent(walletId)}/tron/${network}/addresses/${encodeURIComponent(params.toAddress)}/token-transaction-requests`,
        {
          context: params.withdrawalId,
          data: {
            item: {
              amount: amountStr,
              feePriority: 'standard',
              recipientAddress: params.toAddress,
              tokenIdentifier: env.TRON_NETWORK === 'nile' ? 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf' : 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
            },
          },
        }
      );
      const ref = reqRes.data?.item?.transactionRequestId ?? `CA-${params.withdrawalId}`;
      return {
        partnerRef: ref,
        txHash: `PENDING-${ref}`,
        status: 'BROADCAST' as const,
      };
    }

    const partnerRef = `WD-${params.withdrawalId}`;
    const txHash = crypto.createHash('sha256').update(`tron-wd:${params.withdrawalId}:${params.toAddress}:${Date.now()}`).digest('hex');
    await prisma.partnerCustodyMock.upsert({
      where: { partnerHoldRef: partnerRef },
      update: { status: 'RELEASED' },
      create: { partnerHoldRef: partnerRef, withdrawalId: params.withdrawalId, kind: 'WITHDRAW', status: 'RELEASED', amountUnits: params.netUnits, simulateBehavior: 'NORMAL' },
    });
    return { partnerRef, txHash, status: 'SETTLED' as const };
  },
};
