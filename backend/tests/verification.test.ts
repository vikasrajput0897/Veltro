import crypto from 'node:crypto';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { prisma } from '../src/db/prisma.js';
import { processOutboxForPayloadRef } from '../src/modules/outbox.js';

/**
 * Full Express HTTP + PostgreSQL Verification Checklist (Section 5.3).
 * Requires live PostgreSQL + seeded database:
 *   docker compose up -d && npm run db:migrate && npm run db:seed && npm run test:verification
 */
describe('Section 5.3 Verification Checklist (HTTP + PostgreSQL)', () => {
  const app = createApp();
  let seller1Token = '';
  let seller2Token = '';
  let buyer1Token = '';
  let pendingToken = '';
  let supportToken = '';

  beforeAll(async () => {
    await prisma.$queryRaw`SELECT 1`;

    const loginMember = async (phone: string) => {
      const res = await request(app)
        .post('/v1/auth/login')
        .send({ phone, password: 'DemoPass@2026' })
        .expect(200);
      return res.body.access_token as string;
    };

    const [s1, s2, b1, pend, staffLogin] = await Promise.all([
      loginMember('+919876543210'),
      loginMember('+919876543213'),
      loginMember('+919876543211'),
      loginMember('+919876543212'),
      request(app)
        .post('/v1/ops/auth/login')
        .send({ email: 'support@veltro.exchange', password: 'StaffPass@2026' })
        .expect(200),
    ]);
    seller1Token = s1;
    seller2Token = s2;
    buyer1Token = b1;
    pendingToken = pend;
    supportToken = staffLogin.body.access_token as string;
  }, 45_000);

  it('1. Pending KYC user receives 403 KYC_REQUIRED when attempting to trade', async () => {
    const bidsRes = await request(app)
      .get('/v1/bids?asset=USDT&fiat=INR&side=buy')
      .set('Authorization', `Bearer ${pendingToken}`)
      .expect(200);
    const bidId = bidsRes.body.bids[0].id as string;

    const quoteRes = await request(app)
      .post('/v1/quotes')
      .set('Authorization', `Bearer ${pendingToken}`)
      .send({ bid_id: bidId, quantity: '100' })
      .expect(403);
    expect(quoteRes.body.code).toBe('KYC_REQUIRED');
  });

  it('2. Insufficient balance (100.49 USDT for 100 USDT + 0.50 fee) fails before reservation', async () => {
    const res = await request(app)
      .post('/v1/quotes')
      .set('Authorization', `Bearer ${seller2Token}`)
      .send({ bid_id: 'BID-PRIYA-90-UPI', quantity: '100' })
      .expect(422);
    expect(res.body.code).toBe('INSUFFICIENT_BALANCE');
  });

  it('3. Concurrent race: two sellers trying to take the last 100 USDT of a bid -> only ONE succeeds', async () => {
    const buyer = await prisma.user.findUniqueOrThrow({ where: { phone: '+919876543211' } });
    const pm = await prisma.paymentMethod.findFirstOrThrow({
      where: { ownerId: buyer.id, methodType: 'UPI', status: 'ACTIVE' },
    });

    const raceBid = await prisma.bid.create({
      data: {
        publicBidId: `BID-RACE-${Date.now()}`,
        buyerId: buyer.id,
        rate: '90.0000',
        totalUnits: 100_000_000n,
        remainingUnits: 100_000_000n,
        minPaise: 100_000n,
        maxPaise: 1_500_000n,
        paymentMethodId: pm.id,
        paymentMethodType: 'UPI',
        status: 'ACTIVE',
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });

    const [q1, q2] = await Promise.all([
      request(app)
        .post('/v1/quotes')
        .set('Authorization', `Bearer ${seller1Token}`)
        .send({ bid_id: raceBid.id, quantity: '100' })
        .expect(201),
      request(app)
        .post('/v1/quotes')
        .set('Authorization', `Bearer ${seller1Token}`)
        .send({ bid_id: raceBid.id, quantity: '100' })
        .expect(201),
    ]);

    const [r1, r2] = await Promise.all([
      request(app)
        .post('/v1/orders')
        .set('Authorization', `Bearer ${seller1Token}`)
        .set('Idempotency-Key', `race_1_${Date.now()}`)
        .send({ quote_id: q1.body.quote_id }),
      request(app)
        .post('/v1/orders')
        .set('Authorization', `Bearer ${seller1Token}`)
        .set('Idempotency-Key', `race_2_${Date.now()}`)
        .send({ quote_id: q2.body.quote_id }),
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([202, 409]);

    const winner = r1.status === 202 ? r1.body : r2.body;
    await processOutboxForPayloadRef(winner.id, 'verify-race');

    const ord = await prisma.order.findUniqueOrThrow({ where: { id: winner.id } });
    await request(app)
      .post(`/v1/orders/${ord.id}/cancel`)
      .set('Authorization', `Bearer ${buyer1Token}`)
      .set('Idempotency-Key', `race_cancel_${Date.now()}`)
      .send({ reason: 'Cleanup race test', expected_version: ord.version })
      .expect(200);
  });

  it('4. Replaying the same deposit callback 3x credits the balance exactly once', async () => {
    const txHash = crypto.randomBytes(32).toString('hex');
    for (let i = 1; i <= 3; i++) {
      await request(app)
        .post('/v1/wallet/simulate-deposit')
        .set('Authorization', `Bearer ${seller1Token}`)
        .set('Idempotency-Key', `dep_replay_${txHash}_${i}`)
        .send({ amount_usdt: '10.00', mode: 'CONFIRMED', tx_hash: txHash, event_index: 0 })
        .expect(201);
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
    const confirmedJournal = depositJournals.find((j) => j.kind === 'DEPOSIT_CONFIRMED')!;
    const availCredit = confirmedJournal.postings.filter((p) => p.signedUnits === 10_000_000n);
    expect(availCredit.length).toBeGreaterThanOrEqual(1);
  });

  it('5. Double-clicking Release credits buyer once, enforces Idempotency-Key 409 conflict, and keeps Journals balanced to 0', async () => {
    const quoteRes = await request(app)
      .post('/v1/quotes')
      .set('Authorization', `Bearer ${seller1Token}`)
      .send({ bid_id: 'BID-PRIYA-90-UPI', quantity: '20' })
      .expect(201);

    const ordRes = await request(app)
      .post('/v1/orders')
      .set('Authorization', `Bearer ${seller1Token}`)
      .set('Idempotency-Key', `ord_rel_${Date.now()}`)
      .send({ quote_id: quoteRes.body.quote_id })
      .expect(202);
    expect(ordRes.body.state).toBe('RESERVING');

    await processOutboxForPayloadRef(ordRes.body.id, 'verify-release-hold');

    const detail = await request(app)
      .get(`/v1/orders/${ordRes.body.id}`)
      .set('Authorization', `Bearer ${seller1Token}`)
      .expect(200);
    expect(detail.body.state).toBe('AWAITING_PAYMENT');

    const paidRes = await request(app)
      .post(`/v1/orders/${ordRes.body.id}/paid`)
      .set('Authorization', `Bearer ${buyer1Token}`)
      .set('Idempotency-Key', `paid_${Date.now()}`)
      .send({ bank_ref: 'UTR5544332211', expected_version: detail.body.version })
      .expect(200);
    expect(paidRes.body.state).toBe('PAYMENT_REPORTED');

    const chalRes = await request(app)
      .post('/v1/auth/challenges')
      .set('Authorization', `Bearer ${seller1Token}`)
      .send({
        purpose: 'RELEASE_ORDER',
        order_id: ordRes.body.id,
        method: 'TOTP',
        verification_code: '123456',
      })
      .expect(201);

    const releaseKey = `rel_idem_${Date.now()}`;
    const releaseBody = {
      challenge_id: chalRes.body.challenge_id,
      expected_version: paidRes.body.version,
      confirmed_settled_amount: true,
      confirmed_payer_match: true,
    };

    const buyerBefore = await request(app)
      .get('/v1/wallet')
      .set('Authorization', `Bearer ${buyer1Token}`)
      .expect(200);

    // Double-click Release with identical Idempotency-Key: one succeeds (200), the other either replays (200) or gets in-flight lock (409)
    const [rel1, rel2] = await Promise.all([
      request(app)
        .post(`/v1/orders/${ordRes.body.id}/release`)
        .set('Authorization', `Bearer ${seller1Token}`)
        .set('Idempotency-Key', releaseKey)
        .send(releaseBody),
      request(app)
        .post(`/v1/orders/${ordRes.body.id}/release`)
        .set('Authorization', `Bearer ${seller1Token}`)
        .set('Idempotency-Key', releaseKey)
        .send(releaseBody),
    ]);
    expect([rel1.status, rel2.status]).toContain(200);
    expect([200, 409]).toContain(rel1.status);
    expect([200, 409]).toContain(rel2.status);

    // Changed body with same Idempotency-Key must return 409 Conflict
    await request(app)
      .post(`/v1/orders/${ordRes.body.id}/release`)
      .set('Authorization', `Bearer ${seller1Token}`)
      .set('Idempotency-Key', releaseKey)
      .send({ ...releaseBody, confirmed_payer_match: false })
      .expect(409);

    await processOutboxForPayloadRef(ordRes.body.id, 'verify-release-settle');

    const buyerAfter = await request(app)
      .get('/v1/wallet')
      .set('Authorization', `Bearer ${buyer1Token}`)
      .expect(200);
    expect(
      Number(buyerAfter.body.balances.available) - Number(buyerBefore.body.balances.available)
    ).toBeCloseTo(20, 4);

    // Every journal sums to 0 per asset
    const unbalanced = await prisma.$queryRaw<Array<{ journalId: string }>>`
      SELECT "journalId" FROM "Posting"
      GROUP BY "journalId", "asset"
      HAVING SUM("signedUnits") <> 0
    `;
    expect(unbalanced).toHaveLength(0);
  });

  it('6. SUPPORT user calling treasury endpoints receives 403', async () => {
    await request(app)
      .get('/v1/ops/treasury')
      .set('Authorization', `Bearer ${supportToken}`)
      .expect(403);
  });

  it('7. Reverse Penny Drop QR init + webhook/mock verification creates active versioned PaymentMethod and rejects bad TRON checksums', async () => {
    const initRes = await request(app)
      .post('/v1/payment-methods/verify-init')
      .set('Authorization', `Bearer ${seller1Token}`)
      .send({ method_type: 'UPI', beneficiary_name: 'Aarav Sharma' })
      .expect(201);
    expect(initRes.body.verification_id).toMatch(/^RPD-/);
    expect(initRes.body.qr_data_url).toContain('data:image/png;base64,');

    const verifyRes = await request(app)
      .post('/v1/mock/bank-verify')
      .set('Authorization', `Bearer ${seller1Token}`)
      .send({
        verification_id: initRes.body.verification_id,
        registered_name: 'Aarav Sharma',
        upi: 'aarav.rpd@okhdfcbank',
      })
      .expect(200);
    expect(verifyRes.body.status).toBe('VERIFIED');
    expect(verifyRes.body.payment_method.status).toBe('ACTIVE');

    // Corrupted TRON Base58Check address fails validation cleanly (422)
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

    // Ops providers summary returns configured providers
    const provRes = await request(app)
      .get('/v1/ops/providers')
      .set('Authorization', `Bearer ${supportToken}`)
      .expect(200);
    expect(provRes.body.providers.bank_verification.mode).toBe('REVERSE_PENNY_DROP');
  });

  it('8. Supports requested user@user.com (member) and admin@admin.com (ops admin) logins', async () => {
    const userRes = await request(app)
      .post('/v1/auth/login')
      .send({ identifier: 'user@user.com', password: 'user@123' })
      .expect(200);
    expect(userRes.body.user.kyc_status).toBe('APPROVED');
    expect(userRes.body.access_token).toBeTruthy();

    const adminRes = await request(app)
      .post('/v1/ops/auth/login')
      .send({ email: 'admin@admin.com', password: 'admin@123' })
      .expect(200);
    expect(adminRes.body.staff.role).toBe('ADMIN');
    expect(adminRes.body.access_token).toBeTruthy();
  });

  it('9. Binance P2P Buy USDT flow: seller lists SELL ad, buyer creates quote/order, reports UTR, and seller releases USDT to buyer', async () => {
    const sellerWalletBefore = await request(app)
      .get('/v1/wallet')
      .set('Authorization', `Bearer ${seller1Token}`)
      .expect(200);
    const buyerWalletBefore = await request(app)
      .get('/v1/wallet')
      .set('Authorization', `Bearer ${buyer1Token}`)
      .expect(200);

    const pmRes = await request(app)
      .get('/v1/payment-methods')
      .set('Authorization', `Bearer ${seller1Token}`)
      .expect(200);
    const sellerUpi = (pmRes.body.payment_methods as Array<{ id: string; method_type: string; status: string }>).find(
      (m) => m.method_type === 'UPI' && m.status === 'ACTIVE'
    );
    expect(sellerUpi).toBeTruthy();

    const createAdRes = await request(app)
      .post('/v1/bids')
      .set('Authorization', `Bearer ${seller1Token}`)
      .send({
        side: 'SELL',
        rate: '90.25',
        total_usdt: '50',
        min_inr: '1000',
        max_inr: '10000',
        payment_method_id: sellerUpi!.id,
        payment_window_minutes: 15,
        expires_in_hours: 24,
      })
      .expect(201);
    expect(createAdRes.body.side).toBe('SELL');

    const buyBook = await request(app)
      .get('/v1/bids?asset=USDT&fiat=INR&side=sell&amount_usdt=20')
      .set('Authorization', `Bearer ${buyer1Token}`)
      .expect(200);
    const listed = (buyBook.body.bids as Array<{ id: string; side: string }>).find(
      (b) => b.id === createAdRes.body.id
    );
    expect(listed).toBeTruthy();
    expect(listed!.side).toBe('SELL');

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

    await request(app)
      .post(`/v1/orders/${orderRes.body.id}/paid`)
      .set('Authorization', `Bearer ${buyer1Token}`)
      .set('Idempotency-Key', `buy_paid_${Date.now()}`)
      .send({ bank_ref: 'UTR9988776655', expected_version: orderForBuyer.body.version })
      .expect(200);

    // Buyer shares encrypted payment proof receipt (PDF magic bytes)
    const fakePdf = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF');
    const proofUp = await request(app)
      .post(`/v1/orders/${orderRes.body.id}/payment-proof`)
      .set('Authorization', `Bearer ${buyer1Token}`)
      .attach('file', fakePdf, { filename: 'upi-receipt.pdf', contentType: 'application/pdf' })
      .expect(201);
    expect(proofUp.body.filename).toBe('upi-receipt.pdf');
    expect(proofUp.body.scan_state).toBe('CLEAN');

    const orderForSeller = await request(app)
      .get(`/v1/orders/${orderRes.body.id}`)
      .set('Authorization', `Bearer ${seller1Token}`)
      .expect(200);
    expect(orderForSeller.body.role).toBe('SELLER');
    expect(orderForSeller.body.state).toBe('PAYMENT_REPORTED');
    expect(orderForSeller.body.payment_proofs).toHaveLength(1);

    // Seller and Admin can download decrypted proof; Support and unrelated users receive 403
    const sellerDl = await request(app)
      .get(`/v1/orders/${orderRes.body.id}/payment-proof/${proofUp.body.proof_id}`)
      .set('Authorization', `Bearer ${seller1Token}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect((sellerDl.body as Buffer).toString('utf8')).toContain('%PDF-1.4');

    const supportDl = await request(app)
      .get(`/v1/orders/${orderRes.body.id}/payment-proof/${proofUp.body.proof_id}`)
      .set('Authorization', `Bearer ${supportToken}`)
      .expect(403);
    expect(supportDl.body.code).toBe('FORBIDDEN_ROLE');

    await request(app)
      .get(`/v1/orders/${orderRes.body.id}/payment-proof/${proofUp.body.proof_id}`)
      .set('Authorization', `Bearer ${seller2Token}`)
      .expect(403);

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

    await request(app)
      .post(`/v1/orders/${orderRes.body.id}/release`)
      .set('Authorization', `Bearer ${seller1Token}`)
      .set('Idempotency-Key', `buy_rel_${Date.now()}`)
      .send({
        challenge_id: chalRes.body.challenge_id,
        expected_version: orderForSeller.body.version,
        confirmed_settled_amount: true,
        confirmed_payer_match: true,
      })
      .expect(200);
    await processOutboxForPayloadRef(orderRes.body.id, 'verify-buy-release');

    const buyerWalletAfter = await request(app)
      .get('/v1/wallet')
      .set('Authorization', `Bearer ${buyer1Token}`)
      .expect(200);
    const sellerWalletAfter = await request(app)
      .get('/v1/wallet')
      .set('Authorization', `Bearer ${seller1Token}`)
      .expect(200);

    expect(Number(buyerWalletAfter.body.balances.available) - Number(buyerWalletBefore.body.balances.available)).toBeCloseTo(20, 2);
    expect(Number(sellerWalletBefore.body.balances.available) - Number(sellerWalletAfter.body.balances.available)).toBeCloseTo(20.1, 2);

    await request(app)
      .patch(`/v1/bids/${createAdRes.body.id}`)
      .set('Authorization', `Bearer ${seller1Token}`)
      .send({ expected_version: createAdRes.body.version, status: 'CLOSED' })
      .expect(200);
  });
});
