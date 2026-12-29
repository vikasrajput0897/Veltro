import { env } from '../config/env.js';
import { logger } from '../config/logger.js';

const SANCTIONED_TEST_ADDRESSES = new Set([
  'T999999999999999999999999999999999',
  'TMuA6YqfCeX8EhbfYEg5y7S4DqzSJireY9', // Sandbox test sanctioned marker when testing Base58Check valid address
]);

export interface KytScreenResult {
  passed: boolean;
  provider: string;
  riskLevel: 'LOW' | 'MEDIUM' | 'HIGH' | 'SEVERE';
  reason: string;
  providerRef?: string;
}

export async function screenTronAddress(params: {
  address: string;
  direction: 'DEPOSIT' | 'WITHDRAWAL';
  userId: string;
  amountUsdt?: string;
  txHash?: string;
}): Promise<KytScreenResult> {
  const addr = params.address.trim();

  if (SANCTIONED_TEST_ADDRESSES.has(addr)) {
    return {
      passed: false,
      provider: env.KYT_PROVIDER.toUpperCase(),
      riskLevel: 'SEVERE',
      reason: 'Matched watchlist / sanctioned test address',
    };
  }

  if (env.KYT_PROVIDER === 'sandbox') {
    return {
      passed: true,
      provider: 'SANDBOX_KYT',
      riskLevel: 'LOW',
      reason: 'Sandbox KYT screening passed',
    };
  }

  if (env.KYT_PROVIDER === 'chainalysis') {
    if (!env.CHAINALYSIS_API_KEY) {
      throw new Error('CHAINALYSIS_API_KEY is not configured');
    }
    const baseUrl = env.CHAINALYSIS_BASE_URL.replace(/\/$/, '');
    const endpoint =
      params.direction === 'WITHDRAWAL'
        ? `${baseUrl}/api/kyt/v2/users/${encodeURIComponent(params.userId)}/withdrawal-attempts`
        : `${baseUrl}/api/kyt/v2/users/${encodeURIComponent(params.userId)}/transfers`;

    const body =
      params.direction === 'WITHDRAWAL'
        ? {
            network: 'TRON',
            asset: 'USDT',
            address: addr,
            attemptIdentifier: `wd_${params.userId}_${Date.now()}`,
            assetAmount: params.amountUsdt ?? '0',
            attemptTimestamp: new Date().toISOString(),
          }
        : {
            network: 'TRON',
            asset: 'USDT',
            transferReference: params.txHash ?? `dep_${params.userId}_${Date.now()}`,
            direction: 'received',
            outputAddress: addr,
          };

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Token: env.CHAINALYSIS_API_KEY,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      logger.error({ status: res.status, txt }, 'Chainalysis KYT request failed');
      throw new Error(`Chainalysis KYT HTTP ${res.status}`);
    }

    const data = (await res.json()) as {
      externalId?: string;
      rating?: string;
      cluster?: { category?: string; name?: string };
      alerts?: Array<{ alertLevel?: string; category?: string }>;
    };

    const hasSevereAlert = (data.alerts ?? []).some(
      (a) => a.alertLevel === 'SEVERE' || a.alertLevel === 'HIGH'
    );
    const rating = (data.rating ?? (hasSevereAlert ? 'SEVERE' : 'LOW')).toUpperCase();
    const blocked = rating === 'SEVERE' || rating === 'HIGH' || hasSevereAlert;

    return {
      passed: !blocked,
      provider: 'CHAINALYSIS',
      riskLevel: blocked ? 'SEVERE' : 'LOW',
      reason: blocked
        ? `Chainalysis alert (${data.cluster?.category ?? 'HIGH_RISK'})`
        : 'Chainalysis KYT cleared',
      providerRef: data.externalId,
    };
  }

  if (env.KYT_PROVIDER === 'trm') {
    if (!env.TRM_API_KEY) {
      throw new Error('TRM_API_KEY is not configured');
    }
    const baseUrl = env.TRM_BASE_URL.replace(/\/$/, '');
    const auth = Buffer.from(`${env.TRM_API_KEY}:`).toString('base64');

    const res = await fetch(`${baseUrl}/public/v1/sanctions/screening`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Basic ${auth}`,
      },
      body: JSON.stringify([{ address: addr, asset: 'TRX' }]),
      signal: AbortSignal.timeout(10_000),
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      logger.error({ status: res.status, txt }, 'TRM Labs screening failed');
      throw new Error(`TRM Labs HTTP ${res.status}`);
    }

    const items = (await res.json()) as Array<{
      address?: string;
      isSanctioned?: boolean;
    }>;
    const flagged = items.some((i) => i.isSanctioned === true);

    return {
      passed: !flagged,
      provider: 'TRM_LABS',
      riskLevel: flagged ? 'SEVERE' : 'LOW',
      reason: flagged ? 'Address flagged by TRM Labs sanctions screening' : 'TRM Labs screening cleared',
    };
  }

  throw new Error(`Unsupported KYT_PROVIDER: ${env.KYT_PROVIDER}`);
}
