import { Router, type ErrorRequestHandler, type Request, type Response } from 'express';
import { z } from 'zod';
import { isAdminUser } from '../lib/authorization.js';
import { logger } from '../lib/logger.js';
import { isValidDateInput } from '../lib/queryParams.js';
import { AppError } from '../middleware/errorHandler.js';
import { brokerKeyring, type BrokerKeyring } from '../services/brokers/credentialCrypto.js';
import {
  deleteIbkrFlexCredential,
  ibkrFlexCredentialStatus,
  saveIbkrFlexCredential,
  tigerCredentialStatus,
  IBKR_FLEX,
  TIGER_OAUTH,
} from '../services/brokers/credentialStore.js';
import {
  checkIbkrFlex,
  deleteFlexComparisons,
  listFlexComparisons,
} from '../services/brokers/flexComparison.js';
import {
  deleteAutoSyncs,
  latestAutoSyncs,
  markAutoSyncReviewed,
  AUTO_SYNC_CONNECTORS,
} from '../services/brokers/autoSyncRecord.js';
import { flexJobQueue, tigerJobQueue } from '../services/brokers/flexJobQueue.js';
import { ibkrFlexCredentialSchema } from '../services/brokers/ibkrFlex.js';
import {
  applyIbkrFlexSync,
  clearIbkrFlexSync,
  ibkrFlexSyncReading,
  ibkrFlexSyncStatus,
  startIbkrFlexSyncPreview,
} from '../services/brokers/ibkrFlexSync.js';
import { deleteStatementCosts } from '../services/brokers/statementCosts.js';
import { tigerClientId } from '../services/brokers/tigerAuth.js';
import {
  allowTigerCheck,
  checkTiger,
  disconnectTiger,
  tigerLogins,
  MAX_TIGER_ACCOUNT_CHOICES,
} from '../services/brokers/tigerConnection.js';
import { TigerOAuthError } from '../services/brokers/tigerOAuth.js';
import {
  applyTigerSync,
  clearTigerSync,
  restoreTigerSync,
  startTigerSyncPreview,
  tigerCashPosition,
  tigerSyncReading,
  tigerSyncRuns,
  tigerSyncStatus,
} from '../services/brokers/tigerSync.js';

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
  tigerNotSaved: 'Connect Tiger first.',
  tigerBusy: 'Too many Tiger checks are waiting. Try again in a few minutes.',
  tigerLoginsFull: 'Too many Tiger logins are waiting. Try again in a few minutes.',
  tigerStarting: 'A Tiger login is already starting. Wait a moment.',
  tigerChecking: 'A Tiger check is running. Try again when it finishes.',
  tigerLoginCooldown: 'You started a Tiger login a moment ago. Wait a few seconds.',
  tigerCheckCooldown: 'Tiger was checked a moment ago. Wait half a minute.',
  tigerLoginWaiting: 'A Tiger login is waiting for approval. Finish or cancel it first.',
  tigerChoiceGone: 'This Tiger login no longer waits for an account. Start again.',
  tigerChoiceBusy: 'FolioBuddy is already saving your account choice. Wait a moment.',
  tigerChoiceInvalid: 'Choose one of the accounts shown.',
  tigerAdminOnly: 'Connecting and syncing Tiger is limited to the FolioBuddy owner for now.',
  tigerSyncBody: 'Send only the preview state of the Tiger sync you reviewed.',
  tigerSyncEmpty: 'This request takes no fields.',
  tigerRestoreBody: 'Send the checkpoint to restore and whether to preview or apply.',
  ibkrChecking: 'An IBKR check or sync is running. Try again when it finishes.',
  ibkrReviewCooldown: 'You read IBKR a moment ago. Wait half a minute.',
  ibkrSyncBody: 'Send only the preview state of the IBKR sync you reviewed.',
  dismissBody: 'Name the broker connection whose review to dismiss.',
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
      // A review read or the automatic sync holds the same queue place. Settings shows checks.
      testing: flexJobQueue.has(req.userId!) && !ibkrFlexSyncReading(req.userId!),
    });
  })
);

router.put(
  '/ibkr-flex',
  handle(async (req, res) => {
    const keyring = requireKeyring();
    const status = await saveIbkrFlexCredential(req.userId!, parseSave(req.body), keyring);
    // A new token may read another account: a waiting review reads IBKR again.
    clearIbkrFlexSync(req.userId!);
    res.json({ available: true, connected: true, ...status, testing: false });
  })
);

router.delete(
  '/ibkr-flex',
  handle(async (req, res) => {
    requireKeyring();
    clearIbkrFlexSync(req.userId!);
    await deleteIbkrFlexCredential(req.userId!);
    // A new connection may read another account, so its check starts from nothing. Without
    // statement costs, the IBKR sync goes back to IBKR's live average cost.
    await Promise.all([
      deleteFlexComparisons(req.userId!),
      deleteStatementCosts(req.userId!),
      deleteAutoSyncs(req.userId!, IBKR_FLEX),
    ]);
    // Again: a review read that finished during the disconnect must not stay for an apply.
    clearIbkrFlexSync(req.userId!);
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

// ---- Tiger OAuth2 ----------------------------------------------------------------------

/** Tiger needs the encryption key and the OAuth client id FolioBuddy registered at Tiger. */
function requireTiger(): { keyring: BrokerKeyring; clientId: string } {
  const keyring = brokerKeyring();
  const clientId = tigerClientId();
  if (!keyring || !clientId) throw new AppError(MESSAGES.off, 503);
  return { keyring, clientId };
}

/** Never a token, a device code or a whole account id: the short user code, Tiger's link and account endings at most. */
async function tigerStatus(userId: string) {
  const status = await tigerCredentialStatus(userId);
  return {
    available: true,
    connector: TIGER_OAUTH,
    connected: status !== null,
    ...status,
    // A sync read holds the same queue place as a check. Settings shows only checks.
    testing: tigerJobQueue.has(userId) && !tigerSyncReading(userId),
    login: tigerLogins.status(userId),
    // False: this user may not connect or sync Tiger. See requireTigerAdmin.
    canConnect: isAdminUser(userId),
  };
}

/**
 * Connecting Tiger, and reading it for a sync, is limited to `ADMIN_USER_IDS` for now.
 * A device login can be approved by any Tiger customer who is sent its code and link
 * (RFC 8628 section 5.4), and a sync would import that person's holdings. Checking,
 * cancelling, disconnecting and restoring stay open to the signed-in user.
 */
function requireTigerAdmin(userId: string) {
  if (!isAdminUser(userId)) throw new AppError(MESSAGES.tigerAdminOnly, 403);
}

/** A reconnect in progress may replace the credential. See the login route. */
function requireNoTigerLogin(userId: string) {
  const login = tigerLogins.status(userId)?.state;
  if (login === 'pending' || login === 'choosing' || tigerLogins.isStarting(userId))
    throw new AppError(MESSAGES.tigerLoginWaiting, 409);
}

router.get(
  '/tiger',
  handle(async (req, res) => {
    if (!brokerKeyring() || !tigerClientId())
      return res.json({ available: false, connector: TIGER_OAUTH });
    res.json(await tigerStatus(req.userId!));
  })
);

/**
 * Starts a device login, or answers with the one already waiting. The owner approves it on
 * Tiger's site. The server polls Tiger, and Settings polls the status. Answers 202.
 */
router.post(
  '/tiger/login',
  handle(async (req, res) => {
    const { clientId } = requireTiger();
    const userId = req.userId!;
    requireTigerAdmin(userId);
    // A check may be replacing the refresh token right now. A login saved under it would
    // make that check revoke a token, so the login waits.
    if (tigerJobQueue.has(userId)) throw new AppError(MESSAGES.tigerChecking, 409);
    // A reconnect ends a sync preview that waits for review: the owner reads Tiger again.
    clearTigerSync(userId);
    let started: Awaited<ReturnType<typeof tigerLogins.start>>;
    try {
      started = await tigerLogins.start(userId, clientId);
    } catch (error) {
      // Fixed text from the Tiger login module. Anything else is answered as a 500.
      if (error instanceof TigerOAuthError) throw new AppError(error.message, error.statusCode);
      throw error;
    }
    if (started === 'full') throw new AppError(MESSAGES.tigerLoginsFull, 503);
    if (started === 'starting') throw new AppError(MESSAGES.tigerStarting, 409);
    if (started === 'cooldown') throw new AppError(MESSAGES.tigerLoginCooldown, 429);
    res.status(202).json(await tigerStatus(userId));
  })
);

const tigerChoiceSchema = z
  .object({
    choiceId: z.string().uuid(),
    index: z
      .number()
      .int()
      .min(0)
      .max(MAX_TIGER_ACCOUNT_CHOICES - 1),
  })
  .strict();

/**
 * Chooses the account for a login that covers several live accounts. The body names the
 * account by its position in the list the status showed, never by its id.
 */
router.post(
  '/tiger/login/account',
  handle(async (req, res) => {
    requireTiger();
    const userId = req.userId!;
    requireTigerAdmin(userId);
    const parsed = tigerChoiceSchema.safeParse(req.body);
    if (!parsed.success) throw new AppError(MESSAGES.tigerChoiceInvalid, 400);
    // See the login route: a login saved under a running check would make it revoke a token.
    if (tigerJobQueue.has(userId)) throw new AppError(MESSAGES.tigerChecking, 409);
    const outcome = await tigerLogins.choose(userId, parsed.data.choiceId, parsed.data.index);
    if (outcome === 'gone') throw new AppError(MESSAGES.tigerChoiceGone, 409);
    if (outcome === 'busy') throw new AppError(MESSAGES.tigerChoiceBusy, 409);
    if (outcome === 'invalid') throw new AppError(MESSAGES.tigerChoiceInvalid, 400);
    res.json(await tigerStatus(userId));
  })
);

/** Cancels a login in progress. Tokens that arrived or still arrive for it are revoked. */
router.delete(
  '/tiger/login',
  handle(async (req, res) => {
    requireTiger();
    await tigerLogins.cancel(req.userId!);
    res.status(204).end();
  })
);

/** Queues one Tiger read that checks the saved connection. Answers 202. */
router.post(
  '/tiger/test',
  handle(async (req, res) => {
    const { keyring } = requireTiger();
    const userId = req.userId!;
    if (!(await tigerCredentialStatus(userId))) throw new AppError(MESSAGES.tigerNotSaved, 404);
    requireNoTigerLogin(userId);
    // An answer for a check already queued costs Tiger nothing, so it needs no cooldown.
    if (!tigerJobQueue.has(userId) && !allowTigerCheck(userId))
      throw new AppError(MESSAGES.tigerCheckCooldown, 429);
    const outcome = tigerJobQueue.enqueue(userId, () => checkTiger(userId, keyring));
    if (outcome === 'full') throw new AppError(MESSAGES.tigerBusy, 503);
    res.status(202).json(await tigerStatus(userId));
  })
);

/**
 * Disconnect: deletes the saved credential and revokes it at Tiger. `revoked: false` means
 * Tiger did not confirm it, so Settings tells the owner to remove FolioBuddy on Tiger's site.
 */
router.delete(
  '/tiger',
  handle(async (req, res) => {
    const { keyring } = requireTiger();
    clearTigerSync(req.userId!);
    const { revoked } = await disconnectTiger(req.userId!, keyring);
    // Again: a sync read that finished during the disconnect must not stay for an apply.
    clearTigerSync(req.userId!);
    await deleteAutoSyncs(req.userId!, TIGER_OAUTH);
    res.json({ revoked });
  })
);

// ---- Sync Tiger: preview, review, apply, restore ------------------------------------------

const emptyBodySchema = z.object({}).strict();
const tigerApplySchema = z.object({ previewState: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const tigerRestoreSchema = z
  .object({ action: z.enum(['preview', 'apply']), runId: z.string().min(1).max(100) })
  .strict();

function parseBody<T>(schema: z.ZodType<T>, body: unknown, message: string): T {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) throw new AppError(message, 400);
  return parsed.data;
}

/** The sync a user has waiting: nothing, a Tiger read, a preview to review, or a failure. */
router.get(
  '/tiger/sync',
  handle(async (req, res) => {
    requireTiger();
    res.json(tigerSyncStatus(req.userId!));
  })
);

/**
 * Finds or creates the one USD cash record stored at Tiger, at zero. A Tiger sync writes
 * the account's cash and debt to it. Mirrors `POST /ibkr/cash-position`.
 */
router.post(
  '/tiger/cash-position',
  handle(async (req, res) => {
    requireTiger();
    requireTigerAdmin(req.userId!);
    parseBody(emptyBodySchema, req.body, MESSAGES.tigerSyncEmpty);
    res.json(await tigerCashPosition(req.userId!));
  })
);

/** Queues one Tiger read and its preview. Changes nothing. Answers 202 with the status. */
router.post(
  '/tiger/sync/preview',
  handle(async (req, res) => {
    const { keyring } = requireTiger();
    const userId = req.userId!;
    requireTigerAdmin(userId);
    parseBody(emptyBodySchema, req.body, MESSAGES.tigerSyncEmpty);
    if (!(await tigerCredentialStatus(userId))) throw new AppError(MESSAGES.tigerNotSaved, 404);
    requireNoTigerLogin(userId);
    if (!tigerSyncReading(userId)) {
      if (tigerJobQueue.has(userId)) throw new AppError(MESSAGES.tigerChecking, 409);
      // A sync read makes as many Tiger calls as a check, so both share one cooldown.
      if (!allowTigerCheck(userId)) throw new AppError(MESSAGES.tigerCheckCooldown, 429);
      const outcome = startTigerSyncPreview(userId, keyring);
      if (outcome === 'full') throw new AppError(MESSAGES.tigerBusy, 503);
      if (outcome === 'busy') throw new AppError(MESSAGES.tigerChecking, 409);
    }
    res.status(202).json(tigerSyncStatus(userId));
  })
);

/** Saves the preview the owner reviewed. Makes no Tiger call. */
router.post(
  '/tiger/sync/apply',
  handle(async (req, res) => {
    requireTiger();
    const userId = req.userId!;
    requireTigerAdmin(userId);
    const { previewState } = parseBody(tigerApplySchema, req.body, MESSAGES.tigerSyncBody);
    requireNoTigerLogin(userId);
    const { readAt, ...saved } = await applyTigerSync(userId, previewState);
    // The owner saved a reviewed read: the automatic reviews it covers are done.
    await markAutoSyncReviewed(userId, TIGER_OAUTH, readAt);
    res.json(saved);
  })
);

/** Drops a waiting read or a preview that was not applied. */
router.delete(
  '/tiger/sync',
  handle(async (req, res) => {
    requireTiger();
    clearTigerSync(req.userId!);
    res.status(204).end();
  })
);

router.get(
  '/tiger/sync/runs',
  handle(async (req, res) => {
    requireTiger();
    res.json({ runs: await tigerSyncRuns(req.userId!) });
  })
);

/** Restores a Tiger checkpoint held on the server: preview first, then apply. */
router.post(
  '/tiger/sync/restore',
  handle(async (req, res) => {
    requireTiger();
    const { action, runId } = parseBody(tigerRestoreSchema, req.body, MESSAGES.tigerRestoreBody);
    res.json(await restoreTigerSync(req.userId!, runId, action === 'apply'));
  })
);

// ---- Automatic sync status and the IBKR review ---------------------------------------------

/** The last automatic run of each connection, and whether one waits for review. */
router.get(
  '/sync/status',
  handle(async (req, res) => {
    if (!brokerKeyring()) return res.json({ available: false });
    res.json({ available: true, connectors: await latestAutoSyncs(req.userId!) });
  })
);

const dismissSchema = z.object({ connector: z.enum(AUTO_SYNC_CONNECTORS) }).strict();

/** Dismisses a waiting review without saving: the owner keeps the records as they are. */
router.post(
  '/sync/dismiss',
  handle(async (req, res) => {
    requireKeyring();
    const userId = req.userId!;
    const { connector } = parseBody(dismissSchema, req.body, MESSAGES.dismissBody);
    if (connector === IBKR_FLEX) clearIbkrFlexSync(userId);
    else clearTigerSync(userId);
    await markAutoSyncReviewed(userId, connector);
    res.status(204).end();
  })
);

/** The IBKR review a user has waiting: nothing, a Flex read, a preview, or a failure. */
router.get(
  '/ibkr-flex/sync',
  handle(async (req, res) => {
    requireKeyring();
    res.json(ibkrFlexSyncStatus(req.userId!));
  })
);

/** Queues one Flex read and its preview. Changes no position. Answers 202 with the status. */
router.post(
  '/ibkr-flex/sync/preview',
  handle(async (req, res) => {
    const keyring = requireKeyring();
    const userId = req.userId!;
    parseBody(emptyBodySchema, req.body, MESSAGES.tigerSyncEmpty);
    if (!(await ibkrFlexCredentialStatus(userId))) throw new AppError(MESSAGES.notSaved, 404);
    const outcome = startIbkrFlexSyncPreview(userId, keyring);
    if (outcome === 'full') throw new AppError(MESSAGES.busy, 503);
    if (outcome === 'busy') throw new AppError(MESSAGES.ibkrChecking, 409);
    if (outcome === 'cooldown') throw new AppError(MESSAGES.ibkrReviewCooldown, 429);
    res.status(202).json(ibkrFlexSyncStatus(userId));
  })
);

/** Saves the preview the owner reviewed. Makes no IBKR call. */
router.post(
  '/ibkr-flex/sync/apply',
  handle(async (req, res) => {
    requireKeyring();
    const userId = req.userId!;
    const { previewState } = parseBody(tigerApplySchema, req.body, MESSAGES.ibkrSyncBody);
    const { readAt, ...saved } = await applyIbkrFlexSync(userId, previewState);
    await markAutoSyncReviewed(userId, IBKR_FLEX, readAt);
    res.json(saved);
  })
);

/** Drops a waiting read or a preview that was not applied. */
router.delete(
  '/ibkr-flex/sync',
  handle(async (req, res) => {
    requireKeyring();
    clearIbkrFlexSync(req.userId!);
    res.status(204).end();
  })
);

export default router;
