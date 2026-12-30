-- Sell-only bid creation with immediate crypto lock + 0.50% fee deduction

ALTER TABLE "Bid" ADD COLUMN IF NOT EXISTS "lockedPrincipalUnits" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "Bid" ADD COLUMN IF NOT EXISTS "lockedFeeUnits" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "Bid" ALTER COLUMN "status" SET DEFAULT 'ACTIVE';

-- Platform fee back to 0.50% (50 bps) deducted on sell bid creation
ALTER TABLE "PlatformConfig" ALTER COLUMN "sellerFeeBps" SET DEFAULT 50;
UPDATE "PlatformConfig"
SET "sellerFeeBps" = 50
WHERE "version" = 1 AND "sandboxMode" = true AND "sellerFeeBps" = 20;

-- Archive any old buyer-side BUY bids so the marketplace is strictly Sell-Ad -> Buy-with-INR
UPDATE "Bid"
SET "status" = 'ARCHIVED'
WHERE "side" = 'BUY' AND "status" IN ('ACTIVE', 'DRAFT', 'PAUSED');
