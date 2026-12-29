-- CreateEnum
CREATE TYPE "UserRole" AS ENUM ('MEMBER', 'BUYER', 'SUPPORT', 'COMPLIANCE', 'TREASURY', 'ADMIN');

-- CreateEnum
CREATE TYPE "AccountStatus" AS ENUM ('ACTIVE', 'RESTRICTED', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "KycStatus" AS ENUM ('NOT_STARTED', 'PENDING', 'APPROVED', 'ACTION_REQUIRED', 'RESTRICTED');

-- CreateEnum
CREATE TYPE "RiskTier" AS ENUM ('LOW', 'MEDIUM', 'HIGH', 'FROZEN');

-- CreateEnum
CREATE TYPE "PaymentMethodType" AS ENUM ('UPI', 'IMPS', 'NEFT', 'RTGS');

-- CreateEnum
CREATE TYPE "PaymentMethodStatus" AS ENUM ('ACTIVE', 'REVIEW_REQUIRED', 'REPLACED', 'COMPROMISED', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "BidStatus" AS ENUM ('ACTIVE', 'PAUSED', 'CLOSED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "OrderState" AS ENUM ('RESERVING', 'AWAITING_PAYMENT', 'PAYMENT_REPORTED', 'RELEASING', 'COMPLETED', 'CANCELLED', 'EXPIRED', 'DISPUTED', 'FAILED');

-- CreateEnum
CREATE TYPE "DisputeReason" AS ENUM ('MISSING_CREDIT', 'WRONG_AMOUNT', 'NAME_MISMATCH', 'LATE_TRANSFER', 'SUSPECTED_FRAUD', 'OTHER');

-- CreateEnum
CREATE TYPE "DisputeStatus" AS ENUM ('OPEN', 'UNDER_REVIEW', 'PENDING_APPROVAL', 'RESOLVED_RELEASE', 'RESOLVED_UNLOCK', 'ESCALATED', 'CLOSED');

-- CreateEnum
CREATE TYPE "EvidenceScanState" AS ENUM ('PENDING_SCAN', 'CLEAN', 'QUARANTINED');

-- CreateEnum
CREATE TYPE "LedgerOwnerType" AS ENUM ('USER', 'PLATFORM_FEE', 'CUSTODY_PENDING', 'CUSTODY_SETTLED', 'WITHDRAWAL_OUTBOUND', 'ADJUSTMENT');

-- CreateEnum
CREATE TYPE "LedgerAccountKind" AS ENUM ('AVAILABLE', 'RESERVED', 'PENDING_DEPOSIT', 'SYSTEM');

-- CreateEnum
CREATE TYPE "DepositStatus" AS ENUM ('PENDING', 'CONFIRMED', 'EXCEPTION_WRONG_ASSET', 'EXCEPTION_REORG', 'EXCEPTION_UNMATCHED', 'FAILED');

-- CreateEnum
CREATE TYPE "WithdrawalStatus" AS ENUM ('RESERVED', 'DISPATCHING', 'BROADCAST', 'SETTLED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "OutboxStatus" AS ENUM ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'DEAD_LETTER');

-- CreateEnum
CREATE TYPE "ChallengePurpose" AS ENUM ('RELEASE_ORDER', 'WITHDRAWAL', 'CHANGE_BANK_METHOD', 'PASSWORD_RECOVERY');

-- CreateEnum
CREATE TYPE "ChallengeMethod" AS ENUM ('TOTP', 'PASSKEY_SIM', 'OTP');

-- CreateEnum
CREATE TYPE "ChallengeStatus" AS ENUM ('PENDING', 'VERIFIED', 'CONSUMED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "RiskHoldScope" AS ENUM ('TRADING', 'WITHDRAWAL', 'ALL');

-- CreateEnum
CREATE TYPE "ConfigStatus" AS ENUM ('DRAFT', 'PENDING_APPROVAL', 'ACTIVE', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "TreasuryExceptionStatus" AS ENUM ('OPEN', 'INVESTIGATING', 'RESOLVED');

-- CreateTable
CREATE TABLE "User" (
    "id" TEXT NOT NULL,
    "publicRef" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "email" TEXT,
    "phoneVerified" BOOLEAN NOT NULL DEFAULT false,
    "passwordHash" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "role" "UserRole" NOT NULL DEFAULT 'MEMBER',
    "status" "AccountStatus" NOT NULL DEFAULT 'ACTIVE',
    "riskTier" "RiskTier" NOT NULL DEFAULT 'LOW',
    "kycStatus" "KycStatus" NOT NULL DEFAULT 'NOT_STARTED',
    "tradingRestricted" BOOLEAN NOT NULL DEFAULT false,
    "withdrawalHoldUntil" TIMESTAMP(3),
    "totpSecretEnc" TEXT,
    "totpEnabled" BOOLEAN NOT NULL DEFAULT false,
    "passkeyRegistered" BOOLEAN NOT NULL DEFAULT false,
    "consentVersion" TEXT NOT NULL DEFAULT '2026-12-v1',
    "tokenVersion" INTEGER NOT NULL DEFAULT 1,
    "dailyExposurePaise" BIGINT NOT NULL DEFAULT 50000000,
    "maxOpenOrders" INTEGER NOT NULL DEFAULT 5,
    "permittedMethods" TEXT[] DEFAULT ARRAY['UPI', 'IMPS', 'NEFT']::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuthSession" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "audience" TEXT NOT NULL,
    "refreshTokenHash" TEXT NOT NULL,
    "deviceLabel" TEXT NOT NULL,
    "ipAddress" TEXT NOT NULL,
    "userAgent" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuthSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuthChallenge" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "purpose" "ChallengePurpose" NOT NULL,
    "orderId" TEXT,
    "method" "ChallengeMethod" NOT NULL,
    "codeHash" TEXT,
    "status" "ChallengeStatus" NOT NULL DEFAULT 'PENDING',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "verifiedAt" TIMESTAMP(3),
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuthChallenge_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KycCheck" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'SANDBOX_KYC',
    "providerRef" TEXT NOT NULL,
    "decision" "KycStatus" NOT NULL,
    "verifiedLegalName" TEXT,
    "reasonCode" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "KycCheck_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentMethod" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "methodType" "PaymentMethodType" NOT NULL,
    "beneficiaryName" TEXT NOT NULL,
    "maskedAccount" TEXT NOT NULL,
    "accountDetailsEnc" TEXT NOT NULL,
    "providerToken" TEXT NOT NULL,
    "nameMatchScore" INTEGER NOT NULL DEFAULT 100,
    "version" INTEGER NOT NULL DEFAULT 1,
    "status" "PaymentMethodStatus" NOT NULL DEFAULT 'ACTIVE',
    "replacedById" TEXT,
    "compromiseReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PaymentMethod_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Bid" (
    "id" TEXT NOT NULL,
    "publicBidId" TEXT NOT NULL,
    "buyerId" TEXT NOT NULL,
    "asset" TEXT NOT NULL DEFAULT 'USDT',
    "fiat" TEXT NOT NULL DEFAULT 'INR',
    "side" TEXT NOT NULL DEFAULT 'BUY',
    "rate" DECIMAL(18,4) NOT NULL,
    "minPaise" BIGINT NOT NULL,
    "maxPaise" BIGINT NOT NULL,
    "totalUnits" BIGINT NOT NULL,
    "remainingUnits" BIGINT NOT NULL,
    "paymentMethodId" TEXT NOT NULL,
    "paymentMethodType" "PaymentMethodType" NOT NULL,
    "paymentWindowMin" INTEGER NOT NULL DEFAULT 15,
    "status" "BidStatus" NOT NULL DEFAULT 'ACTIVE',
    "version" INTEGER NOT NULL DEFAULT 1,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Bid_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Quote" (
    "id" TEXT NOT NULL,
    "bidId" TEXT NOT NULL,
    "bidVersion" INTEGER NOT NULL,
    "sellerId" TEXT NOT NULL,
    "buyerId" TEXT NOT NULL,
    "rate" DECIMAL(18,4) NOT NULL,
    "quantityUnits" BIGINT NOT NULL,
    "feeUnits" BIGINT NOT NULL,
    "requiredUnits" BIGINT NOT NULL,
    "grossPaise" BIGINT NOT NULL,
    "withholdingPaise" BIGINT NOT NULL,
    "expectedPaise" BIGINT NOT NULL,
    "feeConfigVersion" INTEGER NOT NULL DEFAULT 1,
    "taxConfigVersion" INTEGER NOT NULL DEFAULT 1,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Quote_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Order" (
    "id" TEXT NOT NULL,
    "publicOrderId" TEXT NOT NULL,
    "quoteId" TEXT NOT NULL,
    "bidId" TEXT NOT NULL,
    "bidVersion" INTEGER NOT NULL,
    "buyerId" TEXT NOT NULL,
    "sellerId" TEXT NOT NULL,
    "sellerMethodId" TEXT NOT NULL,
    "sellerMethodVersion" INTEGER NOT NULL,
    "buyerMethodId" TEXT NOT NULL,
    "buyerMethodVersion" INTEGER NOT NULL,
    "state" "OrderState" NOT NULL DEFAULT 'RESERVING',
    "rate" DECIMAL(18,4) NOT NULL,
    "quantityUnits" BIGINT NOT NULL,
    "feeUnits" BIGINT NOT NULL,
    "reservedUnits" BIGINT NOT NULL,
    "grossPaise" BIGINT NOT NULL,
    "withholdingPaise" BIGINT NOT NULL,
    "expectedPaise" BIGINT NOT NULL,
    "deadline" TIMESTAMP(3),
    "holdPartnerRef" TEXT,
    "releasePartnerRef" TEXT,
    "paidReportedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" TEXT,
    "frozenByDispute" BOOLEAN NOT NULL DEFAULT false,
    "version" INTEGER NOT NULL DEFAULT 1,
    "snapshotJson" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Order_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentClaim" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "buyerId" TEXT NOT NULL,
    "bankRef" TEXT NOT NULL,
    "bankRefHash" TEXT NOT NULL,
    "bankRefMask" TEXT NOT NULL,
    "paymentRail" TEXT NOT NULL,
    "claimedPaise" BIGINT NOT NULL,
    "reportedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentClaim_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DisputeCase" (
    "id" TEXT NOT NULL,
    "caseRef" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "openedById" TEXT NOT NULL,
    "reason" "DisputeReason" NOT NULL,
    "narrative" TEXT NOT NULL,
    "status" "DisputeStatus" NOT NULL DEFAULT 'OPEN',
    "priority" INTEGER NOT NULL DEFAULT 2,
    "riskScore" INTEGER NOT NULL DEFAULT 30,
    "amountPaise" BIGINT NOT NULL,
    "isLinkedIncident" BOOLEAN NOT NULL DEFAULT false,
    "responseDeadline" TIMESTAMP(3) NOT NULL,
    "escalatedAt" TIMESTAMP(3),
    "reviewerId" TEXT,
    "proposedOutcome" TEXT,
    "proposedNotes" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "approverId" TEXT,
    "outcome" TEXT,
    "resolutionSummary" TEXT,
    "appealInstructions" TEXT,
    "approvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DisputeCase_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EvidenceFile" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "uploaderId" TEXT NOT NULL,
    "originalFilename" TEXT NOT NULL,
    "objectKey" TEXT NOT NULL,
    "encryptionIv" TEXT NOT NULL,
    "encryptionTag" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "scanState" "EvidenceScanState" NOT NULL DEFAULT 'PENDING_SCAN',
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EvidenceFile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrderMessage" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "senderId" TEXT,
    "senderRole" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrderMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LedgerAccount" (
    "id" TEXT NOT NULL,
    "ownerKey" TEXT NOT NULL,
    "ownerType" "LedgerOwnerType" NOT NULL,
    "userId" TEXT,
    "asset" TEXT NOT NULL DEFAULT 'USDT',
    "accountKind" "LedgerAccountKind" NOT NULL,
    "balanceUnits" BIGINT NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LedgerAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Journal" (
    "id" TEXT NOT NULL,
    "operationKey" TEXT NOT NULL,
    "orderId" TEXT,
    "withdrawalId" TEXT,
    "depositId" TEXT,
    "kind" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "createdByActor" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Journal_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Posting" (
    "id" TEXT NOT NULL,
    "journalId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "asset" TEXT NOT NULL DEFAULT 'USDT',
    "signedUnits" BIGINT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Posting_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PartnerEvent" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PROCESSED',
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PartnerEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OutboxEvent" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "payloadRef" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextRunAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedBy" TEXT,
    "lockedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "processedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OutboxEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DepositAddress" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "network" TEXT NOT NULL DEFAULT 'TRON_TRC20',
    "tokenContract" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "acknowledgedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DepositAddress_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DepositTransaction" (
    "id" TEXT NOT NULL,
    "userId" TEXT,
    "chain" TEXT NOT NULL,
    "txHash" TEXT NOT NULL,
    "eventIndex" INTEGER NOT NULL,
    "tokenContract" TEXT NOT NULL,
    "toAddress" TEXT NOT NULL,
    "units" BIGINT NOT NULL,
    "confirmations" INTEGER NOT NULL DEFAULT 0,
    "requiredConfirmations" INTEGER NOT NULL DEFAULT 19,
    "screeningStatus" TEXT NOT NULL DEFAULT 'PENDING',
    "status" "DepositStatus" NOT NULL DEFAULT 'PENDING',
    "exceptionRef" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DepositTransaction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WithdrawalRequest" (
    "id" TEXT NOT NULL,
    "publicRef" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "network" TEXT NOT NULL DEFAULT 'TRON_TRC20',
    "toAddress" TEXT NOT NULL,
    "requestedUnits" BIGINT NOT NULL,
    "feeUnits" BIGINT NOT NULL,
    "netUnits" BIGINT NOT NULL,
    "challengeId" TEXT NOT NULL,
    "screeningStatus" TEXT NOT NULL DEFAULT 'PASSED',
    "status" "WithdrawalStatus" NOT NULL DEFAULT 'RESERVED',
    "partnerRef" TEXT,
    "txHash" TEXT,
    "failureReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WithdrawalRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PartnerCustodyMock" (
    "id" TEXT NOT NULL,
    "partnerHoldRef" TEXT NOT NULL,
    "orderId" TEXT,
    "withdrawalId" TEXT,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "amountUnits" BIGINT NOT NULL,
    "simulateBehavior" TEXT NOT NULL DEFAULT 'NORMAL',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PartnerCustodyMock_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IdempotencyRecord" (
    "id" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "operation" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "statusCode" INTEGER NOT NULL,
    "responseBody" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "IdempotencyRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformConfig" (
    "id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "sellerFeeBps" INTEGER NOT NULL DEFAULT 50,
    "withholdingBps" INTEGER NOT NULL DEFAULT 0,
    "withdrawalFeeUnits" BIGINT NOT NULL DEFAULT 1000000,
    "minDepositUnits" BIGINT NOT NULL DEFAULT 5000000,
    "requiredConfirmations" INTEGER NOT NULL DEFAULT 19,
    "enabledNetwork" TEXT NOT NULL DEFAULT 'TRON_TRC20',
    "tokenContract" TEXT NOT NULL DEFAULT 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
    "enabledPaymentMethods" TEXT[] DEFAULT ARRAY['UPI', 'IMPS', 'NEFT']::TEXT[],
    "tradingPaused" BOOLEAN NOT NULL DEFAULT false,
    "withdrawalsPaused" BOOLEAN NOT NULL DEFAULT false,
    "sandboxMode" BOOLEAN NOT NULL DEFAULT true,
    "liveTradingEnabled" BOOLEAN NOT NULL DEFAULT false,
    "taxConfigApproved" BOOLEAN NOT NULL DEFAULT true,
    "launchChecklistJson" JSONB NOT NULL,
    "status" "ConfigStatus" NOT NULL DEFAULT 'ACTIVE',
    "proposedById" TEXT,
    "approvedById" TEXT,
    "effectiveAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlatformConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RiskHold" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "scope" "RiskHoldScope" NOT NULL,
    "reasonCode" TEXT NOT NULL,
    "notes" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "reviewDate" TIMESTAMP(3) NOT NULL,
    "createdById" TEXT NOT NULL,
    "liftedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RiskHold_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuditLog" (
    "id" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "actorRole" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "targetType" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "reason" TEXT,
    "requestId" TEXT NOT NULL,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Notification" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "deepLink" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "readAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Notification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TreasuryException" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "asset" TEXT NOT NULL DEFAULT 'USDT',
    "amountUnits" BIGINT NOT NULL,
    "status" "TreasuryExceptionStatus" NOT NULL DEFAULT 'OPEN',
    "notes" TEXT,
    "resolvedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TreasuryException_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "User_publicRef_key" ON "User"("publicRef");

-- CreateIndex
CREATE UNIQUE INDEX "User_phone_key" ON "User"("phone");

-- CreateIndex
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

-- CreateIndex
CREATE UNIQUE INDEX "AuthSession_refreshTokenHash_key" ON "AuthSession"("refreshTokenHash");

-- CreateIndex
CREATE INDEX "AuthSession_userId_revokedAt_idx" ON "AuthSession"("userId", "revokedAt");

-- CreateIndex
CREATE INDEX "AuthChallenge_userId_purpose_status_idx" ON "AuthChallenge"("userId", "purpose", "status");

-- CreateIndex
CREATE UNIQUE INDEX "KycCheck_providerRef_key" ON "KycCheck"("providerRef");

-- CreateIndex
CREATE INDEX "KycCheck_userId_createdAt_idx" ON "KycCheck"("userId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentMethod_providerToken_key" ON "PaymentMethod"("providerToken");

-- CreateIndex
CREATE INDEX "PaymentMethod_ownerId_status_idx" ON "PaymentMethod"("ownerId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "Bid_publicBidId_key" ON "Bid"("publicBidId");

-- CreateIndex
CREATE INDEX "Bid_status_asset_fiat_paymentMethodType_idx" ON "Bid"("status", "asset", "fiat", "paymentMethodType");

-- CreateIndex
CREATE INDEX "Bid_buyerId_status_idx" ON "Bid"("buyerId", "status");

-- CreateIndex
CREATE INDEX "Quote_sellerId_createdAt_idx" ON "Quote"("sellerId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Order_publicOrderId_key" ON "Order"("publicOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "Order_quoteId_key" ON "Order"("quoteId");

-- CreateIndex
CREATE UNIQUE INDEX "Order_holdPartnerRef_key" ON "Order"("holdPartnerRef");

-- CreateIndex
CREATE UNIQUE INDEX "Order_releasePartnerRef_key" ON "Order"("releasePartnerRef");

-- CreateIndex
CREATE INDEX "Order_sellerId_state_createdAt_idx" ON "Order"("sellerId", "state", "createdAt");

-- CreateIndex
CREATE INDEX "Order_buyerId_state_createdAt_idx" ON "Order"("buyerId", "state", "createdAt");

-- CreateIndex
CREATE INDEX "Order_state_deadline_idx" ON "Order"("state", "deadline");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentClaim_orderId_key" ON "PaymentClaim"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "DisputeCase_caseRef_key" ON "DisputeCase"("caseRef");

-- CreateIndex
CREATE INDEX "DisputeCase_status_priority_createdAt_idx" ON "DisputeCase"("status", "priority", "createdAt");

-- CreateIndex
CREATE INDEX "DisputeCase_orderId_idx" ON "DisputeCase"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "EvidenceFile_objectKey_key" ON "EvidenceFile"("objectKey");

-- CreateIndex
CREATE INDEX "EvidenceFile_caseId_idx" ON "EvidenceFile"("caseId");

-- CreateIndex
CREATE INDEX "OrderMessage_orderId_createdAt_idx" ON "OrderMessage"("orderId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "LedgerAccount_ownerKey_key" ON "LedgerAccount"("ownerKey");

-- CreateIndex
CREATE INDEX "LedgerAccount_userId_asset_accountKind_idx" ON "LedgerAccount"("userId", "asset", "accountKind");

-- CreateIndex
CREATE UNIQUE INDEX "Journal_operationKey_key" ON "Journal"("operationKey");

-- CreateIndex
CREATE INDEX "Journal_orderId_idx" ON "Journal"("orderId");

-- CreateIndex
CREATE INDEX "Journal_createdAt_idx" ON "Journal"("createdAt");

-- CreateIndex
CREATE INDEX "Posting_journalId_idx" ON "Posting"("journalId");

-- CreateIndex
CREATE INDEX "Posting_accountId_createdAt_idx" ON "Posting"("accountId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "PartnerEvent_provider_eventId_key" ON "PartnerEvent"("provider", "eventId");

-- CreateIndex
CREATE INDEX "OutboxEvent_status_nextRunAt_idx" ON "OutboxEvent"("status", "nextRunAt");

-- CreateIndex
CREATE UNIQUE INDEX "DepositAddress_address_key" ON "DepositAddress"("address");

-- CreateIndex
CREATE UNIQUE INDEX "DepositAddress_userId_network_key" ON "DepositAddress"("userId", "network");

-- CreateIndex
CREATE INDEX "DepositTransaction_userId_createdAt_idx" ON "DepositTransaction"("userId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "DepositTransaction_chain_txHash_eventIndex_key" ON "DepositTransaction"("chain", "txHash", "eventIndex");

-- CreateIndex
CREATE UNIQUE INDEX "WithdrawalRequest_publicRef_key" ON "WithdrawalRequest"("publicRef");

-- CreateIndex
CREATE UNIQUE INDEX "WithdrawalRequest_partnerRef_key" ON "WithdrawalRequest"("partnerRef");

-- CreateIndex
CREATE INDEX "WithdrawalRequest_userId_createdAt_idx" ON "WithdrawalRequest"("userId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "PartnerCustodyMock_partnerHoldRef_key" ON "PartnerCustodyMock"("partnerHoldRef");

-- CreateIndex
CREATE INDEX "IdempotencyRecord_expiresAt_idx" ON "IdempotencyRecord"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "IdempotencyRecord_actorId_operation_idempotencyKey_key" ON "IdempotencyRecord"("actorId", "operation", "idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "PlatformConfig_version_key" ON "PlatformConfig"("version");

-- CreateIndex
CREATE INDEX "RiskHold_userId_status_idx" ON "RiskHold"("userId", "status");

-- CreateIndex
CREATE INDEX "AuditLog_targetType_targetId_createdAt_idx" ON "AuditLog"("targetType", "targetId", "createdAt");

-- CreateIndex
CREATE INDEX "AuditLog_actorId_createdAt_idx" ON "AuditLog"("actorId", "createdAt");

-- CreateIndex
CREATE INDEX "Notification_userId_readAt_createdAt_idx" ON "Notification"("userId", "readAt", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "TreasuryException_reference_key" ON "TreasuryException"("reference");

-- AddForeignKey
ALTER TABLE "AuthSession" ADD CONSTRAINT "AuthSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuthChallenge" ADD CONSTRAINT "AuthChallenge_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KycCheck" ADD CONSTRAINT "KycCheck_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentMethod" ADD CONSTRAINT "PaymentMethod_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Bid" ADD CONSTRAINT "Bid_buyerId_fkey" FOREIGN KEY ("buyerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Bid" ADD CONSTRAINT "Bid_paymentMethodId_fkey" FOREIGN KEY ("paymentMethodId") REFERENCES "PaymentMethod"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Quote" ADD CONSTRAINT "Quote_bidId_fkey" FOREIGN KEY ("bidId") REFERENCES "Bid"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Quote" ADD CONSTRAINT "Quote_sellerId_fkey" FOREIGN KEY ("sellerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Quote" ADD CONSTRAINT "Quote_buyerId_fkey" FOREIGN KEY ("buyerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_quoteId_fkey" FOREIGN KEY ("quoteId") REFERENCES "Quote"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_bidId_fkey" FOREIGN KEY ("bidId") REFERENCES "Bid"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_buyerId_fkey" FOREIGN KEY ("buyerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_sellerId_fkey" FOREIGN KEY ("sellerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_sellerMethodId_fkey" FOREIGN KEY ("sellerMethodId") REFERENCES "PaymentMethod"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_buyerMethodId_fkey" FOREIGN KEY ("buyerMethodId") REFERENCES "PaymentMethod"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentClaim" ADD CONSTRAINT "PaymentClaim_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentClaim" ADD CONSTRAINT "PaymentClaim_buyerId_fkey" FOREIGN KEY ("buyerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DisputeCase" ADD CONSTRAINT "DisputeCase_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DisputeCase" ADD CONSTRAINT "DisputeCase_openedById_fkey" FOREIGN KEY ("openedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DisputeCase" ADD CONSTRAINT "DisputeCase_reviewerId_fkey" FOREIGN KEY ("reviewerId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DisputeCase" ADD CONSTRAINT "DisputeCase_approverId_fkey" FOREIGN KEY ("approverId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EvidenceFile" ADD CONSTRAINT "EvidenceFile_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "DisputeCase"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EvidenceFile" ADD CONSTRAINT "EvidenceFile_uploaderId_fkey" FOREIGN KEY ("uploaderId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderMessage" ADD CONSTRAINT "OrderMessage_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderMessage" ADD CONSTRAINT "OrderMessage_senderId_fkey" FOREIGN KEY ("senderId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LedgerAccount" ADD CONSTRAINT "LedgerAccount_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Journal" ADD CONSTRAINT "Journal_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Posting" ADD CONSTRAINT "Posting_journalId_fkey" FOREIGN KEY ("journalId") REFERENCES "Journal"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Posting" ADD CONSTRAINT "Posting_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "LedgerAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DepositAddress" ADD CONSTRAINT "DepositAddress_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DepositTransaction" ADD CONSTRAINT "DepositTransaction_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WithdrawalRequest" ADD CONSTRAINT "WithdrawalRequest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformConfig" ADD CONSTRAINT "PlatformConfig_proposedById_fkey" FOREIGN KEY ("proposedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformConfig" ADD CONSTRAINT "PlatformConfig_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RiskHold" ADD CONSTRAINT "RiskHold_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RiskHold" ADD CONSTRAINT "RiskHold_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RiskHold" ADD CONSTRAINT "RiskHold_liftedById_fkey" FOREIGN KEY ("liftedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TreasuryException" ADD CONSTRAINT "TreasuryException_resolvedById_fkey" FOREIGN KEY ("resolvedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
