-- PRD V3 Flow Alignment Migration (2026-12-30)

-- 1. Extend BidStatus with DRAFT, EXHAUSTED, ARCHIVED
ALTER TYPE "BidStatus" ADD VALUE IF NOT EXISTS 'DRAFT';
ALTER TYPE "BidStatus" ADD VALUE IF NOT EXISTS 'EXHAUSTED';
ALTER TYPE "BidStatus" ADD VALUE IF NOT EXISTS 'ARCHIVED';

-- 2. Extend DisputeReason with PAID_UNRELEASED
ALTER TYPE "DisputeReason" ADD VALUE IF NOT EXISTS 'PAID_UNRELEASED';

-- 3. Migrate OrderState enum to exact PRD V3 state names
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_enum e
    JOIN pg_type t ON e.enumtypid = t.oid
    WHERE t.typname = 'OrderState' AND e.enumlabel = 'RESERVING'
  ) THEN
    CREATE TYPE "OrderState_new" AS ENUM (
      'LOCK_PENDING',
      'LOCK_FAILED',
      'AWAITING_PAYMENT',
      'PAYMENT_REVIEW',
      'PAID_CLAIMED',
      'RELEASE_PENDING',
      'UNLOCK_PENDING',
      'DISPUTED',
      'COMPLETED',
      'CANCELLED'
    );

    ALTER TABLE "Order" ALTER COLUMN "state" DROP DEFAULT;

    ALTER TABLE "Order"
      ALTER COLUMN "state" TYPE "OrderState_new"
      USING (
        CASE "state"::text
          WHEN 'RESERVING' THEN 'LOCK_PENDING'::"OrderState_new"
          WHEN 'FAILED' THEN 'LOCK_FAILED'::"OrderState_new"
          WHEN 'PAYMENT_REPORTED' THEN 'PAID_CLAIMED'::"OrderState_new"
          WHEN 'RELEASING' THEN 'RELEASE_PENDING'::"OrderState_new"
          WHEN 'EXPIRED' THEN
            CASE WHEN "cancelledAt" IS NOT NULL THEN 'CANCELLED'::"OrderState_new"
                 ELSE 'PAYMENT_REVIEW'::"OrderState_new"
            END
          ELSE "state"::text::"OrderState_new"
        END
      );

    DROP TYPE "OrderState";
    ALTER TYPE "OrderState_new" RENAME TO "OrderState";
    ALTER TABLE "Order" ALTER COLUMN "state" SET DEFAULT 'LOCK_PENDING';
  END IF;
END $$;

-- 4. User public alias fields (hide legal names in public merchant/bid endpoints)
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "publicAlias" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "merchantVerificationScope" TEXT;

-- 5. Bid capacity accounting, opening hours, terms, availability
ALTER TABLE "Bid" ADD COLUMN IF NOT EXISTS "reservedUnits" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "Bid" ADD COLUMN IF NOT EXISTS "consumedUnits" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "Bid" ADD COLUMN IF NOT EXISTS "openingHoursJson" JSONB;
ALTER TABLE "Bid" ADD COLUMN IF NOT EXISTS "terms" TEXT;
ALTER TABLE "Bid" ADD COLUMN IF NOT EXISTS "availableNow" BOOLEAN NOT NULL DEFAULT true;
-- Note: Bid.status stays DEFAULT 'ACTIVE' (avoid referencing newly added enum value 'DRAFT' in same transaction)

-- 6. Quote explicit bank method, consent version & net effective rate
ALTER TABLE "Quote" ADD COLUMN IF NOT EXISTS "sellerMethodId" TEXT;
ALTER TABLE "Quote" ADD COLUMN IF NOT EXISTS "consentVersion" TEXT;
ALTER TABLE "Quote" ADD COLUMN IF NOT EXISTS "netEffectiveRate" DECIMAL(18,4);

-- 7. Order payment speed, fault tracking, sequence counter, PAYMENT_REVIEW notes
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "holdConfirmedAt" TIMESTAMP(3);
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "cancelFault" TEXT;
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "paymentReviewReason" TEXT;
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "noPaymentCheckNotes" TEXT;
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "noPaymentCheckedById" TEXT;
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "noPaymentCheckedAt" TIMESTAMP(3);
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "nextSequence" INTEGER NOT NULL DEFAULT 0;

-- 8. PaymentClaim explicit payerMethodId & sent declaration
ALTER TABLE "PaymentClaim" ADD COLUMN IF NOT EXISTS "payerMethodId" TEXT;
ALTER TABLE "PaymentClaim" ADD COLUMN IF NOT EXISTS "sentDeclaration" BOOLEAN NOT NULL DEFAULT false;

-- 9. DisputeCase 4h update cadence & proposal invalidation on new evidence
ALTER TABLE "DisputeCase" ADD COLUMN IF NOT EXISTS "nextUpdateAt" TIMESTAMP(3);
ALTER TABLE "DisputeCase" ADD COLUMN IF NOT EXISTS "proposalInvalidatedAt" TIMESTAMP(3);
ALTER TABLE "DisputeCase" ADD COLUMN IF NOT EXISTS "invalidationReason" TEXT;

-- 10. Evidence visibility
ALTER TABLE "EvidenceFile" ADD COLUMN IF NOT EXISTS "visibility" TEXT NOT NULL DEFAULT 'BOTH_PARTIES';

-- 11. PlatformConfig independent incident switches & 0.20% (20 bps) default fee
ALTER TABLE "PlatformConfig" ADD COLUMN IF NOT EXISTS "onboardingPaused" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "PlatformConfig" ADD COLUMN IF NOT EXISTS "depositsPaused" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "PlatformConfig" ADD COLUMN IF NOT EXISTS "releasesPaused" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "PlatformConfig" ALTER COLUMN "sellerFeeBps" SET DEFAULT 20;

UPDATE "PlatformConfig"
SET "sellerFeeBps" = 20
WHERE "version" = 1 AND "sandboxMode" = true AND "sellerFeeBps" = 50;

-- 12. Append-only OrderEvent table with unique (orderId, sequence)
CREATE TABLE IF NOT EXISTS "OrderEvent" (
  "id" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "sequence" INTEGER NOT NULL,
  "actorId" TEXT,
  "actorRole" TEXT NOT NULL,
  "eventType" TEXT NOT NULL,
  "body" TEXT,
  "metadata" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "OrderEvent_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "OrderEvent_orderId_sequence_key" ON "OrderEvent"("orderId", "sequence");
CREATE INDEX IF NOT EXISTS "OrderEvent_orderId_sequence_idx" ON "OrderEvent"("orderId", "sequence");
ALTER TABLE "OrderEvent" DROP CONSTRAINT IF EXISTS "OrderEvent_orderId_fkey";
ALTER TABLE "OrderEvent" ADD CONSTRAINT "OrderEvent_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 13. Operation table (unique partner ref, one disposition tracking)
CREATE TABLE IF NOT EXISTS "Operation" (
  "id" TEXT NOT NULL,
  "orderId" TEXT,
  "withdrawalId" TEXT,
  "partnerRef" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "amountUnits" BIGINT NOT NULL,
  "status" TEXT NOT NULL,
  "lastError" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Operation_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "Operation_partnerRef_key" ON "Operation"("partnerRef");
CREATE INDEX IF NOT EXISTS "Operation_orderId_kind_idx" ON "Operation"("orderId", "kind");
CREATE INDEX IF NOT EXISTS "Operation_withdrawalId_idx" ON "Operation"("withdrawalId");
ALTER TABLE "Operation" DROP CONSTRAINT IF EXISTS "Operation_orderId_fkey";
ALTER TABLE "Operation" ADD CONSTRAINT "Operation_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 14. EvidenceAccessLog table
CREATE TABLE IF NOT EXISTS "EvidenceAccessLog" (
  "id" TEXT NOT NULL,
  "evidenceId" TEXT,
  "paymentProofId" TEXT,
  "actorId" TEXT NOT NULL,
  "actorRole" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "EvidenceAccessLog_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "EvidenceAccessLog_evidenceId_createdAt_idx" ON "EvidenceAccessLog"("evidenceId", "createdAt");
CREATE INDEX IF NOT EXISTS "EvidenceAccessLog_paymentProofId_createdAt_idx" ON "EvidenceAccessLog"("paymentProofId", "createdAt");
ALTER TABLE "EvidenceAccessLog" DROP CONSTRAINT IF EXISTS "EvidenceAccessLog_evidenceId_fkey";
ALTER TABLE "EvidenceAccessLog" ADD CONSTRAINT "EvidenceAccessLog_evidenceId_fkey" FOREIGN KEY ("evidenceId") REFERENCES "EvidenceFile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "EvidenceAccessLog" DROP CONSTRAINT IF EXISTS "EvidenceAccessLog_paymentProofId_fkey";
ALTER TABLE "EvidenceAccessLog" ADD CONSTRAINT "EvidenceAccessLog_paymentProofId_fkey" FOREIGN KEY ("paymentProofId") REFERENCES "PaymentProof"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 15. UserBlock table (suppress blocked parties from marketplace)
CREATE TABLE IF NOT EXISTS "UserBlock" (
  "id" TEXT NOT NULL,
  "blockerId" TEXT NOT NULL,
  "blockedId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "UserBlock_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "UserBlock_blockerId_blockedId_key" ON "UserBlock"("blockerId", "blockedId");
CREATE INDEX IF NOT EXISTS "UserBlock_blockerId_idx" ON "UserBlock"("blockerId");
ALTER TABLE "UserBlock" DROP CONSTRAINT IF EXISTS "UserBlock_blockerId_fkey";
ALTER TABLE "UserBlock" ADD CONSTRAINT "UserBlock_blockerId_fkey" FOREIGN KEY ("blockerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "UserBlock" DROP CONSTRAINT IF EXISTS "UserBlock_blockedId_fkey";
ALTER TABLE "UserBlock" ADD CONSTRAINT "UserBlock_blockedId_fkey" FOREIGN KEY ("blockedId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 16. ReconciliationSnapshot table
CREATE TABLE IF NOT EXISTS "ReconciliationSnapshot" (
  "id" TEXT NOT NULL,
  "asset" TEXT NOT NULL DEFAULT 'USDT',
  "kind" TEXT NOT NULL,
  "custodyTotalUnits" BIGINT NOT NULL,
  "internalTotalUnits" BIGINT NOT NULL,
  "differenceUnits" BIGINT NOT NULL,
  "unbalancedJournals" INTEGER NOT NULL,
  "rebuildMismatches" INTEGER NOT NULL,
  "pausedMovements" BOOLEAN NOT NULL DEFAULT false,
  "ownerRef" TEXT,
  "notes" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ReconciliationSnapshot_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "ReconciliationSnapshot_kind_createdAt_idx" ON "ReconciliationSnapshot"("kind", "createdAt");
