#!/usr/bin/env node
// Phase 0 spike: download IBKR Flex reports and print their STRUCTURE.
// Read-only by design: the Flex Web Service can only generate and download reports.
//
// Setup: put these lines in ~/.foliobuddy/broker-spikes/credentials.env (chmod 600):
//   IBKR_FLEX_TOKEN=...
//   IBKR_FLEX_QUERY_ID=...                    (Activity Flex Query)
//   IBKR_FLEX_TRADE_CONFIRM_QUERY_ID=...      (optional: Trade Confirmation Flex Query)
// Run: node scripts/broker-spikes/ibkr-flex-inspect.mjs
//
// Output: element names, attribute names, row counts, asset categories, currencies and date
// ranges. No amounts, account ids or symbols are printed. The raw XML is saved mode 0600 in
// the private directory, never in the repo.
import { USER_AGENT, loadCredentials, run, say, sleep, stamp, writePrivate } from './common.mjs';

const BASE = 'https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService';
// IBKR allows 1 request per second and 10 per minute per token. 7 s keeps us under both.
const WAIT_MS = 7000;
const MAX_ATTEMPTS = 12;
const RETRYABLE = new Set([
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

async function flexGet(endpoint, params) {
  const url = `${BASE}/${endpoint}?${new URLSearchParams({ ...params, v: '3' })}`;
  let response;
  try {
    response = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
  } catch {
    throw new Error(`Network error calling ${endpoint}`); // never echo the URL: it holds the token
  }
  if (!response.ok) throw new Error(`${endpoint} returned HTTP ${response.status}`);
  return response.text();
}

const tagText = (xml, tag) => new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)?.[1]?.trim();

function failure(xml) {
  return { code: tagText(xml, 'ErrorCode') ?? 'none', message: tagText(xml, 'ErrorMessage') ?? '' };
}

async function generate(token, queryId) {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const xml = await flexGet('SendRequest', { t: token, q: queryId });
    if (tagText(xml, 'Status') === 'Success') return tagText(xml, 'ReferenceCode');
    const { code, message } = failure(xml);
    if (!RETRYABLE.has(code)) throw new Error(`SendRequest failed: ${code} ${message}`);
    await sleep(WAIT_MS);
  }
  throw new Error('SendRequest kept failing; try again later');
}

async function retrieve(token, referenceCode) {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    await sleep(WAIT_MS);
    const xml = await flexGet('GetStatement', { t: token, q: referenceCode });
    if (xml.includes('<FlexQueryResponse')) return xml;
    const { code, message } = failure(xml);
    if (!RETRYABLE.has(code)) throw new Error(`GetStatement failed: ${code} ${message}`);
  }
  throw new Error('The report was not ready in time; try again later');
}

const SAFE_VALUE_ATTRIBUTES = new Set([
  'assetCategory',
  'currency',
  'levelOfDetail',
  'type',
  'period',
]);
const DATE_ATTRIBUTE = /date|time|generated/i;

function summarize(xml) {
  const elements = new Map();
  for (const [, name, rawAttributes] of xml.matchAll(/<([A-Za-z]\w*)([^>]*)>/g)) {
    const entry = elements.get(name) ?? {
      count: 0,
      attributes: new Set(),
      values: new Map(),
      dates: new Map(),
    };
    entry.count += 1;
    for (const [, attribute, value] of rawAttributes.matchAll(/(\w+)="([^"]*)"/g)) {
      entry.attributes.add(attribute);
      if (SAFE_VALUE_ATTRIBUTES.has(attribute) && value) {
        const counts = entry.values.get(attribute) ?? new Map();
        counts.set(value, (counts.get(value) ?? 0) + 1);
        entry.values.set(attribute, counts);
      }
      if (DATE_ATTRIBUTE.test(attribute) && value) {
        const range = entry.dates.get(attribute) ?? { min: value, max: value };
        if (value < range.min) range.min = value;
        if (value > range.max) range.max = value;
        entry.dates.set(attribute, range);
      }
    }
    elements.set(name, entry);
  }
  return elements;
}

function print(label, elements) {
  say(`\n=== ${label} ===`);
  for (const [name, entry] of elements) {
    say(`\n<${name}> x${entry.count}`);
    say(`  attributes: ${[...entry.attributes].sort().join(', ') || '(none)'}`);
    for (const [attribute, counts] of entry.values) {
      const list = [...counts].map(([value, count]) => `${value}=${count}`).join(', ');
      say(`  ${attribute}: ${list}`);
    }
    for (const [attribute, { min, max }] of entry.dates) {
      say(`  ${attribute}: ${min === max ? min : `${min} .. ${max}`}`);
    }
  }
}

async function inspect(label, token, queryId) {
  say(`\n${label}: requesting report...`);
  const referenceCode = await generate(token, queryId);
  const xml = await retrieve(token, referenceCode);
  const file = writePrivate(`ibkr-flex-${label}-${stamp()}.xml`, xml);
  print(label, summarize(xml));
  say(`\nRaw report saved (private, mode 600): ${file}`);
}

async function main() {
  const credentials = loadCredentials();
  const token = process.env.IBKR_FLEX_TOKEN ?? credentials.IBKR_FLEX_TOKEN;
  const activityQuery = process.env.IBKR_FLEX_QUERY_ID ?? credentials.IBKR_FLEX_QUERY_ID;
  const confirmQuery =
    process.env.IBKR_FLEX_TRADE_CONFIRM_QUERY_ID ?? credentials.IBKR_FLEX_TRADE_CONFIRM_QUERY_ID;
  if (!token || !activityQuery) {
    throw new Error(
      'Set IBKR_FLEX_TOKEN and IBKR_FLEX_QUERY_ID in ~/.foliobuddy/broker-spikes/credentials.env'
    );
  }
  await inspect('activity', token, activityQuery);
  if (confirmQuery) {
    await sleep(WAIT_MS);
    await inspect('trade-confirmations', token, confirmQuery);
  }
}

run(main);
