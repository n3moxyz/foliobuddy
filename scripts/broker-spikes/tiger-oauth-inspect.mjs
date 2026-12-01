#!/usr/bin/env node
// Phase 0 spike: prove that Tiger OAuth2 can grant READ-ONLY access, and read account structure.
// Requests only api.basic:read, api.account:read and api.trade:read. It never requests
// api.trade:write and refuses (and revokes) any token that carries it. No order calls exist here.
//
// Run: node scripts/broker-spikes/tiger-oauth-inspect.mjs <command>
//   login    register a public OAuth client, then start device login (you approve on Tiger's site)
//   read     call accounts, positions and assets; print field names and counts only
//   refresh  exchange the refresh token, to test renewal and the 15-day limit
//   revoke   revoke the tokens at Tiger and delete them locally
// Tokens and the client registration are saved mode 0600 in ~/.foliobuddy/broker-spikes/.
import {
  USER_AGENT,
  readPrivateJson,
  removePrivate,
  run,
  say,
  sleep,
  writePrivate,
} from './common.mjs';

const ISSUER = 'https://openapi-oauth2.tigerfintech.com';
const GATEWAY = 'https://openapi.tigerfintech.com/gateway';
const READ_SCOPES = ['api.basic:read', 'api.account:read', 'api.trade:read'];
const FORBIDDEN_SCOPE = 'api.trade:write';
const CLIENT_FILE = 'tiger-client.json';
const TOKEN_FILE = 'tiger-token.json';
const API_VERSION = process.env.TIGER_API_VERSION ?? '2.0';

async function request(url, init, label) {
  let response;
  try {
    response = await fetch(url, {
      ...init,
      headers: { 'User-Agent': USER_AGENT, ...init.headers },
    });
  } catch {
    throw new Error(`Network error calling ${label}`);
  }
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  return { status: response.status, body };
}

const form = (fields) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(fields).toString(),
});

async function discover() {
  const { body } = await request(
    `${ISSUER}/.well-known/oauth-authorization-server`,
    {},
    'discovery'
  );
  if (body?.issuer !== ISSUER) throw new Error('Discovery document has an unexpected issuer');
  for (const key of ['token_endpoint', 'device_authorization_endpoint', 'registration_endpoint']) {
    if (!body[key]?.startsWith(`${ISSUER}/`)) throw new Error(`Discovery is missing a safe ${key}`);
  }
  return body;
}

async function client(meta) {
  const saved = readPrivateJson(CLIENT_FILE);
  if (saved?.client_id) return saved;
  const registration = {
    client_name: 'FolioBuddy read-only spike',
    grant_types: ['urn:ietf:params:oauth:grant-type:device_code', 'refresh_token'],
    redirect_uris: ['http://127.0.0.1/callback'],
    token_endpoint_auth_method: 'none',
    scope: READ_SCOPES.join(' '),
  };
  const { status, body } = await request(
    meta.registration_endpoint,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(registration),
    },
    'registration'
  );
  if (!body?.client_id)
    throw new Error(
      `Client registration failed (HTTP ${status}, ${body?.error ?? 'no error code'})`
    );
  writePrivate(
    CLIENT_FILE,
    JSON.stringify({ client_id: body.client_id, registered_at: new Date().toISOString() })
  );
  say('Registered a public OAuth client (no secret).');
  return body;
}

function decodeJwtClaims(token) {
  const parts = token.split('.');
  if (parts.length !== 3) return undefined;
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
}

async function checkAndSave(meta, clientId, token) {
  const claims = decodeJwtClaims(token.access_token);
  const scope =
    token.scope ??
    claims?.scope ??
    (Array.isArray(claims?.scp) ? claims.scp.join(' ') : claims?.scp) ??
    '';
  const granted = scope.split(/\s+/).filter(Boolean);
  if (granted.includes(FORBIDDEN_SCOPE)) {
    await revokeTokens(meta, clientId, token);
    throw new Error('Tiger granted trade:write. The token was revoked and not saved.');
  }
  writePrivate(TOKEN_FILE, JSON.stringify({ ...token, obtained_at: new Date().toISOString() }));
  say(`Granted scopes: ${granted.join(' ') || '(not stated in the response)'}`);
  say(`Access token lifetime: ${token.expires_in ?? 'not stated'} s`);
  say(`Refresh token: ${token.refresh_token ? 'yes' : 'no'}`);
  for (const key of ['refresh_expires_in', 'refresh_token_expires_in']) {
    if (token[key] !== undefined) say(`${key}: ${token[key]} s`);
  }
  if (claims) {
    say(`JWT claim names: ${Object.keys(claims).sort().join(', ')}`);
    if (claims.exp && claims.iat) say(`JWT exp - iat: ${claims.exp - claims.iat} s`);
  }
}

async function login() {
  const meta = await discover();
  const { client_id: clientId } = await client(meta);
  const { body: device } = await request(
    meta.device_authorization_endpoint,
    form({ client_id: clientId, scope: READ_SCOPES.join(' ') }),
    'device authorization'
  );
  if (!device?.device_code)
    throw new Error(`Device login failed (${device?.error ?? 'no device code'})`);
  say(
    `\nOpen this page and approve READ-ONLY access:\n  ${device.verification_uri_complete ?? device.verification_uri}`
  );
  if (!device.verification_uri_complete) say(`Code: ${device.user_code}`);
  say('Check the consent screen lists no trading permission before you approve.\n');
  let interval = (device.interval ?? 5) * 1000;
  const deadline = Date.now() + (device.expires_in ?? 600) * 1000;
  while (Date.now() < deadline) {
    await sleep(interval);
    const { body } = await request(
      meta.token_endpoint,
      form({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: device.device_code,
        client_id: clientId,
      }),
      'token'
    );
    if (body?.access_token) return checkAndSave(meta, clientId, body);
    if (body?.error === 'slow_down') interval += 5000;
    else if (body?.error !== 'authorization_pending')
      throw new Error(`Login stopped: ${body?.error ?? 'unknown'}`);
  }
  throw new Error('The login code expired before approval');
}

function savedToken() {
  const token = readPrivateJson(TOKEN_FILE);
  const saved = readPrivateJson(CLIENT_FILE);
  if (!token?.access_token || !saved?.client_id)
    throw new Error('No saved login. Run the login command first.');
  return { token, clientId: saved.client_id };
}

async function refresh() {
  const meta = await discover();
  const { token, clientId } = savedToken();
  if (!token.refresh_token) throw new Error('No refresh token was issued');
  say(`Login age: ${((Date.now() - Date.parse(token.obtained_at)) / 86_400_000).toFixed(1)} days`);
  const { body } = await request(
    meta.token_endpoint,
    form({ grant_type: 'refresh_token', refresh_token: token.refresh_token, client_id: clientId }),
    'refresh'
  );
  if (!body?.access_token) throw new Error(`Refresh failed: ${body?.error ?? 'unknown'}`);
  await checkAndSave(meta, clientId, {
    ...body,
    refresh_token: body.refresh_token ?? token.refresh_token,
  });
}

async function revokeTokens(meta, clientId, token) {
  for (const [value, hint] of [
    [token.refresh_token, 'refresh_token'],
    [token.access_token, 'access_token'],
  ]) {
    if (value)
      await request(
        meta.revocation_endpoint,
        form({ token: value, token_type_hint: hint, client_id: clientId }),
        'revoke'
      );
  }
}

async function revoke() {
  const meta = await discover();
  const { token, clientId } = savedToken();
  await revokeTokens(meta, clientId, token);
  removePrivate(TOKEN_FILE);
  say('Tokens revoked at Tiger and deleted locally.');
}

function timestamp() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

async function gateway(accessToken, method, biz) {
  const sorted = Object.fromEntries(Object.entries(biz).sort(([a], [b]) => a.localeCompare(b)));
  const { status, body } = await request(
    GATEWAY,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json;charset=UTF-8',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        method,
        version: API_VERSION,
        charset: 'UTF-8',
        timestamp: timestamp(),
        biz_content: JSON.stringify(sorted),
      }),
    },
    method
  );
  say(
    `\n${method}: HTTP ${status}, code ${body?.code ?? 'none'}, message ${body?.message ?? 'none'}`
  );
  let data = body?.data;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      /* keep the string */
    }
  }
  const items = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : undefined;
  if (items) {
    say(`  items: ${items.length}`);
    if (items[0] && typeof items[0] === 'object')
      say(`  item fields: ${Object.keys(items[0]).sort().join(', ')}`);
  } else if (data && typeof data === 'object') {
    say(`  fields: ${Object.keys(data).sort().join(', ')}`);
  }
  return items;
}

async function read() {
  const { token } = savedToken();
  const accounts = (await gateway(token.access_token, 'accounts', {})) ?? [];
  const capabilities = accounts.map((item) => item?.capability).filter(Boolean);
  if (capabilities.length) say(`  account capabilities: ${capabilities.join(', ')}`);
  const account = accounts[0]?.account;
  if (!account) return say('\nNo account id returned, so positions and assets were skipped.');
  await gateway(token.access_token, 'positions', { account, sec_type: 'STK' });
  await gateway(token.access_token, 'assets', { account });
  await gateway(token.access_token, 'prime_assets', { account });
  // Order history only (a read call under api.trade:read). Nothing here places an order.
  const end = Date.now();
  await gateway(token.access_token, 'filled_orders', {
    account,
    sec_type: 'STK',
    start_date: end - 90 * 86_400_000,
    end_date: end,
  });
}

const commands = { login, read, refresh, revoke };
const command = commands[process.argv[2] ?? 'login'];
if (!command) {
  say('Usage: tiger-oauth-inspect.mjs login | read | refresh | revoke');
  process.exitCode = 1;
} else {
  run(command);
}
