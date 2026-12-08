import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_KEY_HEADER, DEFAULT_API_VERSION, MondayClient } from '../src/monday/client.js';
import {
  certainlyNotMade,
  MondayGraphqlError,
  MondayHttpError,
  NotSentError,
  parseRetryAfterMs,
  redactSecrets,
  SecretRedactor,
} from '../src/errors.js';
import { USER_AGENT } from '../src/version.js';

const originalEnv = { ...process.env };

afterEach(() => {
  process.env = { ...originalEnv };
});

const BASE = 'https://api.monday.com';

type Handler = (url: string, init?: RequestInit) => Response | unknown | Promise<Response | unknown>;

function makeFetch(handler: Handler) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const result = await handler(String(input), init);
    if (result instanceof Response) {
      return result;
    }
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

function jsonResponse(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function headersOf(init?: RequestInit): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}

const noSleep = vi.fn(async (_ms: number) => undefined);

function makeClient(fetchImpl: typeof fetch, extra: Partial<ConstructorParameters<typeof MondayClient>[0]> = {}) {
  return new MondayClient({ apiKey: 'k', fetchImpl, sleep: noSleep, ...extra });
}

const ME = { data: { me: { id: '1', name: 'A', email: 'a@example.test', account: { id: '2', name: 'B', slug: 'b' } } } };

describe('MondayClient', () => {
  it('posts the fixed document to /v2 with the token, version and User-Agent, and never follows redirects', async () => {
    let seenUrl = '';
    let seenInit: RequestInit | undefined;
    const fetchImpl = makeFetch((url, init) => {
      seenUrl = url;
      seenInit = init;
      return ME;
    });

    const data = await new MondayClient({ apiKey: 'secret-key', fetchImpl }).query<{ me: { id: string } }>('me');

    expect(data.me.id).toBe('1');
    expect(seenUrl).toBe(`${BASE}/v2`);
    expect(seenInit?.method).toBe('POST');
    expect(headersOf(seenInit)[API_KEY_HEADER]).toBe('secret-key');
    expect(headersOf(seenInit)['API-Version']).toBe(DEFAULT_API_VERSION);
    expect(headersOf(seenInit)['User-Agent']).toBe(USER_AGENT);
    expect(seenInit?.redirect).toBe('manual');
    const body = JSON.parse(String(seenInit?.body)) as { query: string; variables: unknown };
    expect(body.query).toMatch(/^query Me\b/);
  });

  it('sends variables, never string-built documents', async () => {
    let seen: { query: string; variables: Record<string, unknown> } | undefined;
    const fetchImpl = makeFetch((_url, init) => {
      seen = JSON.parse(String(init?.body));
      return { data: { item: [] } };
    });
    await makeClient(fetchImpl).query('item', { ids: ['"}) { evil }'], updates: 5 });
    expect(seen?.variables).toEqual({ ids: ['"}) { evil }'], updates: 5 });
    expect(seen?.query).not.toContain('evil');
  });

  it('keeps reads and writes apart', async () => {
    const fetchImpl = makeFetch(() => ({ data: {} }));
    const client = makeClient(fetchImpl);
    await expect(client.query('createItem' as never)).rejects.toThrow();
    await expect(client.mutate('me' as never, {})).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('throws before sending anything when the token is missing', async () => {
    const fetchImpl = makeFetch(() => ME);
    delete process.env.MONDAY_API_KEY;
    const error = await new MondayClient({ fetchImpl }).query('me').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotSentError);
    expect((error as Error).message).toContain('MONDAY_API_KEY');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('uses the documented host by default and refuses other hosts unless allowed', () => {
    expect(new MondayClient({ apiKey: 'k' }).baseUrl).toBe(BASE);
    expect(() => new MondayClient({ apiKey: 'k', baseUrl: 'https://api.other.test' })).toThrow('MONDAY_ALLOW_CUSTOM_BASE_URL');
    expect(() => new MondayClient({ apiKey: 'k', baseUrl: 'https://api.other.test', allowCustomBaseUrl: true })).not.toThrow();
    expect(() => new MondayClient({ apiKey: 'k', baseUrl: 'http://api.monday.com' })).toThrow('https://');

    for (const baseUrl of ['https://user:hunter2@api.monday.com', 'https://api.monday.com?x=1', 'https://api.monday.com#frag']) {
      let message = '';
      try {
        new MondayClient({ apiKey: 'k', baseUrl });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain('credentials, a query string or a fragment');
      expect(message).not.toContain('hunter2');
    }
  });

  it('accepts only a quarterly API version', () => {
    expect(new MondayClient({ apiKey: 'k', apiVersion: '2027-01' }).apiVersion).toBe('2027-01');
    expect(() => new MondayClient({ apiKey: 'k', apiVersion: '2026-11' })).toThrow();
    expect(() => new MondayClient({ apiKey: 'k', apiVersion: '2026-04' })).toThrow();
    expect(() => new MondayClient({ apiKey: 'k', apiVersion: 'latest' })).toThrow();
    process.env.MONDAY_API_VERSION = '2027-04';
    expect(new MondayClient({ apiKey: 'k' }).apiVersion).toBe('2027-04');
  });

  it('validates numeric environment variables and options instead of producing NaN', () => {
    process.env.MONDAY_TIMEOUT_MS = '30s';
    expect(() => new MondayClient({ apiKey: 'k' })).toThrow('MONDAY_TIMEOUT_MS');
    delete process.env.MONDAY_TIMEOUT_MS;
    process.env.MONDAY_MAX_CONCURRENCY = 'many';
    expect(() => new MondayClient({ apiKey: 'k' })).toThrow('MONDAY_MAX_CONCURRENCY');
    delete process.env.MONDAY_MAX_CONCURRENCY;
    process.env.MONDAY_MAX_RESPONSE_BYTES = '10MB';
    expect(() => new MondayClient({ apiKey: 'k' })).toThrow('MONDAY_MAX_RESPONSE_BYTES');
    delete process.env.MONDAY_MAX_RESPONSE_BYTES;

    expect(() => new MondayClient({ apiKey: 'k', maxConcurrency: 0 })).toThrow('maxConcurrency');
    expect(() => new MondayClient({ apiKey: 'k', timeoutMs: 2 ** 31 })).toThrow('timeoutMs');
    expect(() => new MondayClient({ apiKey: 'k', maxAttempts: 0 })).toThrow('maxAttempts');
  });
});

describe('GraphQL errors', () => {
  it('turns an errors array on HTTP 200 into an error with codes and our own hints', async () => {
    const fetchImpl = makeFetch(() => ({
      data: null,
      errors: [
        {
          message: 'Column value is invalid: jane@example.test',
          extensions: { code: 'ColumnValueException', status_code: 200, request_id: '5c1e8f0a-2b3d-4e6f-9a7b-1c2d3e4f5a6b' },
        },
      ],
    }));
    const error = (await makeClient(fetchImpl)
      .mutate('changeValues', { itemId: '1', boardId: '2', values: '{}' })
      .catch((e: unknown) => e)) as MondayGraphqlError;
    expect(error).toBeInstanceOf(MondayGraphqlError);
    expect(error.codes).toEqual(['ColumnValueException']);
    expect(error.requestId).toBe('5c1e8f0a-2b3d-4e6f-9a7b-1c2d3e4f5a6b');
    expect(error.message).toContain('ColumnValueException');
    // The vendor's message can hold user data: never in the error.
    expect(error.message).not.toContain('jane@');
    expect(error.beforeExecution).toBe(true);
    expect(certainlyNotMade(error)).toBe(true);
  });

  it('treats errors next to data as a failure, and an internal error as maybe made', async () => {
    const fetchImpl = makeFetch(() => ({
      data: { create_item: { id: '9' } },
      errors: [{ message: 'boom', extensions: { code: 'INTERNAL_SERVER_ERROR' } }],
    }));
    const error = (await makeClient(fetchImpl)
      .mutate('createItem', { boardId: '1', name: 'x' })
      .catch((e: unknown) => e)) as MondayGraphqlError;
    expect(error).toBeInstanceOf(MondayGraphqlError);
    expect(error.beforeExecution).toBe(false);
    expect(certainlyNotMade(error)).toBe(false);
  });

  it('falls back to the older error_code field', async () => {
    const fetchImpl = makeFetch(() => ({ error_code: 'InvalidBoardIdException', errors: [{ message: 'x', error_code: 'InvalidBoardIdException' }] }));
    const error = (await makeClient(fetchImpl).query('board', { ids: ['1'] }).catch((e: unknown) => e)) as MondayGraphqlError;
    expect(error.codes).toEqual(['InvalidBoardIdException']);
  });

  it('retries a read on a rate-limit code, waiting retry_in_seconds', async () => {
    let calls = 0;
    const fetchImpl = makeFetch(() => {
      calls += 1;
      return calls === 1
        ? { errors: [{ message: 'slow down', extensions: { code: 'COMPLEXITY_BUDGET_EXHAUSTED', retry_in_seconds: 2 } }] }
        : ME;
    });
    const sleep = vi.fn(async (_ms: number) => undefined);
    await expect(makeClient(fetchImpl, { sleep }).query('me')).resolves.toEqual(ME.data);
    expect(calls).toBe(2);
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  it('never retries a mutation, even on a rate-limit code', async () => {
    const fetchImpl = makeFetch(() => ({ errors: [{ message: 'x', extensions: { code: 'RATE_LIMIT_EXCEEDED', retry_in_seconds: 1 } }] }));
    const error = await makeClient(fetchImpl)
      .mutate('createItem', { boardId: '1', name: 'x' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MondayGraphqlError);
    expect(certainlyNotMade(error)).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('HTTP errors', () => {
  it('gives the status and our own hint, never the vendor body', async () => {
    const fetchImpl = makeFetch(() => jsonResponse({ errors: [{ message: 'Not Authenticated' }] }, 401));
    const error = await makeClient(fetchImpl).query('me').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(MondayHttpError);
    expect((error as MondayHttpError).status).toBe(401);
    expect((error as Error).message).toContain('HTTP 401');
    expect((error as Error).message).not.toContain('Not Authenticated');
    expect(certainlyNotMade(error)).toBe(true);
  });

  it('never puts an error body in the error', async () => {
    const html = `<html>${'x'.repeat(5000)}</html>`;
    const fetchImpl = makeFetch(() => new Response(html, { status: 502, headers: { 'content-type': 'text/html' } }));
    const error = (await makeClient(fetchImpl, { maxAttempts: 1 })
      .query('me')
      .catch((e: unknown) => e)) as MondayHttpError;
    expect(error.message).toContain('monday.com API request failed with HTTP 502');
    expect(error.message).not.toContain('<html>');
  });

  it('redacts the configured token wherever it appears', async () => {
    const apiKey = 'live-key-0123456789abcdef'; // gitleaks:allow
    const client = new MondayClient({
      apiKey,
      fetchImpl: makeFetch(() => new Response(`proxy error: ${apiKey}`, { status: 400, headers: { 'content-type': 'text/plain' } })),
    });
    const error = await client.query('me').catch((e: unknown) => e);
    expect(JSON.stringify(error)).not.toContain(apiKey);
    expect((error as Error).message).not.toContain(apiKey);

    expect(redactSecrets('Authorization: abc123')).not.toContain('abc123');
    expect(redactSecrets('MONDAY_API_KEY=abc123')).not.toContain('abc123');
  });

  it('redacts the token header by name', () => {
    const redactor = new SecretRedactor().addHeader(API_KEY_HEADER);
    for (const text of ['Authorization: abc123', '{"authorization":"abc123"}', 'authorization=abc123']) {
      expect(redactor.redact(text), text).not.toContain('abc123');
    }
  });

  it('parses Retry-After as seconds or an HTTP date', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    expect(parseRetryAfterMs('5', now)).toBe(5000);
    expect(parseRetryAfterMs('Thu, 01 Jan 2026 00:00:10 GMT', now)).toBe(10_000);
    for (const value of ['0', 'soon', '1.5', '-1', '']) {
      expect(parseRetryAfterMs(value, now)).toBeUndefined();
    }
  });

  it('names only the system error code of a network error, never its message', async () => {
    const fetchImpl = makeFetch(() => {
      throw new TypeError('fetch failed somewhere odd', {
        cause: Object.assign(new Error('getaddrinfo ENOTFOUND api.monday.com'), { code: 'ENOTFOUND' }),
      });
    });
    const message = await makeClient(fetchImpl, { maxAttempts: 1 })
      .query('me')
      .catch((e: Error) => e.message);
    expect(message).toContain('Network error calling the monday.com API');
    expect(message).toContain('ENOTFOUND');
    expect(message).not.toMatch(/odd|getaddrinfo/);
  });

  it('caps successful response bodies', async () => {
    const big = makeFetch(() => ({ data: { me: { id: '1', name: 'x'.repeat(200) } } }));
    await expect(makeClient(big, { maxResponseBytes: 10 }).query('me')).rejects.toThrow('exceeds the 10 byte limit');
  });

  it('refuses a body that is not GraphQL JSON', async () => {
    const fetchImpl = makeFetch(() => new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } }));
    await expect(makeClient(fetchImpl).query('me')).rejects.toThrow();
  });
});

describe('redirects', () => {
  it('never follows redirects and does not quote the target', async () => {
    const fetchImpl = makeFetch(
      () => new Response(null, { status: 302, headers: { location: 'https://other.example.test/v2?t=1' } }),
    );
    const message = await makeClient(fetchImpl)
      .query('me')
      .catch((e: Error) => e.message);
    expect(message).toContain('redirect');
    expect(message).not.toContain('other.example.test');
    await expect(makeClient(fetchImpl).mutate('createItem', { boardId: '1', name: 'x' })).rejects.toThrow(/redirect/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe('retries and concurrency', () => {
  it('retries reads on 429/502/503/504 honouring Retry-After', async () => {
    const statuses = [503, 429];
    const fetchImpl = makeFetch(() => {
      const status = statuses.shift();
      if (status === 429) {
        return jsonResponse({}, 429, { 'retry-after': '2' });
      }
      if (status) {
        return jsonResponse({}, status);
      }
      return ME;
    });
    const sleep = vi.fn(async (_ms: number) => undefined);
    await expect(makeClient(fetchImpl, { sleep, retryBaseDelayMs: 10 }).query('me')).resolves.toEqual(ME.data);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls[1]).toEqual([2000]);
  });

  it('retries reads on transient network errors only', async () => {
    let calls = 0;
    const fetchImpl = makeFetch(() => {
      calls += 1;
      if (calls === 1) {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
      }
      return ME;
    });
    await expect(makeClient(fetchImpl).query('me')).resolves.toEqual(ME.data);
    expect(calls).toBe(2);
  });

  it('never retries a mutation', async () => {
    const fetchImpl = makeFetch(() => jsonResponse({}, 503));
    await expect(makeClient(fetchImpl).mutate('createItem', { boardId: '1', name: 'x' })).rejects.toBeInstanceOf(MondayHttpError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const failing = makeFetch(() => {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) });
    });
    const error = await makeClient(failing)
      .mutate('createItem', { boardId: '1', name: 'x' })
      .catch((e: unknown) => e);
    expect((error as Error).message).toContain('Network error');
    // A reset may come after monday.com made the item: not "certainly not made".
    expect(certainlyNotMade(error)).toBe(false);
    expect(failing).toHaveBeenCalledTimes(1);
  });

  it('limits concurrent requests per client', async () => {
    let inFlight = 0;
    let peak = 0;
    const fetchImpl = makeFetch(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise(resolve => setTimeout(resolve, 5));
      inFlight -= 1;
      return ME;
    });
    const client = makeClient(fetchImpl, { maxConcurrency: 2 });
    await Promise.all(Array.from({ length: 8 }, () => client.query('me')));
    expect(fetchImpl).toHaveBeenCalledTimes(8);
    expect(peak).toBe(2);
  });
});

describe('against a local upstream (real sockets)', () => {
  let upstream: Server | undefined;

  afterEach(async () => {
    await new Promise<void>(resolve => (upstream ? upstream.close(() => resolve()) : resolve()));
    upstream = undefined;
  });

  async function startUpstream(handler: Parameters<typeof createHttpServer>[1]): Promise<string> {
    upstream = createHttpServer(handler);
    await new Promise<void>(resolve => upstream?.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  }

  it('sends the token to /v2 and refuses a redirect', async () => {
    const seen: Array<{ url?: string; key?: string }> = [];
    let redirect = false;
    const base = await startUpstream((req, res) => {
      seen.push({ url: req.url, key: req.headers.authorization });
      if (!redirect) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(ME));
        return;
      }
      res.writeHead(302, { location: `${base}/elsewhere` }).end();
    });
    const client = new MondayClient({ apiKey: 'local-key-123456', baseUrl: base, allowCustomBaseUrl: true });

    await expect(client.query('me')).resolves.toEqual(ME.data);
    redirect = true;
    await expect(client.query('me')).rejects.toThrow(/redirect/);
    expect(seen).toEqual([
      { url: '/v2', key: 'local-key-123456' },
      { url: '/v2', key: 'local-key-123456' },
    ]);
  });

  it('times out a stalled upstream', async () => {
    const base = await startUpstream(() => {
      // never answers
    });
    const client = new MondayClient({ apiKey: 'k', baseUrl: base, allowCustomBaseUrl: true, timeoutMs: 100, maxAttempts: 1 });
    await expect(client.query('me')).rejects.toThrow(/timed out after 100 ms/);
    upstream?.closeAllConnections();
  });
});
