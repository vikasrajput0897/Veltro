import { prisma } from '../db/prisma.js';
import { ApiError } from '../http/errors.js';

export interface LaunchGate {
  key: 'founderCounsel' | 'complianceOwner' | 'financeOwner' | 'partnershipsEngineering';
  title: string;
  ownerName: string;
  signedOff: boolean;
  evidenceRef: string;
  signedAt: string | null;
}

export function getDefaultLaunchChecklist(): LaunchGate[] {
  return [
    {
      key: 'founderCounsel',
      title: '11.01 Founder & Counsel (Operating entity, territories, FIU-IND obligations)',
      ownerName: 'Unassigned',
      signedOff: false,
      evidenceRef: '',
      signedAt: null,
    },
    {
      key: 'complianceOwner',
      title: '11.02 Compliance Owner (KYC, AML/CFT, screening, transaction monitoring)',
      ownerName: 'Unassigned',
      signedOff: false,
      evidenceRef: '',
      signedAt: null,
    },
    {
      key: 'financeOwner',
      title: '11.03 Finance Owner (Withholding, fee tax treatment, rounding, receipts)',
      ownerName: 'Unassigned',
      signedOff: false,
      evidenceRef: '',
      signedAt: null,
    },
    {
      key: 'partnershipsEngineering',
      title: '11.04 Partnerships & Engineering (Written provider support, TRON TRC-20 finality)',
      ownerName: 'Unassigned',
      signedOff: false,
      evidenceRef: '',
      signedAt: null,
    },
  ];
}

export async function getActivePlatformConfig() {
  const now = new Date();
  const active = await prisma.platformConfig.findFirst({
    where: { status: 'ACTIVE', effectiveAt: { lte: now } },
    orderBy: { version: 'desc' },
  });
  if (active) return active;

  return prisma.platformConfig.upsert({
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
      onboardingPaused: false,
      tradingPaused: false,
      depositsPaused: false,
      releasesPaused: false,
      withdrawalsPaused: false,
      sandboxMode: true,
      liveTradingEnabled: false,
      taxConfigApproved: true,
      launchChecklistJson: getDefaultLaunchChecklist() as unknown as object,
      status: 'ACTIVE',
    },
  });
}

export function areAllLaunchGatesSigned(checklist: unknown): boolean {
  if (!Array.isArray(checklist)) return false;
  const required = ['founderCounsel', 'complianceOwner', 'financeOwner', 'partnershipsEngineering'];
  return required.every((k) => {
    const item = checklist.find((g) => g && typeof g === 'object' && g.key === k) as
      | LaunchGate
      | undefined;
    return Boolean(item && item.signedOff && item.evidenceRef.trim().length > 0);
  });
}

export async function assertTradingAllowed(options: { allowExistingSettlement?: boolean } = {}) {
  const cfg = await getActivePlatformConfig();
  if (!cfg.taxConfigApproved) {
    throw new ApiError(403, 'TAX_CONFIG_MISSING', 'Quotes blocked until tax configuration is approved');
  }
  if (!options.allowExistingSettlement && cfg.tradingPaused) {
    throw new ApiError(403, 'TRADING_PAUSED', 'New orders paused by operations; existing orders remain active');
  }
  if (!cfg.sandboxMode && !cfg.liveTradingEnabled) {
    throw new ApiError(403, 'LIVE_TRADING_DISABLED', 'Live trading disabled until launch checklist is signed');
  }
  return cfg;
}

export async function assertOnboardingAllowed() {
  const cfg = await getActivePlatformConfig();
  if (cfg.onboardingPaused) {
    throw new ApiError(503, 'ONBOARDING_PAUSED', 'New member onboarding is temporarily paused by operations');
  }
  return cfg;
}

export async function assertDepositsAllowed() {
  const cfg = await getActivePlatformConfig();
  if (cfg.depositsPaused) {
    throw new ApiError(503, 'DEPOSITS_PAUSED', 'Deposits are temporarily paused by operations');
  }
  return cfg;
}

export async function assertReleasesAllowed() {
  const cfg = await getActivePlatformConfig();
  if (cfg.releasesPaused) {
    throw new ApiError(503, 'RELEASES_PAUSED', 'USDT releases are temporarily paused by operations; holds remain protected');
  }
  return cfg;
}
