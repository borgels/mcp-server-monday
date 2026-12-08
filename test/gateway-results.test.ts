// One property, proved through every channel at once: an instance's key never reaches a host result, a thrown
// error or an audit record. A result is matched against the whole key only (a piece of it in the system's data is
// passed on as it came, see test/gateway-whole-secret.test.ts); an error quotes nothing from the upstream, so it
// holds no piece either; an audit record has every piece (six characters or more) redacted. The key has a quote and
// a backslash, so a form that is serialised before it is redacted would show; the upstream echoes the key whole, in
// fragments, in keys, in error bodies and codes, in a redirect's Location and in an over-limit body; the
// environment holds it where a number or a switch was expected.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FRAGMENT_LENGTH, MAX_REDACT_DEPTH, redactDeep, SecretRedactor } from '../src/errors.js';
import { createMondayGateway, type GatewayToolResult } from '../src/gateway.js';
import { columnsData, gateway, itemData, opName, vars } from './helpers.js';

const KEY = `tenant"a\\kEy-${'Q7'.repeat(10)}-ZZtop-0123456789`;
const FRAGMENT = KEY.slice(0, 12);
const originalEnv = { ...process.env };

beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('MONDAY_')) delete process.env[name];
  }
});

afterEach(() => {
  process.env = { ...originalEnv };
});

/** Every string in a value, object keys included. */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach(entry => strings(entry, out));
  else if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      out.push(key);
      strings(entry, out);
    }
  }
  return out;
}

/** The pieces of the key that are found anywhere in `value`, raw or serialised. */
function leaks(value: unknown): string[] {
  const texts = [...strings(value), JSON.stringify(value) ?? ''];
  const found = new Set<string>();
  for (let i = 0; i + FRAGMENT_LENGTH <= KEY.length; i += 1) {
    const piece = KEY.slice(i, i + FRAGMENT_LENGTH);
    if (texts.some(text => text.includes(piece))) found.add(piece);
  }
  return [...found];
}

/** Whether the whole key is found anywhere in `value`, raw or serialised. */
function holdsKey(value: unknown): boolean {
  const escaped = JSON.stringify(KEY).slice(1, -1);
  return [...strings(value), JSON.stringify(value) ?? ''].some(text => text.includes(KEY) || text.includes(escaped));
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/** An item answer of get_item. */
function itemAnswer(id: string, name: string, text: string) {
  const item = itemData(id, name);
  item.column_values[0]!.text = text;
  return { data: { items: [{ ...item, parent_item: null, subitems: [], updates: [] }] } };
}

/** The upstream: each item id answers through one channel. */
const upstream: typeof fetch = async (_input, init) => {
  const op = opName(init);
  if (op === 'BoardColumns') return json({ data: columnsData() });
  if (op === 'CreateItem') return json({ data: { create_item: { ...itemData('2009', `echo ${KEY}`), [KEY]: FRAGMENT } } });
  const id = String((vars(init).ids as string[] | undefined)?.[0] ?? '');
  switch (id) {
    case '1':
      return json(itemAnswer('1', KEY, `${FRAGMENT} ${KEY}`));
    case '2':
      return json({ errors: [{ message: `Rejected ${KEY}`, extensions: { code: FRAGMENT }, path: [KEY] }] }, 200);
    case '3':
      return json({ code: FRAGMENT, error: FRAGMENT }, 401);
    case '4':
      return new Response(`${' '.repeat(70_000)}${KEY}`, { status: 500, headers: { 'content-type': 'text/plain' } });
    case '5':
      return new Response(`"${' '.repeat(2_000)}${KEY}"`, { status: 200, headers: { 'content-type': 'application/json' } });
    case '6':
      return new Response(null, { status: 302, headers: { location: `https://elsewhere.test/${FRAGMENT}?k=${KEY}` } });
    case '7':
      throw new TypeError(`fetch failed for ${KEY}`, { cause: Object.assign(new Error(`connect ${FRAGMENT}`), { code: FRAGMENT }) });
    case '8':
      return json({ ...itemAnswer('8', 'x', KEY), errors: [{ message: KEY, extensions: { code: 'USER_ACCESS_DENIED' } }] });
    default:
      return json({ message: `no stub ${KEY}` }, 404);
  }
};

describe('the key never leaves an instance', () => {
  it('holds for every channel: results, errors, nested failures and audit records', async () => {
    const records: unknown[] = [];
    const gw = createMondayGateway({
      apiKey: KEY,
      fetchImpl: upstream,
      maxAttempts: 1,
      maxResponseBytes: 1_000,
      policy: { enableWrites: true, audit: record => void records.push(record) },
    });
    const results: GatewayToolResult[] = [];
    for (const itemId of ['1', '2', '3', '4', '5', '6', '7', '8', '9']) {
      results.push(await gw.callTool('get_item', { itemId }, { caller: `caller ${KEY}`, requestId: FRAGMENT }));
    }
    results.push(await gw.callTool('create_item', { boardId: '1001', name: KEY, values: { Notes: KEY } }));
    results.push(await gw.callTool(`get_item ${KEY}`, {}), await gw.callTool('get_item', { itemId: '10', [KEY]: FRAGMENT }));

    expect(results[0]?.isError).toBeUndefined();
    expect(records.length).toBeGreaterThan(10);
    // The whole key is gone from every result. The piece the upstream echoed in its data is passed on as it came.
    expect(holdsKey(results)).toBe(false);
    const first = results[0]?.structuredContent as { name: string; columns: Array<{ text: string | null }> };
    expect(first.name).toBe('‹redacted›');
    expect(first.columns[0]?.text).toBe(`${FRAGMENT} ‹redacted›`);
    // An error quotes nothing from the upstream, and a record has every piece redacted.
    expect(leaks(results.filter(result => result.isError))).toEqual([]);
    expect(leaks(records)).toEqual([]);
  });

  it('holds for errors about the environment, with or without an instance', async () => {
    const answers: unknown[] = [];
    for (const name of ['MONDAY_ENABLE_WRITES', 'MONDAY_DISABLED_TOOLS', 'MONDAY_TIMEOUT_MS', 'MONDAY_MAX_CONCURRENCY', 'MONDAY_MAX_RESPONSE_BYTES']) {
      process.env[name] = KEY;
      try {
        // Without a host policy the environment applies: the bad value fails at creation or at the call.
        const gw = createMondayGateway({ apiKey: KEY, fetchImpl: upstream });
        answers.push(await gw.callTool('create_item', { boardId: '1001', name: 'x' }));
      } catch (error) {
        answers.push((error as Error).message);
      }
      delete process.env[name];
    }
    expect(answers.filter(answer => typeof answer === 'string' || (answer as GatewayToolResult).isError)).toHaveLength(5);
    expect(leaks(answers)).toEqual([]);
  });
});

describe('redactDeep', () => {
  it('replaces anything deeper than its limit, strings at the limit included, and redacts what is above it', () => {
    const redactor = new SecretRedactor().addSecret(KEY);
    let value: unknown = KEY;
    for (let i = 0; i < MAX_REDACT_DEPTH; i += 1) value = [value];
    // The string sits at depth MAX_REDACT_DEPTH: redacted, not replaced.
    expect(JSON.stringify(redactDeep(value, redactor))).toContain('‹redacted›');
    expect(JSON.stringify(redactDeep([value], redactor))).toContain('[nested too deep]');
    expect(leaks(redactDeep([value], redactor))).toEqual([]);
  });
});

describe('the data in the text block', () => {
  it('carries the redacted structured content as compact JSON after the summary', async () => {
    const gw = createMondayGateway({ apiKey: KEY, fetchImpl: upstream, maxAttempts: 1 });
    const result = await gw.callTool('get_item', { itemId: '1' });
    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(1);
    const [summary, data, ...rest] = result.content[0]!.text.split('\n\n');
    expect(summary).not.toBe('');
    expect(summary).not.toContain('{');
    expect(rest).toEqual([]);
    expect(data).toBe(JSON.stringify(result.structuredContent));
    expect(data).not.toContain('\n');
    expect(data).toContain('‹redacted›');
    expect(holdsKey(result)).toBe(false);
  });

  it('gives a client that reads only the text the data', async () => {
    const { gw } = gateway({ Item: { body: itemAnswer('7', 'Opgave Blå', 'Done').data } });
    const result = await gw.callTool('get_item', { itemId: '7' });
    expect(result.isError, result.content[0]?.text).toBeUndefined();
    expect(result.content[0]!.text).toContain('"name":"Opgave Blå"');
    expect(result.content[0]!.text.endsWith(JSON.stringify(result.structuredContent))).toBe(true);
  });

  it('leaves error results with their text only', async () => {
    const gw = createMondayGateway({ apiKey: KEY, fetchImpl: upstream, maxAttempts: 1 });
    const result = await gw.callTool('get_item', { itemId: '2' });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result.content[0]!.text).not.toContain('\n\n{');
  });
});
