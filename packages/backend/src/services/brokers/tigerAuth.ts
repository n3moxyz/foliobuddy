import { z } from 'zod';
import { logger } from '../../lib/logger.js';
import { checkTigerToken, readCapped, TIGER_READ_SCOPE, TigerOAuthError } from './tigerOAuth.js';

/**
 * Tiger OAuth2 endpoints: device login, token refresh and revocation. No storage here.
 * Phase 0 findings: docs/plans/2026-12-01-read-only-broker-connectors.md.
 *
 * FolioBuddy is a public OAuth client (no secret). It asks for the three read scopes only,
 * and it refuses and revokes any token that carries another scope. Tiger's own SDK login
 * asks for every scope, so it is never used.
 *
 * Device codes, access tokens and refresh tokens are secrets. Every error here is fixed
 * text with no `cause`, and no log line carries a request, a reply or a token.
 */
export const TIGER_OAUTH_ISSUER = 'https://openapi-oauth2.tigerfintech.com';
const DISCOVERY_URL = `${TIGER_OAUTH_ISSUER}/.well-known/oauth-authorization-server`;
export const TIGER_LOGIN_SCOPES = ['api.basic:read', 'api.account:read', 'api.trade:read'];
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const USER_AGENT = 'FolioBuddy/1.0';
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_REPLY_BYTES = 64 * 1024;
const DAY_MS = 86_400_000;
/**
 * Tiger's docs say a refresh token lasts 15 days. Used when a token reply states no
 * lifetime. Unconfirmed: see the Phase 3 step 2 notes in the plan.
 */
export const TIGER_REFRESH_LIFETIME_MS = 15 * DAY_MS;
const MAX_REFRESH_LIFETIME_MS = 400 * DAY_MS;

export const TIGER_AUTH_MESSAGES = {
  unreachable: 'FolioBuddy could not reach Tiger. Try again later.',
  unavailable: 'Tiger could not answer right now. Try again later.',
  rateLimited: 'Tiger is limiting login requests. Try again in a few minutes.',
  rejected: 'Tiger rejected the login request or sent a reply FolioBuddy cannot read.',
  denied: 'The Tiger login was not approved.',
  loginExpired: 'The Tiger login code expired before it was approved. Start again.',
  refreshExpired: 'The Tiger connection has expired. Reconnect Tiger in Settings.',
  notReadOnly:
    'FolioBuddy could not confirm that this Tiger connection is read-only, so it was not used. Reconnect Tiger and approve read access only.',
} as const;

const M = TIGER_AUTH_MESSAGES;

const failure = {
  unreachable: () => new TigerOAuthError('unavailable', M.unreachable, 503),
  unavailable: () => new TigerOAuthError('unavailable', M.unavailable, 503),
  rateLimited: () => new TigerOAuthError('rate-limited', M.rateLimited, 429),
  rejected: () => new TigerOAuthError('rejected', M.rejected, 502),
  denied: () => new TigerOAuthError('denied', M.denied, 409),
  loginExpired: () => new TigerOAuthError('login-expired', M.loginExpired, 409),
  refreshExpired: () => new TigerOAuthError('token-expired', M.refreshExpired, 409),
  notReadOnly: () => new TigerOAuthError('not-read-only', M.notReadOnly, 409),
};

export interface TigerAuthDeps {
  fetch: typeof fetch;
  now(): number;
}

const systemDeps: TigerAuthDeps = { fetch, now: () => Date.now() };
const resolve = (deps: Partial<TigerAuthDeps>): TigerAuthDeps => ({ ...systemDeps, ...deps });

/** The OAuth client id FolioBuddy registered at Tiger. Public, not a secret. */
export function tigerClientId(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = env.TIGER_OAUTH_CLIENT_ID?.trim() ?? '';
  return /^[A-Za-z0-9._~-]{4,200}$/.test(value) ? value : null;
}

// ---- One request -----------------------------------------------------------------------

interface Reply {
  status: number;
  /** The parsed JSON body, or undefined when it is not JSON. */
  body: unknown;
}

async function request(deps: TigerAuthDeps, url: string, init: RequestInit): Promise<Reply> {
  let response: Response;
  try {
    response = await deps.fetch(url, {
      ...init,
      headers: { Accept: 'application/json', 'User-Agent': USER_AGENT, ...init.headers },
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    // Drop the cause: a fetch error could quote the request, and the request holds a secret.
    throw failure.unreachable();
  }
  let text: string;
  try {
    text = await readCapped(response, MAX_REPLY_BYTES);
  } catch (error) {
    throw error instanceof TigerOAuthError && error.reason === 'unavailable'
      ? error
      : failure.rejected();
  }
  try {
    return { status: response.status, body: JSON.parse(text) as unknown };
  } catch {
    return { status: response.status, body: undefined };
  }
}

const form = (fields: Record<string, string>): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(fields).toString(),
});

/** An OAuth `error` code from a reply, when it is one of the standard short codes. */
function oauthError(body: unknown): string | undefined {
  const code = z.object({ error: z.string().regex(/^[a-z_]{1,40}$/) }).safeParse(body);
  return code.success ? code.data.error : undefined;
}

/** What a reply with no usable OAuth error code means. */
function statusFailure(status: number): TigerOAuthError {
  if (status === 429) return failure.rateLimited();
  return status >= 500 ? failure.unavailable() : failure.rejected();
}

// ---- Discovery -------------------------------------------------------------------------

/** An endpoint is used only when it is HTTPS on the issuer's own host. */
const endpoint = z
  .string()
  .max(500)
  .refine((value) => value.startsWith(`${TIGER_OAUTH_ISSUER}/`));

const metadataSchema = z.object({
  issuer: z.literal(TIGER_OAUTH_ISSUER),
  token_endpoint: endpoint,
  device_authorization_endpoint: endpoint,
  revocation_endpoint: endpoint.optional(),
  registration_endpoint: endpoint.optional(),
});
export type TigerAuthMetadata = z.infer<typeof metadataSchema>;

export async function discoverTigerAuth(
  deps: Partial<TigerAuthDeps> = {}
): Promise<TigerAuthMetadata> {
  const reply = await request(resolve(deps), DISCOVERY_URL, { method: 'GET' });
  if (reply.status !== 200) throw statusFailure(reply.status);
  const parsed = metadataSchema.safeParse(reply.body);
  if (!parsed.success) throw failure.rejected();
  return parsed.data;
}

// ---- Tokens ----------------------------------------------------------------------------

const lifetimeSeconds = z.number().finite().positive().optional();
const tokenReplySchema = z.object({
  access_token: z.string().min(1).max(8192),
  // Opaque to FolioBuddy. Printable ASCII only, so it survives a form body unchanged.
  refresh_token: z
    .string()
    .regex(/^[\x21-\x7e]{8,4096}$/)
    .optional(),
  scope: z.string().max(500).optional(),
  refresh_expires_in: lifetimeSeconds,
  refresh_token_expires_in: lifetimeSeconds,
});
type TokenReply = z.infer<typeof tokenReplySchema>;

/** Read-only tokens from one login or refresh. Never log or return this to a browser. */
export interface TigerGrant {
  accessToken: string;
  refreshToken: string;
  /** How long the refresh token lasts, when Tiger's reply states it. */
  refreshLifetimeMs?: number;
}

function refreshLifetimeMs(reply: TokenReply): number | undefined {
  const seconds = reply.refresh_expires_in ?? reply.refresh_token_expires_in;
  if (seconds === undefined) return undefined;
  return Math.min(seconds * 1000, MAX_REFRESH_LIFETIME_MS);
}

async function revokeAt(
  deps: TigerAuthDeps,
  url: string | undefined,
  clientId: string,
  token: string,
  hint: 'refresh_token' | 'access_token'
): Promise<boolean> {
  if (!url) return false;
  try {
    const reply = await request(
      deps,
      url,
      form({ token, token_type_hint: hint, client_id: clientId })
    );
    return reply.status >= 200 && reply.status < 300;
  } catch {
    return false;
  }
}

/**
 * Checks a token reply and returns its tokens. A reply that grants anything other than read
 * scopes is revoked at Tiger and refused, so a token with wider access is never kept.
 */
async function grantFrom(
  deps: TigerAuthDeps,
  metadata: TigerAuthMetadata,
  clientId: string,
  body: unknown,
  previousRefreshToken?: string
): Promise<TigerGrant> {
  const parsed = tokenReplySchema.safeParse(body);
  if (!parsed.success) throw failure.rejected();
  const reply = parsed.data;
  const refreshToken = reply.refresh_token ?? previousRefreshToken;
  try {
    const scopes = reply.scope?.split(/\s+/).filter(Boolean);
    if (scopes && !scopes.every((scope) => TIGER_READ_SCOPE.test(scope)))
      throw failure.notReadOnly();
    checkTigerToken(reply.access_token, deps.now());
    if (!refreshToken) throw failure.rejected();
  } catch (error) {
    const url = metadata.revocation_endpoint;
    if (refreshToken) await revokeAt(deps, url, clientId, refreshToken, 'refresh_token');
    await revokeAt(deps, url, clientId, reply.access_token, 'access_token');
    throw error instanceof TigerOAuthError ? error : failure.rejected();
  }
  return {
    accessToken: reply.access_token,
    refreshToken,
    refreshLifetimeMs: refreshLifetimeMs(reply),
  };
}

// ---- Device login ----------------------------------------------------------------------

const httpsUrl = (max: number) =>
  z
    .string()
    .max(max)
    .refine((value) => {
      try {
        return new URL(value).protocol === 'https:';
      } catch {
        return false;
      }
    });

const deviceReplySchema = z.object({
  device_code: z.string().regex(/^[\x21-\x7e]{8,2048}$/),
  user_code: z.string().regex(/^[A-Za-z0-9-]{4,40}$/),
  verification_uri: httpsUrl(500),
  verification_uri_complete: httpsUrl(2000).optional(),
  expires_in: z.number().finite().positive().optional(),
  interval: z.number().finite().positive().optional(),
});

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

/** One device login in progress. `deviceCode` is a secret: it never leaves the server. */
export interface TigerDeviceLogin {
  metadata: TigerAuthMetadata;
  deviceCode: string;
  /** The short code the owner sees on Tiger's site. */
  userCode: string;
  /** Tiger's approval page, with the code filled in when Tiger offers that link. */
  verificationUri: string;
  expiresInMs: number;
  intervalMs: number;
}

/** Asks Tiger for a device code that can grant the read scopes only. */
export async function startTigerDeviceLogin(
  clientId: string,
  deps: Partial<TigerAuthDeps> = {}
): Promise<TigerDeviceLogin> {
  const resolved = resolve(deps);
  const metadata = await discoverTigerAuth(resolved);
  const reply = await request(
    resolved,
    metadata.device_authorization_endpoint,
    form({ client_id: clientId, scope: TIGER_LOGIN_SCOPES.join(' ') })
  );
  const parsed = deviceReplySchema.safeParse(reply.body);
  if (reply.status !== 200 || !parsed.success) {
    // A fixed OAuth code at most, for example an unknown client id. Never the reply.
    logger.warn('Tiger device login refused', {
      status: reply.status,
      code: oauthError(reply.body) ?? 'none',
    });
    throw reply.status === 200 ? failure.rejected() : statusFailure(reply.status);
  }
  const device = parsed.data;
  return {
    metadata,
    deviceCode: device.device_code,
    userCode: device.user_code,
    verificationUri: device.verification_uri_complete ?? device.verification_uri,
    expiresInMs: clamp(device.expires_in ?? 600, 60, 1800) * 1000,
    intervalMs: clamp(device.interval ?? 5, 1, 60) * 1000,
  };
}

export type TigerDevicePoll =
  | { status: 'pending' }
  /** Tiger asks for a longer wait between polls. */
  | { status: 'slow-down' }
  | { status: 'granted'; grant: TigerGrant };

/** One token poll for a device login. Throws once the login is refused or has run out. */
export async function pollTigerDeviceToken(
  login: Pick<TigerDeviceLogin, 'metadata' | 'deviceCode'>,
  clientId: string,
  deps: Partial<TigerAuthDeps> = {}
): Promise<TigerDevicePoll> {
  const resolved = resolve(deps);
  const reply = await request(
    resolved,
    login.metadata.token_endpoint,
    form({ grant_type: DEVICE_GRANT, device_code: login.deviceCode, client_id: clientId })
  );
  if (reply.status === 200)
    return {
      status: 'granted',
      grant: await grantFrom(resolved, login.metadata, clientId, reply.body),
    };
  switch (oauthError(reply.body)) {
    case 'authorization_pending':
      return { status: 'pending' };
    case 'slow_down':
      return { status: 'slow-down' };
    case 'access_denied':
      throw failure.denied();
    case 'expired_token':
      throw failure.loginExpired();
    default:
      throw statusFailure(reply.status);
  }
}

// ---- Refresh and revocation ------------------------------------------------------------

/**
 * Exchanges a refresh token for a 1-hour access token. Tiger may answer with a new refresh
 * token, which replaces the old one: the caller must save it before anything else.
 */
export async function refreshTigerGrant(
  clientId: string,
  refreshToken: string,
  deps: Partial<TigerAuthDeps> = {}
): Promise<TigerGrant> {
  const resolved = resolve(deps);
  const metadata = await discoverTigerAuth(resolved);
  const reply = await request(
    resolved,
    metadata.token_endpoint,
    form({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId })
  );
  if (reply.status === 200)
    return grantFrom(resolved, metadata, clientId, reply.body, refreshToken);
  // The refresh token ran out, or the owner removed FolioBuddy on Tiger's site.
  if (oauthError(reply.body) === 'invalid_grant') throw failure.refreshExpired();
  throw statusFailure(reply.status);
}

/**
 * Revokes a refresh token at Tiger. Returns false when Tiger did not confirm it, so the
 * caller can tell the owner to remove FolioBuddy on Tiger's site. Never throws.
 */
export async function revokeTigerRefreshToken(
  clientId: string,
  refreshToken: string,
  deps: Partial<TigerAuthDeps> = {}
): Promise<boolean> {
  const resolved = resolve(deps);
  try {
    const metadata = await discoverTigerAuth(resolved);
    return await revokeAt(
      resolved,
      metadata.revocation_endpoint,
      clientId,
      refreshToken,
      'refresh_token'
    );
  } catch {
    return false;
  }
}

// ---- Client registration (one-time setup) ----------------------------------------------

/**
 * Registers FolioBuddy at Tiger as a public client for the device login (RFC 7591) and
 * returns the new client id. Run once per deployment by `scripts/register-tiger-client.ts`.
 * The name appears on Tiger's consent screen.
 */
export async function registerTigerClient(
  clientName: string,
  deps: Partial<TigerAuthDeps> = {}
): Promise<string> {
  const resolved = resolve(deps);
  const metadata = await discoverTigerAuth(resolved);
  if (!metadata.registration_endpoint) throw failure.rejected();
  const reply = await request(resolved, metadata.registration_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: clientName,
      grant_types: [DEVICE_GRANT, 'refresh_token'],
      // Tiger requires a redirect URI at registration. The device login never uses it.
      redirect_uris: ['http://127.0.0.1/callback'],
      token_endpoint_auth_method: 'none',
      scope: TIGER_LOGIN_SCOPES.join(' '),
    }),
  });
  const parsed = z
    .object({ client_id: z.string().regex(/^[A-Za-z0-9._~-]{4,200}$/) })
    .safeParse(reply.body);
  if (!parsed.success) throw statusFailure(reply.status >= 400 ? reply.status : 502);
  return parsed.data.client_id;
}
