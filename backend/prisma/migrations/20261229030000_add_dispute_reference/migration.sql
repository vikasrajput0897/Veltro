-- AlterEnum
ALTER TYPE "ChallengePurpose" ADD VALUE IF NOT EXISTS 'PHONE_REGISTER';

-- AlterTable
ALTER TABLE "DisputeCase" ADD COLUMN IF NOT EXISTS "reference" TEXT;
