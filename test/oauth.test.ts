// A person's own access (src/monday/oauth.ts): the address to send the person to, the code exchange, renewal with the
// refresh token handed to the host first, and a gateway whose calls run as the person (Bearer token, "me" is the
// token's user, a host's actAs is checked and not used). Tokens are invented.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createMondayGateway,
  exchangeMondayCode,
  forgetSharedMondayTokenSources,
  MONDAY_OAUTH_SCOPES,
  MONDAY_TOKEN_URL,
  mondayAuthorizeUrl,
} from '../src/gateway.js';
import { MondayTokenSource } from '../src/monday/oauth.js';
import { columnsData, itemData, opName, texts } from './helpers.js';

const originalEnv = { ...process.env };
beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('MONDAY_')) delete process.env[name];
  forgetSharedMondayTokenSources();
});
afterEach(() => {
  process.env = { ...originalEnv };
});

const APP = { clientId: 'Qm9xC1ientIdent', clientSecret: 'Wv3Lq8Zr2Tn6Yb1Hk5Jd9Fs4' }; // gitleaks:allow
const REFRESH_1 = 'Rf1aQ7wE3rT9yU2iO6pA4sD8'; // gitleaks:allow
const REFRESH_2 = 'Rf2zX5cV1bN7mL3kJ9hG4fD6'; // gitleaks:allow
const ACCESS_1 = 'Ac1pO9iU8yT7rE6wQ5aS4dF3'; // gitleaks:allow
const ACCESS_2 = 'Ac2lK8jH7gF6dS5aQ4wE3rT2'; // gitleaks:allow
const VERIFIER = 'v'.repeat(43);
const CHALLENGE = 'c'.repeat(43);
const STATE = 'St4te-0f-th1s-s1gn-in';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('the address to send the person to', () => {
  it('asks for the fixed scopes with PKCE S256, and refuses a redirect that is not https', () => {
    const url = new URL(mondayAuthorizeUrl({ ...APP, redirectUri: 'https://app.example.test/monday/return', state: STATE, codeChallenge: CHALLENGE }));
    expect(url.origin + url.pathname).toBe('https://auth.monday.com/oauth2/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      client_id: APP.clientId,
      redirect_uri: 'https://app.example.test/monday/return',
      scope: MONDAY_OAUTH_SCOPES.join(' '),
      state: STATE,
      code_challenge: CHALLENGE,
      code_challenge_method: 'S256',
    });
    expect(MONDAY_OAUTH_SCOPES).not.toContain('webhooks:write');
    expect(() => mondayAuthorizeUrl({ ...APP, redirectUri: 'http://app.example.test/r', state: STATE, codeChallenge: CHALLENGE })).toThrow('https');
  });

  it('refuses an empty, short or missing state', () => {
    for (const state of ['', 's1', ' '.repeat(20), 'a b c d e f g h i j', undefined, 7]) {
      expect(
        () => mondayAuthorizeUrl({ ...APP, redirectUri: 'https://app.example.test/r', state: state as string, codeChallenge: CHALLENGE }),
        JSON.stringify(state),
      ).toThrow('state');
    }
  });
});

describe('the code exchange and renewal', () => {
  it('exchanges the code at the token address, without following redirects', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      json({ access_token: ACCESS_1, refresh_token: REFRESH_1, token_type: 'Bearer', expires_in: 86400, scope: 'boards:read' }),
    );
    const tokens = await exchangeMondayCode(
      { ...APP, code: 'code-1', redirectUri: 'https://app.example.test/r', codeVerifier: VERIFIER },
      { fetchImpl, now: () => 1000 },
    );
    expect(tokens).toEqual({ accessToken: ACCESS_1, refreshToken: REFRESH_1, expiresAt: 1000 + 86_400_000, scope: 'boards:read' });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(MONDAY_TOKEN_URL);
    expect(init?.redirect).toBe('manual');
    expect(JSON.parse(String(init?.body))).toEqual({
      grant_type: 'authorization_code',
      client_id: APP.clientId,
      client_secret: APP.clientSecret,
      code: 'code-1',
      redirect_uri: 'https://app.example.test/r',
      code_verifier: VERIFIER,
    });
  });

  it('hands the renewed refresh token to the host before the access is used, and stops when the host cannot keep it', async () => {
    const order: string[] = [];
    const fetchImpl = vi.fn(async () => {
      order.push('renew');
      return json({ access_token: ACCESS_1, refresh_token: REFRESH_2, expires_in: 86400 });
    });
    const source = new MondayTokenSource({ ...APP, refreshToken: REFRESH_1, fetchImpl, onRefreshToken: token => void order.push(`keep ${token}`) });
    expect(await source.accessToken()).toBe(ACCESS_1);
    expect(await source.accessToken()).toBe(ACCESS_1);
    expect(order).toEqual(['renew', `keep ${REFRESH_2}`]);
    expect(JSON.parse(String((fetchImpl.mock.calls[0] as unknown[] | undefined)?.[1] && (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toMatchObject({
      grant_type: 'refresh_token',
      refresh_token: REFRESH_1,
    });

    const failing = new MondayTokenSource({ ...APP, refreshToken: REFRESH_1, fetchImpl, onRefreshToken: () => Promise.reject(new Error('db down')) });
    await expect(failing.accessToken()).rejects.toThrow('could not be kept');
    await expect(failing.accessToken()).rejects.toThrow('could not be kept');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('renews again when less than five minutes are left', async () => {
    let now = 0;
    let n = 0;
    const fetchImpl = vi.fn(async () => {
      n += 1;
      return json({ access_token: n === 1 ? ACCESS_1 : ACCESS_2, refresh_token: n === 1 ? REFRESH_1 : REFRESH_2, expires_in: 600 });
    });
    const source = new MondayTokenSource({ ...APP, refreshToken: REFRESH_1, fetchImpl, now: () => now, onRefreshToken: () => undefined });
    expect(await source.accessToken()).toBe(ACCESS_1);
    now = 4 * 60 * 1000;
    expect(await source.accessToken()).toBe(ACCESS_1);
    now = 6 * 60 * 1000;
    expect(await source.accessToken()).toBe(ACCESS_2);
  });
});

describe('a gateway with the person\'s own access', () => {
  function personGateway(answers: Record<string, unknown>, token: () => Response = () => json({ access_token: ACCESS_1, refresh_token: REFRESH_2, expires_in: 86400 })) {
    const kept: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === MONDAY_TOKEN_URL) return token();
      const op = opName(init) ?? '';
      return op in answers ? json({ data: answers[op] }) : json({ errors: [{ message: 'no stub' }] }, 404);
    });
    const gw = createMondayGateway({
      oauth: { ...APP, refreshToken: REFRESH_1, onRefreshToken: value => void kept.push(value) },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      policy: { enableWrites: true },
    });
    return { gw, fetchImpl, kept };
  }

  it('calls as the person with a Bearer token, takes "me" as the token\'s user, and does not look up a host\'s actAs', async () => {
    const { gw, fetchImpl, kept } = personGateway({
      Me: { me: { id: '41', name: 'Mette', email: 'mette@example-co.test', account: { id: '1', name: 'x', slug: 'x' } } },
      BoardColumns: columnsData(),
      CreateItem: { create_item: itemData('2002', 'n') },
    });
    const result = await gw.callTool(
      'create_item',
      { boardId: '1001', name: 'n', values: { person: ['me'] } },
      { actAs: { email: 'mette@example-co.test' } },
    );
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(kept).toEqual([REFRESH_2]);
    const apiCalls = fetchImpl.mock.calls.filter(([url]) => String(url) !== MONDAY_TOKEN_URL);
    expect(apiCalls.map(([, init]) => opName(init))).toEqual(['BoardColumns', 'Me', 'CreateItem']);
    for (const [, init] of apiCalls) expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${ACCESS_1}`);
    // One renewal for the instance.
    expect(fetchImpl.mock.calls.filter(([url]) => String(url) === MONDAY_TOKEN_URL)).toHaveLength(1);
  });

  it('still refuses a malformed actAs, and says the person must connect again when monday.com refuses the access', async () => {
    const { gw } = personGateway({});
    expect(await gw.callTool('check_connection', {}, { actAs: { email: 'not an email' } })).toMatchObject({ isError: true, actAsRefused: 'invalid' });
    // A fresh process: the source above is shared by app and refresh token (sharedMondayTokenSource).
    forgetSharedMondayTokenSources();
    const refused = personGateway({}, () => json({ error: 'invalid_grant' }, 400));
    const result = await refused.gw.callTool('check_connection', {});
    expect(result).toMatchObject({ isError: true, failure: { httpStatus: 400 } });
    expect(texts(result)[0]).toContain('connect monday.com again');
    expect(texts(result).join(' ')).not.toContain('invalid_grant');
  });

  it('never shows the tokens, and refuses apiKey and oauth together or an oauth without onRefreshToken', async () => {
    const { gw } = personGateway({ Me: { me: { id: '41', name: ACCESS_1, email: REFRESH_2, account: { id: '1', name: 'x', slug: 'x' } } } });
    const result = await gw.callTool('check_connection', {});
    const all = JSON.stringify(result);
    expect(all).not.toContain(ACCESS_1);
    expect(all).not.toContain(REFRESH_2);
    expect(() => createMondayGateway({ apiKey: 'Zq7pX2vK9mWb4TnR8yLc3HdJ6fGs1QeU', oauth: { ...APP, refreshToken: REFRESH_1, onRefreshToken: () => undefined } })).toThrow('not both'); // gitleaks:allow
    expect(() =>
      createMondayGateway({ oauth: { ...APP, refreshToken: REFRESH_1 } as unknown as Parameters<typeof createMondayGateway>[0]['oauth'] }),
    ).toThrow('onRefreshToken');
  });

  it('renews once for gateways made at the same time, and a gateway with the new refresh token uses the same access', async () => {
    let renewals = 0;
    const kept: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === MONDAY_TOKEN_URL) {
        renewals += 1;
        await new Promise(resolve => setTimeout(resolve, 5));
        return json({ access_token: ACCESS_1, refresh_token: REFRESH_2, expires_in: 86400 });
      }
      return opName(init) === 'Me'
        ? json({ data: { me: { id: '41', name: 'M', email: 'm@example-co.test', account: { id: '1', name: 'x', slug: 'x' } } } })
        : json({ errors: [{ message: 'no stub' }] }, 404);
    });
    const make = (refreshToken: string) =>
      createMondayGateway({
        oauth: { ...APP, refreshToken, onRefreshToken: value => void kept.push(value) },
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
    const results = await Promise.all([make(REFRESH_1).callTool('check_connection', {}), make(REFRESH_1).callTool('check_connection', {})]);
    for (const result of results) expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(renewals).toBe(1);
    expect(kept).toEqual([REFRESH_2]);
    // The host kept the new refresh token, or not yet: either way the access is used again without a renewal.
    expect((await make(REFRESH_2).callTool('check_connection', {})).isError).toBeUndefined();
    expect((await make(REFRESH_1).callTool('check_connection', {})).isError).toBeUndefined();
    expect(renewals).toBe(1);
  });

  it("uses an access token the host kept, and gives the host each renewed one", async () => {
    const shared: Array<[string, number]> = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === MONDAY_TOKEN_URL) return json({ access_token: ACCESS_2, refresh_token: REFRESH_2, expires_in: 86400 });
      expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${ACCESS_1}`);
      return json({ data: { me: { id: '41', name: 'M', email: 'm@example-co.test', account: { id: '1', name: 'x', slug: 'x' } } } });
    });
    const gw = createMondayGateway({
      oauth: {
        ...APP,
        refreshToken: REFRESH_1,
        onRefreshToken: () => undefined,
        accessToken: { token: ACCESS_1, expiresAt: Date.now() + 3_600_000 },
        onAccessToken: (token, expiresAt) => void shared.push([token, expiresAt]),
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect((await gw.callTool('check_connection', {})).isError).toBeUndefined();
    expect(fetchImpl.mock.calls.some(([url]) => String(url) === MONDAY_TOKEN_URL)).toBe(false);
    expect(shared).toEqual([]);

    forgetSharedMondayTokenSources();
    const expired = createMondayGateway({
      oauth: {
        ...APP,
        refreshToken: REFRESH_1,
        onRefreshToken: () => undefined,
        accessToken: { token: ACCESS_1, expiresAt: Date.now() + 60_000 },
        onAccessToken: (token, expiresAt) => void shared.push([token, expiresAt]),
      },
      fetchImpl: vi.fn(async (url: string | URL | Request) =>
        String(url) === MONDAY_TOKEN_URL
          ? json({ access_token: ACCESS_2, refresh_token: REFRESH_2, expires_in: 86400 })
          : json({ data: { me: { id: '41', name: 'M', email: 'm@example-co.test', account: { id: '1', name: 'x', slug: 'x' } } } }),
      ) as unknown as typeof fetch,
    });
    expect((await expired.callTool('check_connection', {})).isError).toBeUndefined();
    expect(shared.map(([token]) => token)).toEqual([ACCESS_2]);
  });
});
