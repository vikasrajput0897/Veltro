import crypto from 'node:crypto';
import { env } from '../config/env.js';

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Map<string, bigint>(
  BASE58_ALPHABET.split('').map((ch, idx) => [ch, BigInt(idx)])
);

export const TRON_USDT_MAINNET = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
export const TRON_USDT_NILE = 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf';
export const TRON_ZERO_ADDRESS = 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb';

const FORBIDDEN_DESTINATIONS = new Set([TRON_USDT_MAINNET, TRON_USDT_NILE, TRON_ZERO_ADDRESS]);

function doubleSha256(buf: Buffer): Buffer {
  const h1 = crypto.createHash('sha256').update(buf).digest();
  return crypto.createHash('sha256').update(h1).digest();
}

export function decodeBase58(input: string): Buffer | null {
  if (!input || input.length === 0) return null;
  let num = 0n;
  for (const ch of input) {
    const v = BASE58_MAP.get(ch);
    if (v === undefined) return null;
    num = num * 58n + v;
  }

  const bytes: number[] = [];
  while (num > 0n) {
    bytes.unshift(Number(num % 256n));
    num /= 256n;
  }

  let leadingZeros = 0;
  for (const ch of input) {
    if (ch === '1') leadingZeros++;
    else break;
  }

  return Buffer.concat([Buffer.alloc(leadingZeros), Buffer.from(bytes)]);
}

export function encodeBase58Check(payloadWithPrefix: Buffer): string {
  const checksum = doubleSha256(payloadWithPrefix).subarray(0, 4);
  const full = Buffer.concat([payloadWithPrefix, checksum]);

  let num = BigInt(`0x${full.toString('hex')}`);
  let encoded = '';
  while (num > 0n) {
    const mod = Number(num % 58n);
    encoded = BASE58_ALPHABET[mod] + encoded;
    num /= 58n;
  }

  for (const b of full) {
    if (b === 0) encoded = '1' + encoded;
    else break;
  }
  return encoded;
}

/**
 * Full TRON Base58Check validation:
 * - Exact 34 characters starting with 'T'
 * - Decodes to exact 25 bytes
 * - Version prefix byte === 0x41
 * - Last 4 bytes match double-SHA256 checksum
 * - Excludes zero/burn and USDT contract addresses as user destinations
 */
export function isValidTronAddress(address: string, options: { allowContract?: boolean } = {}): boolean {
  const clean = address.trim();
  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(clean)) return false;

  const decoded = decodeBase58(clean);
  if (!decoded || decoded.length !== 25) return false;
  if (decoded[0] !== 0x41) return false;

  const payload = decoded.subarray(0, 21);
  const checksum = decoded.subarray(21, 25);
  const expectedChecksum = doubleSha256(payload).subarray(0, 4);
  if (!crypto.timingSafeEqual(checksum, expectedChecksum)) return false;

  if (!options.allowContract && FORBIDDEN_DESTINATIONS.has(clean)) {
    return false;
  }
  return true;
}

export function tronAddressTo41Hex(address: string): string | null {
  if (!isValidTronAddress(address, { allowContract: true })) return null;
  const decoded = decodeBase58(address.trim())!;
  return decoded.subarray(0, 21).toString('hex').toLowerCase();
}

export function tronHex41ToAddress(hex41: string): string {
  const clean = hex41.replace(/^0x/i, '').toLowerCase();
  const normalized = clean.length === 40 ? `41${clean}` : clean;
  if (!/^41[0-9a-f]{40}$/.test(normalized)) {
    throw new Error(`Invalid TRON 41-hex address: ${hex41}`);
  }
  return encodeBase58Check(Buffer.from(normalized, 'hex'));
}

export function deriveValidTronAddressFromSeed(seed: string): string {
  const digest20 = crypto.createHash('sha256').update(`tron:trc20:${seed}`).digest().subarray(0, 20);
  const payload = Buffer.concat([Buffer.from([0x41]), digest20]);
  return encodeBase58Check(payload);
}

async function tronGridFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    ...(init?.headers as Record<string, string> | undefined),
  };
  if (env.TRONGRID_API_KEY) {
    headers['TRON-PRO-API-KEY'] = env.TRONGRID_API_KEY;
  }

  const res = await fetch(`${env.TRONGRID_API_URL.replace(/\/$/, '')}${path}`, {
    ...init,
    headers,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`TronGrid HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  return (await res.json()) as T;
}

export async function inspectTronAddressOnChain(address: string): Promise<{
  checked: boolean;
  activated: boolean;
  isContract: boolean;
}> {
  if (!env.TRONGRID_API_KEY && env.SANDBOX_MODE) {
    return { checked: false, activated: true, isContract: false };
  }

  const account = await tronGridFetch<{ address?: string; balance?: number; type?: string }>(
    '/wallet/getaccount',
    {
      method: 'POST',
      body: JSON.stringify({ address, visible: true }),
    }
  );

  const contract = await tronGridFetch<{ bytecode?: string; contract_address?: string }>(
    '/wallet/getcontract',
    {
      method: 'POST',
      body: JSON.stringify({ value: address, visible: true }),
    }
  ).catch(() => ({ bytecode: undefined }));

  return {
    checked: true,
    activated: Boolean(account && account.address),
    isContract: Boolean(contract && contract.bytecode),
  };
}

// Keccak-256 hash of "Transfer(address,address,uint256)" without 0x prefix
const TRC20_TRANSFER_TOPIC = 'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

export function getActiveUsdtContract(): string {
  return env.TRON_NETWORK === 'nile' ? TRON_USDT_NILE : TRON_USDT_MAINNET;
}

export async function getTronWalletBalances(address: string): Promise<{
  checked: boolean;
  network: string;
  usdtBalance: string;
  trxBalance: string;
  error?: string;
}> {
  if (!isValidTronAddress(address)) {
    return { checked: false, network: env.TRON_NETWORK, usdtBalance: '0.00', trxBalance: '0.00', error: 'Invalid address' };
  }
  const contract = getActiveUsdtContract();
  try {
    const data = await tronGridFetch<{
      data?: Array<{
        balance?: number;
        trc20?: Array<Record<string, string>>;
      }>;
    }>(`/v1/accounts/${encodeURIComponent(address)}`, { method: 'GET' });
    const acct = data.data?.[0];
    if (!acct) {
      return { checked: true, network: env.TRON_NETWORK, usdtBalance: '0.00', trxBalance: '0.00' };
    }
    const trxSun = BigInt(acct.balance ?? 0);
    let usdtRaw = 0n;
    for (const entry of acct.trc20 ?? []) {
      const val = entry[contract];
      if (val && /^\d+$/.test(val)) {
        usdtRaw = BigInt(val);
        break;
      }
    }
    const fmt = (raw: bigint, dec: number) => {
      const factor = 10n ** BigInt(dec);
      const whole = raw / factor;
      const frac = (raw % factor).toString().padStart(dec, '0').slice(0, 2);
      return `${whole}.${frac}`;
    };
    return {
      checked: true,
      network: env.TRON_NETWORK,
      usdtBalance: fmt(usdtRaw, 6),
      trxBalance: fmt(trxSun, 6),
    };
  } catch (err) {
    return {
      checked: false,
      network: env.TRON_NETWORK,
      usdtBalance: '0.00',
      trxBalance: '0.00',
      error: err instanceof Error ? err.message : 'TronGrid lookup failed',
    };
  }
}

export async function getTronTxReceiptStatus(txHash: string): Promise<{
  mined: boolean;
  succeeded: boolean;
  failed: boolean;
  result: string;
  confirmations: number;
}> {
  const txInfo = await tronGridFetch<{
    id?: string;
    blockNumber?: number;
    receipt?: { result?: string };
  }>('/walletsolidity/gettransactioninfobyid', {
    method: 'POST',
    body: JSON.stringify({ value: txHash.trim() }),
  });

  if (!txInfo || !txInfo.blockNumber) {
    return { mined: false, succeeded: false, failed: false, result: 'PENDING', confirmations: 0 };
  }

  const nowBlock = await tronGridFetch<{ block_header?: { raw_data?: { number?: number } } }>(
    '/walletsolidity/getnowblock',
    { method: 'POST', body: '{}' }
  );
  const head = nowBlock.block_header?.raw_data?.number ?? txInfo.blockNumber;
  const confirmations = Math.max(1, head - txInfo.blockNumber + 1);
  const result = String(txInfo.receipt?.result ?? 'SUCCESS').toUpperCase();
  const succeeded = result === 'SUCCESS';
  const failed = !succeeded;
  return { mined: true, succeeded, failed, result, confirmations };
}

export async function verifyTronTrc20TransactionOnChain(params: {
  txHash: string;
  expectedToAddress: string;
  expectedTokenContract: string;
}): Promise<{
  verified: boolean;
  confirmations: number;
  amountUnits: bigint;
  fromAddress: string | null;
  toAddress: string | null;
  tokenContract: string | null;
}> {
  const txInfo = await tronGridFetch<{
    id?: string;
    blockNumber?: number;
    receipt?: { result?: string };
    log?: Array<{ address?: string; topics?: string[]; data?: string }>;
  }>('/walletsolidity/gettransactioninfobyid', {
    method: 'POST',
    body: JSON.stringify({ value: params.txHash.trim() }),
  });

  if (!txInfo || txInfo.receipt?.result !== 'SUCCESS' || !txInfo.blockNumber) {
    return {
      verified: false,
      confirmations: 0,
      amountUnits: 0n,
      fromAddress: null,
      toAddress: null,
      tokenContract: null,
    };
  }

  const nowBlock = await tronGridFetch<{ block_header?: { raw_data?: { number?: number } } }>(
    '/walletsolidity/getnowblock',
    { method: 'POST', body: '{}' }
  );
  const head = nowBlock.block_header?.raw_data?.number ?? txInfo.blockNumber;
  const confirmations = Math.max(0, head - txInfo.blockNumber + 1);

  const expectedContractHex = tronAddressTo41Hex(params.expectedTokenContract);
  const expectedToHex = tronAddressTo41Hex(params.expectedToAddress);

  for (const entry of txInfo.log ?? []) {
    const topic0 = entry.topics?.[0]?.toLowerCase();
    if (topic0 !== TRC20_TRANSFER_TOPIC) continue;
    const contract41 = entry.address ? `41${entry.address.toLowerCase().replace(/^41/, '')}` : null;
    if (expectedContractHex && contract41 !== expectedContractHex) continue;

    const topicTo = entry.topics?.[2]?.slice(-40)?.toLowerCase();
    if (!topicTo || `41${topicTo}` !== expectedToHex) continue;

    const topicFrom = entry.topics?.[1]?.slice(-40)?.toLowerCase();
    const amountHex = (entry.data ?? '0').replace(/^0x/i, '') || '0';
    const amountUnits = BigInt(`0x${amountHex}`);

    return {
      verified: true,
      confirmations,
      amountUnits,
      fromAddress: topicFrom ? tronHex41ToAddress(`41${topicFrom}`) : null,
      toAddress: tronHex41ToAddress(`41${topicTo}`),
      tokenContract: contract41 ? tronHex41ToAddress(contract41) : null,
    };
  }

  return {
    verified: false,
    confirmations,
    amountUnits: 0n,
    fromAddress: null,
    toAddress: null,
    tokenContract: null,
  };
}
