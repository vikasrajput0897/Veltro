import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';

const envCandidates = [
  path.resolve(__dirname, '../../../.env'),
  path.resolve(process.cwd(), '../.env'),
  path.resolve(process.cwd(), '.env'),
];

for (const candidate of envCandidates) {
  if (fs.existsSync(candidate)) {
    dotenv.config({ path: candidate, override: false });
    break;
  }
}

function normalizeOriginUrl(raw: string | undefined, defaultUrl: string): string {
  const val = (raw ?? '').trim();
  if (!val) return defaultUrl;
  if (val.startsWith('http://') || val.startsWith('https://')) return val.replace(/\/+$/, '');
  if (val.startsWith('localhost') || val.startsWith('127.0.0.1')) return `http://${val}`;
  return `https://${val.replace(/\/+$/, '')}`;
}

function normalizeCorsOrigins(raw: string | undefined, fallbackOrigin: string): string {
  const list = (raw ?? fallbackOrigin)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => (item === '*' ? '*' : normalizeOriginUrl(item, item)));
  return list.join(',');
}

const serverPort = Number(process.env.PORT ?? 3000);
const defaultOrigin = normalizeOriginUrl(
  process.env.RENDER_EXTERNAL_URL,
  `http://localhost:${serverPort}`
);

export const env = {
  PORT: serverPort,
  NODE_ENV: process.env.NODE_ENV ?? 'development',
  SERVE_FRONTEND: (process.env.SERVE_FRONTEND ?? 'true') === 'true',
  PUBLIC_API_URL: normalizeOriginUrl(
    process.env.PUBLIC_API_URL || process.env.RENDER_EXTERNAL_URL,
    defaultOrigin
  ),
  FRONTEND_URL: normalizeOriginUrl(
    process.env.FRONTEND_URL || process.env.RENDER_EXTERNAL_URL,
    defaultOrigin
  ),
  CORS_ORIGIN: normalizeCorsOrigins(
    process.env.CORS_ORIGIN || process.env.RENDER_EXTERNAL_URL,
    defaultOrigin
  ),
  COOKIE_SAME_SITE: (process.env.COOKIE_SAME_SITE ?? 'lax') as 'lax' | 'none' | 'strict',
  DATABASE_URL: (process.env.DATABASE_URL ?? '').trim(),
  DIRECT_URL: (process.env.DIRECT_URL ?? process.env.DATABASE_URL ?? '').trim(),
  JWT_SECRET: (process.env.JWT_SECRET ?? '').trim(),
  JWT_REFRESH_SECRET: (process.env.JWT_REFRESH_SECRET ?? '').trim(),
  JWT_STAFF_SECRET: (process.env.JWT_STAFF_SECRET ?? '').trim(),
  JWT_STAFF_REFRESH_SECRET: (process.env.JWT_STAFF_REFRESH_SECRET ?? '').trim(),
  DATA_ENCRYPTION_KEY: (process.env.DATA_ENCRYPTION_KEY ?? '').trim(),
  KYC_WEBHOOK_SECRET: (process.env.KYC_WEBHOOK_SECRET ?? '').trim(),
  CUSTODY_WEBHOOK_SECRET: (process.env.CUSTODY_WEBHOOK_SECRET ?? '').trim(),
  EVIDENCE_STORAGE_DIR: process.env.EVIDENCE_STORAGE_DIR ?? './storage/evidence',
  SANDBOX_MODE: (process.env.SANDBOX_MODE ?? 'true') === 'true',
  REQUIRE_KYC: process.env.REQUIRE_KYC === 'true',
  ENABLE_INLINE_OUTBOX_DISPATCH: (process.env.ENABLE_INLINE_OUTBOX_DISPATCH ?? 'true') === 'true',
  RUN_EMBEDDED_WORKER: (process.env.RUN_EMBEDDED_WORKER ?? 'true') === 'true',

  // Verification Suite (Cashfree SecureID vs Sandbox)
  KYC_PROVIDER: (process.env.KYC_PROVIDER ?? 'sandbox') as 'sandbox' | 'cashfree',
  BANK_VERIFY_PROVIDER: (process.env.BANK_VERIFY_PROVIDER ?? 'sandbox') as 'sandbox' | 'cashfree',
  CASHFREE_ENV: (process.env.CASHFREE_ENV ?? 'sandbox') as 'sandbox' | 'production',
  CASHFREE_CLIENT_ID: process.env.CASHFREE_CLIENT_ID ?? '',
  CASHFREE_CLIENT_SECRET: process.env.CASHFREE_CLIENT_SECRET ?? '',
  CASHFREE_WEBHOOK_SECRET:
    process.env.CASHFREE_WEBHOOK_SECRET ?? process.env.CASHFREE_CLIENT_SECRET ?? '',

  // Custody & TRON Network (TronWeb Hot Wallet / Fireblocks / Crypto APIs / TronGrid vs Sandbox)
  CUSTODY_PROVIDER: (process.env.CUSTODY_PROVIDER ?? 'sandbox') as
    | 'sandbox'
    | 'tronweb'
    | 'fireblocks'
    | 'cryptoapis',
  APP_TREASURY_ADDRESS: (process.env.APP_TREASURY_ADDRESS ?? '').trim(),
  TRON_PRIVATE_KEY: (process.env.TRON_PRIVATE_KEY ?? '').trim(),
  MIN_WITHDRAWAL_USDT: (process.env.MIN_WITHDRAWAL_USDT ?? '5').trim(),
  MAX_AUTO_WITHDRAWAL_USDT: (process.env.MAX_AUTO_WITHDRAWAL_USDT ?? '500').trim(),
  DAILY_WITHDRAWAL_LIMIT_USDT: (process.env.DAILY_WITHDRAWAL_LIMIT_USDT ?? '1000').trim(),
  WITHDRAWAL_FEE_USDT: (process.env.WITHDRAWAL_FEE_USDT ?? '2.00').trim(),
  TRON_FEE_LIMIT_SUN: Number(process.env.TRON_FEE_LIMIT_SUN ?? 40_000_000),
  TRON_NETWORK: (process.env.TRON_NETWORK ?? 'mainnet') as 'mainnet' | 'nile',
  TRONGRID_API_URL:
    process.env.TRONGRID_API_URL ||
    (process.env.TRON_NETWORK === 'nile' ? 'https://nile.trongrid.io' : 'https://api.trongrid.io'),
  TRONGRID_API_KEY: process.env.TRONGRID_API_KEY ?? '',

  FIREBLOCKS_BASE_URL: process.env.FIREBLOCKS_BASE_URL ?? 'https://sandbox-api.fireblocks.io/v1',
  FIREBLOCKS_API_KEY: process.env.FIREBLOCKS_API_KEY ?? '',
  FIREBLOCKS_PRIVATE_KEY: (process.env.FIREBLOCKS_PRIVATE_KEY ?? '').replace(/\\n/g, '\n'),
  FIREBLOCKS_VAULT_ACCOUNT_ID: process.env.FIREBLOCKS_VAULT_ACCOUNT_ID ?? '',
  FIREBLOCKS_ASSET_ID: process.env.FIREBLOCKS_ASSET_ID ?? 'USDT_TRX',
  FIREBLOCKS_WEBHOOK_PUBLIC_KEY: (process.env.FIREBLOCKS_WEBHOOK_PUBLIC_KEY ?? '').replace(
    /\\n/g,
    '\n'
  ),
  FIREBLOCKS_JWKS_URL:
    process.env.FIREBLOCKS_JWKS_URL ||
    ((process.env.FIREBLOCKS_BASE_URL ?? '').includes('sandbox')
      ? 'https://sandbox-keys.fireblocks.io/.well-known/jwks.json'
      : 'https://keys.fireblocks.io/.well-known/jwks.json'),

  CRYPTOAPIS_BASE_URL: process.env.CRYPTOAPIS_BASE_URL ?? 'https://rest.cryptoapis.io',
  CRYPTOAPIS_API_KEY: process.env.CRYPTOAPIS_API_KEY ?? '',
  CRYPTOAPIS_WALLET_ID: process.env.CRYPTOAPIS_WALLET_ID ?? '',
  CRYPTOAPIS_CALLBACK_SECRET: process.env.CRYPTOAPIS_CALLBACK_SECRET ?? '',

  // Email OTP (Brevo HTTPS API — works on Render without custom domain or SMTP ports)
  BREVO_API_KEY: (process.env.BREVO_API_KEY ?? '').trim(),
  EMAIL_FROM: (process.env.EMAIL_FROM ?? '').trim(),

  // KYT / AML Screening (Chainalysis / TRM Labs vs Sandbox)
  KYT_PROVIDER: (process.env.KYT_PROVIDER ?? 'sandbox') as 'sandbox' | 'chainalysis' | 'trm',
  CHAINALYSIS_BASE_URL: process.env.CHAINALYSIS_BASE_URL ?? 'https://api.chainalysis.com',
  CHAINALYSIS_API_KEY: process.env.CHAINALYSIS_API_KEY ?? '',
  TRM_BASE_URL: process.env.TRM_BASE_URL ?? 'https://api.trmlabs.com',
  TRM_API_KEY: process.env.TRM_API_KEY ?? '',

  // Evidence Storage (PostgreSQL Bytea, Cloudflare R2, or Local Disk) & ClamAV
  EVIDENCE_STORAGE_PROVIDER: (process.env.EVIDENCE_STORAGE_PROVIDER ?? 'postgres') as
    | 'postgres'
    | 'local'
    | 'r2',
  R2_ACCOUNT_ID: process.env.R2_ACCOUNT_ID ?? '',
  R2_ENDPOINT:
    process.env.R2_ENDPOINT ||
    (process.env.R2_ACCOUNT_ID
      ? `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`
      : ''),
  R2_ACCESS_KEY_ID: process.env.R2_ACCESS_KEY_ID ?? '',
  R2_SECRET_ACCESS_KEY: process.env.R2_SECRET_ACCESS_KEY ?? '',
  R2_BUCKET_NAME: process.env.R2_BUCKET_NAME ?? '',
  CLAMAV_HOST: process.env.CLAMAV_HOST ?? '',
  CLAMAV_PORT: Number(process.env.CLAMAV_PORT ?? 3310),
  CLAMAV_HTTP_URL: process.env.CLAMAV_HTTP_URL ?? '',
};

export function assertProductionEnvSafe(): void {
  if (env.NODE_ENV !== 'production') return;

  const requiredSecrets = [
    'DATABASE_URL',
    'JWT_SECRET',
    'JWT_REFRESH_SECRET',
    'JWT_STAFF_SECRET',
    'JWT_STAFF_REFRESH_SECRET',
    'DATA_ENCRYPTION_KEY',
    'KYC_WEBHOOK_SECRET',
    'CUSTODY_WEBHOOK_SECRET',
  ] as const;

  const bad: string[] = [];
  for (const key of requiredSecrets) {
    const val = (env[key] ?? '').trim();
    if (!val || /^dev-/i.test(val) || /^change[-_]?me/i.test(val) || val.includes('<')) {
      bad.push(key);
      continue;
    }
    if (key !== 'DATABASE_URL' && key !== 'DATA_ENCRYPTION_KEY' && val.length < 32) {
      bad.push(key);
    }
  }

  if (bad.length > 0) {
    throw new Error(
      `Refusing to start in NODE_ENV=production with missing or insecure secrets: ${bad.join(', ')}`
    );
  }
  const keyTrimmed = env.DATA_ENCRYPTION_KEY.trim();
  if (!/^[0-9a-fA-F]{64}$/.test(keyTrimmed) && keyTrimmed.length < 32) {
    throw new Error(
      'DATA_ENCRYPTION_KEY must be a 64-character hex string or at least 32 characters in production'
    );
  }

  if (!env.SANDBOX_MODE) {
    const errors: string[] = [];
    if (env.REQUIRE_KYC && env.KYC_PROVIDER === 'sandbox') {
      errors.push('KYC_PROVIDER cannot be sandbox when REQUIRE_KYC=true and SANDBOX_MODE=false');
    }
    if (env.REQUIRE_KYC && env.BANK_VERIFY_PROVIDER === 'sandbox') {
      errors.push('BANK_VERIFY_PROVIDER cannot be sandbox when REQUIRE_KYC=true and SANDBOX_MODE=false');
    }
    if (env.CUSTODY_PROVIDER === 'sandbox') errors.push('CUSTODY_PROVIDER cannot be sandbox when SANDBOX_MODE=false');
    if (
      env.REQUIRE_KYC &&
      (env.KYC_PROVIDER === 'cashfree' || env.BANK_VERIFY_PROVIDER === 'cashfree') &&
      (!env.CASHFREE_CLIENT_ID || !env.CASHFREE_CLIENT_SECRET)
    ) {
      errors.push('CASHFREE_CLIENT_ID and CASHFREE_CLIENT_SECRET are required for Cashfree Verification Suite');
    }
    if (env.CUSTODY_PROVIDER === 'tronweb' && !env.TRON_PRIVATE_KEY) {
      errors.push('TRON_PRIVATE_KEY is required when CUSTODY_PROVIDER=tronweb');
    }
    if (env.CUSTODY_PROVIDER === 'fireblocks' && (!env.FIREBLOCKS_API_KEY || !env.FIREBLOCKS_PRIVATE_KEY || !env.FIREBLOCKS_VAULT_ACCOUNT_ID)) {
      errors.push('FIREBLOCKS_API_KEY, FIREBLOCKS_PRIVATE_KEY, and FIREBLOCKS_VAULT_ACCOUNT_ID are required for Fireblocks');
    }
    if (env.CUSTODY_PROVIDER === 'cryptoapis' && (!env.CRYPTOAPIS_API_KEY || !env.CRYPTOAPIS_CALLBACK_SECRET)) {
      errors.push('CRYPTOAPIS_API_KEY and CRYPTOAPIS_CALLBACK_SECRET are required for Crypto APIs');
    }
    if (env.KYT_PROVIDER === 'chainalysis' && !env.CHAINALYSIS_API_KEY) {
      errors.push('CHAINALYSIS_API_KEY is required when KYT_PROVIDER=chainalysis');
    }
    if (env.KYT_PROVIDER === 'trm' && !env.TRM_API_KEY) {
      errors.push('TRM_API_KEY is required when KYT_PROVIDER=trm');
    }
    if (env.EVIDENCE_STORAGE_PROVIDER === 'r2' && (!env.R2_ENDPOINT || !env.R2_ACCESS_KEY_ID || !env.R2_SECRET_ACCESS_KEY || !env.R2_BUCKET_NAME)) {
      errors.push('R2_ENDPOINT/R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, and R2_BUCKET_NAME are required for Cloudflare R2');
    }
    if (errors.length > 0) {
      throw new Error(`Invalid live-mode provider configuration: ${errors.join('; ')}`);
    }
  }
}

export function getProviderReadinessSummary() {
  return {
    sandbox_mode: env.SANDBOX_MODE,
    kyc: {
      provider: env.KYC_PROVIDER,
      environment: env.CASHFREE_ENV,
      configured: env.KYC_PROVIDER === 'sandbox' ? true : Boolean(env.CASHFREE_CLIENT_ID && env.CASHFREE_CLIENT_SECRET),
    },
    bank_verification: {
      provider: env.BANK_VERIFY_PROVIDER,
      mode: 'REVERSE_PENNY_DROP',
      configured: env.BANK_VERIFY_PROVIDER === 'sandbox' ? true : Boolean(env.CASHFREE_CLIENT_ID && env.CASHFREE_CLIENT_SECRET),
    },
    custody: {
      provider: env.CUSTODY_PROVIDER,
      tron_network: env.TRON_NETWORK,
      trongrid_configured: Boolean(env.TRONGRID_API_KEY),
      configured:
        env.CUSTODY_PROVIDER === 'sandbox'
          ? true
          : env.CUSTODY_PROVIDER === 'tronweb'
            ? Boolean(env.TRON_PRIVATE_KEY)
            : env.CUSTODY_PROVIDER === 'fireblocks'
              ? Boolean(env.FIREBLOCKS_API_KEY && env.FIREBLOCKS_PRIVATE_KEY && env.FIREBLOCKS_VAULT_ACCOUNT_ID)
              : Boolean(env.CRYPTOAPIS_API_KEY && env.CRYPTOAPIS_CALLBACK_SECRET),
    },
    kyt_screening: {
      provider: env.KYT_PROVIDER,
      configured:
        env.KYT_PROVIDER === 'sandbox'
          ? true
          : env.KYT_PROVIDER === 'chainalysis'
            ? Boolean(env.CHAINALYSIS_API_KEY)
            : Boolean(env.TRM_API_KEY),
    },
    evidence_storage: {
      provider: env.EVIDENCE_STORAGE_PROVIDER,
      clamav_configured: Boolean(env.CLAMAV_HOST || env.CLAMAV_HTTP_URL),
      configured:
        env.EVIDENCE_STORAGE_PROVIDER === 'postgres' || env.EVIDENCE_STORAGE_PROVIDER === 'local'
          ? true
          : Boolean(env.R2_ENDPOINT && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && env.R2_BUCKET_NAME),
    },
  };
}
