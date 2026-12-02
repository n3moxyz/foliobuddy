-- Phase 2 step 2 of docs/plans/2026-12-01-read-only-broker-connectors.md.
-- One encrypted, broker-limited read-only credential per user and connector.
-- Adds one table. No existing table or column changes.

-- CreateTable
CREATE TABLE "BrokerCredential" (
    "userId" TEXT NOT NULL,
    "connector" TEXT NOT NULL,
    "ciphertext" BYTEA NOT NULL,
    "iv" BYTEA NOT NULL,
    "keyVersion" INTEGER NOT NULL,
    "queryId" TEXT,
    "expiresAt" TIMESTAMP(3),
    "tokenLast4" TEXT NOT NULL,
    "accountIdLast4" TEXT,
    "lastResult" TEXT,
    "lastResultAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BrokerCredential_pkey" PRIMARY KEY ("userId","connector")
);

-- AddForeignKey
ALTER TABLE "BrokerCredential" ADD CONSTRAINT "BrokerCredential_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

