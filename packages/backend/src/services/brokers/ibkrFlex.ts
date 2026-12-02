import { createHash } from 'node:crypto';
import { z } from 'zod';
import { logger } from '../../lib/logger.js';
import { parseXml, type XmlElement } from './flexXml.js';
import { IbkrFlexError, ibkrFlexReportSnapshot } from './ibkrFlexReport.js';
import type { BrokerConnector, BrokerSnapshot } from './snapshot.js';

export { IbkrFlexError, type IbkrFlexFailure } from './ibkrFlexReport.js';

/**
 * IBKR Flex Web Service connector: SendRequest → GetStatement (v3) → BrokerSnapshot.
 *
 * The Flex token reaches only IBKR's report service, so this connector cannot trade.
 * The token travels in the URL query string. So no URL, fetch error, response body or
 * error cause may reach a log, an error message or Sentry. Errors here are fixed text.
 * `lib/sentry.ts` keeps IBKR hosts out of Sentry's fetch breadcrumbs and spans.
 */
export const IBKR_FLEX_BASE_URL =
  'https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService';
const FLEX_API_VERSION = '3';
const USER_AGENT = 'FolioBuddy/1.0';
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;

/** IBKR allows 1 request per second and 10 per minute per token. Both have a small margin. */
export const FLEX_MIN_REQUEST_GAP_MS = 1_100;
export const FLEX_RATE_WINDOW_MS = 61_000;
export const FLEX_MAX_REQUESTS_PER_WINDOW = 10;
/** Waits before each SendRequest retry: 3 attempts in all. */
export const FLEX_SEND_RETRY_DELAYS_MS = [5_000, 15_000];
/** Waits before each GetStatement poll. Large reports take a while to generate. */
export const FLEX_POLL_DELAYS_MS = [2_000, 3_000, 5_000, 8_000, 13_000, 20_000];
// At most 3 + 6 = 9 requests, so one fetch fits inside IBKR's 10-per-minute limit.

/** "Try again shortly" codes from the Phase 0 findings, plus 1018 (rate limited). */
const RETRYABLE_CODES = new Set([
  '1001',
  '1004',
  '1005',
  '1006',
  '1007',
  '1008',
  '1009',
  '1018',
  '1019',
  '1021',
]);

export const FLEX_FETCH_MESSAGES = {
  tokenExpired: 'The IBKR Flex token has expired. Create a new token in IBKR and save it again.',
  ipChanged:
    "IBKR refused the request because the server's IP address changed. Update the Flex token's IP restriction in IBKR.",
  tokenInvalid: 'IBKR does not recognize this Flex token. Check the token and save it again.',
  queryInvalid: 'IBKR does not recognize this Flex query ID. Check the query ID and save it again.',
  rateLimited: 'IBKR is limiting requests for this Flex token. Try again in a few minutes.',
  unavailable: 'IBKR could not produce the Flex report right now. Try again later.',
  unreachable: 'FolioBuddy could not reach IBKR. Try again later.',
  rejected: 'IBKR rejected the Flex request or sent a response FolioBuddy cannot read.',
  tooLarge: 'The IBKR Flex report is too large. Shorten the query period or remove sections.',
} as const;

/** The token and query ID shape. The credential store checks it before saving. */
export const ibkrFlexCredentialSchema = z.object({
  token: z.string().regex(/^[A-Za-z0-9]{8,128}$/),
  queryId: z.string().regex(/^\d{1,20}$/),
});
export type IbkrFlexCredential = z.infer<typeof ibkrFlexCredentialSchema>;

interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

interface TokenWindow {
  times: number[];
  queue: Promise<void>;
  pending: number;
}

/**
 * Keeps each token within IBKR's Flex limits. Requests for one token run one at a time.
 * Keys are SHA-256 digests, so the limiter never holds a plaintext token.
 */
export class FlexRateLimiter {
  private readonly windows = new Map<string, TokenWindow>();

  constructor(private readonly clock: Clock = systemClock) {}

  /** Waits until one more request for this token fits the limits, then records it. */
  acquire(tokenKey: string): Promise<void> {
    this.forgetIdle();
    const window = this.windows.get(tokenKey) ?? {
      times: [],
      queue: Promise.resolve(),
      pending: 0,
    };
    this.windows.set(tokenKey, window);
    window.pending += 1;
    const turn = window.queue.then(() => this.take(window));
    window.queue = turn.then(
      () => void (window.pending -= 1),
      () => void (window.pending -= 1)
    );
    return turn;
  }

  private async take(window: TokenWindow): Promise<void> {
    const now = this.clock.now();
    window.times = window.times.filter((time) => now - time < FLEX_RATE_WINDOW_MS);
    const last = window.times[window.times.length - 1];
    const gapWait = last === undefined ? 0 : last + FLEX_MIN_REQUEST_GAP_MS - now;
    const full = window.times.length >= FLEX_MAX_REQUESTS_PER_WINDOW;
    const windowWait = full
      ? window.times[window.times.length - FLEX_MAX_REQUESTS_PER_WINDOW] + FLEX_RATE_WINDOW_MS - now
      : 0;
    const wait = Math.max(0, gapWait, windowWait);
    if (wait > 0) await this.clock.sleep(wait);
    window.times.push(this.clock.now());
  }

  private forgetIdle(): void {
    const now = this.clock.now();
    for (const [key, window] of this.windows)
      if (window.pending === 0 && window.times.every((time) => now - time >= FLEX_RATE_WINDOW_MS))
        this.windows.delete(key);
  }
}

const sharedLimiter = new FlexRateLimiter();

export interface IbkrFlexDeps {
  fetch: typeof fetch;
  clock: Clock;
  limiter: FlexRateLimiter;
}

type FlexEndpoint = 'SendRequest' | 'GetStatement';
type FlexCall = (endpoint: FlexEndpoint, q: string) => Promise<XmlElement>;

function flexError(code: string): IbkrFlexError {
  const m = FLEX_FETCH_MESSAGES;
  switch (code) {
    case '1012':
      return new IbkrFlexError('token-expired', m.tokenExpired, 409);
    case '1013':
      return new IbkrFlexError('ip-changed', m.ipChanged, 409);
    case '1015':
      return new IbkrFlexError('token-invalid', m.tokenInvalid, 409);
    case '1010':
    case '1014':
      return new IbkrFlexError('query-invalid', m.queryInvalid, 409);
    case '1018':
    case '1025':
      return new IbkrFlexError('rate-limited', m.rateLimited, 429);
    default:
      return RETRYABLE_CODES.has(code) || code === '1003'
        ? new IbkrFlexError('unavailable', m.unavailable, 503)
        : new IbkrFlexError('rejected', m.rejected, 502);
  }
}

const rejected = () => new IbkrFlexError('rejected', FLEX_FETCH_MESSAGES.rejected, 502);
const unreachable = () => new IbkrFlexError('unavailable', FLEX_FETCH_MESSAGES.unreachable, 503);
const tooLarge = () => new IbkrFlexError('unsupported', FLEX_FETCH_MESSAGES.tooLarge, 422);

async function readCapped(response: Response): Promise<string> {
  if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) throw tooLarge();
  if (!response.body) throw rejected();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    let next: ReadableStreamReadResult<Uint8Array>;
    try {
      next = await reader.read();
    } catch {
      throw unreachable();
    }
    if (next.done) break;
    size += next.value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(next.value);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw rejected();
  }
}

/** One Flex GET. The URL holds the token, so it is built here and never leaves this function. */
async function flexGet(
  deps: IbkrFlexDeps,
  token: string,
  tokenKey: string,
  endpoint: FlexEndpoint,
  q: string
): Promise<XmlElement> {
  await deps.limiter.acquire(tokenKey);
  const query = new URLSearchParams({ t: token, q, v: FLEX_API_VERSION });
  let response: Response;
  try {
    response = await deps.fetch(`${IBKR_FLEX_BASE_URL}/${endpoint}?${query}`, {
      headers: { Accept: 'application/xml', 'User-Agent': USER_AGENT },
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    // Drop the cause: fetch errors can quote the URL, and the URL holds the token.
    throw unreachable();
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new IbkrFlexError('unavailable', FLEX_FETCH_MESSAGES.unavailable, 503);
  }
  const body = await readCapped(response);
  try {
    return parseXml(body);
  } catch {
    throw rejected();
  }
}

/** Status, error code and reference code of a `<FlexStatementResponse>`. */
function flexStatus(document: XmlElement) {
  if (document.name !== 'FlexStatementResponse') throw rejected();
  const text = (name: string) => {
    const matches = document.children.filter((child) => child.name === name);
    if (matches.length > 1) throw rejected(); // ambiguous reply
    return matches[0]?.text.trim() ?? '';
  };
  return { status: text('Status'), code: text('ErrorCode'), referenceCode: text('ReferenceCode') };
}

async function requestReport(call: FlexCall, clock: Clock, queryId: string): Promise<string> {
  for (let attempt = 0; ; attempt += 1) {
    const { status, code, referenceCode } = flexStatus(await call('SendRequest', queryId));
    if (status === 'Success') {
      if (!/^\d{1,20}$/.test(referenceCode)) throw rejected();
      return referenceCode;
    }
    if (!RETRYABLE_CODES.has(code) || attempt >= FLEX_SEND_RETRY_DELAYS_MS.length)
      throw flexError(code);
    logger.warn('IBKR Flex request not accepted yet; retrying', { code, attempt: attempt + 1 });
    await clock.sleep(FLEX_SEND_RETRY_DELAYS_MS[attempt]);
  }
}

async function downloadReport(
  call: FlexCall,
  clock: Clock,
  referenceCode: string
): Promise<XmlElement> {
  let lastCode = '';
  for (const delay of FLEX_POLL_DELAYS_MS) {
    await clock.sleep(delay);
    const document = await call('GetStatement', referenceCode);
    if (document.name === 'FlexQueryResponse') return document;
    lastCode = flexStatus(document).code;
    if (!RETRYABLE_CODES.has(lastCode)) throw flexError(lastCode);
  }
  logger.warn('IBKR Flex report was not ready in time', { code: lastCode });
  throw flexError(lastCode);
}

/**
 * Fetches one Activity Flex report and maps it to a validated snapshot.
 * Every failure is an {@link IbkrFlexError} or a 409/422 AppError with fixed text.
 */
export async function fetchIbkrFlexSnapshot(
  credential: IbkrFlexCredential,
  deps: Partial<IbkrFlexDeps> = {}
): Promise<BrokerSnapshot> {
  const parsed = ibkrFlexCredentialSchema.safeParse(credential);
  if (!parsed.success) {
    const tokenOk = ibkrFlexCredentialSchema.shape.token.safeParse(credential?.token).success;
    throw tokenOk
      ? new IbkrFlexError('query-invalid', FLEX_FETCH_MESSAGES.queryInvalid, 409)
      : new IbkrFlexError('token-invalid', FLEX_FETCH_MESSAGES.tokenInvalid, 409);
  }
  const { token, queryId } = parsed.data;
  const resolved: IbkrFlexDeps = {
    fetch: deps.fetch ?? fetch,
    clock: deps.clock ?? systemClock,
    limiter: deps.limiter ?? sharedLimiter,
  };
  const tokenKey = createHash('sha256').update(token).digest('hex');
  const call: FlexCall = (endpoint, q) => flexGet(resolved, token, tokenKey, endpoint, q);
  const referenceCode = await requestReport(call, resolved.clock, queryId);
  const report = await downloadReport(call, resolved.clock, referenceCode);
  return ibkrFlexReportSnapshot(report, resolved.clock.now());
}

export const ibkrFlexConnector: BrokerConnector<IbkrFlexCredential> = {
  source: 'ibkr-flex',
  fetchSnapshot: (credential) => fetchIbkrFlexSnapshot(credential),
};
