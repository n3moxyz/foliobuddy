import { vi } from 'vitest';

/**
 * An in-memory stand-in for the BrokerCredential delegate. It supports only the query
 * shapes the credential store uses, and it throws on a query that is not scoped to one
 * user, so an unscoped query fails the test instead of passing quietly.
 */

export interface CredentialRow {
  userId: string;
  connector: string;
  ciphertext: Buffer;
  iv: Buffer;
  keyVersion: number;
  queryId: string | null;
  expiresAt: Date | null;
  tokenLast4: string;
  accountIdLast4: string | null;
  lastResult: string | null;
  lastResultAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

type Where = Record<string, unknown>;
type Select = Record<string, boolean> | undefined;

const keyOf = (userId: string, connector: string) => `${userId}\u0000${connector}`;
const copy = (value: unknown) =>
  Buffer.isBuffer(value) ? Buffer.from(value) : value instanceof Date ? new Date(value) : value;

function pick(row: CredentialRow, select: Select) {
  const fields = select
    ? Object.keys(select).filter((key) => select[key])
    : (Object.keys(row) as string[]);
  return Object.fromEntries(fields.map((key) => [key, copy(row[key as keyof CredentialRow])]));
}

function matches(row: CredentialRow, where: Where): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (key === 'OR') return (expected as Where[]).some((branch) => matches(row, branch));
    const actual = row[key as keyof CredentialRow];
    if (Buffer.isBuffer(expected)) return Buffer.isBuffer(actual) && actual.equals(expected);
    return actual === expected;
  });
}

function scoped(where: Where): Where {
  if (typeof where.userId !== 'string' || where.userId === '')
    throw new Error('Unscoped BrokerCredential query: every query needs a userId');
  return where;
}

export function brokerCredentialTable() {
  const rows = new Map<string, CredentialRow>();
  const uniqueKey = (where: { userId_connector?: { userId: string; connector: string } }) => {
    const id = where.userId_connector;
    if (!id) throw new Error('Expected a userId_connector lookup');
    scoped({ userId: id.userId });
    return keyOf(id.userId, id.connector);
  };

  const delegate = {
    findUnique: vi.fn(async ({ where, select }: { where: never; select?: Select }) => {
      const row = rows.get(uniqueKey(where));
      return row ? pick(row, select) : null;
    }),
    upsert: vi.fn(
      async ({
        where,
        create,
        update,
        select,
      }: {
        where: never;
        create: Omit<CredentialRow, 'createdAt' | 'updatedAt' | 'accountIdLast4'>;
        update: Partial<CredentialRow>;
        select?: Select;
      }) => {
        const key = uniqueKey(where);
        const now = new Date();
        const existing = rows.get(key);
        const row: CredentialRow = existing
          ? { ...existing, ...update, updatedAt: now }
          : { accountIdLast4: null, ...create, createdAt: now, updatedAt: now };
        rows.set(key, row);
        return pick(row, select);
      }
    ),
    create: vi.fn(async ({ data, select }: { data: Partial<CredentialRow>; select?: Select }) => {
      scoped({ userId: data.userId });
      const key = keyOf(data.userId!, data.connector!);
      // Same refusal as the real primary key (userId, connector).
      if (rows.has(key)) throw Object.assign(new Error('Unique constraint'), { code: 'P2002' });
      const now = new Date();
      const row = {
        queryId: null,
        expiresAt: null,
        accountIdLast4: null,
        lastResult: null,
        lastResultAt: null,
        ...data,
        createdAt: now,
        updatedAt: now,
      } as CredentialRow;
      rows.set(key, row);
      return pick(row, select);
    }),
    deleteMany: vi.fn(async ({ where }: { where: Where }) => {
      let count = 0;
      for (const [key, row] of rows)
        if (matches(row, scoped(where))) {
          rows.delete(key);
          count += 1;
        }
      return { count };
    }),
    updateMany: vi.fn(async ({ where, data }: { where: Where; data: Partial<CredentialRow> }) => {
      let count = 0;
      for (const [key, row] of rows)
        if (matches(row, scoped(where))) {
          rows.set(key, { ...row, ...data, updatedAt: new Date() });
          count += 1;
        }
      return { count };
    }),
  };

  return {
    delegate,
    row: (userId: string, connector = 'ibkr-flex') => rows.get(keyOf(userId, connector)),
    set: (row: CredentialRow) => rows.set(keyOf(row.userId, row.connector), row),
    clear: () => rows.clear(),
    calls: () => Object.values(delegate).reduce((sum, fn) => sum + fn.mock.calls.length, 0),
  };
}
