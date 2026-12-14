-- Broker sync runs now name the account they reconciled. Every run saved before this
-- migration is an IBKR run. The default also covers a server that still runs the previous
-- release for a moment after this migration: it saves IBKR runs and names no location.
ALTER TABLE "IbkrSyncRun" ADD COLUMN "storageLocation" TEXT NOT NULL DEFAULT 'IBKR';

-- One contract id per user and broker, not per user: a Tiger contract id may equal an
-- IBKR conid. Every set of rows the old index accepted is accepted by the new one, so the
-- build cannot fail on existing data. Prisma runs this file in one transaction, so no
-- moment exists without a unique index.
-- PostgreSQL treats NULLs as distinct: a row with no storage location is outside this
-- index. The sync links only rows at a named broker location, and a linked row cannot
-- change its location (routes/positions.ts), so no linked row has a NULL location.
DROP INDEX "Position_userId_ibkrContractId_key";
CREATE UNIQUE INDEX "Position_userId_storageLocation_ibkrContractId_key" ON "Position"("userId", "storageLocation", "ibkrContractId");

-- CreateIndex
CREATE INDEX "IbkrSyncRun_userId_storageLocation_createdAt_idx" ON "IbkrSyncRun"("userId", "storageLocation", "createdAt");
