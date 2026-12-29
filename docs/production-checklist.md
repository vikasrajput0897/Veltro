# Production Deployment & Launch Checklist

## 1. Secrets & Security Hardening
Generate unique 32-byte production secrets (required by `assertProductionEnvSafe()` when `NODE_ENV=production`):
```bash
npm --workspace=backend run gen:secrets
```
Note: `DATA_ENCRYPTION_KEY` must be a **64-character hex string** (`32` AES-256 bytes) or at least 32 high-entropy characters. Store it securely — losing it makes encrypted bank details and evidence files unreadable.

## 2. Database Setup
- **PostgreSQL (Render PostgreSQL / Supabase / Neon / RDS)**:
  - Set `DATABASE_URL` and `DIRECT_URL`.
  - On **Supabase + Render (IPv4)**: use the **Transaction Pooler** (port `6543`, `?pgbouncer=true`) for `DATABASE_URL` and the **Session Pooler** (port `5432` on `pooler.supabase.com`) for `DIRECT_URL`.
  - `backend/Dockerfile` automatically runs `./node_modules/.bin/prisma migrate deploy` before starting Express.
  - Rate limiting uses `express-rate-limit` + multi-dimensional device/account checks; 30-second quote expiries, idempotency locks, JWT revocations, encrypted dispute evidence blobs (`EvidenceBlob`), and the durable outbox run directly against PostgreSQL with zero Redis or external bucket dependency.

## 3. Production Provider Environment Variables
When moving from sandbox (`SANDBOX_MODE="true"`) to live providers (`SANDBOX_MODE="false"`), `assertProductionEnvSafe()` enforces credentials for the active providers in `backend/src/config/env.ts`:
- **Cashfree Verification Suite (DigiLocker KYC + Reverse Penny Drop QR)**:
  - `KYC_PROVIDER="cashfree"`, `BANK_VERIFY_PROVIDER="cashfree"`, `CASHFREE_ENV="production"`
  - `CASHFREE_CLIENT_ID`, `CASHFREE_CLIENT_SECRET`, `CASHFREE_WEBHOOK_SECRET`
  - Configure Cashfree webhooks to `https://<your-api>/v1/webhooks/kyc` and `https://<your-api>/v1/webhooks/bank-verification`
- **Custody & TRON TRC-20 (Fireblocks or Crypto APIs + TronGrid)**:
  - `CUSTODY_PROVIDER="fireblocks"` (`FIREBLOCKS_BASE_URL`, `FIREBLOCKS_API_KEY`, `FIREBLOCKS_PRIVATE_KEY`, `FIREBLOCKS_VAULT_ACCOUNT_ID`, `FIREBLOCKS_ASSET_ID="USDT_TRX"`, `FIREBLOCKS_JWKS_URL`) or `CUSTODY_PROVIDER="cryptoapis"` (`CRYPTOAPIS_API_KEY`, `CRYPTOAPIS_WALLET_ID`, `CRYPTOAPIS_CALLBACK_SECRET`)
  - `TRON_NETWORK="mainnet"` (or `"nile"` for testnet) and `TRONGRID_API_KEY`
  - Configure custody webhooks to `https://<your-api>/v1/webhooks/custody`
- **KYT Screening (Chainalysis or TRM Labs)**:
  - `KYT_PROVIDER="chainalysis"` (`CHAINALYSIS_API_KEY`) or `KYT_PROVIDER="trm"` (`TRM_API_KEY`)
- **Encrypted Evidence Storage (PostgreSQL default, or optional Cloudflare R2 + ClamAV)**:
  - Default `EVIDENCE_STORAGE_PROVIDER="postgres"` stores AES-256-GCM encrypted files in `EvidenceBlob` inside PostgreSQL (persistent across Render redeploys).
  - Optional S3-compatible object store: `EVIDENCE_STORAGE_PROVIDER="r2"`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`.
  - `CLAMAV_HOST` / `CLAMAV_PORT=3310` (or `CLAMAV_HTTP_URL`).

## 4. Render Deployment
- Push to GitHub and deploy [render.yaml](file:///render.yaml) as a Render Blueprint (or create one Docker Web Service from root `Dockerfile`): runs a single unified `veltro` service (Next.js UI + Express `/v1` API + embedded outbox worker) on one port and origin.

## 5. Pre-Live-Trading Gates (PRD Page 11)
Keep `SANDBOX_MODE="true"` and `liveTradingEnabled=false` until all 4 Launch Checklist gates (`founderCounsel`, `complianceOwner`, `financeOwner`, `partnershipsEngineering`) are signed with evidence references in `/ops`.
