import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createExpressRateLimiter } from '../src/http/rate-limit.js';
import { attachRequestId } from '../src/http/errors.js';
import { buildPaginationMeta, parsePagination } from '../src/http/pagination.js';
import {
  calculateBuyFeeUnits,
  calculateQuoteAmounts,
  ceilUsdtFromPaise,
  computeGrossPaise,
  divRoundHalfUp,
  floorUsdtFromPaise,
  formatInrFromPaise,
  formatUsdt,
  MIN_TRADE_USDT_UNITS,
  MoneyError,
  parseInrToPaise,
  parseUsdtToUnits,
} from '../src/domain/money.js';
import { detectExternalLinks } from '../src/modules/order-events.js';
import {
  decryptBuffer,
  decryptString,
  encryptBuffer,
  encryptString,
  generateTotpCode,
  generateTotpSecret,
  hashPassword,
  maskBankIdentifier,
  signHmacSha256,
  signHmacSha256Base64,
  verifyHmacSha256,
  verifyHmacSha256Base64,
  verifyPassword,
  verifyTotpCode,
} from '../src/security/crypto.js';
import {
  deriveValidTronAddressFromSeed,
  isValidTronAddress,
  TRON_USDT_MAINNET,
  TRON_ZERO_ADDRESS,
} from '../src/modules/tron.js';
import {
  signMemberAccessJwt,
  signStaffAccessJwt,
  verifyMemberAccessJwt,
  verifyStaffAccessJwt,
} from '../src/security/jwt.js';
import { sanitizeCsvCell } from '../src/modules/csv.js';
import { areAllLaunchGatesSigned, getDefaultLaunchChecklist } from '../src/modules/config.js';
import { buildOrderReceipt } from '../src/modules/receipts.js';
import { assertProductionEnvSafe, env, getProviderReadinessSummary } from '../src/config/env.js';
import { prisma } from '../src/db/prisma.js';
import { getEncryptedEvidenceObject, putEncryptedEvidenceObject } from '../src/modules/storage.js';

describe('PRD V3 Page 12: Deterministic Integer Arithmetic', () => {
  it('computes exact 0.50% sell-bid lock and creation fee math (100 USDT -> 0.50 fee, 100.50 debited)', () => {
    const quote = calculateQuoteAmounts({
      quantityUnits: parseUsdtToUnits('100'),
      rateStr: '90.00',
      sellerFeeBps: 50,
      withholdingBps: 0,
    });
    expect(quote.quantityUnits).toBe(100_000_000n);
    expect(quote.feeUnits).toBe(500_000n);
    expect(quote.requiredUnits).toBe(100_500_000n);
    expect(quote.grossPaise).toBe(900_000n);
    expect(quote.expectedPaise).toBe(900_000n);
    expect(formatUsdt(quote.requiredUnits, 2)).toBe('100.50');
    expect(formatInrFromPaise(quote.expectedPaise)).toBe('9000.00');
  });

  it('computes exact 0.50% buyer fee and min 1 USDT rule with zero-sum net credit', () => {
    expect(MIN_TRADE_USDT_UNITS).toBe(1_000_000n);
    const large = calculateBuyFeeUnits(parseUsdtToUnits('100'), 50);
    expect(large.buyerFeeUnits).toBe(500_000n);
    expect(large.netReceiveUnits).toBe(99_500_000n);
    expect(large.buyerFeeUnits + large.netReceiveUnits).toBe(100_000_000n);

    const minOrder = calculateBuyFeeUnits(MIN_TRADE_USDT_UNITS, 50);
    expect(minOrder.buyerFeeUnits).toBe(5_000n);
    expect(minOrder.netReceiveUnits).toBe(995_000n);
    expect(formatUsdt(minOrder.buyerFeeUnits, 2)).toBe('0.005');
    expect(formatUsdt(minOrder.netReceiveUnits, 2)).toBe('0.995');
  });

  it('rounds required USDT UP to 0.01 USDT for INR targets and recomputes actual INR (PRD Page 12)', () => {
    const res = ceilUsdtFromPaise(parseInrToPaise('1000'), '90.00');
    expect(formatUsdt(res.quantityUnits, 2)).toBe('11.12');
    expect(formatInrFromPaise(res.recalculatedGrossPaise)).toBe('1000.80');
  });

  it('detects external links in order chat messages', () => {
    expect(detectExternalLinks('Ping me at https://evil.example or t.me/foo')).toBe(true);
    expect(detectExternalLinks('Transfer sent via IMPS, ref 7842')).toBe(false);
  });

  it('rounds gross INR once half-up to nearest paise', () => {
    expect(computeGrossPaise(500n, '90.00')).toBe(5n);
    expect(computeGrossPaise(499n, '90.00')).toBe(4n);
    expect(divRoundHalfUp(5n, 2n)).toBe(3n);
  });

  it('floors token quantity to 0.01 USDT on INR input and recalculates total', () => {
    const res = floorUsdtFromPaise(parseInrToPaise('1000'), '90.00');
    expect(formatUsdt(res.quantityUnits, 2)).toBe('11.11');
    expect(formatInrFromPaise(res.recalculatedGrossPaise)).toBe('999.90');
  });

  it('rejects nonpositive or invalid amounts', () => {
    expect(() => parseUsdtToUnits('0')).toThrow(MoneyError);
    expect(() => parseUsdtToUnits('-5')).toThrow(MoneyError);
    expect(() => parseUsdtToUnits('1.1234567')).toThrow(MoneyError);
  });

  it('clamps pagination inputs and builds accurate pagination metadata', () => {
    expect(parsePagination({ page: '0', limit: '999' }, { limit: 15, maxLimit: 50 })).toEqual({
      page: 1,
      limit: 50,
      skip: 0,
    });
    expect(parsePagination({ page: '3', limit: '10' })).toEqual({
      page: 3,
      limit: 10,
      skip: 20,
    });
    expect(buildPaginationMeta(2, 10, 25)).toEqual({
      page: 2,
      limit: 10,
      total: 25,
      total_pages: 3,
      has_next: true,
      has_prev: true,
    });
    expect(buildPaginationMeta(1, 10, 0)).toEqual({
      page: 1,
      limit: 10,
      total: 0,
      total_pages: 1,
      has_next: false,
      has_prev: false,
    });
  });
});

describe('Security, Encryption, TOTP, Webhooks, and Member/Staff JWT Separation', () => {
  it('encrypts and decrypts strings and evidence buffers with AES-256-GCM', () => {
    const enc = encryptString('UTR99887766');
    expect(enc).not.toContain('UTR99887766');
    expect(decryptString(enc)).toBe('UTR99887766');

    const raw = Buffer.from('%PDF-1.4 sample');
    const { ciphertext, ivHex, tagHex } = encryptBuffer(raw);
    expect(ciphertext.equals(raw)).toBe(false);
    expect(decryptBuffer(ciphertext, ivHex, tagHex).equals(raw)).toBe(true);
  });

  it('verifies scrypt passwords and RFC 6238 TOTP', () => {
    const sample = 'Sample-Unit-Test-Pw#1';
    const h = hashPassword(sample);
    expect(verifyPassword(sample, h)).toBe(true);
    expect(verifyPassword('wrong', h)).toBe(false);

    const sec = generateTotpSecret();
    const code = generateTotpCode(sec);
    expect(verifyTotpCode(sec, code)).toBe(true);
    expect(verifyTotpCode(sec, '000000')).toBe(false);
  });

  it('verifies HMAC-SHA256 webhook signatures', () => {
    const payload = '{"event_id":"evt_1"}';
    const sig = signHmacSha256('sec', `1700000000.${payload}`);
    expect(verifyHmacSha256('sec', `1700000000.${payload}`, sig)).toBe(true);
    expect(verifyHmacSha256('sec', `1700000000.${payload} `, sig)).toBe(false);
  });

  it('isolates member JWTs from ops staff JWTs', async () => {
    const m = await signMemberAccessJwt({ userId: 'u1', sessionId: 's1', role: 'MEMBER', tokenVersion: 1 });
    const s = await signStaffAccessJwt({ userId: 'u2', sessionId: 's2', role: 'SUPPORT', tokenVersion: 1 });

    expect((await verifyMemberAccessJwt(m)).sub).toBe('u1');
    await expect(verifyStaffAccessJwt(m)).rejects.toThrow();

    expect((await verifyStaffAccessJwt(s)).role).toBe('SUPPORT');
    await expect(verifyMemberAccessJwt(s)).rejects.toThrow();
  });

  it('masks UPI and bank identifiers', () => {
    expect(maskBankIdentifier('aarav.sharma@okicici', 'UPI')).toBe('aar***@okicici');
    expect(maskBankIdentifier('50100482914821', 'IMPS')).toBe('**********4821');
  });
});

describe('CSV Neutralization, Receipts & Launch Gates', () => {
  it('neutralizes leading spreadsheet formulas', () => {
    expect(sanitizeCsvCell('=CMD|"/C calc"!A0')).toBe('"\'=CMD|""/C calc""!A0"');
    expect(sanitizeCsvCell('+1+1')).toBe("'+1+1");
    expect(sanitizeCsvCell('-2*3')).toBe("'-2*3");
    expect(sanitizeCsvCell('@SUM(A1:A2)')).toBe("'@SUM(A1:A2)");
  });

  it('includes UTC and IST timestamps in settlement receipts', () => {
    const rcpt = buildOrderReceipt({
      id: 'ord_1',
      publicOrderId: 'ORD-1',
      rate: { toString: () => '90.0000' },
      quantityUnits: 100_000_000n,
      feeUnits: 500_000n,
      reservedUnits: 100_500_000n,
      grossPaise: 900_000n,
      withholdingPaise: 0n,
      expectedPaise: 900_000n,
      state: 'COMPLETED',
      holdPartnerRef: 'HOLD-1',
      releasePartnerRef: 'REL-1',
      completedAt: new Date('2026-12-25T10:05:00Z'),
      createdAt: new Date('2026-12-25T09:55:00Z'),
      snapshotJson: { paymentMethodType: 'UPI' },
    });
    expect(rcpt.settled_utc).toContain('UTC');
    expect(rcpt.settled_ist).toContain('IST');
  });

  it('enforces all 4 launch checklist gates before live trading', () => {
    const list = getDefaultLaunchChecklist();
    expect(areAllLaunchGatesSigned(list)).toBe(false);
    const signed = list.map((g) => ({ ...g, signedOff: true, evidenceRef: 'DOC-1' }));
    expect(areAllLaunchGatesSigned(signed)).toBe(true);
  });

  it('rejects missing, short, or dev-prefixed secrets when NODE_ENV is production', () => {
    const prevNodeEnv = env.NODE_ENV;
    const prevJwtSecret = env.JWT_SECRET;
    try {
      env.NODE_ENV = 'production';
      env.JWT_SECRET = '';
      expect(() => assertProductionEnvSafe()).toThrow(/Refusing to start/);
      env.JWT_SECRET = 'dev-placeholder-secret';
      expect(() => assertProductionEnvSafe()).toThrow(/Refusing to start/);
    } finally {
      env.NODE_ENV = prevNodeEnv;
      env.JWT_SECRET = prevJwtSecret;
    }
  });

  it('enforces full TRON Base58Check validation and rejects contract/burn addresses', () => {
    const derived = deriveValidTronAddressFromSeed('seller-test-1');
    expect(isValidTronAddress(derived)).toBe(true);
    // Corrupt last character to break double-SHA256 checksum (passes regex, fails Base58Check!)
    const corrupted = `${derived.slice(0, -1)}${derived.endsWith('A') ? 'B' : 'A'}`;
    expect(isValidTronAddress(corrupted)).toBe(false);
    // Reject USDT contract and zero address as withdrawal destinations
    expect(isValidTronAddress(TRON_USDT_MAINNET)).toBe(false);
    expect(isValidTronAddress(TRON_ZERO_ADDRESS)).toBe(false);
  });

  it('verifies Cashfree Base64 HMAC-SHA256 webhook signatures', () => {
    const payload = '{"event_type":"RPD_BANK_ACCOUNT_VERIFICATION_SUCCESS"}';
    const ts = '1735200000';
    const sig = signHmacSha256Base64('cf_secret_key', `${ts}${payload}`);
    expect(verifyHmacSha256Base64('cf_secret_key', `${ts}${payload}`, sig)).toBe(true);
    expect(verifyHmacSha256Base64('wrong_key', `${ts}${payload}`, sig)).toBe(false);
  });

  it('enforces express-rate-limit with 429 RATE_LIMITED JSON and RateLimit headers', async () => {
    const miniApp = express();
    miniApp.use(attachRequestId);
    miniApp.use(
      '/limited',
      createExpressRateLimiter({
        name: 'unit-test-rl',
        windowMs: 60_000,
        limit: 2,
        bypassInNonProd: false,
      })
    );
    miniApp.get('/limited', (_req, res) => res.json({ ok: true }));

    await request(miniApp).get('/limited').expect(200);
    await request(miniApp).get('/limited').expect(200);
    const blocked = await request(miniApp).get('/limited').expect(429);
    expect(blocked.body.code).toBe('RATE_LIMITED');
    expect(blocked.body.request_id).toMatch(/^req_/);
    expect(blocked.headers['retry-after']).toBeDefined();
  });

  it('stores and retrieves encrypted evidence blobs via PostgreSQL provider', async () => {
    const prevProvider = env.EVIDENCE_STORAGE_PROVIDER;
    const store = new Map<string, Uint8Array>();

    const upsertSpy = vi
      .spyOn(prisma.evidenceBlob, 'upsert')
      .mockImplementation((async (args: { where: { objectKey: string }; create: { ciphertext: Uint8Array } }) => {
        store.set(args.where.objectKey, args.create.ciphertext);
        return {
          objectKey: args.where.objectKey,
          ciphertext: args.create.ciphertext,
          sizeBytes: args.create.ciphertext.byteLength,
          createdAt: new Date(),
        };
      }) as never);

    const findSpy = vi
      .spyOn(prisma.evidenceBlob, 'findUnique')
      .mockImplementation((async (args: { where: { objectKey: string } }) => {
        const bytes = store.get(args.where.objectKey);
        if (!bytes) return null;
        return {
          objectKey: args.where.objectKey,
          ciphertext: bytes,
          sizeBytes: bytes.byteLength,
          createdAt: new Date(),
        };
      }) as never);

    try {
      env.EVIDENCE_STORAGE_PROVIDER = 'postgres';
      expect(getProviderReadinessSummary().evidence_storage).toEqual({
        provider: 'postgres',
        clamav_configured: false,
        configured: true,
      });

      const sampleCiphertext = Buffer.from('encrypted-evidence-payload');
      await putEncryptedEvidenceObject({ objectKey: 'case_1_test.enc', ciphertext: sampleCiphertext });
      const fetched = await getEncryptedEvidenceObject('case_1_test.enc');
      expect(upsertSpy).toHaveBeenCalledTimes(1);
      expect(findSpy).toHaveBeenCalledTimes(1);
      expect(fetched.equals(sampleCiphertext)).toBe(true);
    } finally {
      env.EVIDENCE_STORAGE_PROVIDER = prevProvider;
      vi.restoreAllMocks();
    }
  });
});
