-- CreateTable
CREATE TABLE IF NOT EXISTS "EvidenceBlob" (
    "objectKey" TEXT NOT NULL,
    "ciphertext" BYTEA NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EvidenceBlob_pkey" PRIMARY KEY ("objectKey")
);

-- AddForeignKey
ALTER TABLE "EvidenceBlob" DROP CONSTRAINT IF EXISTS "EvidenceBlob_objectKey_fkey";
ALTER TABLE "EvidenceBlob" ADD CONSTRAINT "EvidenceBlob_objectKey_fkey" FOREIGN KEY ("objectKey") REFERENCES "EvidenceFile"("objectKey") ON DELETE CASCADE ON UPDATE CASCADE;
