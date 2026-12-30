import crypto from 'node:crypto';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { prisma } from '../src/db/prisma.js';
import { processOutboxForPayloadRef } from '../src/modules/outbox.js';
import { signHmacSha256 } from '../src/security/crypto.js';

/**
 * Full Express HTTP + PostgreSQL Verification Checklist for Sell-Only Locked Bids + 0.50% Fee Flow.
 * Requires live PostgreSQL + pre-provisioned test accounts and env vars:
 *   TEST_MEMBER_PASSWORD, TEST_STAFF_PASSWORD, TEST_ADMIN_PASSWORD, TEST_DEMO_USER_PASSWORD
 *   npm run db:deploy && npm run test:verification
 */
describe('Sell-Only Locked Bid & Buy USDT Verification Checklist (HTTP + PostgreSQL)', () => {
  const app = createApp();
  let seller1Token = '';
  let seller2Token = '';
  let buyer1Token = '';
  let buyer2Token = '';
  let pendingToken = '';
  let supportToken = '';
  let adminToken = '';
  let seller1UpiId = '';
  let buyer1UpiId = '';

  beforeAll(async () => {
    await prisma.$queryRaw`SELECT 1`;

    const memberPw = process.env.TEST_MEMBER_PASSWORD;
    const staffPw = process.env.TEST_STAFF_PASSWORD;
    const adminPw = process.env.TEST_ADMIN_PASSWORD;
    if (!memberPw || !staffPw || !adminPw) {
      throw new Error(
        'Missing TEST_MEMBER_PASSWORD, TEST_STAFF_PASSWORD, or TEST_ADMIN_PASSWORD env vars for verification tests'
      );
    }

    const loginMember = async (phone: string) => {
      const res = await request(app)
        .post('/v1/auth/login')
        .send({ phone, password: memberPw })
        .expect(200);
      return res.body.access_token as string;
    };

    const [s1, s2, b1, b2, pend, staffLogin, adminLogin] = await Promise.all([
      loginMember('+919876543210'),
      loginMember('+919876543213'),
      loginMember('+919876543211'),
      loginMember('+919876543214'),
      loginMember('+919876543212'),
      request(app)
        .post('/v1/ops/auth/login')
        .send({ email: 'support@veltro.exchange', password: staffPw })
        .expect(200),
      request(app)
        .post('/v1/ops/auth/login')
        .send({ email: 'admin@admin.com', password: adminPw })
        .expect(200),
    ]);
    seller1Token = s1;
    seller2Token = s2;
    buyer1Token = b1;
    buyer2Token = b2;
    pendingToken = pend;
    supportToken = staffLogin.body.access_token as string;
    adminToken = adminLogin.body.access_token as string;

    const [s1Methods, b1Methods] = await Promise.all([
      request(app)
        .get('/v1/payment-methods')
        .set('Authorization', `Bearer ${seller1Token}`)
        .expect(200),
      request(app)
        .get('/v1/payment-methods')
        .set('Authorization', `Bearer ${buyer1Token}`)
        .expect(200),
    ]);

    seller1UpiId = (s1Methods.body.payment_methods as Array<{ id: string; method_type: string; status: string }>).find(
      (m) => m.method_type === 'UPI' && m.status === 'ACTIVE'
    )!.id;
    buyer1UpiId = (b1Methods.body.payment_methods as Array<{ id: string; method_type: string; status: string }>).find(
      (m) => m.method_type === 'UPI' && m.status === 'ACTIVE'
    )!.id;
  }, 45_000);

  it('1. Pending KYC user receives 403 KYC_REQUIRED when attempting to buy USDT', async () => {
    const bidsRes = await request(app)
      .get('/v1/bids?asset=USDT&fiat=INR')
      .set('Authorization', `Bearer ${pendingToken}`)
      .expect(200);
    const bidId = bidsRes.body.bids[0].id as string;

    const quoteRes = await request(app)
      .post('/v1/quotes')
      .set('Authorization', `Bearer ${pendingToken}`)
      .send({ bid_id: bidId, quantity: '20' })
      .expect(403);
    expect(quoteRes.body.code).toBe('KYC_REQUIRED');
  });

  it('2. Creating a 100 USDT SELL bid with 100.00 USDT balance fails with 0.50 USDT fee shortfall', async () => {
    const s2Methods = await request(app)
      .get('/v1/payment-methods')
      .set('Authorization', `Bearer ${seller2Token}`)
      .expect(200);
    const s2UpiId = (s2Methods.body.payment_methods as Array<{ id: string; method_type: string; status: string }>).find(
      (m) => m.method_type === 'UPI' && m.status === 'ACTIVE'
    )!.id;

    const res = await request(app)
      .post('/v1/bids')
      .set('Authorization', `Bearer ${seller2Token}`)
      .send({
        side: 'SELL',
        rate: '90.50',
        total_usdt: '100',
        min_inr: '1000',
        max_inr: '10000',
        payment_method_id: s2UpiId,
      })
      .expect(422);
    expect(res.body.code).toBe('INSUFFICIENT_BALANCE');
    expect(res.body.details?.shortfall_usdt).toBe('0.50');
  });

  it('3. Rejects BUY bid creation with 422 ONLY_SELL_BIDS_ALLOWED', async () => {
    const res = await request(app)
      .post('/v1/bids')
      .set('Authorization', `Bearer ${buyer1Token}`)
      .send({
        side: 'BUY',
        rate: '90.00',
        total_usdt: '50',
        min_inr: '1000',
        max_inr: '10000',
        payment_method_id: buyer1UpiId,
      })
      .expect(422);
    expect(res.body.code).toBe('ONLY_SELL_BIDS_ALLOWED');
  });

  it('4. Creating a 50 USDT SELL bid locks 50.00 USDT immediately, deducts 0.25 USDT (0.50%) fee upfront, and unlocks unsold 30.00 USDT on removal', async () => {
    const sellerBefore = await request(app)
      .get('/v1/wallet')
      .set('Authorization', `Bearer ${seller1Token}`)
      .expect(200);
    const buyerBefore = await request(app)
      .get('/v1/wallet')
      .set('Authorization', `Bearer ${buyer1Token}`)
      .expect(200);

    // Rejects sell bids below 1 USDT
    await request(app)
      .post('/v1/bids')
      .set('Authorization', `Bearer ${seller1Token}`)
      .send({
        side: 'SELL',
        rate: '90.25',
        total_usdt: '0.5',
        payment_method_id: seller1UpiId,
      })
      .expect(422);

    const createAdRes = await request(app)
      .post('/v1/bids')
      .set('Authorization', `Bearer ${seller1Token}`)
      .send({
        side: 'SELL',
        rate: '90.25',
        total_usdt: '50',
        payment_method_id: seller1UpiId,
        payment_window_minutes: 15,
        expires_in_hours: 24,
      })
      .expect(201);

    expect(createAdRes.body.side).toBe('SELL');
    expect(createAdRes.body.status).toBe('ACTIVE');
    expect(createAdRes.body.locked_principal_usdt).toBe('50.00');
    expect(createAdRes.body.fee_deducted_usdt).toBe('0.25');

    const sellerAfterCreate = await request(app)
      .get('/v1/wallet')
      .set('Authorization', `Bearer ${seller1Token}`)
      .expect(200);
    expect(
      Number(sellerBefore.body.balances.available) - Number(sellerAfterCreate.body.balances.available)
    ).toBeCloseTo(50.25, 4);
    expect(
      Number(sellerAfterCreate.body.balances.reserved) - Number(sellerBefore.body.balances.reserved)
    ).toBeCloseTo(50, 4);

    // Buyer selects the locked SELL ad and buys 20 USDT using UPI
    const buyBook = await request(app)
      .get('/v1/bids?asset=USDT&fiat=INR&amount_usdt=20')
      .set('Authorization', `Bearer ${buyer1Token}`)
      .expect(200);
    const listed = (buyBook.body.bids as Array<{ id: string; side: string; escrow_locked: boolean }>).find(
      (b) => b.id === createAdRes.body.id
    );
    expect(listed).toBeTruthy();
    expect(listed!.side).toBe('SELL');
    expect(listed!.escrow_locked).toBe(true);

    const quoteRes = await request(app)
      .post('/v1/quotes')
      .set('Authorization', `Bearer ${buyer1Token}`)
      .send({ bid_id: createAdRes.body.id, quantity: '20' })
      .expect(201);
    expect(quoteRes.body.side).toBe('SELL');
    expect(quoteRes.body.role).toBe('BUYER');

    const orderRes = await request(app)
      .post('/v1/orders')
      .set('Authorization', `Bearer ${buyer1Token}`)
      .set('Idempotency-Key', `buy_ord_${Date.now()}`)
      .send({ quote_id: quoteRes.body.quote_id })
      .expect(202);
    await processOutboxForPayloadRef(orderRes.body.id, 'verify-buy-hold');

    const orderForBuyer = await request(app)
      .get(`/v1/orders/${orderRes.body.id}`)
      .set('Authorization', `Bearer ${buyer1Token}`)
      .expect(200);
    expect(orderForBuyer.body.role).toBe('BUYER');
    expect(orderForBuyer.body.state).toBe('AWAITING_PAYMENT');
    expect(orderForBuyer.body.bank_instructions?.beneficiary_name).toBe('Aarav Sharma');

    // Seller cannot cancel unilaterally
    await request(app)
      .post(`/v1/orders/${orderRes.body.id}/cancel`)
      .set('Authorization', `Bearer ${seller1Token}`)
      .set('Idempotency-Key', `seller_no_cancel_${Date.now()}`)
      .send({ reason: 'Seller attempts cancel', expected_version: orderForBuyer.body.version })
      .expect(403);

    // Buyer marks paid with sent declaration, payer method, UTR & PDF receipt — crypto stays strictly locked
    const paidRes = await request(app)
      .post(`/v1/orders/${orderRes.body.id}/paid`)
      .set('Authorization', `Bearer ${buyer1Token}`)
      .set('Idempotency-Key', `buy_paid_${Date.now()}`)
      .send({
        bank_ref: 'UTR9988776655',
        payer_method_id: buyer1UpiId,
        sent_declaration: true,
        expected_version: orderForBuyer.body.version,
      })
      .expect(200);
    expect(paidRes.body.state).toBe('PAID_CLAIMED');

    const fakePdf = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF');
    const proofUp = await request(app)
      .post(`/v1/orders/${orderRes.body.id}/payment-proof`)
      .set('Authorization', `Bearer ${buyer1Token}`)
      .attach('file', fakePdf, { filename: 'upi-receipt.pdf', contentType: 'application/pdf' })
      .expect(201);
    expect(proofUp.body.scan_state).toBe('CLEAN');

    // Support and unrelated users receive 403 on payment proof download
    await request(app)
      .get(`/v1/orders/${orderRes.body.id}/payment-proof/${proofUp.body.proof_id}`)
      .set('Authorization', `Bearer ${supportToken}`)
      .expect(403);
    await request(app)
      .get(`/v1/orders/${orderRes.body.id}/payment-proof/${proofUp.body.proof_id}`)
      .set('Authorization', `Bearer ${seller2Token}`)
      .expect(403);

    // Seller verifies receipt + 2FA release -> double-click idempotent release
    const chalRes = await request(app)
      .post('/v1/auth/challenges')
      .set('Authorization', `Bearer ${seller1Token}`)
      .send({
        purpose: 'RELEASE_ORDER',
        order_id: orderRes.body.id,
        method: 'TOTP',
        verification_code: '123456',
      })
      .expect(201);

    const releaseKey = `buy_rel_${Date.now()}`;
    const releaseBody = {
      challenge_id: chalRes.body.challenge_id,
      expected_version: paidRes.body.version,
      confirmed_settled_amount: true,
      confirmed_payer_match: true,
    };

    const [rel1, rel2] = await Promise.all([
      request(app)
        .post(`/v1/orders/${orderRes.body.id}/release`)
        .set('Authorization', `Bearer ${seller1Token}`)
        .set('Idempotency-Key', releaseKey)
        .send(releaseBody),
      request(app)
        .post(`/v1/orders/${orderRes.body.id}/release`)
        .set('Authorization', `Bearer ${seller1Token}`)
        .set('Idempotency-Key', releaseKey)
        .send(releaseBody),
    ]);
    expect([rel1.status, rel2.status]).toContain(200);
    expect([200, 409]).toContain(rel1.status);
    expect([200, 409]).toContain(rel2.status);

    await request(app)
      .post(`/v1/orders/${orderRes.body.id}/release`)
      .set('Authorization', `Bearer ${seller1Token}`)
      .set('Idempotency-Key', releaseKey)
      .send({ ...releaseBody, confirmed_payer_match: false })
      .expect(409);

    await processOutboxForPayloadRef(orderRes.body.id, 'verify-buy-release');

    const buyerAfter = await request(app)
      .get('/v1/wallet')
      .set('Authorization', `Bearer ${buyer1Token}`)
      .expect(200);
    const sellerAfterRelease = await request(app)
      .get('/v1/wallet')
      .set('Authorization', `Bearer ${seller1Token}`)
      .expect(200);

    // Buyer receives 19.90 USDT (0.50% = 0.10 USDT buyer fee deducted on release); seller AVAILABLE unchanged and RESERVED drops by 20.00
    expect(Number(buyerAfter.body.balances.available) - Number(buyerBefore.body.balances.available)).toBeCloseTo(19.9, 4);
    expect(Number(sellerAfterRelease.body.balances.available)).toBeCloseTo(
      Number(sellerAfterCreate.body.balances.available),
      4
    );
    expect(
      Number(sellerAfterCreate.body.balances.reserved) - Number(sellerAfterRelease.body.balances.reserved)
    ).toBeCloseTo(20, 4);

    // Remove remaining bid -> unlocks unsold 30.00 USDT back to seller's AVAILABLE balance
    const delRes = await request(app)
      .delete(`/v1/bids/${createAdRes.body.id}`)
      .set('Authorization', `Bearer ${seller1Token}`)
      .expect(200);
    expect(delRes.body.unlocked_usdt).toBe('30.00');

    const sellerAfterRemove = await request(app)
      .get('/v1/wallet')
      .set('Authorization', `Bearer ${seller1Token}`)
      .expect(200);
    expect(
      Number(sellerAfterRemove.body.balances.available) - Number(sellerAfterRelease.body.balances.available)
    ).toBeCloseTo(30, 4);
  });

  it('5. Concurrent race: two buyers taking the last 20 USDT of a locked SELL bid -> [202, 409]', async () => {
    const raceAd = await request(app)
      .post('/v1/bids')
      .set('Authorization', `Bearer ${seller1Token}`)
      .send({
        side: 'SELL',
        rate: '90.00',
        total_usdt: '20',
        min_inr: '1000',
        max_inr: '2000',
        payment_method_id: seller1UpiId,
      })
      .expect(201);

    const [q1, q2] = await Promise.all([
      request(app)
        .post('/v1/quotes')
        .set('Authorization', `Bearer ${buyer1Token}`)
        .send({ bid_id: raceAd.body.id, quantity: '20' })
        .expect(201),
      request(app)
        .post('/v1/quotes')
        .set('Authorization', `Bearer ${buyer2Token}`)
        .send({ bid_id: raceAd.body.id, quantity: '20' })
        .expect(201),
    ]);

    const [r1, r2] = await Promise.all([
      request(app)
        .post('/v1/orders')
        .set('Authorization', `Bearer ${buyer1Token}`)
        .set('Idempotency-Key', `race_1_${Date.now()}`)
        .send({ quote_id: q1.body.quote_id }),
      request(app)
        .post('/v1/orders')
        .set('Authorization', `Bearer ${buyer2Token}`)
        .set('Idempotency-Key', `race_2_${Date.now()}`)
        .send({ quote_id: q2.body.quote_id }),
    ]);

    expect([r1.status, r2.status].sort()).toEqual([202, 409]);

    const winner = r1.status === 202 ? r1.body : r2.body;
    const winnerToken = r1.status === 202 ? buyer1Token : buyer2Token;
    await processOutboxForPayloadRef(winner.id, 'verify-race');

    const ord = await prisma.order.findUniqueOrThrow({ where: { id: winner.id } });
    const revRes = await request(app)
      .post(`/v1/orders/${ord.id}/cancel`)
      .set('Authorization', `Bearer ${winnerToken}`)
      .set('Idempotency-Key', `race_cancel_${Date.now()}`)
      .send({ reason: 'Cleanup race test', expected_version: ord.version })
      .expect(200);
    expect(revRes.body.state).toBe('PAYMENT_REVIEW');

    // SUPPORT cannot unlock from PAYMENT_REVIEW
    await request(app)
      .post(`/v1/ops/orders/${ord.id}/no-payment-unlock`)
      .set('Authorization', `Bearer ${supportToken}`)
      .send({ check_notes: 'Unauthorized unlock attempt', expected_version: revRes.body.version })
      .expect(403);

    // ADMIN documented no-payment check unlocks -> UNLOCK_PENDING -> CANCELLED
    await request(app)
      .post(`/v1/ops/orders/${ord.id}/no-payment-unlock`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ check_notes: 'Verified no credit received on UPI rail for cleanup test', expected_version: revRes.body.version })
      .expect(200);
    await processOutboxForPayloadRef(ord.id, 'verify-race-unlock');

    // Clean up locked race ad so seller balance stays clean
    await request(app)
      .delete(`/v1/bids/${raceAd.body.id}`)
      .set('Authorization', `Bearer ${seller1Token}`)
      .expect(200);
  });

  it('6. Replaying the same signed custody deposit webhook 3x credits the balance exactly once', async () => {
    const depAddrRes = await request(app)
      .post('/v1/wallet/deposit-address')
      .set('Authorization', `Bearer ${seller1Token}`)
      .expect(200);
    const txHash = crypto.randomBytes(32).toString('hex');
    const cfg = await prisma.platformConfig.findFirstOrThrow({ where: { status: 'ACTIVE' } });
    const ts = String(Math.floor(Date.now() / 1000));

    for (let i = 1; i <= 3; i++) {
      const payload = JSON.stringify({
        event_id: `evt_replay_${txHash}_${i}`,
        provider: 'CUSTODY_WEBHOOK',
        chain: cfg.enabledNetwork,
        tx_hash: txHash,
        event_index: 0,
        token_contract: cfg.tokenContract,
        to_address: depAddrRes.body.address,
        amount_usdt: '10.00',
        confirmations: cfg.requiredConfirmations,
      });
      const sig = signHmacSha256(env.CUSTODY_WEBHOOK_SECRET, `${ts}.${payload}`);
      await request(app)
        .post('/v1/webhooks/custody')
        .set('content-type', 'application/json')
        .set('x-webhook-timestamp', ts)
        .set('x-webhook-signature', sig)
        .send(payload)
        .expect(200);
    }

    const depositsForHash = await prisma.depositTransaction.findMany({ where: { txHash } });
    expect(depositsForHash).toHaveLength(1);
    expect(depositsForHash[0].units).toBe(10_000_000n);
    const depositJournals = await prisma.journal.findMany({
      where: { depositId: depositsForHash[0].id },
      include: { postings: true },
    });
    expect(depositJournals.map((j) => j.kind).sort()).toEqual(['DEPOSIT_CONFIRMED', 'DEPOSIT_DETECTED']);
    for (const j of depositJournals) {
      expect(j.postings.reduce((acc, p) => acc + p.signedUnits, 0n)).toBe(0n);
    }
  });

  it('7. RBAC, signed Reverse Penny Drop webhook, bad TRON checksum, logins, forbidden terms, privacy, and balanced ledger', async () => {
    // SUPPORT cannot access treasury
    await request(app)
      .get('/v1/ops/treasury')
      .set('Authorization', `Bearer ${supportToken}`)
      .expect(403);

    // Sandbox simulator/mock endpoints are removed
    await request(app)
      .post('/v1/wallet/simulate-deposit')
      .set('Authorization', `Bearer ${seller1Token}`)
      .send({ amount_usdt: '10.00' })
      .expect(404);
    await request(app)
      .post('/v1/mock/bank-verify')
      .set('Authorization', `Bearer ${seller1Token}`)
      .send({ verification_id: 'RPD-TEST' })
      .expect(404);

    // Reverse Penny Drop QR init + signed webhook verify
    const initRes = await request(app)
      .post('/v1/payment-methods/verify-init')
      .set('Authorization', `Bearer ${seller1Token}`)
      .send({ method_type: 'UPI', beneficiary_name: 'Aarav Sharma' })
      .expect(201);
    expect(initRes.body.verification_id).toMatch(/^RPD-/);

    const ts = String(Math.floor(Date.now() / 1000));
    const rpdPayload = JSON.stringify({
      event_id: `evt_rpd_${initRes.body.verification_id}`,
      verification_id: initRes.body.verification_id,
      status: 'VERIFIED',
      registered_name: 'Aarav Sharma',
      upi: 'aarav.rpd@okhdfcbank',
    });
    const rpdSig = signHmacSha256(env.KYC_WEBHOOK_SECRET, `${ts}.${rpdPayload}`);
    const verifyRes = await request(app)
      .post('/v1/webhooks/bank-verification')
      .set('content-type', 'application/json')
      .set('x-webhook-timestamp', ts)
      .set('x-webhook-signature', rpdSig)
      .send(rpdPayload)
      .expect(200);
    expect(verifyRes.body.status).toBe('VERIFIED');

    // Bad TRON Base58Check address rejected
    const chal = await request(app)
      .post('/v1/auth/challenges')
      .set('Authorization', `Bearer ${seller1Token}`)
      .send({ purpose: 'WITHDRAWAL', method: 'TOTP', verification_code: '123456' })
      .expect(201);
    await request(app)
      .post('/v1/withdrawals')
      .set('Authorization', `Bearer ${seller1Token}`)
      .set('Idempotency-Key', `bad_tron_${Date.now()}`)
      .send({
        address: 'TInvalidChecksum11111111111111111111',
        network: 'TRON_TRC20',
        units: '10.00',
        challenge_id: chal.body.challenge_id,
      })
      .expect(422);

    // Configured demo user and admin logins work when env credentials are provided
    const demoUserPw = process.env.TEST_DEMO_USER_PASSWORD;
    const adminPw = process.env.TEST_ADMIN_PASSWORD;
    if (demoUserPw) {
      await request(app)
        .post('/v1/auth/login')
        .send({ identifier: 'user@user.com', password: demoUserPw })
        .expect(200);
    }
    if (adminPw) {
      await request(app)
        .post('/v1/ops/auth/login')
        .send({ email: 'admin@admin.com', password: adminPw })
        .expect(200);
    }

    // Ambiguous quote (both quantity and targetInr) rejected
    await request(app)
      .post('/v1/quotes')
      .set('Authorization', `Bearer ${buyer1Token}`)
      .send({ bid_id: 'SELL-RIYA-9035-UPI', quantity: '20', targetInr: '1800' })
      .expect(422);

    // Forbidden off-platform terms rejected
    await request(app)
      .post('/v1/bids')
      .set('Authorization', `Bearer ${seller1Token}`)
      .send({
        side: 'SELL',
        rate: '90.00',
        total_usdt: '20',
        min_inr: '1000',
        max_inr: '2000',
        payment_method_id: seller1UpiId,
        terms: 'Contact me on Telegram @scam or WhatsApp',
      })
      .expect(422);

    // Public merchant profile hides legal name & bank details
    const merch = await request(app).get('/v1/merchants/USR-MERCHANT1').expect(200);
    expect(merch.body.merchant.alias).toBeTruthy();
    expect(JSON.stringify(merch.body)).not.toContain('Riya Kapoor');
    expect(JSON.stringify(merch.body)).not.toContain('okaxis');

    // Every Journal sums to 0 per asset
    const unbalanced = await prisma.$queryRaw<Array<{ journalId: string }>>`
      SELECT "journalId" FROM "Posting"
      GROUP BY "journalId", "asset"
      HAVING SUM("signedUnits") <> 0
    `;
    expect(unbalanced).toHaveLength(0);
  });
});
