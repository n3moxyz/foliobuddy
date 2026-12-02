-- CreateTable
CREATE TABLE "BrokerStatementCost" (
    "userId" TEXT NOT NULL,
    "connector" TEXT NOT NULL,
    "instrumentId" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "quantity" DOUBLE PRECISION NOT NULL,
    "avgCostNative" DOUBLE PRECISION NOT NULL,
    "asOf" TIMESTAMP(3) NOT NULL,
    "savedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BrokerStatementCost_pkey" PRIMARY KEY ("userId","connector","asOf","instrumentId")
);

-- CreateTable
CREATE TABLE "PositionCostChange" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "positionId" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "previousAvgCostNative" DOUBLE PRECISION,
    "avgCostNative" DOUBLE PRECISION,
    "source" TEXT NOT NULL,
    "statementAsOf" TIMESTAMP(3),
    "syncRunId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PositionCostChange_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PositionCostChange_positionId_createdAt_idx" ON "PositionCostChange"("positionId", "createdAt");

-- CreateIndex
CREATE INDEX "PositionCostChange_userId_idx" ON "PositionCostChange"("userId");

-- AddForeignKey
ALTER TABLE "BrokerStatementCost" ADD CONSTRAINT "BrokerStatementCost_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PositionCostChange" ADD CONSTRAINT "PositionCostChange_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PositionCostChange" ADD CONSTRAINT "PositionCostChange_positionId_fkey" FOREIGN KEY ("positionId") REFERENCES "Position"("id") ON DELETE CASCADE ON UPDATE CASCADE;

