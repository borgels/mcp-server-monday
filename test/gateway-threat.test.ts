// The rest of the threat model (README, "Threat model"), through callTool: a key that is a number and pieces of it in
// numbers, an error while reading a successful body, failures reported inside a successful body, and a result too
// deep to serialise naively. Every result must still be valid JSON.
import { describe, expect, it, vi } from 'vitest';
import { createMondayGateway } from '../src/gateway.js';
import { opName, STANDARD_ROUTES } from './helpers.js';

const KEY = `tenant"a\\kEy-${'Q7'.repeat(10)}-ZZtop-0123456789`;
const DEEP = 20_000;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const failingBody = (message: string) =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"partial":'));
        controller.error(new Error(message));
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );

/**
 * The upstream. list_teams passes the vendor's team objects on as they come, so each case answers as the one team
 * of a Teams query, chosen by the case name set before the call; get_item reads a body that fails.
 */
let teamCase = '';
function teamsAnswer(team: unknown) {
  return json({ data: { teams: [team] } });
}
function stub(key: string): typeof fetch {
  return async (_input, init) => {
    if (opName(init) === 'Item') {
      // The vendor's text and a piece of the key shorter than six characters.
      return failingBody(`Vendor diagnostic ${key.slice(0, 5)}`);
    }
    switch (teamCase) {
      case 'numbers':
        return teamsAnswer({ echo: Number(key), nested: { n: [Number(key.slice(1, 7)), Number(`${key}9`)] }, ok: true, count: 3 });
      case 'nested':
        return teamsAnswer({
          metadata: { status: 401, error: `Vendor diagnostic ${key}` },
          failures: [{ status: 403, error: 'Vendor detail' }, { error: 'Vendor text' }],
          history: { entries: [], failures: [{ status: 500, error: 'Vendor history detail' }] },
        });
      case 'deep':
        return new Response(`{"data":{"teams":${'['.repeat(DEEP)}1${']'.repeat(DEEP)}}}`, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      default:
        return json({ message: 'no stub' }, 404);
    }
  };
}

/** A fetch answering every list_teams call with `team`, and the standard answers otherwise. */
function teamFetch(team: unknown): typeof fetch {
  return async (_input, init) => {
    if (opName(init) === 'Teams') return teamsAnswer(team);
    const stubbed = STANDARD_ROUTES[opName(init) ?? ''];
    return stubbed ? json({ data: stubbed.body }) : json({ message: 'no stub' }, 404);
  };
}

describe('the threat model, through callTool', () => {
  it('redacts a numeric key in numbers (a piece of it only in records), and the result stays valid JSON', async () => {
    const key = '1234567890123456';
    const records: unknown[] = [];
    const gw = createMondayGateway({ apiKey: key, fetchImpl: stub(key), maxAttempts: 1, policy: { audit: r => void records.push(r) } });
    teamCase = 'numbers';
    const result = await gw.callTool('list_teams', {});
    expect(result.isError).toBeUndefined();
    // The number that is only a piece of the key is passed on as it came.
    expect(result.structuredContent).toEqual({ teams: [{ echo: '‹redacted›', nested: { n: [234567, '‹redacted›'] }, ok: true, count: 3 }] });
    const serialised = JSON.stringify(result);
    expect(JSON.parse(serialised)).toEqual(result);
    expect(serialised).not.toContain(key);
    expect(JSON.stringify(records)).not.toMatch(/234567|12345678/);
  });

  it('turns an error while reading a successful body into a fixed text, for the host and the audit', async () => {
    const records: unknown[] = [];
    const gw = createMondayGateway({ apiKey: KEY, fetchImpl: stub(KEY), maxAttempts: 1, policy: { audit: r => void records.push(r) } });
    const result = await gw.callTool('get_item', { itemId: '2001' });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe('The monday.com API response could not be read.');
    for (const value of [result, records]) {
      expect(JSON.stringify(value)).not.toContain('Vendor');
      expect(JSON.stringify(value)).not.toContain(JSON.stringify(KEY.slice(0, 5)).slice(1, -1));
    }
  });

  it('reduces failures reported inside a successful body to status-only text', async () => {
    const gw = createMondayGateway({ apiKey: KEY, fetchImpl: stub(KEY), maxAttempts: 1 });
    teamCase = 'nested';
    const result = await gw.callTool('list_teams', {});
    expect(result.structuredContent).toEqual({
      teams: [
        {
          metadata: { status: 401, error: 'monday.com API request failed with HTTP 401' },
          failures: [{ status: 403, message: 'monday.com API request failed with HTTP 403' }, { message: 'monday.com API request failed.' }],
          history: { entries: [], failures: [{ status: 500, message: 'monday.com API request failed with HTTP 500' }] },
        },
      ],
    });
    expect(JSON.stringify(result)).not.toContain('Vendor');
  });

  it('answers a very deep result without exhausting the stack', async () => {
    const gw = createMondayGateway({ apiKey: KEY, fetchImpl: stub(KEY), maxAttempts: 1, maxResponseBytes: 1_000_000 });
    teamCase = 'deep';
    const result = await gw.callTool('list_teams', {});
    expect(result.isError).toBeUndefined();
    expect(JSON.stringify(result)).toContain('[nested too deep]');
  });
});

describe('round 5 of the threat model, through callTool', () => {
  function pieces(value: string): string[] {
    const out: string[] = [];
    for (let i = 0; i + 6 <= value.length; i += 1) out.push(value.slice(i, i + 6));
    return out;
  }

  it('refuses a key that overlaps the redaction marker, and redacts one that looks like the old marker', async () => {
    for (const apiKey of ['‹redacted›-0123456789', 'my-redacted-value', 'xx-dacted›-yy']) {
      expect(() => createMondayGateway({ apiKey }), apiKey).toThrow(/key was refused/);
    }
    const LOOKALIKE = '[REDACTED]-0123456789';
    const records: unknown[] = [];
    const gw = createMondayGateway({
      apiKey: LOOKALIKE,
      maxAttempts: 1,
      fetchImpl: teamFetch({ echo: LOOKALIKE, [LOOKALIKE]: 1 }),
      policy: { audit: r => void records.push(r) },
    });
    const result = await gw.callTool('list_teams', {}, { caller: LOOKALIKE, requestId: LOOKALIKE });
    const text = JSON.stringify([result, records]);
    for (const piece of pieces(LOOKALIKE)) expect(text, piece).not.toContain(piece);
  });

  it('keeps only the status of a failure object in data passed on', async () => {
    const body = {
      metadata: { status: 401, error: 'Vendor diagnostic', message: 'Vendor message', code: 'VENDOR_CODE', detail: { more: 'Vendor' } },
      failures: [{ error: 'Vendor text', hint: 'Vendor hint' }],
    };
    const gw = createMondayGateway({
      apiKey: KEY,
      maxAttempts: 1,
      fetchImpl: teamFetch(body),
      policy: { enableWrites: true },
    });
    const result = await gw.callTool('list_teams', {});
    expect(result.isError, JSON.stringify(result.content)).toBeUndefined();
    expect(result.structuredContent).toEqual({
      teams: [
        {
          metadata: { status: 401, error: 'monday.com API request failed with HTTP 401' },
          failures: [{ message: 'monday.com API request failed.' }],
        },
      ],
    });
    // A write passes on only its own small form: nothing of the vendor's beside it.
    const write = await gw.callTool('create_item', { boardId: '1001', name: 'n' });
    expect(write.isError).toBeUndefined();
    expect(JSON.stringify(write)).not.toContain('Vendor');
  });

  it('gives our own text when the body of a failed response cannot be read', async () => {
    const records: unknown[] = [];
    const gw = createMondayGateway({
      apiKey: KEY,
      maxAttempts: 1,
      fetchImpl: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error(`Vendor diagnostic ${KEY.slice(0, 5)}`));
            },
          }),
          { status: 500, headers: { 'content-type': 'application/json' } },
        ),
      policy: { audit: r => void records.push(r) },
    });
    const result = await gw.callTool('get_item', { itemId: '2001' });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/^monday.com API request failed with HTTP 500/);
    expect(JSON.stringify([result, records])).not.toContain('Vendor');
  });

  it('redacts an audit sink failure before it reaches stderr', async () => {
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => {
      written.push(String(chunk));
      return true;
    });
    try {
      const gw = createMondayGateway({
        apiKey: KEY,
          maxAttempts: 1,
        fetchImpl: teamFetch({ name: 'ok' }),
        policy: {
          audit: () => {
            throw new Error(`sink failed for ${KEY}`);
          },
        },
      });
      const result = await gw.callTool('list_teams', {});
      expect(result.isError).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    const text = written.join('');
    expect(text).toContain('audit log write failed');
    for (const piece of pieces(KEY)) expect(text, piece).not.toContain(piece);
  });
});

describe('round 6 of the threat model', () => {
  function pieces(value: string): string[] {
    const out: string[] = [];
    for (let i = 0; i + 6 <= value.length; i += 1) out.push(value.slice(i, i + 6));
    return out;
  }

  it('refuses keys that collide with our own texts, without repeating them', () => {
    for (const apiKey of ['[nested too deep]-0123456789', 'monday-mcp-0123456789', 'MONDAY_BASE_URL-0123456789']) {
      let message = '';
      try {
        createMondayGateway({ apiKey });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, apiKey).toMatch(/key was refused/);
      for (const piece of pieces(apiKey)) expect(message, piece).not.toContain(piece);
    }
  });

  it('sends a construction error through the redactor, configuration values included', () => {
    const HOSTLIKE = 'qz7hn4vb8lw2jx6pz9';
    let message = '';
    try {
      createMondayGateway({ apiKey: HOSTLIKE, baseUrl: `https://${HOSTLIKE}.vendor.invalid/x?y=${HOSTLIKE}`, policy: {} });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toBe('');
    for (const piece of pieces(HOSTLIKE)) expect(message, piece).not.toContain(piece);
  });

  it('reduces failures without an error field, by status or in a failure context', async () => {
    const gw = createMondayGateway({
      apiKey: KEY,
      maxAttempts: 1,
      fetchImpl: teamFetch({
        failures: [{ status: 403, message: 'Vendor diagnostic' }],
        metadata: { status: 401, error: null, message: 'Vendor diagnostic' },
        errors: [{ message: 'Vendor diagnostic' }],
        rows: [{ status: 200, message: 'kept' }],
      }),
    });
    const result = await gw.callTool('list_teams', {});
    expect(result.structuredContent).toEqual({
      teams: [
        {
          failures: [{ status: 403, message: 'monday.com API request failed with HTTP 403' }],
          metadata: { status: 401, error: 'monday.com API request failed with HTTP 401' },
          errors: [{ message: 'monday.com API request failed.' }],
          rows: [{ status: 200, message: 'kept' }],
        },
      ],
    });
  });

  it('names a network error code only from the fixed list', async () => {
    const gw = createMondayGateway({
      apiKey: KEY,
      maxAttempts: 1,
      fetchImpl: async () => {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'VENDOR_DIAGNOSTIC' }) });
      },
    });
    const result = await gw.callTool('get_item', { itemId: '2001' });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).not.toContain('VENDOR_DIAGNOSTIC');
  });
});
