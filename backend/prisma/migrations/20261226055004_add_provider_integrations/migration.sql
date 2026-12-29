-- CreateEnum
CREATE TYPE "BankVerificationStatus" AS ENUM ('PENDING', 'VERIFIED', 'FAILED', 'EXPIRED', 'REVIEW_REQUIRED');

-- AlterTable
ALTER TABLE "KycCheck" ADD COLUMN     "redirectUrl" TEXT,
ADD COLUMN     "sessionUrl" TEXT;

-- CreateTable
CREATE TABLE "BankVerificationSession" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "verificationId" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'SANDBOX_RPD',
    "providerRefId" TEXT,
    "methodType" "PaymentMethodType" NOT NULL DEFAULT 'UPI',
    "requestedName" TEXT NOT NULL,
    "replaceMethodId" TEXT,
    "qrDataUrl" TEXT,
    "upiIntentUrl" TEXT,
    "pennyDropUrl" TEXT,
    "status" "BankVerificationStatus" NOT NULL DEFAULT 'PENDING',
    "verifiedBankAccountMask" TEXT,
    "verifiedIfsc" TEXT,
    "verifiedUpiMask" TEXT,
    "registeredName" TEXT,
    "nameMatchScore" INTEGER,
    "paymentMethodId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BankVerificationSession_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BankVerificationSession_verificationId_key" ON "BankVerificationSession"("verificationId");

-- CreateIndex
CREATE INDEX "BankVerificationSession_userId_createdAt_idx" ON "BankVerificationSession"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "BankVerificationSession_status_expiresAt_idx" ON "BankVerificationSession"("status", "expiresAt");

-- AddForeignKey
ALTER TABLE "BankVerificationSession" ADD CONSTRAINT "BankVerificationSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
