-- Phase 2 step 3 of docs/plans/2026-12-01-read-only-broker-connectors.md.
-- IBKR Flex reports compared with Codex syncs, for the 3-day check. Applies nothing.
-- Adds one table. No existing table or column changes.

-- CreateTable
CREATE TABLE "BrokerComparison" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "connector" TEXT NOT NULL,
    "flexAsOf" TIMESTAMP(3) NOT NULL,
    "codexRunId" TEXT NOT NULL,
    "codexAsOf" TIMESTAMP(3) NOT NULL,
    "result" TEXT NOT NULL,
    "details" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BrokerComparison_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BrokerComparison_userId_connector_flexAsOf_codexRunId_key" ON "BrokerComparison"("userId", "connector", "flexAsOf", "codexRunId");

-- AddForeignKey
ALTER TABLE "BrokerComparison" ADD CONSTRAINT "BrokerComparison_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

