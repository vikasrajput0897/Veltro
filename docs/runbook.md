# Veltro Deployment & Incident Runbook

## 1. Local Development
```bash
# Start PostgreSQL 16 (or use your local PostgreSQL instance)
docker compose up -d

# Create single global .env at repository root (shared by frontend & backend)
cp .env.example .env

# Install dependencies and run Prisma setup
npm install
npm --workspace=backend run db:generate
npm run db:deploy
npm run db:seed

# Launch unified Next.js + Express /v1 API + Embedded Outbox Worker on http://localhost:3000
npm run dev
```

## 2. Production Deployment on Render
- **Single-Service Blueprint (`render.yaml` + root `Dockerfile`)**: Runs one unified Render Free Web Service (`veltro`) serving both Next.js UI and Express `/v1/*` API (with `RUN_EMBEDDED_WORKER="true"`).
- **Same-Origin First-Party Auth**: Because UI and `/v1/*` are served on the same origin (`NEXT_PUBLIC_API_URL="/"`), `HttpOnly` refresh cookies and binary evidence/CSV downloads work directly without cross-origin CORS or cookie issues.

## 3. Incident Procedures
- **Unbalanced Ledger / Custody Mismatch**: Trigger `PAUSE_WITHDRAWALS` via `/v1/ops/treasury` and verify `unbalanced_journals_count === 0` and `balance_rebuild_mismatches === 0` before resuming.
- **Ambiguous Custody Timeout**: Outbox worker holds locked funds (`RESERVING` or `RELEASING`) and retries partner `lookupStatus` with exponential backoff.
