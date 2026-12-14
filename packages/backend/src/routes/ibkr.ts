import { Router } from 'express';
import { z } from 'zod';
import { ibkrRuns, reconcileIbkr, restoreIbkr } from '../services/ibkrSyncService.js';
import { navTransaction } from '../services/unitTrustNavService.js';
import { findOrCreateBrokerCashPosition } from '../services/brokerCashPosition.js';
import { ibkrDeviceOwnerRouter } from './ibkrDevice.js';
import { ibkrHelperOwnerRouter } from './ibkrHelper.js';

const router = Router();
router.use('/devices', ibkrDeviceOwnerRouter);
router.use('/helper-permits', ibkrHelperOwnerRouter);
const request = z
  .object({
    action: z.enum(['preview', 'apply']),
    kind: z.enum(['sync', 'cash']),
    cashPositionId: z.string().min(1).max(100),
    input: z.unknown(),
    expectedState: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    // The browser's Mac helper accepts saved IBKR statement costs (ibkrSyncService.ts).
    statementCosts: z.boolean().optional(),
    // The statement report the preview read (its backup.statementReport), sent with apply.
    statementReport: z.string().datetime().nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.action === 'apply' && !data.expectedState)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Preview state is required',
        path: ['expectedState'],
      });
  });
router.get('/runs', async (req, res, next) => {
  try {
    res.json(await ibkrRuns(req.userId!));
  } catch (error) {
    next(error);
  }
});
router.post('/cash-position', async (req, res, next) => {
  try {
    const position = await navTransaction((tx) =>
      findOrCreateBrokerCashPosition(tx, req.userId!, 'IBKR')
    );
    res.json(position);
  } catch (error) {
    next(error);
  }
});
router.post('/reconcile', async (req, res, next) => {
  try {
    const { action, ...data } = request.parse(req.body);
    res.json(
      await reconcileIbkr(req.userId!, {
        ...data,
        input: data.input,
        expectedState: action === 'apply' ? data.expectedState : undefined,
      })
    );
  } catch (error) {
    next(error);
  }
});
router.post('/restore', async (req, res, next) => {
  try {
    const data = z
      .object({ action: z.enum(['preview', 'apply']), runId: z.string().min(1).max(100) })
      .parse(req.body);
    res.json(await restoreIbkr(req.userId!, data.runId, data.action === 'apply'));
  } catch (error) {
    next(error);
  }
});
export default router;
