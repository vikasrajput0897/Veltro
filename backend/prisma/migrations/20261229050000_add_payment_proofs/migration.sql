-- CreateTable
CREATE TABLE IF NOT EXISTS "PaymentProof" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "uploaderId" TEXT NOT NULL,
    "originalFilename" TEXT NOT NULL,
    "objectKey" TEXT NOT NULL,
    "encryptionIv" TEXT NOT NULL,
    "encryptionTag" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "scanState" "EvidenceScanState" NOT NULL DEFAULT 'PENDING_SCAN',
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "ciphertext" BYTEA NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentProof_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "PaymentProof_objectKey_key" ON "PaymentProof"("objectKey");
CREATE INDEX IF NOT EXISTS "PaymentProof_orderId_createdAt_idx" ON "PaymentProof"("orderId", "createdAt");

-- AddForeignKey
ALTER TABLE "PaymentProof" DROP CONSTRAINT IF EXISTS "PaymentProof_orderId_fkey";
ALTER TABLE "PaymentProof" ADD CONSTRAINT "PaymentProof_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "PaymentProof" DROP CONSTRAINT IF EXISTS "PaymentProof_uploaderId_fkey";
ALTER TABLE "PaymentProof" ADD CONSTRAINT "PaymentProof_uploaderId_fkey" FOREIGN KEY ("uploaderId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
