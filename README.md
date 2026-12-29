# Veltro — Unified P2P USDT-to-INR Marketplace App

Unified full-stack application combining **Next.js App Router + Tailwind CSS + TanStack Query** UI with **Express.js + TypeScript + Prisma + PostgreSQL (Supabase) + `express-rate-limit` + JWT + Pino + Helmet** in a single server process, single `.env`, and single Render `Dockerfile`.

## Unified Architecture
- `frontend/`: Mobile-first (`360px`) & desktop (`1440px`) Next.js App Router member app (`/home`, `/sell`, `/orders`, `/wallet`, `/account`, `/bids/new`) & separate staff ops console (`/ops`).
- `backend/`: Express `/v1` API, `express-rate-limit` multi-tier throttling, double-entry zero-sum ledger, integer `BigInt` paise & micro-USDT math, PostgreSQL sessions & encrypted dispute evidence storage (`EvidenceBlob`), isolated Member/Staff JWT auth, Cashfree/TronGrid/Crypto APIs/Fireblocks adapters, and embedded PostgreSQL outbox & expiry worker — served alongside Next.js from `backend/src/server.ts` on a single port (`3000`).
- `Dockerfile` & `render.yaml`: Single-container Render deployment (`veltro`) on $0 Free Tier.
- `docs/`: [Production Checklist](docs/production-checklist.md), [Role Matrix](docs/role-matrix.md), and [Deployment & Incident Runbook](docs/runbook.md).

## Global Environment (`.env`)
A single global `.env` (and `.env.example`) at the repository root configures **both** `backend/` and `frontend/`:
- **Backend & Prisma CLI**: `backend/src/config/env.ts` and `backend/scripts/with-root-env.mjs` load root `.env` automatically (without overriding Render/container OS env vars).
- **Frontend (Next.js)**: `frontend/next.config.ts` loads root `.env` during `next dev`, `next build`, and `next start`.

## Deploy on Render (Single Unified Service, $0 Free Tier)
1. Push this repository to GitHub and click **New → Blueprint** in Render pointing at [render.yaml](render.yaml) (or create one **Web Service** using root [Dockerfile](Dockerfile)).
2. Render builds and runs ONE unified service `veltro` (Next.js UI + Express `/v1` API + embedded outbox worker on the same origin and port).
3. Paste your Supabase `DATABASE_URL` and `DIRECT_URL` (plus optional `TRONGRID_API_KEY`) when prompted—Render auto-generates the 7 JWT/encryption/webhook secrets and runs `prisma migrate deploy` automatically.
4. To switch from Sandbox to Live APIs later:
   - Set `SANDBOX_MODE="false"` on `veltro` and add live KYC (`CASHFREE_*`), Bank RPD, and Custody (`CUSTODY_PROVIDER`, `FIREBLOCKS_*` / `CRYPTOAPIS_*`) keys.
   - Sign all 4 Launch Checklist gates in `/ops` → **Admin & Config**.

## Seeded Sandbox Accounts
- **Primary Demo Member (`/login`)**: `user@user.com` / `user@123` (`1,000.00 USDT`, KYC Approved)
- **Seller 1 / Buyer 1 (`/login`)**: `+919876543210` & `+919876543211` / `DemoPass@2026`
- **Pending KYC Member**: `+919876543212` / `DemoPass@2026`
- **Main Admin (`/ops/login`)**: `admin@admin.com` / `admin@123`
- **Other Staff (`/ops/login`)**: `support@veltro.exchange`, `compliance@veltro.exchange`, `treasury@veltro.exchange`, `admin@veltro.exchange` / `StaffPass@2026`
- **Sandbox OTP / TOTP**: `123456`

## Local Unified Commands
```bash
npm run dev               # Launch unified Next.js + Express /v1 API + Worker on http://localhost:3000
npm run build             # Build backend + frontend
npm run start             # Run production unified server on http://localhost:3000
npm run lint:frontend     # Lint Next.js frontend
npm run test:backend      # Unit tests
npm run test:verification # Full HTTP + PostgreSQL verification suite
```
