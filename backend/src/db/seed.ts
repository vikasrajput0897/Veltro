import { PrismaClient } from '@prisma/client';
import { encryptString, generateTotpSecret, hashPassword, maskBankIdentifier } from '../security/crypto.js';
import { postBalancedJournal, systemAccountKey, userAccountKey } from '../domain/ledger.js';
import { getDefaultLaunchChecklist } from '../modules/config.js';
import { generateDeterministicTronDepositAddress } from '../modules/custody.js';

export async function seedDatabase(prisma: PrismaClient) {
  console.log('Seeding Veltro monorepo database...');

  await prisma.platformConfig.upsert({
    where: { version: 1 },
    update: {},
    create: {
      version: 1,
      sellerFeeBps: 50,
      withholdingBps: 0,
      withdrawalFeeUnits: 1_000_000n,
      minDepositUnits: 5_000_000n,
      requiredConfirmations: 19,
      enabledNetwork: 'TRON_TRC20',
      tokenContract: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
      enabledPaymentMethods: ['UPI', 'IMPS', 'NEFT'],
      tradingPaused: false,
      withdrawalsPaused: false,
      sandboxMode: true,
      liveTradingEnabled: false,
      taxConfigApproved: true,
      launchChecklistJson: getDefaultLaunchChecklist() as unknown as object,
      status: 'ACTIVE',
    },
  });

  const memberPw = hashPassword('DemoPass@2026');
  const staffPw = hashPassword('StaffPass@2026');
  const simpleUserPw = hashPassword('user@123');
  const simpleAdminPw = hashPassword('admin@123');

  const demoUser = await prisma.user.upsert({
    where: { phone: '+919900000001' },
    update: {
      email: 'user@user.com',
      passwordHash: simpleUserPw,
      role: 'BUYER',
      kycStatus: 'APPROVED',
      status: 'ACTIVE',
      totpEnabled: true,
      dailyExposurePaise: 500_000_00n,
      maxOpenOrders: 5,
      permittedMethods: ['UPI', 'IMPS', 'NEFT'],
    },
    create: {
      publicRef: 'USR-DEMO1',
      phone: '+919900000001',
      email: 'user@user.com',
      phoneVerified: true,
      passwordHash: simpleUserPw,
      displayName: 'Demo User',
      role: 'BUYER',
      kycStatus: 'APPROVED',
      status: 'ACTIVE',
      riskTier: 'LOW',
      totpSecretEnc: encryptString(generateTotpSecret()),
      totpEnabled: true,
      passkeyRegistered: true,
      dailyExposurePaise: 500_000_00n,
      maxOpenOrders: 5,
      permittedMethods: ['UPI', 'IMPS', 'NEFT'],
      consentVersion: '2026-12-v1',
    },
  });

  await prisma.user.upsert({
    where: { phone: '+919000000099' },
    update: {
      email: 'admin@admin.com',
      passwordHash: simpleAdminPw,
      role: 'ADMIN',
      kycStatus: 'APPROVED',
      status: 'ACTIVE',
    },
    create: {
      publicRef: 'STF-ADM-MAIN',
      phone: '+919000000099',
      email: 'admin@admin.com',
      phoneVerified: true,
      passwordHash: simpleAdminPw,
      displayName: 'Main Admin',
      role: 'ADMIN',
      kycStatus: 'APPROVED',
      status: 'ACTIVE',
      riskTier: 'LOW',
      consentVersion: '2026-12-v1',
    },
  });

  const seller1 = await prisma.user.upsert({
    where: { phone: '+919876543210' },
    update: {},
    create: {
      publicRef: 'USR-SELLER1',
      phone: '+919876543210',
      phoneVerified: true,
      passwordHash: memberPw,
      displayName: 'Aarav Sharma',
      role: 'MEMBER',
      kycStatus: 'APPROVED',
      status: 'ACTIVE',
      riskTier: 'LOW',
      totpSecretEnc: encryptString(generateTotpSecret()),
      totpEnabled: true,
      passkeyRegistered: true,
      consentVersion: '2026-12-v1',
    },
  });

  const buyer1 = await prisma.user.upsert({
    where: { phone: '+919876543211' },
    update: {},
    create: {
      publicRef: 'USR-BUYER1',
      phone: '+919876543211',
      phoneVerified: true,
      passwordHash: memberPw,
      displayName: 'Priya Nair',
      role: 'BUYER',
      kycStatus: 'APPROVED',
      status: 'ACTIVE',
      riskTier: 'LOW',
      totpSecretEnc: encryptString(generateTotpSecret()),
      totpEnabled: true,
      passkeyRegistered: true,
      dailyExposurePaise: 500_000_00n,
      maxOpenOrders: 5,
      permittedMethods: ['UPI', 'IMPS', 'NEFT'],
      consentVersion: '2026-12-v1',
    },
  });

  await prisma.user.upsert({
    where: { phone: '+919876543212' },
    update: {},
    create: {
      publicRef: 'USR-PENDING1',
      phone: '+919876543212',
      phoneVerified: true,
      passwordHash: memberPw,
      displayName: 'Rohan Verma',
      role: 'MEMBER',
      kycStatus: 'PENDING',
      status: 'ACTIVE',
      riskTier: 'LOW',
      totpSecretEnc: encryptString(generateTotpSecret()),
      consentVersion: '2026-12-v1',
    },
  });

  const seller2 = await prisma.user.upsert({
    where: { phone: '+919876543213' },
    update: {},
    create: {
      publicRef: 'USR-SELLER2',
      phone: '+919876543213',
      phoneVerified: true,
      passwordHash: memberPw,
      displayName: 'Meera Patel',
      role: 'MEMBER',
      kycStatus: 'APPROVED',
      status: 'ACTIVE',
      riskTier: 'LOW',
      totpSecretEnc: encryptString(generateTotpSecret()),
      totpEnabled: true,
      passkeyRegistered: true,
      consentVersion: '2026-12-v1',
    },
  });

  const buyer2 = await prisma.user.upsert({
    where: { phone: '+919876543214' },
    update: {},
    create: {
      publicRef: 'USR-BUYER2',
      phone: '+919876543214',
      phoneVerified: true,
      passwordHash: memberPw,
      displayName: 'Vikram Rao',
      role: 'BUYER',
      kycStatus: 'APPROVED',
      status: 'ACTIVE',
      riskTier: 'LOW',
      totpSecretEnc: encryptString(generateTotpSecret()),
      dailyExposurePaise: 250_000_00n,
      maxOpenOrders: 3,
      permittedMethods: ['UPI', 'IMPS'],
      consentVersion: '2026-12-v1',
    },
  });

  const merchant1 = await prisma.user.upsert({
    where: { phone: '+919876543215' },
    update: {},
    create: {
      publicRef: 'USR-MERCHANT1',
      phone: '+919876543215',
      phoneVerified: true,
      passwordHash: memberPw,
      displayName: 'Riya Kapoor',
      role: 'MEMBER',
      kycStatus: 'APPROVED',
      status: 'ACTIVE',
      riskTier: 'LOW',
      totpSecretEnc: encryptString(generateTotpSecret()),
      totpEnabled: true,
      passkeyRegistered: true,
      consentVersion: '2026-12-v1',
    },
  });

  const staffList = [
    { ref: 'STF-SUP-01', phone: '+919000000001', email: 'support@veltro.exchange', name: 'Ananya (Support)', role: 'SUPPORT' as const },
    { ref: 'STF-CMP-01', phone: '+919000000002', email: 'compliance@veltro.exchange', name: 'Karan (Compliance)', role: 'COMPLIANCE' as const },
    { ref: 'STF-TRS-01', phone: '+919000000003', email: 'treasury@veltro.exchange', name: 'Neha (Treasury)', role: 'TREASURY' as const },
    { ref: 'STF-ADM-01', phone: '+919000000004', email: 'admin@veltro.exchange', name: 'Siddharth (Admin)', role: 'ADMIN' as const },
  ];

  for (const s of staffList) {
    await prisma.user.upsert({
      where: { phone: s.phone },
      update: { email: s.email },
      create: {
        publicRef: s.ref,
        phone: s.phone,
        email: s.email,
        phoneVerified: true,
        passwordHash: staffPw,
        displayName: s.name,
        role: s.role,
        kycStatus: 'APPROVED',
        status: 'ACTIVE',
        riskTier: 'LOW',
        consentVersion: '2026-12-v1',
      },
    });
  }

  for (const u of [demoUser, seller1, buyer1, seller2, buyer2, merchant1]) {
    const ref = `KYC-${u.publicRef}`;
    await prisma.kycCheck.upsert({
      where: { providerRef: ref },
      update: {},
      create: { userId: u.id, provider: 'SANDBOX_KYC', providerRef: ref, decision: 'APPROVED', verifiedLegalName: u.displayName, decidedAt: new Date() },
    });
  }

  await prisma.paymentMethod.upsert({
    where: { providerToken: 'PM-DEMO1-UPI' },
    update: {},
    create: {
      ownerId: demoUser.id,
      methodType: 'UPI',
      beneficiaryName: 'Demo User',
      maskedAccount: maskBankIdentifier('demo.user@okicici', 'UPI'),
      accountDetailsEnc: encryptString('demo.user@okicici'),
      providerToken: 'PM-DEMO1-UPI',
      nameMatchScore: 100,
      version: 1,
      status: 'ACTIVE',
    },
  });

  await prisma.paymentMethod.upsert({
    where: { providerToken: 'PM-DEMO1-IMPS' },
    update: {},
    create: {
      ownerId: demoUser.id,
      methodType: 'IMPS',
      beneficiaryName: 'Demo User',
      maskedAccount: 'HDFC ****1001',
      accountDetailsEnc: encryptString('HDFC0000240 / 50100482911001'),
      providerToken: 'PM-DEMO1-IMPS',
      nameMatchScore: 100,
      version: 1,
      status: 'ACTIVE',
    },
  });

  const seller1Upi = await prisma.paymentMethod.upsert({
    where: { providerToken: 'PM-SELLER1-UPI' },
    update: {},
    create: {
      ownerId: seller1.id,
      methodType: 'UPI',
      beneficiaryName: 'Aarav Sharma',
      maskedAccount: maskBankIdentifier('aarav.sharma@okicici', 'UPI'),
      accountDetailsEnc: encryptString('aarav.sharma@okicici'),
      providerToken: 'PM-SELLER1-UPI',
      nameMatchScore: 100,
      version: 1,
      status: 'ACTIVE',
    },
  });

  const merchant1Upi = await prisma.paymentMethod.upsert({
    where: { providerToken: 'PM-MERCHANT1-UPI' },
    update: {},
    create: {
      ownerId: merchant1.id,
      methodType: 'UPI',
      beneficiaryName: 'Riya Kapoor',
      maskedAccount: maskBankIdentifier('riya.kapoor@okaxis', 'UPI'),
      accountDetailsEnc: encryptString('riya.kapoor@okaxis'),
      providerToken: 'PM-MERCHANT1-UPI',
      nameMatchScore: 100,
      version: 1,
      status: 'ACTIVE',
    },
  });

  const merchant1Imps = await prisma.paymentMethod.upsert({
    where: { providerToken: 'PM-MERCHANT1-IMPS' },
    update: {},
    create: {
      ownerId: merchant1.id,
      methodType: 'IMPS',
      beneficiaryName: 'Riya Kapoor',
      maskedAccount: 'SBIN ****3310',
      accountDetailsEnc: encryptString('SBIN0001122 / 204910383310'),
      providerToken: 'PM-MERCHANT1-IMPS',
      nameMatchScore: 100,
      version: 1,
      status: 'ACTIVE',
    },
  });

  await prisma.paymentMethod.upsert({
    where: { providerToken: 'PM-SELLER1-IMPS' },
    update: {},
    create: {
      ownerId: seller1.id,
      methodType: 'IMPS',
      beneficiaryName: 'Aarav Sharma',
      maskedAccount: 'HDFC ****4821',
      accountDetailsEnc: encryptString('HDFC0000240 / 50100482914821'),
      providerToken: 'PM-SELLER1-IMPS',
      nameMatchScore: 100,
      version: 1,
      status: 'ACTIVE',
    },
  });

  await prisma.paymentMethod.upsert({
    where: { providerToken: 'PM-SELLER2-UPI' },
    update: {},
    create: {
      ownerId: seller2.id,
      methodType: 'UPI',
      beneficiaryName: 'Meera Patel',
      maskedAccount: maskBankIdentifier('meera.patel@oksbi', 'UPI'),
      accountDetailsEnc: encryptString('meera.patel@oksbi'),
      providerToken: 'PM-SELLER2-UPI',
      nameMatchScore: 100,
      version: 1,
      status: 'ACTIVE',
    },
  });

  const buyer1Upi = await prisma.paymentMethod.upsert({
    where: { providerToken: 'PM-BUYER1-UPI' },
    update: {},
    create: {
      ownerId: buyer1.id,
      methodType: 'UPI',
      beneficiaryName: 'Priya Nair',
      maskedAccount: maskBankIdentifier('priya.nair@okhdfcbank', 'UPI'),
      accountDetailsEnc: encryptString('priya.nair@okhdfcbank'),
      providerToken: 'PM-BUYER1-UPI',
      nameMatchScore: 100,
      version: 1,
      status: 'ACTIVE',
    },
  });

  const buyer1Imps = await prisma.paymentMethod.upsert({
    where: { providerToken: 'PM-BUYER1-IMPS' },
    update: {},
    create: {
      ownerId: buyer1.id,
      methodType: 'IMPS',
      beneficiaryName: 'Priya Nair',
      maskedAccount: 'ICIC ****9210',
      accountDetailsEnc: encryptString('ICIC0000104 / 000401559210'),
      providerToken: 'PM-BUYER1-IMPS',
      nameMatchScore: 100,
      version: 1,
      status: 'ACTIVE',
    },
  });

  const buyer2Upi = await prisma.paymentMethod.upsert({
    where: { providerToken: 'PM-BUYER2-UPI' },
    update: {},
    create: {
      ownerId: buyer2.id,
      methodType: 'UPI',
      beneficiaryName: 'Vikram Rao',
      maskedAccount: maskBankIdentifier('vikram.rao@ybl', 'UPI'),
      accountDetailsEnc: encryptString('vikram.rao@ybl'),
      providerToken: 'PM-BUYER2-UPI',
      nameMatchScore: 100,
      version: 1,
      status: 'ACTIVE',
    },
  });

  for (const u of [demoUser, seller1, seller2, buyer1, buyer2, merchant1]) {
    await prisma.depositAddress.upsert({
      where: { userId_network: { userId: u.id, network: 'TRON_TRC20' } },
      update: {},
      create: {
        userId: u.id,
        network: 'TRON_TRC20',
        tokenContract: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
        address: generateDeterministicTronDepositAddress(u.id),
        acknowledgedAt: new Date(),
      },
    });
  }

  const seedDeposits = [
    {
      operationKey: 'seed-deposit-demo-user',
      description: 'Seed simulated TRC-20 deposit for Demo User (1000.00 USDT)',
      userId: demoUser.id,
      units: 1_000_000_000n,
    },
    {
      operationKey: 'seed-deposit-seller1',
      description: 'Seed simulated TRC-20 deposit for Aarav Sharma (1000.00 USDT)',
      userId: seller1.id,
      units: 1_000_000_000n,
    },
    {
      operationKey: 'seed-deposit-seller2',
      description: 'Seed simulated TRC-20 deposit for Meera Patel (100.49 USDT)',
      userId: seller2.id,
      units: 100_490_000n,
    },
    {
      operationKey: 'seed-deposit-merchant1',
      description: 'Seed simulated TRC-20 deposit for Riya Kapoor (1500.00 USDT)',
      userId: merchant1.id,
      units: 1_500_000_000n,
    },
  ];

  for (const dep of seedDeposits) {
    await prisma.$transaction(
      async (tx) => {
        await postBalancedJournal(tx, {
          operationKey: dep.operationKey,
          kind: 'DEPOSIT_CONFIRMED',
          description: dep.description,
          createdByActor: 'SEED',
          allowExistingOperation: true,
          postings: [
            { ownerKey: systemAccountKey('CUSTODY_SETTLED'), signedUnits: -dep.units },
            { ownerKey: userAccountKey(dep.userId, 'AVAILABLE'), signedUnits: dep.units },
          ],
        });
      },
      { maxWait: 15_000, timeout: 30_000 }
    );
  }

  const nextMonth = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  await prisma.bid.upsert({
    where: { publicBidId: 'BID-PRIYA-90-UPI' },
    update: {},
    create: {
      publicBidId: 'BID-PRIYA-90-UPI',
      buyerId: buyer1.id,
      rate: '90.0000',
      totalUnits: 1_000_000_000n,
      remainingUnits: 1_000_000_000n,
      minPaise: 100_000n,
      maxPaise: 50_000_000n,
      paymentMethodId: buyer1Upi.id,
      paymentMethodType: 'UPI',
      paymentWindowMin: 15,
      status: 'ACTIVE',
      expiresAt: nextMonth,
    },
  });

  await prisma.bid.upsert({
    where: { publicBidId: 'BID-PRIYA-8980-IMPS' },
    update: {},
    create: {
      publicBidId: 'BID-PRIYA-8980-IMPS',
      buyerId: buyer1.id,
      rate: '89.8000',
      totalUnits: 2_500_000_000n,
      remainingUnits: 2_500_000_000n,
      minPaise: 500_000n,
      maxPaise: 50_000_000n,
      paymentMethodId: buyer1Imps.id,
      paymentMethodType: 'IMPS',
      paymentWindowMin: 20,
      status: 'ACTIVE',
      expiresAt: nextMonth,
    },
  });

  await prisma.bid.upsert({
    where: { publicBidId: 'BID-VIKRAM-8950-UPI' },
    update: {},
    create: {
      publicBidId: 'BID-VIKRAM-8950-UPI',
      buyerId: buyer2.id,
      side: 'BUY',
      rate: '89.5000',
      totalUnits: 500_000_000n,
      remainingUnits: 500_000_000n,
      minPaise: 100_000n,
      maxPaise: 25_000_000n,
      paymentMethodId: buyer2Upi.id,
      paymentMethodType: 'UPI',
      paymentWindowMin: 15,
      status: 'ACTIVE',
      expiresAt: nextMonth,
    },
  });

  // Binance P2P Seller Listings (side = SELL) so buyers can buy USDT directly
  await prisma.bid.upsert({
    where: { publicBidId: 'SELL-RIYA-9035-UPI' },
    update: {},
    create: {
      publicBidId: 'SELL-RIYA-9035-UPI',
      buyerId: merchant1.id,
      side: 'SELL',
      rate: '90.3500',
      totalUnits: 800_000_000n,
      remainingUnits: 800_000_000n,
      minPaise: 100_000n,
      maxPaise: 50_000_000n,
      paymentMethodId: merchant1Upi.id,
      paymentMethodType: 'UPI',
      paymentWindowMin: 15,
      status: 'ACTIVE',
      expiresAt: nextMonth,
    },
  });

  await prisma.bid.upsert({
    where: { publicBidId: 'SELL-AARAV-9050-UPI' },
    update: {},
    create: {
      publicBidId: 'SELL-AARAV-9050-UPI',
      buyerId: seller1.id,
      side: 'SELL',
      rate: '90.5000',
      totalUnits: 250_000_000n,
      remainingUnits: 250_000_000n,
      minPaise: 100_000n,
      maxPaise: 25_000_000n,
      paymentMethodId: seller1Upi.id,
      paymentMethodType: 'UPI',
      paymentWindowMin: 15,
      status: 'ACTIVE',
      expiresAt: nextMonth,
    },
  });

  await prisma.bid.upsert({
    where: { publicBidId: 'SELL-RIYA-9065-IMPS' },
    update: {},
    create: {
      publicBidId: 'SELL-RIYA-9065-IMPS',
      buyerId: merchant1.id,
      side: 'SELL',
      rate: '90.6500',
      totalUnits: 600_000_000n,
      remainingUnits: 600_000_000n,
      minPaise: 500_000n,
      maxPaise: 50_000_000n,
      paymentMethodId: merchant1Imps.id,
      paymentMethodType: 'IMPS',
      paymentWindowMin: 20,
      status: 'ACTIVE',
      expiresAt: nextMonth,
    },
  });

  console.log('Seed complete.');
}
