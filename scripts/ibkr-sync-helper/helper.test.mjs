import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { createPermitConsumer } from './permits.mjs';
import { collectCapture, normalizeExecutions, sourceData } from './capture.mjs';
import { hash, savePrivate, statementApplies, verifyCheckpoint, verifyReadback } from './audit.mjs';
import { createHelper, storeState, secretHash } from './server.mjs';
import { fixtureCapture, fixtureCheckpoint, response } from './fixtures.test-support.mjs';
import { stopLaunchAgent } from './launch-agent.mjs';
import { CodexClient } from './codex-client.mjs';

test('execution reads use only the supported explicit periods', async () => {
  const client = new CodexClient();
  client.threadId = 'fictional-thread';
  const requests = [];
  client.rpc = async (_method, params) => requests.push(params.arguments);
  await client.read('executions');
  await client.read('executions', 'MONTH_TO_DATE');
  await assert.rejects(client.read('executions', 'TODAY'), /Unsupported/);
  assert.deepEqual(requests, [{ period: 'DAYS_90' }, { period: 'MONTH_TO_DATE' }]);
});

test('invalid rolling trade history falls back with explicit coverage and retained receipts', async () => {
  const fixture = fixtureCapture();
  const saved = new Map();
  const calls = [];
  const client = {
    read: async (kind, period) => {
      calls.push([kind, period]);
      if (kind === 'executions')
        return period === 'MONTH_TO_DATE'
          ? response({ trades: [] })
          : { isError: true, content: [], structuredContent: { error_code: 'INVALID_ARGUMENT' } };
      return response(kind === 'summary' ? fixture.first.summary : { [kind]: fixture.first[kind] });
    },
  };
  const capture = await collectCapture(client, async (name, value) => saved.set(name, value));
  const date = new Date(capture.first.capturedAt);
  assert.equal(
    capture.executionsFrom,
    new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)).toISOString()
  );
  assert.deepEqual(
    calls.filter(([kind]) => kind === 'executions'),
    [
      ['executions', undefined],
      ['executions', 'MONTH_TO_DATE'],
    ]
  );
  assert(saved.has('execution-rejected-receipt.json'));
  assert.equal(saved.get('execution-receipt.json').response.isError, false);
  assert(saved.has('broker-capture.json'));
});

test('trade-history failures stop before a second sample and never become empty trades', async () => {
  for (const errorCode of ['INVALID_ARGUMENT', 'UNAUTHORIZED', 'INTERNAL_ERROR']) {
    const calls = [];
    const fixture = fixtureCapture();
    const client = {
      read: async (kind, period) => {
        calls.push([kind, period]);
        if (kind === 'executions')
          return { isError: true, content: [], structuredContent: { error_code: errorCode } };
        return response(
          kind === 'summary' ? fixture.first.summary : { [kind]: fixture.first[kind] }
        );
      },
    };
    const saved = new Map();
    await assert.rejects(
      collectCapture(client, async (name, value) => saved.set(name, value)),
      /trade history could not be read/
    );
    assert.equal(calls.filter(([kind]) => kind === 'summary').length, 1);
    assert.equal(
      calls.filter(([kind]) => kind === 'executions').length,
      errorCode === 'INVALID_ARGUMENT' ? 2 : 1
    );
    assert(!saved.has('broker-capture.json'));
  }
});

test('installer verifies stop and preserves registration when unloading fails', () => {
  const service = 'gui/501/fictional.helper';
  for (const statuses of [[113], [0, 0, 113], [0, 113, 113]]) {
    const remaining = [...statuses];
    stopLaunchAgent(() => ({ status: remaining.shift() }), service);
    assert.equal(remaining.length, 0);
  }
  for (const statuses of [[1], [0, 1, 0], [0, 0, 1]]) {
    const remaining = [...statuses];
    assert.throws(
      () => stopLaunchAgent(() => ({ status: remaining.shift() }), service),
      /Nothing was removed/
    );
  }
});

test('fresh complete samples retain source precision and fail an incomplete response', async () => {
  const fixture = fixtureCapture();
  const saved = new Map();
  const calls = [];
  const client = {
    read: async (kind) => {
      calls.push(kind);
      return response(
        kind === 'executions'
          ? { trades: [] }
          : kind === 'summary'
            ? fixture.first.summary
            : { [kind]: fixture.first[kind] }
      );
    },
  };
  const result = await collectCapture(client, async (name, value) => saved.set(name, value));
  assert.equal(calls.filter((name) => name === 'positions').length, 2);
  assert.equal(calls.filter((name) => name === 'summary').length, 2);
  assert.equal(calls.filter((name) => name === 'balances').length, 2);
  assert.equal(result.first.capturedAt, saved.get('first-receipt.json').receivedAt);
  assert.equal(result.second.capturedAt, saved.get('second-receipt.json').receivedAt);
  assert.equal(saved.size, 4);
  assert.throws(() => sourceData({ isError: true, content: [], structuredContent: {} }), /failed/);
  await assert.rejects(
    collectCapture({ read: async () => response({}) }, async () => {}),
    /incomplete/
  );
});

test('closing evidence rejects ambiguous dates, sides, instruments and quantities', () => {
  const trade = {
    sec_type: 'STK',
    trade_time: '2026-10-01T06:00:00Z',
    symbol: 'TEST',
    side: 'SELL',
    size: 2,
    currency: 'USD',
    trade_id: 'one',
  };
  const normalize = (row) =>
    normalizeExecutions(response({ trades: [row] }), '2026-10-01T07:00:00Z');
  assert.equal(normalize(trade)[0].date, '2026-10-01T06:00:00.000Z');
  for (const change of [
    { trade_time: '10/01/2026 06:00' },
    { trade_time: '2026-02-30T06:00:00Z' },
    { trade_time: '2026-10-02T06:00:00Z' },
    { side: 'SLD' },
    { size: 0 },
    { sec_type: 'OPT' },
    { symbol: '' },
  ])
    assert.throws(() => normalize({ ...trade, ...change }));
  assert.deepEqual(normalize({ ...trade, sec_type: 'CASH' }), []);
});

test('checkpoint refuses ownership, ledger/history, source and state mismatches', () => {
  const capture = fixtureCapture();
  const { backup, state } = fixtureCheckpoint(capture);
  assert.equal(verifyCheckpoint(backup, capture, 'cash', state).owner, 'fictional-owner');
  for (const mutate of [
    (b) => {
      b.after[1].avgCostUsd = 999;
    },
    (b) => {
      b.after[1].historyHash = 'changed';
    },
    (b) => {
      b.before[1].storageLocation = 'Tiger';
      b.after[1].storageLocation = 'Tiger';
    },
    (b) => {
      b.before[1].userId = 'someone-else';
      b.after[1].userId = 'someone-else';
    },
    (b) => {
      b.after[1].quantity = 11;
    },
    (b) => {
      b.source.second.capturedAt = '2000-01-01T00:00:00.000Z';
    },
  ]) {
    const changed = structuredClone(backup);
    mutate(changed);
    assert.throws(() =>
      verifyCheckpoint(
        changed,
        capture,
        'cash',
        hash({ before: changed.before, after: changed.after })
      )
    );
  }
  assert.throws(() => verifyCheckpoint(backup, capture, 'cash', 'wrong'), /preview state/);
  for (const target of ['stock', 'cash']) {
    const newer = structuredClone(backup);
    const row = newer.before.find((r) => r.id === target);
    row.ibkrSyncedAt = new Date(Date.parse(capture.first.capturedAt) + 1000).toISOString();
    assert.throws(
      () =>
        verifyCheckpoint(
          newer,
          capture,
          'cash',
          hash({ before: newer.before, after: newer.after })
        ),
      /newer sync or cash edit/
    );
  }
});

test('checkpoint accepts a saved statement cost only where its own reads allow it', () => {
  const HOUR = 3600000;
  const close = (capture) => Date.parse(capture.first.capturedAt) - 20 * HOUR;
  const trade = (capture, hoursAfterClose, symbol = 'TEST', currency = 'USD') => ({
    id: `trade-${hoursAfterClose}`,
    symbol,
    currency,
    side: 'BUY',
    quantity: 1,
    date: new Date(close(capture) + hoursAfterClose * HOUR).toISOString(),
  });
  // A sync whose stock takes cost 73.5 from a statement, against a live average of 75.
  function sync({
    change = () => {},
    statement = {},
    cost = 73.5,
    evidence = true,
    report = undefined,
  } = {}) {
    const capture = fixtureCapture();
    change(capture);
    const { backup } = fixtureCheckpoint(capture);
    const asOf = statement.asOf ?? new Date(close(capture)).toISOString();
    if (evidence) {
      backup.statementReport = report === undefined ? asOf : report;
      backup.statements = [
        {
          instrumentId: 777,
          currency: 'USD',
          quantity: 10,
          avgCostNative: 73.5,
          ...statement,
          asOf,
        },
      ];
    }
    backup.after[1].avgCostNative = cost;
    return () =>
      verifyCheckpoint(
        backup,
        capture,
        'cash',
        hash({ before: backup.before, after: backup.after })
      );
  }
  assert.equal(sync()().owner, 'fictional-owner');
  // Trades in other stocks or currencies, or before the close's 5-hour margin, do not matter.
  sync({
    change: (c) => {
      c.executions = [trade(c, 2, 'OTHER'), trade(c, 2, 'TEST', 'SGD'), trade(c, -6)];
    },
  })();
  for (const [label, options, error] of [
    ['live cost with statement evidence', { cost: 75 }, /statement cost does not apply/],
    ['statement cost without evidence', { evidence: false }, /differs from IBKR/],
    ['evidence for another cost', { statement: { avgCostNative: 70 } }, /does not apply/],
    ['another quantity', { statement: { quantity: 9 } }, /does not apply/],
    ['another currency', { statement: { currency: 'SGD' } }, /does not apply/],
    [
      'a trade since the close',
      { change: (c) => (c.executions = [trade(c, 2)]) },
      /does not apply/,
    ],
    [
      'a late fill before the close',
      { change: (c) => (c.executions = [trade(c, -4)]) },
      /does not apply/,
    ],
    [
      'a trade list starting after the close',
      { change: (c) => (c.executionsFrom = new Date(close(c) + HOUR).toISOString()) },
      /does not apply/,
    ],
    [
      'a cost within rounding of the live average',
      { statement: { avgCostNative: 74.99 }, cost: 74.99 },
      /does not apply/,
    ],
    ['a contract IBKR does not hold', { statement: { instrumentId: 999 } }, /does not hold/],
    ['malformed evidence', { statement: { quantity: 'ten' } }, /evidence is invalid/],
    ['evidence from another report', { report: '2026-01-01T00:00:00.000Z' }, /evidence is invalid/],
    ['statements without a report', { report: null }, /evidence is invalid/],
  ]) {
    assert.throws(sync(options), error, label);
  }
  assert.throws(
    sync({ statement: { asOf: new Date(Date.now() + HOUR).toISOString() } }),
    /does not apply/,
    'a close after the capture'
  );
});

test("the Mac statement rule gives the server's answer for each shared case", async () => {
  const rules = JSON.parse(
    await readFile(new URL('./statement-rule-cases.json', import.meta.url), 'utf8')
  );
  const read = Date.parse(rules.firstRead);
  const at = (hoursBefore) => new Date(read - hoursBefore * 3600000).toISOString();
  for (const rule of rules.cases) {
    const h = { ...rules.holding, ...rule.holding };
    const s = { ...rules.statement, ...rule.statement };
    const capture = {
      first: { capturedAt: at(0) },
      second: { capturedAt: new Date(read + 60000).toISOString() },
      ...(rule.executionsFromHoursBefore !== undefined && {
        executionsFrom: at(rule.executionsFromHoursBefore),
      }),
      executions: (rule.trades ?? []).map((t) => ({
        symbol: t.symbol,
        currency: t.currency,
        date: at(t.hoursBefore),
      })),
    };
    const holding = {
      contract_id: h.instrumentId,
      contract_description: h.contract,
      currency: h.currency,
      position: h.quantity,
      average_price: h.averagePrice,
    };
    const statement = {
      instrumentId: h.instrumentId,
      currency: s.currency,
      quantity: s.quantity,
      avgCostNative: s.avgCostNative,
      asOf: at(s.closeHoursBefore),
    };
    assert.equal(statementApplies(statement, holding, capture), rule.applies, rule.name);
  }
});

test('shorter trade history cannot certify a close across an uncovered interval', () => {
  const capture = fixtureCapture();
  const start = Date.parse(capture.first.capturedAt) - 10000;
  capture.executionsFrom = new Date(start).toISOString();
  capture.executions = [
    {
      id: 'closed-sale',
      symbol: 'CLOSED',
      currency: 'USD',
      side: 'SELL',
      quantity: 8,
      date: new Date(start + 5000).toISOString(),
    },
  ];
  for (const sample of [capture.first, capture.second]) {
    sample.positions.push({
      ...sample.positions[0],
      contract_id: 888,
      contract_description: 'CLOSED @NASDAQ',
      position: 0,
      average_price: 0,
      market_value: 0,
    });
  }
  const { backup } = fixtureCheckpoint(capture);
  const closed = {
    ...structuredClone(backup.before[1]),
    id: 'closed',
    ibkrContractId: 888,
    ibkrSyncedAt: new Date(start - 1000).toISOString(),
    asset: { ...backup.before[1].asset, symbol: 'CLOSED' },
  };
  backup.before.push(closed);
  backup.after.push({
    ...structuredClone(closed),
    quantity: 0,
    ibkrSyncedAt: capture.second.capturedAt,
  });
  assert.throws(
    () =>
      verifyCheckpoint(
        backup,
        capture,
        'cash',
        hash({ before: backup.before, after: backup.after })
      ),
    /trade history does not cover/
  );
  closed.ibkrSyncedAt = capture.executionsFrom;
  verifyCheckpoint(backup, capture, 'cash', hash({ before: backup.before, after: backup.after }));
  capture.executions = [];
  backup.captureHash = hash({ kind: 'sync', cashPositionId: 'cash', source: capture });
  assert.throws(
    () =>
      verifyCheckpoint(
        backup,
        capture,
        'cash',
        hash({ before: backup.before, after: backup.after })
      ),
    /complete closing-sale evidence/
  );
});

test('independent readback verifies all records, history and timestamp', () => {
  const { backup } = fixtureCheckpoint();
  const readback = {
    applied: false,
    runId: 'saved-run',
    before: backup.before,
    after: backup.after,
  };
  verifyReadback(readback, backup, backup.source.second.capturedAt);
  const corrupt = structuredClone(readback);
  corrupt.after[1].avgCostUsd += 1;
  assert.throws(
    () => verifyReadback(corrupt, backup, backup.source.second.capturedAt),
    /histories differ/
  );
  assert.throws(() =>
    verifyReadback({ ...readback, applied: true }, backup, backup.source.second.capturedAt)
  );
});

test('private audit is readable, mode restricted and never overwrites a checkpoint', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'foliobuddy-helper-test-'));
  try {
    assert.equal(await savePrivate(dir, 'checkpoint.json', { safe: true }), hash({ safe: true }));
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
    assert.equal((await stat(path.join(dir, 'checkpoint.json'))).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await readFile(path.join(dir, 'checkpoint.json'), 'utf8')), {
      safe: true,
    });
    await assert.rejects(savePrivate(dir, 'checkpoint.json', {}), /EEXIST/);
    await assert.rejects(savePrivate(dir, '../escape.json', {}), /filename/);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test('permit transport uses fixed API, omits credentials and rejects redirects, oversized or mismatched replies', async () => {
  const request = {
    permit: 'p'.repeat(43),
    challenge: 'c'.repeat(43),
    operation: 'capture',
    cashPositionId: 'cash',
    connectorFingerprint: 'a'.repeat(64),
    jobId: null,
  };
  const { permit: _, ...scope } = request;
  const data = { ...scope, userId: 'fictional-owner' };
  const json = (data) =>
    new Response(JSON.stringify({ data }), { headers: { 'Content-Type': 'application/json' } });
  const consume = createPermitConsumer('https://foliobuddy.xyz', async (url, options) => {
    assert.equal(url, 'https://api.foliobuddy.xyz/api/v1/ibkr-helper/consume');
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.deepEqual(options.headers, { 'Content-Type': 'application/json' });
    assert.deepEqual(JSON.parse(options.body), request);
    return json(data);
  });
  assert.deepEqual(await consume(request), data);
  for (const reply of [
    new Response('', { status: 302 }),
    json({ ...data, challenge: 'x'.repeat(43) }),
    json({ ...data, userId: '' }),
    json({ ...data, extra: 'x'.repeat(9000) }),
    new Response('{}'),
  ]) {
    await assert.rejects(
      createPermitConsumer('https://foliobuddy.xyz', async () => reply)(request),
      /could not be verified/
    );
  }
});

test('HTTP helper binds pairing and every operation to fresh owner permits, with replay and session guards', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'foliobuddy-helper-http-'));
  const socket = net.createServer();
  await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  const origin = 'http://localhost:4100';
  const directory = path.join(root, '.local', 'ibkr-helper-sandbox');
  let time = Date.now();
  await storeState(directory, {
    version: 2,
    origin,
    pairCodeHash: secretHash('setupCode123'),
    pairExpiresAt: time + 600000,
    pairAttempts: 0,
  });
  let fingerprint = 'a'.repeat(64);
  let captures = 0;
  let captureDisconnected;
  const capture = fixtureCapture();
  let collectImpl = async () => capture;
  const permits = new Map();
  const server = createHelper({
    root,
    port,
    origin,
    now: () => time,
    makeClient: () => ({
      connect: async () => fingerprint,
      close() {
        captureDisconnected?.();
      },
    }),
    collector: async () => {
      captures++;
      return collectImpl();
    },
    consumePermit: async ({ permit }) => {
      const proof = permits.get(permit);
      permits.delete(permit);
      if (!proof) throw new Error('Permit expired or consumed');
      return proof;
    },
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  let token;
  const post = (endpoint, body, headers = {}, signal) =>
    fetch(`http://127.0.0.1:${port}/v1/${endpoint}`, {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        ...(token ? { 'X-FolioBuddy-Sync-Token': token } : {}),
        ...headers,
      },
      body: JSON.stringify(body),
      signal,
    });
  const challenge = async (operation, body = {}) => {
    const response = await post('challenge', {
      operation,
      cashPositionId: 'cash',
      jobId: null,
      ...body,
    });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const issue = (scope, overrides = {}) => {
    const permit = randomBytes(32).toString('base64url');
    permits.set(permit, { ...scope, userId: 'fictional-owner', ...overrides });
    return permit;
  };
  const prepared = async (operation, body = {}) => {
    const scope = await challenge(operation, body);
    return { cashPositionId: 'cash', ...body, challenge: scope.challenge, permit: issue(scope) };
  };
  const authorized = async (operation, body = {}) =>
    post(operation, await prepared(operation, body));
  try {
    for (const body of [null, [], 'invalid', 123])
      assert.equal((await post('challenge', body)).status, 400);
    assert.equal((await post('capture', {}, { Origin: 'https://evil.example' })).status, 403);
    const badHost = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/v1/capture',
          method: 'POST',
          headers: {
            Host: `evil.example:${port}`,
            Origin: origin,
            'Content-Type': 'application/json',
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        }
      );
      req.on('error', reject);
      req.end('{}');
    });
    assert.equal(badHost, 403);
    assert.equal((await post('capture', {})).status, 401);
    assert.equal(
      (await post('challenge', { operation: 'pair', code: 'wrong', cashPositionId: 'cash' }))
        .status,
      403
    );
    const paired = await (await authorized('pair', { code: 'setupCode123' })).json();
    token = paired.token;
    assert.equal(paired.version, 2);
    assert.equal(token.length, 43);
    const stored = JSON.parse(await readFile(path.join(directory, 'state.json'), 'utf8'));
    assert.equal(stored.userId, 'fictional-owner');
    assert.equal(stored.token, undefined);
    assert.equal((await post('capture', { cashPositionId: 'cash' })).status, 503);
    assert.equal(captures, 0);
    assert.equal(
      (await post('challenge', { operation: 'capture', cashPositionId: 'other-owner' })).status,
      409
    );
    for (const substitution of [
      { userId: 'other-owner' },
      { cashPositionId: 'other-cash' },
      { connectorFingerprint: 'b'.repeat(64) },
      { operation: 'pair' },
      { challenge: 'z'.repeat(43) },
      { jobId: 'j'.repeat(43) },
    ]) {
      const scope = await challenge('capture');
      const rejected = await post('capture', {
        cashPositionId: 'cash',
        challenge: scope.challenge,
        permit: issue(scope, substitution),
      });
      assert.equal(rejected.status, 503);
      assert.equal(captures, 0, 'Cross-user authorization must fail before broker reads');
      assert.equal((await rejected.json()).capture, undefined);
    }
    const expired = await prepared('capture');
    time += 60001;
    assert.equal((await post('capture', expired)).status, 503);
    time -= 60001;
    assert.equal(captures, 0);
    fingerprint = 'b'.repeat(64);
    assert.equal((await authorized('capture')).status, 503);
    assert.equal(captures, 0);
    fingerprint = 'a'.repeat(64);
    const challengesAtOnce = await Promise.all(
      Array.from({ length: 24 }, () =>
        post('challenge', { operation: 'capture', cashPositionId: 'cash' })
      )
    );
    assert.ok(challengesAtOnce.filter((r) => r.status === 200).length <= 16);
    assert.ok(challengesAtOnce.some((r) => r.status === 409));
    time += 60001;
    const replay = await prepared('capture');
    const started = await (await post('capture', replay)).json();
    assert.equal(started.jobId.length, 43);
    // The browser asks for statement costs only when the helper verifies them.
    assert.equal(started.statementCosts, true);
    assert.equal(captures, 1);
    assert.equal((await post('capture', replay)).status, 409);
    assert.equal((await authorized('verify', { jobId: started.jobId, readback: {} })).status, 409);
    const { backup, state } = fixtureCheckpoint(capture);
    const wrongBackup = structuredClone(backup);
    for (const rows of [wrongBackup.before, wrongBackup.after])
      for (const row of rows) row.userId = 'other-owner';
    assert.equal(
      (
        await authorized('checkpoint', {
          jobId: started.jobId,
          backup: wrongBackup,
          state: hash({ before: wrongBackup.before, after: wrongBackup.after }),
          review: [],
        })
      ).status,
      409
    );
    assert.equal(
      (await authorized('checkpoint', { jobId: started.jobId, backup, state, review: [] })).status,
      200
    );
    const guard = JSON.parse(await readFile(path.join(directory, 'pending-sync.json'), 'utf8'));
    assert.equal(guard.appMayHaveChanged, true);
    assert.equal(guard.owner, 'fictional-owner');
    for (const flag of [undefined, null, 'false']) {
      assert.equal(
        (await authorized('finish', { jobId: started.jobId, appMayHaveChanged: flag })).status,
        409
      );
      assert.equal(
        JSON.parse(await readFile(path.join(directory, 'pending-sync.json'), 'utf8'))
          .appMayHaveChanged,
        true
      );
    }
    const completed = await (
      await authorized('verify', {
        jobId: started.jobId,
        readback: { applied: false, runId: 'saved', before: backup.before, after: backup.after },
      })
    ).json();
    assert.equal(completed.verified, true);
    assert.equal(completed.capturedAt, capture.second.capturedAt);
    await assert.rejects(readFile(path.join(directory, 'pending-sync.json')), /ENOENT/);
    assert.equal((await post('capture', replay)).status, 503);
    assert.equal((await post('arbitrary-tool', { tool: 'place_order' })).status, 404);
    // Distinct server permits still cannot consume a helper challenge twice.
    const scope = await challenge('capture');
    const replies = await Promise.all(
      [1, 2].map(() =>
        post('capture', {
          cashPositionId: 'cash',
          challenge: scope.challenge,
          permit: issue(scope),
        })
      )
    );
    assert.equal(replies.filter((r) => r.status === 200).length, 1);
    const concurrentJob = await replies.find((r) => r.status === 200).json();
    await authorized('finish', { jobId: concurrentJob.jobId, appMayHaveChanged: false });
    let release, startedCollect;
    const collecting = new Promise((resolve) => {
      startedCollect = resolve;
    });
    collectImpl = () =>
      new Promise((resolve) => {
        release = resolve;
        startedCollect();
      });
    const abort = new AbortController();
    const lost = post('capture', await prepared('capture'), {}, abort.signal);
    await collecting;
    const disconnected = new Promise((resolve) => {
      captureDisconnected = resolve;
    });
    abort.abort();
    await assert.rejects(lost, /abort/i);
    await disconnected;
    release(capture);
    collectImpl = async () => capture;
    await new Promise((resolve) => setImmediate(resolve));
    const retry = await authorized('capture');
    assert.equal(retry.status, 200, await retry.clone().text());
    const last = await retry.json();
    await authorized('checkpoint', { jobId: last.jobId, backup, state, review: [] });
    await authorized('finish', { jobId: last.jobId, appMayHaveChanged: true });
    assert.equal(
      (await post('challenge', { operation: 'capture', cashPositionId: 'cash' })).status,
      409
    );
    assert.equal(
      JSON.parse(await readFile(path.join(directory, 'pending-sync.json'), 'utf8'))
        .appMayHaveChanged,
      true
    );
    await storeState(directory, { ...stored, version: 1 });
    assert.equal((await post('capture', replay)).status, 401, 'Legacy pairing fails closed');
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true });
  }
});
