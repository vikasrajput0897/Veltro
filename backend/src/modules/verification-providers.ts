import QRCode from 'qrcode';
import { env } from '../config/env.js';
import { generateOpaqueRef, verifyHmacSha256, verifyHmacSha256Base64 } from '../security/crypto.js';

function getCashfreeBaseUrl(): string {
  return env.CASHFREE_ENV === 'production'
    ? 'https://api.cashfree.com/verification'
    : 'https://sandbox.cashfree.com/verification';
}

function getCashfreeHeaders(): Record<string, string> {
  if (!env.CASHFREE_CLIENT_ID || !env.CASHFREE_CLIENT_SECRET) {
    throw new Error('CASHFREE_CLIENT_ID and CASHFREE_CLIENT_SECRET are required');
  }
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'x-client-id': env.CASHFREE_CLIENT_ID,
    'x-client-secret': env.CASHFREE_CLIENT_SECRET,
  };
}

export function verifyCashfreeOrSandboxWebhookSignature(params: {
  timestamp: string | undefined;
  signature: string | undefined;
  rawBody: string;
  fallbackSecret: string;
}): boolean {
  if (!params.timestamp || !params.signature) return false;
  const tsNum = Number(params.timestamp);
  // Accept Unix seconds OR milliseconds (Cashfree sends ms string or seconds)
  const tsMs = tsNum > 1e12 ? tsNum : tsNum * 1000;
  if (!Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > 300_000) {
    return false;
  }

  // 1. Sandbox / internal HMAC-SHA256 hex (`${ts}.${rawBody}`)
  if (verifyHmacSha256(params.fallbackSecret, `${params.timestamp}.${params.rawBody}`, params.signature)) {
    return true;
  }

  // 2. Cashfree Verification Suite Base64 HMAC-SHA256 (`${ts}${rawBody}`)
  const cfSecret = env.CASHFREE_WEBHOOK_SECRET || env.CASHFREE_CLIENT_SECRET;
  if (cfSecret) {
    if (verifyHmacSha256Base64(cfSecret, `${params.timestamp}${params.rawBody}`, params.signature)) {
      return true;
    }
    if (verifyHmacSha256Base64(cfSecret, `${params.timestamp}.${params.rawBody}`, params.signature)) {
      return true;
    }
  }

  return false;
}

export async function initiateKycSessionWithProvider(params: {
  userId: string;
  displayName: string;
  phone: string;
  redirectUrl?: string;
}): Promise<{
  provider: string;
  providerRef: string;
  sessionUrl: string | null;
  redirectUrl: string | null;
}> {
  const providerRef = generateOpaqueRef('KYC', 6);
  const redirectUrl = params.redirectUrl ?? `${env.FRONTEND_URL.replace(/\/$/, '')}/account?kyc_ref=${providerRef}`;

  if (env.KYC_PROVIDER === 'sandbox') {
    return {
      provider: 'SANDBOX_KYC',
      providerRef,
      sessionUrl: null,
      redirectUrl,
    };
  }

  // Cashfree SecureID DigiLocker API (POST /digilocker)
  const res = await fetch(`${getCashfreeBaseUrl()}/digilocker`, {
    method: 'POST',
    headers: getCashfreeHeaders(),
    body: JSON.stringify({
      verification_id: providerRef,
      document_requested: ['AADHAAR', 'PAN'],
      redirect_url: redirectUrl,
      user_flow: 'signup',
      purpose: 'P2P Identity Verification',
      company_name: 'Veltro',
    }),
    signal: AbortSignal.timeout(12_000),
  });

  const data = (await res.json()) as {
    verification_id?: string;
    reference_id?: string | number;
    ref_id?: string | number;
    url?: string;
    message?: string;
  };
  if (!res.ok || !data.url) {
    throw new Error(`Cashfree DigiLocker error (${res.status}): ${data.message ?? 'Unable to create session'}`);
  }

  return {
    provider: 'CASHFREE_DIGILOCKER',
    providerRef: data.verification_id ?? providerRef,
    sessionUrl: data.url,
    redirectUrl,
  };
}

export async function fetchCashfreeKycStatus(verificationId: string): Promise<{
  decision: 'PENDING' | 'APPROVED' | 'ACTION_REQUIRED' | 'RESTRICTED';
  verifiedLegalName?: string;
  reasonCode?: string;
}> {
  const res = await fetch(
    `${getCashfreeBaseUrl()}/digilocker?verification_id=${encodeURIComponent(verificationId)}`,
    {
      method: 'GET',
      headers: getCashfreeHeaders(),
      signal: AbortSignal.timeout(10_000),
    }
  );
  if (!res.ok) {
    return { decision: 'PENDING' };
  }
  const data = (await res.json()) as {
    status?: string;
    user_details?: { name?: string };
    document_status?: string;
  };
  const st = (data.status ?? '').toUpperCase();
  if (st === 'AUTHENTICATED' || st === 'SUCCESS') {
    return {
      decision: 'APPROVED',
      verifiedLegalName: data.user_details?.name,
    };
  }
  if (st === 'CONSENT_DENIED' || st === 'EXPIRED' || st === 'FAILED') {
    return { decision: 'ACTION_REQUIRED', reasonCode: st };
  }
  return { decision: 'PENDING' };
}

export async function initiateReversePennyDropWithProvider(params: {
  verificationId: string;
  expectedName: string;
  phone: string;
  redirectUrl?: string;
}): Promise<{
  provider: string;
  providerRefId: string | null;
  pennyDropUrl: string | null;
  upiIntentUrl: string | null;
  qrDataUrl: string;
}> {
  const cleanPhone = params.phone.replace(/^\+91/, '').replace(/\D/g, '').slice(-10);
  const redirectUrl =
    params.redirectUrl ??
    `${env.FRONTEND_URL.replace(/\/$/, '')}/account?rpd_ref=${encodeURIComponent(params.verificationId)}`;

  if (env.BANK_VERIFY_PROVIDER === 'sandbox') {
    const upiIntent = `upi://pay?pa=verify@veltro.exchange&pn=Veltro%20Bank%20KYC&am=1.00&cu=INR&tr=${encodeURIComponent(params.verificationId)}&tn=${encodeURIComponent('Reversible ₹1 Bank Verification')}`;
    const qrDataUrl = await QRCode.toDataURL(upiIntent, { margin: 1, width: 220 });
    return {
      provider: 'SANDBOX_RPD',
      providerRefId: `RPD-${params.verificationId}`,
      pennyDropUrl: `${env.FRONTEND_URL.replace(/\/$/, '')}/account?mock_rpd=${encodeURIComponent(params.verificationId)}`,
      upiIntentUrl: upiIntent,
      qrDataUrl,
    };
  }

  // Cashfree Verification Suite Reverse Penny Drop (POST /reverse-penny-drop)
  const res = await fetch(`${getCashfreeBaseUrl()}/reverse-penny-drop`, {
    method: 'POST',
    headers: getCashfreeHeaders(),
    body: JSON.stringify({
      verification_id: params.verificationId,
      name: params.expectedName,
      phone: cleanPhone,
      redirect_url: redirectUrl,
    }),
    signal: AbortSignal.timeout(12_000),
  });

  const data = (await res.json()) as {
    verification_id?: string;
    ref_id?: string | number;
    penny_drop_url?: string;
    upi_link?: string;
    qrcode?: string;
    message?: string;
  };
  if (!res.ok) {
    throw new Error(`Cashfree RPD error (${res.status}): ${data.message ?? 'Unable to initialize RPD'}`);
  }

  const qrSource = data.upi_link ?? data.penny_drop_url ?? `upi://pay?tr=${params.verificationId}`;
  const qrDataUrl =
    data.qrcode && data.qrcode.startsWith('data:')
      ? data.qrcode
      : data.qrcode
        ? `data:image/png;base64,${data.qrcode}`
        : await QRCode.toDataURL(qrSource, { margin: 1, width: 220 });

  return {
    provider: 'CASHFREE_RPD',
    providerRefId: data.ref_id ? String(data.ref_id) : null,
    pennyDropUrl: data.penny_drop_url ?? null,
    upiIntentUrl: data.upi_link ?? null,
    qrDataUrl,
  };
}

export async function fetchCashfreeRpdStatus(verificationId: string): Promise<{
  status: 'PENDING' | 'VERIFIED' | 'FAILED' | 'EXPIRED';
  bankAccount?: string;
  ifsc?: string;
  upi?: string;
  nameAtBank?: string;
  refId?: string;
}> {
  const res = await fetch(
    `${getCashfreeBaseUrl()}/reverse-penny-drop?verification_id=${encodeURIComponent(verificationId)}`,
    {
      method: 'GET',
      headers: getCashfreeHeaders(),
      signal: AbortSignal.timeout(10_000),
    }
  );
  if (!res.ok) return { status: 'PENDING' };

  const data = (await res.json()) as {
    status?: string;
    ref_id?: string | number;
    bank_account?: string;
    ifsc?: string;
    upi?: string;
    name_at_bank?: string;
  };
  const st = (data.status ?? '').toUpperCase();
  if (st === 'SUCCESS' || st === 'VERIFIED') {
    return {
      status: 'VERIFIED',
      bankAccount: data.bank_account,
      ifsc: data.ifsc,
      upi: data.upi,
      nameAtBank: data.name_at_bank,
      refId: data.ref_id ? String(data.ref_id) : undefined,
    };
  }
  if (st === 'EXPIRED') return { status: 'EXPIRED' };
  if (st === 'FAILED' || st === 'FAILURE') return { status: 'FAILED' };
  return { status: 'PENDING' };
}
