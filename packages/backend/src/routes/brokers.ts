import { Router, type ErrorRequestHandler, type Request, type Response } from 'express';
import { z } from 'zod';
import { logger } from '../lib/logger.js';
import { isValidDateInput } from '../lib/queryParams.js';
import { AppError } from '../middleware/errorHandler.js';
import { brokerKeyring, type BrokerKeyring } from '../services/brokers/credentialCrypto.js';
import {
  deleteIbkrFlexCredential,
  ibkrFlexCredentialStatus,
  saveIbkrFlexCredential,
  IBKR_FLEX,
} from '../services/brokers/credentialStore.js';
import {
  checkIbkrFlex,
  deleteFlexComparisons,
  listFlexComparisons,
} from '../services/brokers/flexComparison.js';
import { flexJobQueue } from '../services/brokers/flexJobQueue.js';
import { ibkrFlexCredentialSchema } from '../services/brokers/ibkrFlex.js';
import { deleteStatementCosts } from '../services/brokers/statementCosts.js';

/**
 * Read-only broker connections. Mounted only after Clerk `ensureUser`, so the agent API key
 * never reaches it. Every call acts on the signed-in user's own credential.
 *
 * The token is write-only: no response returns it, and no error or log line contains it.
 * Request bodies can hold a token, so no error from here reaches the shared error handler,
 * which logs errors with their messages and sends unexpected ones to Sentry.
 */

const DAY_MS = 86_400_000;
/** IBKR Flex tokens last at most one year. One spare day covers time zones. */
const MAX_TOKEN_LIFETIME_DAYS = 366;

const MESSAGES = {
  off: 'Broker connections are not available on this server.',
  token: 'Paste the Flex token from IBKR: 8 to 128 letters and digits.',
  queryId: 'Enter the Flex query ID from IBKR: digits only.',
  expiresOn: 'Enter the token expiry date shown in IBKR, as YYYY-MM-DD.',
  expired: 'This Flex token has already expired. Create a new token in IBKR.',
  tooLong: 'IBKR Flex tokens last at most one year. Check the expiry date.',
  fields: 'Send only the Flex token, the query ID and the expiry date.',
  notSaved: 'Save an IBKR Flex token first.',
  busy: 'Too many IBKR checks are waiting. Try again in a few minutes.',
  body: 'FolioBuddy could not read this request.',
  failed: 'Broker connections are unavailable right now. Try again later.',
} as const;

const saveSchema = z
  .object({
    token: ibkrFlexCredentialSchema.shape.token,
    queryId: ibkrFlexCredentialSchema.shape.queryId,
    expiresOn: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .refine(isValidDateInput),
  })
  .strict();

/** Validates a save request. Errors name the field, never its value. */
function parseSave(body: unknown) {
  const parsed = saveSchema.safeParse(body);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    const message =
      field === 'token' || field === 'queryId' || field === 'expiresOn'
        ? MESSAGES[field]
        : MESSAGES.fields;
    throw new AppError(message, 400);
  }
  const expiresAt = new Date(`${parsed.data.expiresOn}T00:00:00.000Z`);
  const today = Math.floor(Date.now() / DAY_MS) * DAY_MS;
  if (expiresAt.getTime() < today) throw new AppError(MESSAGES.expired, 400);
  if (expiresAt.getTime() > today + MAX_TOKEN_LIFETIME_DAYS * DAY_MS)
    throw new AppError(MESSAGES.tooLong, 400);
  return { token: parsed.data.token, queryId: parsed.data.queryId, expiresAt };
}

function requireKeyring(): BrokerKeyring {
  const keyring = brokerKeyring();
  if (!keyring) throw new AppError(MESSAGES.off, 503);
  return keyring;
}

function isBodyError(error: unknown): error is { status: number } {
  return (
    typeof error === 'object' &&
    error !== null &&
    'type' in error &&
    typeof (error as { status?: unknown }).status === 'number'
  );
}

/** Answers with fixed text. Logs the error class only, never a message or body. */
function failed(error: unknown, res: Response) {
  if (error instanceof AppError) return res.status(error.statusCode).json({ error: error.message });
  if (isBodyError(error) && error.status >= 400 && error.status < 500)
    return res.status(error.status).json({ error: MESSAGES.body });
  logger.error('Broker connection request failed', {
    name: error instanceof Error ? error.name : typeof error,
  });
  return res.status(500).json({ error: MESSAGES.failed });
}

/** Catches body-parser errors (they quote the body) before the shared handler sees them. */
export const brokersErrorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
  failed(error, res);
};

type Handler = (req: Request, res: Response) => Promise<unknown>;
const handle =
  (handler: Handler) =>
  (req: Request, res: Response): void => {
    handler(req, res).catch((error: unknown) => failed(error, res));
  };

const router = Router();

// Broker status is private to one user, so no browser or proxy may keep a copy.
router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

router.get(
  '/ibkr-flex',
  handle(async (req, res) => {
    if (!brokerKeyring()) return res.json({ available: false, connector: IBKR_FLEX });
    const status = await ibkrFlexCredentialStatus(req.userId!);
    res.json({
      available: true,
      connector: IBKR_FLEX,
      connected: status !== null,
      ...status,
      testing: flexJobQueue.has(req.userId!),
    });
  })
);

router.put(
  '/ibkr-flex',
  handle(async (req, res) => {
    const keyring = requireKeyring();
    const status = await saveIbkrFlexCredential(req.userId!, parseSave(req.body), keyring);
    res.json({ available: true, connected: true, ...status, testing: false });
  })
);

router.delete(
  '/ibkr-flex',
  handle(async (req, res) => {
    requireKeyring();
    await deleteIbkrFlexCredential(req.userId!);
    // A new connection may read another account, so its check starts from nothing. Without
    // statement costs, the IBKR sync goes back to IBKR's live average cost.
    await Promise.all([deleteFlexComparisons(req.userId!), deleteStatementCosts(req.userId!)]);
    res.status(204).end();
  })
);

/**
 * Queues one Flex fetch that checks the saved token and binds its account. A successful
 * fetch is also compared with the closest Codex sync (Phase 2 step 3). Answers 202.
 */
router.post(
  '/ibkr-flex/test',
  handle(async (req, res) => {
    const keyring = requireKeyring();
    const userId = req.userId!;
    const status = await ibkrFlexCredentialStatus(userId);
    if (!status) throw new AppError(MESSAGES.notSaved, 404);
    const outcome = flexJobQueue.enqueue(userId, () => checkIbkrFlex(userId, keyring));
    if (outcome === 'full') throw new AppError(MESSAGES.busy, 503);
    res.status(202).json({ available: true, connected: true, ...status, testing: true });
  })
);

/** The user's Flex vs Codex comparisons, newest report first. Empty when connections are off. */
router.get(
  '/ibkr-flex/comparisons',
  handle(async (req, res) => {
    if (!brokerKeyring()) return res.json({ comparisons: [] });
    res.json({ comparisons: await listFlexComparisons(req.userId!) });
  })
);

export default router;
