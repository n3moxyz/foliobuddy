-- The daily automatic broker sync. Both changes only add: a nullable column and a new
-- table. A server that still runs the previous release ignores them, so this migration is
-- safe to deploy before the new code.

-- AlterTable
ALTER TABLE "User" ADD COLUMN "brokerSyncHour" INTEGER;

-- CreateTable
CREATE TABLE "BrokerAutoSync" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "connector" TEXT NOT NULL,
    "scheduledLocalDate" TEXT NOT NULL,
    "result" TEXT NOT NULL,
    "reason" TEXT,
    "syncRunId" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "reviewedAt" TIMESTAMP(3),

    CONSTRAINT "BrokerAutoSync_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BrokerAutoSync_userId_connector_scheduledLocalDate_key" ON "BrokerAutoSync"("userId", "connector", "scheduledLocalDate");

-- CreateIndex
CREATE INDEX "BrokerAutoSync_userId_connector_startedAt_idx" ON "BrokerAutoSync"("userId", "connector", "startedAt");

-- AddForeignKey
ALTER TABLE "BrokerAutoSync" ADD CONSTRAINT "BrokerAutoSync_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
