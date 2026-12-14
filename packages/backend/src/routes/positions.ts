import { Router } from 'express';
import { z } from 'zod';
import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { portfolioService } from '../services/portfolioService.js';
import { AppError, userSafeErrorMessage } from '../middleware/errorHandler.js';
import { logger } from '../lib/logger.js';
import {
  MAX_POSITIONS_PER_CATEGORY,
  MAX_ASSET_NAME_LENGTH,
  MAX_ASSET_SYMBOL_LENGTH,
  ASSET_CATEGORIES,
  AssetCategory,
  STORAGE_TYPES,
  StorageType,
  categoryGroup,
  CATEGORIES_IN_GROUP,
  CategoryGroup,
  PriceProvider,
} from '../lib/constants.js';
import {
  applyPositionDelta,
  calculatePositionValue,
  importPriceFeed,
  sameClassSymbolKey,
} from '../lib/domain.js';
import { parseBoundedIntegerQuery } from '../lib/queryParams.js';
import { navTransaction } from '../services/unitTrustNavService.js';
import { projectNativeCosts } from '../services/nativeCostService.js';
import { currentFiatCashAsset, fiatCashCurrency } from '../services/fiatCashService.js';
import { requireUnmanagedCash, isActiveIbkrPosition } from '../lib/ibkrCashGuard.js';
import { nativeCostFields, nativeCostChange, validateNativeCost } from '../lib/nativeCost.js';
import {
  reconcileNativeCosts,
  restoreNativeCosts,
} from '../services/nativeReconciliationService.js';
import {
  FUND_MANAGER_SOURCES,
  findFundManagerSource,
} from '../services/providers/fundManagerSources.js';

const router = Router();

const createPositionSchema = z.object({
  assetId: z.string().min(1),
  quantity: z.number().finite().positive(),
  avgCostUsd: z.number().finite().min(0).default(0),
  ...nativeCostFields,
  storageType: z.enum(STORAGE_TYPES).default(StorageType.WALLET),
  storageLocation: z.string().optional(),
  notes: z.string().optional(),
  custodyOf: z.string().nullable().optional(),
  fundingCashPositionId: z.string().min(1).nullable().optional(),
});

const positionDeltaSchema = z.object({
  mode: z.enum(['add', 'reduce']),
  quantity: z.number().finite().positive(),
  // JSON 1e999 parses to Infinity; .finite() keeps it out of the history table.
  totalCostUsd: z.number().finite().min(0).optional(),
  // Reduce only: sale proceeds. Never touches cost basis; credited to the linked cash pile.
  proceedsUsd: z.number().finite().min(0).optional(),
  nativeAmount: z.number().finite().min(0).optional(),
  fxRateToUsd: z.number().finite().positive().optional(),
});

const updatePositionSchema = createPositionSchema.partial().extend({
  // A full reduce lands on quantity 0 (the delta check below still guards the math);
  // only creation insists on a positive quantity.
  quantity: z.number().finite().min(0).optional(),
  positionDelta: positionDeltaSchema.optional(),
});

const FLOAT_TOLERANCE = 1e-6;

interface FundingCashPosition {
  id: string;
  assetId: string;
  quantity: number;
  avgCostUsd: number;
  ibkrCash?: unknown;
  asset: {
    category: string;
    currentPriceUsd: number | null;
  };
}

/**
 * Change applied to the cash pile linked to a position change: `reduce` when
 * the pile pays for a purchase, `add` when it receives sale proceeds.
 */
interface LinkedCashDelta {
  mode: 'add' | 'reduce';
  quantity: number;
  result: ReturnType<typeof applyPositionDelta>;
}
type NativeTransfer = { amount: number; currency: string } | undefined;

function numbersClose(a: number, b: number) {
  return Math.abs(a - b) <= FLOAT_TOLERANCE * Math.max(1, Math.abs(a), Math.abs(b));
}

async function buildFundingCashDelta(
  fundingCashPosition: FundingCashPosition,
  purchaseCostUsd: number,
  tx: TransactionClient,
  nativeTransfer?: NativeTransfer
): Promise<LinkedCashDelta> {
  requireUnmanagedCash(fundingCashPosition);
  if (categoryGroup(fundingCashPosition.asset.category) !== CategoryGroup.STABLES) {
    throw new AppError('Funding position must be a cash position', 400);
  }

  fundingCashPosition.asset = await currentFiatCashAsset(fundingCashPosition.asset, tx);
  const fundingPriceUsd =
    fundingCashPosition.asset.currentPriceUsd ?? fundingCashPosition.avgCostUsd;

  if (!(purchaseCostUsd > 0)) {
    throw new AppError('Funding cash source requires a positive position cost', 400);
  }

  if (!(fundingPriceUsd > 0)) {
    throw new AppError('Funding cash position needs a usable USD price', 400);
  }

  try {
    const quantityToReduce =
      nativeTransfer && nativeTransfer.currency === fiatCashCurrency(fundingCashPosition.asset)
        ? nativeTransfer.amount
        : purchaseCostUsd / fundingPriceUsd;
    const result = applyPositionDelta({
      currentQuantity: fundingCashPosition.quantity,
      currentAvgCostUsd: fundingCashPosition.avgCostUsd,
      deltaQuantity: quantityToReduce,
      mode: 'reduce',
    });
    return { mode: 'reduce', quantity: quantityToReduce, result };
  } catch (error) {
    throw new AppError(
      error instanceof Error ? error.message : 'Funding cash position cannot cover cost',
      400
    );
  }
}

// Mirror of buildFundingCashDelta for a reduce: the sale proceeds are deposited
// into the cash pile at its current USD price, so a $100 sale adds ~135 units to
// an SGD pile but 100 units to a USDC pile. Proceeds carry their own cost basis.
async function buildProceedsCashDelta(
  cashPosition: FundingCashPosition,
  proceedsUsd: number,
  tx: TransactionClient,
  nativeTransfer?: NativeTransfer
): Promise<LinkedCashDelta> {
  requireUnmanagedCash(cashPosition);
  if (categoryGroup(cashPosition.asset.category) !== CategoryGroup.STABLES) {
    throw new AppError('Proceeds destination must be a cash position', 400);
  }

  cashPosition.asset = await currentFiatCashAsset(cashPosition.asset, tx);
  const cashPriceUsd = cashPosition.asset.currentPriceUsd ?? cashPosition.avgCostUsd;

  if (!(proceedsUsd > 0)) {
    throw new AppError('Sending proceeds to a cash pile requires a positive sale amount', 400);
  }

  if (!(cashPriceUsd > 0)) {
    throw new AppError('Proceeds cash position needs a usable USD price', 400);
  }

  try {
    const quantityToAdd =
      nativeTransfer && nativeTransfer.currency === fiatCashCurrency(cashPosition.asset)
        ? nativeTransfer.amount
        : proceedsUsd / cashPriceUsd;
    const result = applyPositionDelta({
      currentQuantity: cashPosition.quantity,
      currentAvgCostUsd: cashPosition.avgCostUsd,
      deltaQuantity: quantityToAdd,
      mode: 'add',
      deltaTotalCostUsd: proceedsUsd,
    });
    return { mode: 'add', quantity: quantityToAdd, result };
  } catch (error) {
    throw new AppError(
      error instanceof Error ? error.message : 'Proceeds cash position cannot receive the sale',
      400
    );
  }
}

// Writes the cash side of a linked add/reduce inside the caller's transaction:
// new totals + value fields on the pile, plus a history row sharing operationId
// so canceling either side from history restores both.
// The shared client is `$extends`-wrapped, so Prisma.TransactionClient does not
// match it; derive the interactive-transaction client type from the instance.
type TransactionClient = Omit<
  typeof prisma,
  '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'
>;

async function applyLinkedCashDelta(
  tx: TransactionClient,
  params: {
    userId: string;
    cashPosition: FundingCashPosition;
    delta: LinkedCashDelta;
    operationId: string;
    createdAt: Date;
  }
) {
  const { userId, cashPosition, delta, operationId, createdAt } = params;
  const nextValueFields = calculatePositionValue({
    quantity: delta.result.nextQuantity,
    avgCostUsd: delta.result.nextAvgCostUsd,
    currentPriceUsd: cashPosition.asset.currentPriceUsd,
  });

  await tx.position.update({
    where: { id: cashPosition.id },
    data: {
      quantity: delta.result.nextQuantity,
      avgCostUsd: delta.result.nextAvgCostUsd,
      ...nextValueFields,
    },
  });

  await tx.positionHistory.create({
    data: {
      userId,
      positionId: cashPosition.id,
      assetId: cashPosition.assetId,
      mode: delta.mode,
      quantity: delta.quantity,
      costBasisUsd: delta.result.deltaCostUsd,
      previousQuantity: cashPosition.quantity,
      previousAvgCostUsd: cashPosition.avgCostUsd,
      previousTotalCostUsd: delta.result.currentTotalCostUsd,
      nextQuantity: delta.result.nextQuantity,
      nextAvgCostUsd: delta.result.nextAvgCostUsd,
      nextTotalCostUsd: delta.result.nextTotalCostUsd,
      operationId,
      createdAt,
    },
  });
}

router.get('/', async (req, res, next) => {
  try {
    const userId = req.userId!;

    const positions = await prisma.position.findMany({
      where: { userId },
      include: {
        asset: true,
      },
      orderBy: [{ marketValueUsd: 'desc' }, { createdAt: 'desc' }],
      take: 500,
    });

    res.json(await projectNativeCosts(positions.filter(isActiveIbkrPosition)));
  } catch (error) {
    next(error);
  }
});

router.get('/summary', async (req, res, next) => {
  try {
    const summary = await portfolioService.getSummary(req.userId!);
    res.json(summary);
  } catch (error) {
    next(error);
  }
});

const nativeReconciliationRequest = z.discriminatedUnion('action', [
  z.object({ action: z.literal('preview'), input: z.unknown() }),
  z.object({
    action: z.literal('apply'),
    input: z.unknown(),
    expectedState: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  z.object({ action: z.literal('restore-preview'), backup: z.unknown() }),
  z.object({ action: z.literal('restore'), backup: z.unknown() }),
]);
router.get('/native-cost-capabilities', (_req, res) => {
  res.json({ supported: true, bulkImportIdempotency: true });
});
router.post('/native-cost-reconciliation', async (req, res, next) => {
  try {
    const data = nativeReconciliationRequest.parse(req.body);
    const result =
      data.action === 'preview' || data.action === 'apply'
        ? await reconcileNativeCosts(
            req.userId!,
            data.input,
            data.action === 'apply' ? data.expectedState : undefined
          )
        : await restoreNativeCosts(req.userId!, data.backup, data.action === 'restore');
    res.json(result);
  } catch (error) {
    next(error);
  }
});

router.get('/allocation/category', async (req, res, next) => {
  try {
    const allocation = await portfolioService.getAllocationByCategory(req.userId!);
    res.json(allocation);
  } catch (error) {
    next(error);
  }
});

router.get('/allocation/storage', async (req, res, next) => {
  try {
    const allocation = await portfolioService.getAllocationByStorage(req.userId!);
    res.json(allocation);
  } catch (error) {
    next(error);
  }
});

router.get('/performers/top', async (req, res, next) => {
  try {
    const limit = parseBoundedIntegerQuery(req.query.limit, {
      name: 'limit',
      defaultValue: 5,
      max: 100,
    });
    const performers = await portfolioService.getTopPerformers(req.userId!, limit);
    res.json(performers);
  } catch (error) {
    next(error);
  }
});

router.get('/performers/worst', async (req, res, next) => {
  try {
    const limit = parseBoundedIntegerQuery(req.query.limit, {
      name: 'limit',
      defaultValue: 5,
      max: 100,
    });
    const performers = await portfolioService.getWorstPerformers(req.userId!, limit);
    res.json(performers);
  } catch (error) {
    next(error);
  }
});

const bulkImportPositionSchema = z.object({
  // A broker aggregate requires its signed currency ledger, not a flattened import.
  ibkrCash: z.never().optional(),
  asset: z.object({
    coingeckoId: z.string().nullable().optional(),
    // Same caps as single-asset creation, so bulk import can't bypass them.
    symbol: z.string().min(1).max(MAX_ASSET_SYMBOL_LENGTH),
    name: z.string().trim().min(1).max(MAX_ASSET_NAME_LENGTH),
    // An old frontend deployed against the new snapshots endpoint can still send
    // "category": null (an old snapshot row with an unresolvable ticker) — treat
    // that exactly like a missing category, not a validation failure.
    category: z.enum(ASSET_CATEGORIES).nullable().optional(),
    // Optional provider wiring — honored only when creating a new Asset row.
    // Lets a copy/paste round-trip of equities and unit trusts preserve the
    // price feed (Yahoo / manual NAV) for tickers not yet in the DB.
    priceProvider: z.enum(['coingecko', 'yahoo', 'manual', 'fund-manager']).nullable().optional(),
    isin: z.string().max(20).nullable().optional(),
    providerAssetId: z.string().nullable().optional(),
    nativeCurrency: z.string().nullable().optional(),
    exchange: z.string().nullable().optional(),
  }),
  quantity: z.number().finite().positive(),
  avgCostUsd: z.number().finite().min(0).default(0),
  ...nativeCostFields,
  storageType: z.enum(STORAGE_TYPES).default(StorageType.CEX),
  storageLocation: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
  custodyOf: z.string().nullable().optional(),
});

interface BulkSymbolRow {
  asset: {
    symbol: string;
    category: string;
    priceProvider?: string | null;
    coingeckoId?: string | null;
  };
  categoryProvided: boolean;
}

// A row that names its category may reuse only an asset in the same category
// group with its ticker. A row without one (hand-written JSON) may reuse a
// same-ticker asset only when a single group holds that ticker and the row's
// price feed agrees: with StablecoinX's USDE equity and the Ethena USDe
// stablecoin both catalogued, picking either would be a guess.
function findBulkSymbolMatch<T extends { symbol: string; category: string; priceProvider: string }>(
  assetMap: Map<string, T>,
  row: BulkSymbolRow
): T | undefined {
  const { symbol, category } = row.asset;
  if (row.categoryProvided) return assetMap.get(sameClassSymbolKey(symbol, category));
  const upper = symbol.toUpperCase();
  const matches = [...assetMap.values()].filter((asset) => asset.symbol.toUpperCase() === upper);
  if (matches.length > 1) {
    throw new AppError(
      `${upper} matches more than one asset type (${matches
        .map((asset) => asset.category)
        .join(', ')}); add "category" to this row`,
      400
    );
  }
  const [match] = matches;
  const rowProvider =
    row.asset.priceProvider ?? (row.asset.coingeckoId ? PriceProvider.COINGECKO : undefined);
  return match && (!rowProvider || match.priceProvider === rowProvider) ? match : undefined;
}

const bulkImportSchema = z.object({
  requestId: z.string().uuid().optional(),
  positions: z.array(
    bulkImportPositionSchema.transform((pos) => ({
      ...pos,
      // A missing (or explicitly null) category still defaults to crypto for new
      // rows, but the symbol lookup has to know it wasn't provided (see
      // findBulkSymbolMatch).
      categoryProvided: pos.asset.category != null,
      asset: { ...pos.asset, category: pos.asset.category ?? AssetCategory.LIQUID_CRYPTO },
    }))
  ),
});

router.post('/bulk', async (req, res, next) => {
  try {
    const userId = req.userId!;
    const { positions, requestId } = bulkImportSchema.parse(req.body);
    logger.info('Bulk position import request received:', { positionCount: positions.length });

    // Row IDs retain the request identity across lost replies and server restarts.
    // The user scope prevents cross-account replays. Row indexes preserve intentional
    // duplicate rows within a batch, while a new request ID starts a separate import.
    const digest = (value: string) => createHash('sha256').update(value).digest('hex');
    const batchPrefix = requestId
      ? `import_${digest(JSON.stringify([userId, requestId.toLowerCase()]))}_`
      : null;
    const rowPrefix = batchPrefix ? `${batchPrefix}${digest(JSON.stringify(positions))}_` : null;
    let batchChecked = false;

    if (batchPrefix && rowPrefix) {
      const priorRows = await prisma.position.findMany({
        where: { userId, id: { startsWith: batchPrefix } },
        select: { id: true },
      });
      if (priorRows.some((row) => !row.id.startsWith(rowPrefix))) {
        throw new AppError(
          'This import request already contains different data. Start a new import.',
          409
        );
      }
    }

    const results: Array<{ success: boolean; symbol: string; error?: string }> = [];

    const existingAssets = await prisma.asset.findMany();
    // Keyed per category group: tickers collide across classes (USDE is both a
    // stablecoin and StablecoinX's equity), and a symbol match must not cross them.
    const assetMap = new Map(
      existingAssets.map((a) => [sameClassSymbolKey(a.symbol, a.category), a])
    );
    const coingeckoMap = new Map(
      existingAssets.filter((a) => a.coingeckoId).map((a) => [a.coingeckoId!, a])
    );
    // (priceProvider, providerAssetId) is unique, and it is the row price refresh reads.
    const providerKey = (priceProvider: string, providerAssetId: string) =>
      `${priceProvider}:${providerAssetId}`;
    const providerMap = new Map(
      existingAssets
        .filter((a) => a.providerAssetId)
        .map((a) => [providerKey(a.priceProvider, a.providerAssetId!), a])
    );

    for (const [rowIndex, pos] of positions.entries()) {
      try {
        const nativeCurrency = pos.asset.nativeCurrency?.trim().toUpperCase() || 'USD';
        const isin =
          pos.asset.isin?.trim().toUpperCase() ||
          (pos.asset.priceProvider === 'fund-manager'
            ? pos.asset.providerAssetId?.toUpperCase()
            : null);
        const manager = findFundManagerSource({
          ...pos.asset,
          priceProvider: pos.asset.priceProvider ?? undefined,
          nativeCurrency,
          isin,
        });
        if (
          (isin && FUND_MANAGER_SOURCES.some((fund) => fund.isin === isin) && !manager) ||
          (pos.asset.priceProvider === 'fund-manager' &&
            (!manager || pos.asset.providerAssetId !== manager.isin))
        ) {
          throw new AppError(
            'Fund manager identity, category or currency does not match the supported share class',
            400
          );
        }
        const identityMatches = existingAssets.filter(
          (candidate) =>
            candidate.category === 'UNIT_TRUST' &&
            candidate.nativeCurrency === nativeCurrency &&
            (manager
              ? findFundManagerSource(candidate)?.isin === manager.isin
              : !!isin && candidate.isin?.toUpperCase() === isin)
        );
        const canonical = identityMatches.find(
          (candidate) =>
            candidate.priceProvider === 'fund-manager' &&
            candidate.providerAssetId === manager?.isin
        );
        if (identityMatches.length > 1 && !canonical) {
          throw new AppError(
            'Multiple catalogue records match this share class; reconcile them before importing',
            409
          );
        }
        const feed = importPriceFeed(pos.asset);
        let asset =
          canonical ||
          identityMatches[0] ||
          (feed.providerAssetId &&
            providerMap.get(providerKey(feed.priceProvider, feed.providerAssetId))) ||
          (pos.asset.coingeckoId && coingeckoMap.get(pos.asset.coingeckoId)) ||
          findBulkSymbolMatch(assetMap, pos);

        if (
          asset &&
          pos.asset.category === 'UNIT_TRUST' &&
          (asset.category !== 'UNIT_TRUST' ||
            asset.nativeCurrency !== nativeCurrency ||
            (isin && asset.isin && asset.isin.toUpperCase() !== isin))
        ) {
          throw new AppError('Existing asset belongs to a different fund or share class', 409);
        }

        if (!asset) {
          const data = {
            coingeckoId: pos.asset.coingeckoId || null,
            symbol: pos.asset.symbol.toUpperCase(),
            name: pos.asset.name,
            category: pos.asset.category,
            currentPriceUsd: null,
            priceProvider: manager ? 'fund-manager' : feed.priceProvider,
            providerAssetId: manager?.isin ?? feed.providerAssetId,
            nativeCurrency,
            exchange: pos.asset.exchange || null,
            isin: manager?.isin ?? isin ?? null,
          };
          asset = manager
            ? await prisma.asset.upsert({
                where: {
                  priceProvider_providerAssetId: {
                    priceProvider: 'fund-manager',
                    providerAssetId: manager.isin,
                  },
                },
                create: data,
                update: {},
              })
            : await prisma.asset.create({ data });
          existingAssets.push(asset);
          assetMap.set(sameClassSymbolKey(asset.symbol, asset.category), asset);
          if (asset.coingeckoId) {
            coingeckoMap.set(asset.coingeckoId, asset);
          }
          if (asset.providerAssetId) {
            providerMap.set(providerKey(asset.priceProvider, asset.providerAssetId), asset);
          }
        }

        await navTransaction(async (tx) => {
          if (batchPrefix && rowPrefix) {
            if (!batchChecked) {
              const batchRows = await tx.position.findMany({
                where: { userId, id: { startsWith: batchPrefix } },
                select: { id: true },
              });
              if (batchRows.some((row) => !row.id.startsWith(rowPrefix))) {
                throw new AppError(
                  'This import request already contains different data. Start a new import.',
                  409
                );
              }
            }
            const imported = await tx.position.findFirst({
              where: { id: `${rowPrefix}${rowIndex}`, userId },
              select: { id: true },
            });
            if (imported) return;
          }
          const storedAsset =
            asset.category === 'UNIT_TRUST' || fiatCashCurrency(asset)
              ? await tx.asset.findUnique({ where: { id: asset.id } })
              : asset;
          if (!storedAsset) throw new AppError('Asset not found', 404);
          const pricedAsset = await currentFiatCashAsset(storedAsset, tx);
          validateNativeCost(pos, pricedAsset);
          await projectNativeCosts([{ ...pos, asset: pricedAsset }], tx);
          const valueFields = calculatePositionValue({
            quantity: pos.quantity,
            avgCostUsd: pos.avgCostUsd,
            currentPriceUsd: pricedAsset.currentPriceUsd,
          });

          await tx.position.create({
            data: {
              ...(rowPrefix ? { id: `${rowPrefix}${rowIndex}` } : {}),
              userId,
              assetId: asset.id,
              quantity: pos.quantity,
              avgCostUsd: pos.avgCostUsd,
              avgCostNative: pos.avgCostNative,
              costCurrency: pos.costCurrency,
              storageType: pos.storageType,
              storageLocation: pos.storageLocation?.trim() || null,
              notes: pos.notes || null,
              custodyOf: pos.custodyOf?.trim() || null,
              ...valueFields,
            },
          });
        });

        batchChecked = true;

        results.push({ success: true, symbol: pos.asset.symbol });
      } catch (e) {
        if (!(e instanceof AppError)) logger.warn('[Bulk Import] Position row failed:', e);
        results.push({ success: false, symbol: pos.asset.symbol, error: userSafeErrorMessage(e) });
      }
    }

    const successCount = results.filter((r) => r.success).length;
    res.status(201).json({ results, successCount, totalCount: positions.length });
  } catch (error) {
    next(error);
  }
});

router.get('/:id/history', async (req, res, next) => {
  try {
    const position = await prisma.position.findFirst({
      where: {
        id: req.params.id,
        userId: req.userId!,
      },
      select: { id: true },
    });

    if (!position) {
      throw new AppError('Position not found', 404);
    }

    const history = await prisma.positionHistory.findMany({
      where: {
        positionId: req.params.id,
        userId: req.userId!,
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });

    res.json(history);
  } catch (error) {
    next(error);
  }
});

// One note for each change an IBKR sync or restore made to the native average cost.
router.get('/:id/cost-changes', async (req, res, next) => {
  try {
    const position = await prisma.position.findFirst({
      where: { id: req.params.id, userId: req.userId! },
      select: { id: true },
    });
    if (!position) {
      throw new AppError('Position not found', 404);
    }
    const changes = await prisma.positionCostChange.findMany({
      where: { positionId: req.params.id, userId: req.userId! },
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: {
        id: true,
        currency: true,
        previousAvgCostNative: true,
        avgCostNative: true,
        source: true,
        statementAsOf: true,
        createdAt: true,
      },
    });
    res.json(changes);
  } catch (error) {
    next(error);
  }
});

router.delete('/:id/history/:historyId', async (req, res, next) => {
  try {
    const position = await navTransaction(async (tx) => {
      const existing = await tx.position.findFirst({
        where: {
          id: req.params.id,
          userId: req.userId!,
        },
        include: { asset: true },
      });

      if (!existing) {
        throw new AppError('Position not found', 404);
      }

      requireUnmanagedCash(existing);

      const historyEntry = await tx.positionHistory.findFirst({
        where: {
          id: req.params.historyId,
          positionId: existing.id,
          userId: req.userId!,
        },
      });

      if (!historyEntry) {
        throw new AppError('Position history entry not found', 404);
      }

      if (historyEntry.mode === 'reset') {
        throw new AppError('Manual total reset entries cannot be cancelled from history', 400);
      }

      const entriesToCancel = [{ history: historyEntry, position: existing }];

      if (historyEntry.operationId) {
        const relatedHistoryEntries = await tx.positionHistory.findMany({
          where: {
            operationId: historyEntry.operationId,
            userId: req.userId!,
            id: { not: historyEntry.id },
          },
        });

        for (const relatedHistoryEntry of relatedHistoryEntries) {
          if (relatedHistoryEntry.mode === 'reset') {
            throw new AppError('Manual total reset entries cannot be cancelled from history', 400);
          }

          const relatedPosition = await tx.position.findFirst({
            where: {
              id: relatedHistoryEntry.positionId,
              userId: req.userId!,
            },
            include: { asset: true },
          });

          if (!relatedPosition) {
            throw new AppError('Related position for history entry not found', 404);
          }

          entriesToCancel.push({ history: relatedHistoryEntry, position: relatedPosition });
        }
      }

      for (const entryToCancel of entriesToCancel) {
        requireUnmanagedCash(entryToCancel.position);
        const latestHistoryEntry = await tx.positionHistory.findFirst({
          where: {
            positionId: entryToCancel.position.id,
            userId: req.userId!,
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { id: true },
        });

        if (latestHistoryEntry?.id !== entryToCancel.history.id) {
          throw new AppError('Only the latest position history entry can be cancelled', 400);
        }

        const currentTotalCostUsd =
          entryToCancel.position.quantity * entryToCancel.position.avgCostUsd;
        if (
          entryToCancel.position.assetId !== entryToCancel.history.assetId ||
          !numbersClose(entryToCancel.position.quantity, entryToCancel.history.nextQuantity) ||
          !numbersClose(entryToCancel.position.avgCostUsd, entryToCancel.history.nextAvgCostUsd) ||
          (entryToCancel.position.avgCostNative ?? null) !==
            (entryToCancel.history.nextAvgCostNative ?? null) ||
          (entryToCancel.position.costCurrency ?? null) !==
            (entryToCancel.history.costCurrency ?? null) ||
          !numbersClose(currentTotalCostUsd, entryToCancel.history.nextTotalCostUsd)
        ) {
          throw new AppError('Position has changed since this history entry was recorded', 409);
        }
      }

      let updatedRequestedPosition = null;

      for (const entryToCancel of entriesToCancel) {
        const pricedAsset = await currentFiatCashAsset(entryToCancel.position.asset, tx);
        const valueFields = calculatePositionValue({
          quantity: entryToCancel.history.previousQuantity,
          avgCostUsd: entryToCancel.history.previousAvgCostUsd,
          currentPriceUsd: pricedAsset.currentPriceUsd,
        });

        const updatedPosition = await tx.position.update({
          where: { id: entryToCancel.position.id },
          data: {
            quantity: entryToCancel.history.previousQuantity,
            avgCostUsd: entryToCancel.history.previousAvgCostUsd,
            avgCostNative: entryToCancel.history.previousAvgCostNative,
            costCurrency:
              entryToCancel.history.previousAvgCostNative != null
                ? entryToCancel.history.costCurrency
                : null,
            ...valueFields,
          },
          include: {
            asset: true,
          },
        });

        const deletedHistory = await tx.positionHistory.deleteMany({
          where: {
            id: entryToCancel.history.id,
            positionId: entryToCancel.position.id,
            userId: req.userId!,
          },
        });

        if (deletedHistory.count === 0) {
          throw new AppError('Position history entry not found', 404);
        }

        if (entryToCancel.position.id === existing.id) {
          updatedRequestedPosition = updatedPosition;
        }
      }

      if (!updatedRequestedPosition) {
        throw new AppError('Position history entry not found', 404);
      }

      return updatedRequestedPosition;
    });

    res.json((await projectNativeCosts([position]))[0]);
  } catch (error) {
    next(error);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const position = await prisma.position.findUnique({
      where: { id: req.params.id },
      include: {
        asset: true,
      },
    });

    if (!position || position.userId !== req.userId) {
      throw new AppError('Position not found', 404);
    }

    res.json((await projectNativeCosts([position]))[0]);
  } catch (error) {
    next(error);
  }
});

// POST /api/positions - Create a new position
router.post('/', async (req, res, next) => {
  try {
    const data = createPositionSchema.parse(req.body);
    const fundingCashPositionId = data.fundingCashPositionId?.trim() || null;

    // Verify asset exists
    const asset = await prisma.asset.findUnique({
      where: { id: data.assetId },
    });

    if (!asset) {
      throw new AppError('Asset not found', 404);
    }
    validateNativeCost(data, asset);
    await projectNativeCosts([{ ...data, asset }]);

    const group = categoryGroup(asset.category);
    const categoryPositions = await prisma.position.findMany({
      where: {
        userId: req.userId!,
        custodyOf: null,
        asset: { category: { in: CATEGORIES_IN_GROUP[group] } },
      },
    });

    if (categoryPositions.length >= MAX_POSITIONS_PER_CATEGORY) {
      const groupLabel: Record<CategoryGroup, string> = {
        crypto: 'crypto',
        stables: 'cash',
        equities: 'equities',
        unit_trusts: 'unit-trust',
      };
      throw new AppError(
        `Maximum ${MAX_POSITIONS_PER_CATEGORY} ${groupLabel[group]} positions allowed`,
        400
      );
    }

    const position = await navTransaction(async (tx) => {
      const storedAsset =
        asset.category === 'UNIT_TRUST' || fiatCashCurrency(asset)
          ? await tx.asset.findUnique({ where: { id: asset.id } })
          : asset;
      if (!storedAsset) throw new AppError('Asset not found', 404);
      const pricedAsset = await currentFiatCashAsset(storedAsset, tx);
      const valueFields = calculatePositionValue({
        quantity: data.quantity,
        avgCostUsd: data.avgCostUsd,
        currentPriceUsd: pricedAsset.currentPriceUsd,
      });

      const storageLocation = data.storageLocation?.trim() || null;
      const custodyOf = data.custodyOf?.trim() || null;
      const purchaseCostUsd = data.quantity * data.avgCostUsd;

      const fundingCashPosition = fundingCashPositionId
        ? await tx.position.findFirst({
            where: {
              id: fundingCashPositionId,
              userId: req.userId!,
              custodyOf: null,
            },
            include: { asset: true },
          })
        : null;

      if (fundingCashPositionId && !fundingCashPosition) {
        throw new AppError('Funding cash position not found', 404);
      }

      const fundingDelta = fundingCashPosition
        ? await buildFundingCashDelta(
            fundingCashPosition,
            purchaseCostUsd,
            tx,
            fiatCashCurrency(pricedAsset)
              ? { amount: data.quantity, currency: fiatCashCurrency(pricedAsset)! }
              : data.avgCostNative != null && data.costCurrency
                ? { amount: data.quantity * data.avgCostNative, currency: data.costCurrency }
                : undefined
          )
        : null;
      const initialOperationId = data.avgCostNative != null && fundingDelta ? randomUUID() : null;

      const createdPosition = await tx.position.create({
        data: {
          userId: req.userId!,
          assetId: data.assetId,
          quantity: data.quantity,
          avgCostUsd: data.avgCostUsd,
          avgCostNative: data.avgCostNative,
          costCurrency: data.costCurrency,
          storageType: data.storageType,
          storageLocation,
          notes: data.notes,
          custodyOf,
          ...valueFields,
        },
        include: {
          asset: true,
        },
      });

      if (data.avgCostNative != null && data.costCurrency) {
        await tx.positionHistory.create({
          data: {
            userId: req.userId!,
            positionId: createdPosition.id,
            assetId: data.assetId,
            mode: 'add',
            quantity: data.quantity,
            costBasisUsd: purchaseCostUsd,
            previousQuantity: 0,
            previousAvgCostUsd: 0,
            previousTotalCostUsd: 0,
            nextQuantity: data.quantity,
            nextAvgCostUsd: data.avgCostUsd,
            nextTotalCostUsd: purchaseCostUsd,
            costCurrency: data.costCurrency,
            costBasisNative: data.quantity * data.avgCostNative,
            previousAvgCostNative: 0,
            nextAvgCostNative: data.avgCostNative,
            fxRateToUsd: data.avgCostNative > 0 ? data.avgCostUsd / data.avgCostNative : null,
            operationId: initialOperationId,
          },
        });
      }

      if (fundingCashPosition && fundingDelta) {
        const nextValueFields = calculatePositionValue({
          quantity: fundingDelta.result.nextQuantity,
          avgCostUsd: fundingDelta.result.nextAvgCostUsd,
          currentPriceUsd: fundingCashPosition.asset.currentPriceUsd,
        });

        await tx.position.update({
          where: { id: fundingCashPosition.id },
          data: {
            quantity: fundingDelta.result.nextQuantity,
            avgCostUsd: fundingDelta.result.nextAvgCostUsd,
            ...nextValueFields,
          },
        });

        await tx.positionHistory.create({
          data: {
            userId: req.userId!,
            positionId: fundingCashPosition.id,
            assetId: fundingCashPosition.assetId,
            mode: 'reduce',
            quantity: fundingDelta.quantity,
            costBasisUsd: fundingDelta.result.deltaCostUsd,
            previousQuantity: fundingCashPosition.quantity,
            previousAvgCostUsd: fundingCashPosition.avgCostUsd,
            previousTotalCostUsd: fundingDelta.result.currentTotalCostUsd,
            nextQuantity: fundingDelta.result.nextQuantity,
            nextAvgCostUsd: fundingDelta.result.nextAvgCostUsd,
            nextTotalCostUsd: fundingDelta.result.nextTotalCostUsd,
            operationId: initialOperationId,
          },
        });
      }

      return createdPosition;
    });

    res.status(201).json((await projectNativeCosts([position]))[0]);
  } catch (error) {
    next(error);
  }
});

router.put('/:id', async (req, res, next) => {
  try {
    const data = updatePositionSchema.parse(req.body);
    const {
      positionDelta,
      fundingCashPositionId: rawFundingCashPositionId,
      ...positionData
    } = data;
    const fundingCashPositionId = rawFundingCashPositionId?.trim() || null;

    const existing = await prisma.position.findFirst({
      where: {
        id: req.params.id,
        userId: req.userId!,
      },
      include: { asset: true },
    });

    if (!existing) {
      throw new AppError('Position not found', 404);
    }

    requireUnmanagedCash(existing);
    if (
      existing.ibkrContractId != null &&
      ((positionData.assetId && positionData.assetId !== existing.assetId) ||
        (positionData.storageType && positionData.storageType !== existing.storageType) ||
        (positionData.storageLocation !== undefined &&
          positionData.storageLocation !== existing.storageLocation) ||
        !!positionData.custodyOf)
    ) {
      throw new AppError(
        'A linked broker holding must keep its instrument, broker and ownership',
        409
      );
    }

    if (fundingCashPositionId && !positionDelta) {
      throw new AppError(
        'A linked cash position is only supported when adding to or reducing a position',
        400
      );
    }

    if (positionDelta?.mode === 'add' && positionDelta.proceedsUsd !== undefined) {
      throw new AppError('Sale proceeds are only supported when reducing a position', 400);
    }

    if (
      fundingCashPositionId &&
      positionDelta?.mode === 'reduce' &&
      !((positionDelta.proceedsUsd ?? 0) > 0)
    ) {
      throw new AppError('Sending proceeds to a cash pile requires a positive sale amount', 400);
    }

    if (fundingCashPositionId === existing.id) {
      throw new AppError('A position cannot fund itself', 400);
    }

    // Custody rows sit outside net worth, so moving owned cash into or out of one
    // would mint value (or a hole) that nothing offsets. Check the custody state
    // this request leaves behind, not just the stored one.
    const nextCustodyOf =
      positionData.custodyOf !== undefined
        ? positionData.custodyOf?.trim() || null
        : existing.custodyOf;
    if (fundingCashPositionId && nextCustodyOf) {
      throw new AppError('Held-for-others positions cannot be linked to a cash pile', 400);
    }

    let valueAsset = existing.asset;
    if (positionData.assetId && positionData.assetId !== existing.assetId) {
      const nextAsset = await prisma.asset.findUnique({
        where: { id: positionData.assetId },
      });
      if (!nextAsset) {
        throw new AppError('Asset not found', 404);
      }
      valueAsset = nextAsset;
    }

    const quantity = positionData.quantity ?? existing.quantity;
    const avgCostUsd = positionData.avgCostUsd ?? existing.avgCostUsd;
    let valueFields = calculatePositionValue({
      quantity,
      avgCostUsd,
      currentPriceUsd: valueAsset.currentPriceUsd,
    });
    const assetChanged =
      positionData.assetId !== undefined && positionData.assetId !== existing.assetId;
    if (assetChanged && (existing.avgCostNative != null || positionData.avgCostNative != null)) {
      throw new AppError('Reconcile native costs before changing the asset identity', 400);
    }
    const nativeChange = nativeCostChange(existing, positionData, positionDelta);
    if (
      !positionDelta &&
      existing.avgCostNative != null &&
      (!numbersClose(quantity, existing.quantity) ||
        !numbersClose(avgCostUsd, existing.avgCostUsd)) &&
      positionData.avgCostNative === undefined
    ) {
      throw new AppError('Native cost must be supplied when correcting this position', 400);
    }
    await projectNativeCosts([
      { ...existing, ...nativeChange.position, quantity, avgCostUsd, asset: valueAsset },
    ]);
    validateNativeCost({ ...existing, ...nativeChange.position }, valueAsset);
    const manualTotalsChanged =
      !positionDelta &&
      (positionData.quantity !== undefined ||
        positionData.avgCostUsd !== undefined ||
        positionData.avgCostNative !== undefined ||
        positionData.costCurrency !== undefined ||
        assetChanged) &&
      (assetChanged ||
        !numbersClose(quantity, existing.quantity) ||
        !numbersClose(avgCostUsd, existing.avgCostUsd) ||
        (positionData.avgCostNative !== undefined &&
          positionData.avgCostNative !== existing.avgCostNative) ||
        (positionData.costCurrency !== undefined &&
          positionData.costCurrency !== existing.costCurrency));

    if (positionDelta) {
      if (positionData.quantity === undefined || positionData.avgCostUsd === undefined) {
        throw new AppError('Position delta updates must include quantity and average cost', 400);
      }
      if (positionDelta.mode === 'add' && positionDelta.totalCostUsd === undefined) {
        throw new AppError('Position add history requires a total cost', 400);
      }

      const previousTotalCostUsd = existing.quantity * existing.avgCostUsd;
      const deltaCostBasisUsd =
        positionDelta.mode === 'add'
          ? positionDelta.totalCostUsd!
          : positionDelta.quantity * existing.avgCostUsd;
      const multiplier = positionDelta.mode === 'add' ? 1 : -1;
      const expectedNextQuantity = existing.quantity + positionDelta.quantity * multiplier;
      const expectedNextTotalCostUsd = Math.max(
        0,
        previousTotalCostUsd + deltaCostBasisUsd * multiplier
      );
      const nextTotalCostUsd = quantity * avgCostUsd;

      if (
        expectedNextQuantity < -FLOAT_TOLERANCE ||
        !numbersClose(quantity, Math.max(0, expectedNextQuantity)) ||
        !numbersClose(nextTotalCostUsd, expectedNextTotalCostUsd)
      ) {
        throw new AppError('Position delta does not match the submitted totals', 400);
      }
    }

    const historyCreatedAt = new Date();

    const updateData = {
      ...positionData,
      ...nativeChange.position,
      storageLocation:
        positionData.storageLocation !== undefined
          ? positionData.storageLocation?.trim() || null
          : undefined,
      custodyOf:
        positionData.custodyOf !== undefined ? positionData.custodyOf?.trim() || null : undefined,
    };

    // Serializable + reading the linked pile inside the transaction: two linked
    // changes racing on one pile would otherwise both compute absolute totals from
    // the same stale snapshot and the second write would silently drop the first.
    const position = await prisma.$transaction(
      async (tx) => {
        if (
          valueAsset.category === 'UNIT_TRUST' ||
          existing.asset.category === 'UNIT_TRUST' ||
          fiatCashCurrency(valueAsset) ||
          fiatCashCurrency(existing.asset) ||
          (existing.storageType === 'BROKERAGE' &&
            (existing.storageLocation === 'IBKR' || existing.storageLocation === 'Tiger')) ||
          existing.avgCostNative != null ||
          positionData.avgCostNative != null
        ) {
          const current = await tx.position.findFirst({
            where: { id: req.params.id, userId: req.userId! },
            include: { asset: true },
          });
          if (!current) throw new AppError('Position not found', 404);
          requireUnmanagedCash(current);
          if (
            current.assetId !== existing.assetId ||
            current.quantity !== existing.quantity ||
            current.avgCostUsd !== existing.avgCostUsd ||
            current.avgCostNative !== existing.avgCostNative ||
            current.costCurrency !== existing.costCurrency ||
            current.custodyOf !== existing.custodyOf ||
            current.storageType !== existing.storageType ||
            current.storageLocation !== existing.storageLocation ||
            current.ibkrContractId !== existing.ibkrContractId ||
            current.ibkrSyncedAt?.getTime() !== existing.ibkrSyncedAt?.getTime()
          ) {
            throw new AppError('Position changed while saving; refresh and try again', 409);
          }
          const storedAsset = assetChanged
            ? await tx.asset.findUnique({ where: { id: valueAsset.id } })
            : current.asset;
          if (!storedAsset) throw new AppError('Asset not found', 404);
          const pricedAsset = await currentFiatCashAsset(storedAsset, tx);
          valueFields = calculatePositionValue({
            quantity,
            avgCostUsd,
            currentPriceUsd: pricedAsset.currentPriceUsd,
          });
        }
        const fundingCashPosition = fundingCashPositionId
          ? await tx.position.findFirst({
              where: {
                id: fundingCashPositionId,
                userId: req.userId!,
                custodyOf: null,
              },
              include: { asset: true },
            })
          : null;

        if (fundingCashPositionId && !fundingCashPosition) {
          throw new AppError('Funding cash position not found', 404);
        }

        const nativeTransfer =
          positionDelta?.nativeAmount != null && existing.costCurrency
            ? { amount: positionDelta.nativeAmount, currency: existing.costCurrency }
            : undefined;
        const linkedCashDelta = fundingCashPosition
          ? positionDelta?.mode === 'add'
            ? await buildFundingCashDelta(
                fundingCashPosition,
                positionDelta.totalCostUsd!,
                tx,
                nativeTransfer
              )
            : await buildProceedsCashDelta(
                fundingCashPosition,
                positionDelta!.proceedsUsd!,
                tx,
                nativeTransfer
              )
          : null;
        const operationId = linkedCashDelta ? randomUUID() : null;

        const updatedPosition = await tx.position.update({
          where: { id: req.params.id },
          data: {
            ...updateData,
            ...valueFields,
          },
          include: {
            asset: true,
          },
        });

        if (positionDelta) {
          const previousTotalCostUsd = existing.quantity * existing.avgCostUsd;
          const nextTotalCostUsd = updatedPosition.quantity * updatedPosition.avgCostUsd;
          const costBasisUsd =
            positionDelta.mode === 'add'
              ? positionDelta.totalCostUsd!
              : positionDelta.quantity * existing.avgCostUsd;

          await tx.positionHistory.create({
            data: {
              userId: req.userId!,
              positionId: existing.id,
              assetId: updatedPosition.assetId,
              mode: positionDelta.mode,
              quantity: positionDelta.quantity,
              costBasisUsd,
              ...nativeChange.history,
              previousQuantity: existing.quantity,
              previousAvgCostUsd: existing.avgCostUsd,
              previousTotalCostUsd,
              nextQuantity: updatedPosition.quantity,
              nextAvgCostUsd: updatedPosition.avgCostUsd,
              nextTotalCostUsd,
              proceedsUsd:
                positionDelta.mode === 'reduce' ? (positionDelta.proceedsUsd ?? null) : null,
              operationId,
              createdAt: historyCreatedAt,
            },
          });
        } else if (manualTotalsChanged) {
          const previousTotalCostUsd = existing.quantity * existing.avgCostUsd;
          const nextTotalCostUsd = updatedPosition.quantity * updatedPosition.avgCostUsd;

          await tx.positionHistory.create({
            data: {
              userId: req.userId!,
              positionId: existing.id,
              assetId: updatedPosition.assetId,
              mode: 'reset',
              quantity: updatedPosition.quantity,
              costBasisUsd: nextTotalCostUsd,
              ...nativeChange.history,
              costBasisNative:
                updatedPosition.avgCostNative != null
                  ? updatedPosition.quantity * updatedPosition.avgCostNative
                  : null,
              previousQuantity: existing.quantity,
              previousAvgCostUsd: existing.avgCostUsd,
              previousTotalCostUsd,
              nextQuantity: updatedPosition.quantity,
              nextAvgCostUsd: updatedPosition.avgCostUsd,
              nextTotalCostUsd,
            },
          });
        }

        if (fundingCashPosition && linkedCashDelta && operationId) {
          await applyLinkedCashDelta(tx, {
            userId: req.userId!,
            cashPosition: fundingCashPosition,
            delta: linkedCashDelta,
            operationId,
            createdAt: historyCreatedAt,
          });
        }

        // Unlinked full reductions delete the row. Linked IBKR holdings keep
        // their history and disappear from active views at zero quantity.
        if (
          positionData.quantity !== undefined &&
          numbersClose(updatedPosition.quantity, 0) &&
          existing.ibkrContractId == null
        ) {
          await tx.position.deleteMany({ where: { id: existing.id, userId: req.userId! } });
        }

        return updatedPosition;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
    );

    res.json((await projectNativeCosts([position]))[0]);
  } catch (error) {
    next(error);
  }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const current = await prisma.position.findFirst({
      where: { id: req.params.id, userId: req.userId! },
    });
    if (current) {
      requireUnmanagedCash(current);
      if (current.ibkrContractId != null)
        throw new AppError('Sync the closed broker holding to retain its history', 409);
    }
    const result = await prisma.position.deleteMany({
      where: {
        id: req.params.id,
        userId: req.userId!,
        ibkrContractId: null,
        ibkrCash: { equals: Prisma.DbNull },
      },
    });

    if (result.count === 0) {
      throw new AppError('Position not found', 404);
    }

    res.status(204).send();
  } catch (error) {
    next(error);
  }
});

router.delete('/', async (req, res, next) => {
  try {
    const userId = req.userId!;

    const result = await navTransaction(async (tx) => {
      const linked = await tx.position.findFirst({
        where: {
          userId,
          OR: [{ ibkrContractId: { not: null } }, { ibkrCash: { not: Prisma.DbNull } }],
        },
      });
      if (linked?.ibkrCash || linked?.ibkrContractId != null)
        throw new AppError(
          'Linked broker records retain broker history; review them before deleting all',
          409
        );
      return tx.position.deleteMany({ where: { userId } });
    });

    res.json({ count: result.count });
  } catch (error) {
    next(error);
  }
});

export default router;
