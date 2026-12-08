import { ConfigError } from '../config-env.js';
import { NotSentError, requestIdFrom, vendorRequestId } from '../errors.js';
import { USER_AGENT } from '../version.js';

/**
 * A person's own access through an app registered at monday.com (OAuth 2.1 with PKCE), for an embedding host that lets
 * each person connect their own monday.com user. Calls are then made as the person: monday.com shows the person as the
 * author of every change, and the person sees only their own boards.
 *
 * The host sends the person to mondayAuthorizeUrl, takes the code back on its redirect address and gives it to
 * exchangeMondayCode, and keeps the refresh token it gets. A gateway made with `oauth` (src/gateway.ts) renews the
 * access token with MondayTokenSource. monday.com renews the refresh token on every renewal (the old one stops working),
 * so the new one is handed to the host's `onRefreshToken` before anything else is sent; when the host cannot take it,
 * nothing is sent. Addresses are fixed: https://auth.monday.com, documented at
 * https://developer.monday.com/apps/docs/oauth-2-1 and in its authorization server metadata.
 */

export const MONDAY_AUTHORIZE_URL = 'https://auth.monday.com/oauth2/authorize';
export const MONDAY_TOKEN_URL = 'https://auth.monday.com/oauth_ms/oauth/token';

/**
 * The scopes the tools need, and no more: read and change boards and their items, read and write updates, read users,
 * teams, workspaces and the person's own user, and send notifications. Nothing that changes users, teams, workspaces,
 * automations, webhooks or account settings.
 */
export const MONDAY_OAUTH_SCOPES: readonly string[] = Object.freeze([
  'me:read',
  'users:read',
  'teams:read',
  'workspaces:read',
  'boards:read',
  'boards:write',
  'updates:read',
  'updates:write',
  'notifications:write',
]);

/** A token answer is read up to this many bytes. */
const MAX_TOKEN_BYTES = 64 * 1024;
/** An access token is renewed when less than this is left of it. */
const RENEW_BEFORE_MS = 5 * 60 * 1000;

/**
 * Why monday.com would not give an access: its answer's HTTP status, and our own text. A 400 or 401 from the token
 * address means the person's access is gone (removed in monday.com, or run out): the person must connect again.
 */
export class MondayAccessError extends Error {
  readonly status: number;
  readonly requestId?: string;
  /** True when the person must connect again (monday.com refused the refresh token or the code). */
  readonly reconnect: boolean;
  constructor(status: number, requestId?: string) {
    const reconnect = status === 400 || status === 401;
    super(
      reconnect
        ? `monday.com refused the person's access (HTTP ${status}): it may have been removed in monday.com or have run out. The person must connect monday.com again.`
        : `monday.com could not renew the person's access (HTTP ${status}). Try again later.`,
    );
    this.name = 'MondayAccessError';
    this.status = status;
    this.requestId = vendorRequestId(requestId);
    this.reconnect = reconnect;
  }
}

/** The app's values at monday.com, checked: printable, no spaces. */
function appValue(name: string, value: unknown, min: number): string {
  if (typeof value !== 'string' || !new RegExp(`^[\\x21-\\x7e]{${min},4096}$`).test(value.trim())) {
    throw new ConfigError(`monday.com OAuth: ${name} is missing or not in a usable form.`);
  }
  return value.trim();
}

/** The address to send the person to, to let the app act for them (PKCE with S256; the host keeps the verifier). */
export function mondayAuthorizeUrl(input: { clientId: string; redirectUri: string; state: string; codeChallenge: string }): string {
  const redirect = new URL(input.redirectUri);
  if (redirect.protocol !== 'https:' && redirect.hostname !== 'localhost') {
    throw new ConfigError('monday.com OAuth: the redirect address must use https.');
  }
  // The state ties the return to the person who started it: an empty or guessable one is refused.
  if (typeof input.state !== 'string' || !/^[\x21-\x7e]{16,512}$/.test(input.state)) {
    throw new ConfigError('monday.com OAuth: state must be an unguessable value of 16 to 512 printable characters, new for each sign-in.');
  }
  if (!/^[A-Za-z0-9_-]{43}$/.test(input.codeChallenge)) {
    throw new ConfigError('monday.com OAuth: codeChallenge must be the S256 challenge of the verifier (43 characters, base64url).');
  }
  const url = new URL(MONDAY_AUTHORIZE_URL);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', appValue('clientId', input.clientId, 1));
  url.searchParams.set('redirect_uri', redirect.toString());
  url.searchParams.set('scope', MONDAY_OAUTH_SCOPES.join(' '));
  url.searchParams.set('state', input.state);
  url.searchParams.set('code_challenge', input.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

export interface MondayTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  /** When the access token runs out (ms since 1970). */
  readonly expiresAt: number;
  /** The scopes monday.com granted, as it gave them. */
  readonly scope: string | null;
}

interface TokenRequestOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
}

/** One request to the token address: fixed address, no redirects, our own errors only; the answer's text is never quoted. */
async function tokenRequest(body: Record<string, string>, options: TokenRequestOptions): Promise<MondayTokens> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  let response: Response;
  try {
    response = await fetchImpl(MONDAY_TOKEN_URL, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
    });
  } catch {
    throw new Error("Network error renewing the person's access at monday.com.");
  }
  const requestId = requestIdFrom(response.headers);
  if (!response.ok) {
    // Not awaited: the body is not needed, and a cancel can wait on a reader that never comes.
    void response.body?.cancel().catch(() => undefined);
    throw new MondayAccessError(response.status, requestId);
  }
  const text = await readBounded(response);
  let answer: Record<string, unknown>;
  try {
    answer = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error('monday.com answered the access renewal in a form that could not be read.');
  }
  const accessToken = typeof answer.access_token === 'string' ? answer.access_token.trim() : '';
  const refreshToken = typeof answer.refresh_token === 'string' ? answer.refresh_token.trim() : '';
  const expiresIn = typeof answer.expires_in === 'number' && Number.isFinite(answer.expires_in) ? answer.expires_in : NaN;
  if (!/^[\x21-\x7e]{16,8192}$/.test(accessToken) || !/^[\x21-\x7e]{16,8192}$/.test(refreshToken) || !(expiresIn > 0)) {
    throw new Error('monday.com answered the access renewal without a usable access and refresh token.');
  }
  return {
    accessToken,
    refreshToken,
    expiresAt: now() + expiresIn * 1000,
    scope: typeof answer.scope === 'string' ? answer.scope : null,
  };
}

async function readBounded(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_TOKEN_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error('monday.com answered the access renewal with more than an access token.');
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** The code from the redirect, for the person's first access and refresh token (with the verifier the host kept). */
export async function exchangeMondayCode(
  input: { clientId: string; clientSecret: string; code: string; redirectUri: string; codeVerifier: string },
  options: TokenRequestOptions = {},
): Promise<MondayTokens> {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(input.codeVerifier)) {
    throw new NotSentError('Refused: the PKCE verifier must be 43 to 128 characters; nothing was sent.');
  }
  return tokenRequest(
    {
      grant_type: 'authorization_code',
      client_id: appValue('clientId', input.clientId, 1),
      client_secret: appValue('clientSecret', input.clientSecret, 16),
      code: appValue('code', input.code, 1),
      redirect_uri: input.redirectUri,
      code_verifier: input.codeVerifier,
    },
    options,
  );
}

export interface MondayTokenSourceOptions extends TokenRequestOptions {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /** Takes the renewed refresh token; must keep it before it returns. Without it, or when it fails, nothing is sent. */
  onRefreshToken?: (refreshToken: string) => void | Promise<void>;
  /** An access token the host kept from an earlier renewal, used while it has more than five minutes left. */
  accessToken?: { token: string; expiresAt: number };
  /** Takes each renewed access token and when it runs out, so a host with more than one process can share it. */
  onAccessToken?: (accessToken: string, expiresAt: number) => void | Promise<void>;
  /** Called with each new access and refresh token, before either is used, so the instance can redact them. */
  onTokens?: (accessToken: string, refreshToken: string) => void;
}

/**
 * The person's access token, renewed with the refresh token when there is none yet or it has less than five minutes
 * left. One renewal at a time: calls that need the token while it is being renewed wait for that renewal. The renewed
 * refresh token goes to `onRefreshToken` before the access token is used; when that fails the source stops for good,
 * since a refresh token the host has not kept would be lost.
 */
export class MondayTokenSource {
  private refreshToken: string;
  private access: { token: string; expiresAt: number } | undefined;
  private pending: Promise<string> | undefined;
  private stopped = false;
  private options: MondayTokenSourceOptions;

  constructor(options: MondayTokenSourceOptions) {
    this.options = options;
    this.refreshToken = options.refreshToken;
    const kept = options.accessToken;
    if (kept && typeof kept.token === 'string' && /^[\x21-\x7e]{16,8192}$/.test(kept.token) && Number.isFinite(kept.expiresAt)) {
      this.access = { token: kept.token, expiresAt: kept.expiresAt };
    }
  }

  /** Whether the source has stopped (the host could not keep a renewed refresh token). */
  get isStopped(): boolean {
    return this.stopped;
  }

  /** The refresh token the source renews with now, and the access token it holds, for an instance's redactor. */
  secrets(): string[] {
    return this.access ? [this.refreshToken, this.access.token] : [this.refreshToken];
  }

  /** The newest host's callbacks: each new gateway for the same person brings its own. */
  useCallbacks(callbacks: Pick<MondayTokenSourceOptions, 'onRefreshToken' | 'onAccessToken'>): void {
    this.options = { ...this.options, ...callbacks };
  }

  async accessToken(): Promise<string> {
    if (this.stopped) throw new NotSentError("Refused: the person's renewed access could not be kept by the host; nothing was sent.");
    const now = (this.options.now ?? Date.now)();
    if (this.access && this.access.expiresAt - now > RENEW_BEFORE_MS) return this.access.token;
    this.pending ??= this.renew().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async renew(): Promise<string> {
    const keep = this.options.onRefreshToken;
    if (!keep) {
      this.stopped = true;
      throw new NotSentError('Refused: no onRefreshToken was given to keep the renewed refresh token; nothing was sent.');
    }
    const used = this.refreshToken;
    const tokens = await tokenRequest(
      {
        grant_type: 'refresh_token',
        client_id: this.options.clientId,
        client_secret: this.options.clientSecret,
        refresh_token: used,
      },
      this.options,
    );
    this.options.onTokens?.(tokens.accessToken, tokens.refreshToken);
    try {
      await keep(tokens.refreshToken);
    } catch {
      this.stopped = true;
      throw new NotSentError("Refused: the person's renewed access could not be kept by the host; nothing was sent.");
    }
    this.refreshToken = tokens.refreshToken;
    this.access = { token: tokens.accessToken, expiresAt: tokens.expiresAt };
    renewed(this, used, tokens.refreshToken);
    // Sharing the access token is a help, not a condition: a failure here does not stop the call.
    try {
      await this.options.onAccessToken?.(tokens.accessToken, tokens.expiresAt);
    } catch {
      // ignored
    }
    return tokens.accessToken;
  }
}

// ---------------------------------------------------------------------------
// One source per person in the process

/**
 * A host makes a new gateway for each call, and monday.com issues a new refresh token on every renewal and stops the
 * old one. Two gateways that each renewed would leave one of them with a refresh token that no longer works. So the
 * sources are shared in the process: by the app and the refresh token, also the one the source renewed from, so a
 * gateway made with the old or the new refresh token gets the same source, its access token and its one renewal.
 */
const SHARED = new Map<string, MondayTokenSource>();
const SHARED_MAX = 1000;

function sharedKey(clientId: string, refreshToken: string): string {
  // The refresh token itself: the source holds it in memory anyway, and the map never leaves the process.
  return `${clientId}\0${refreshToken}`;
}

function remember(key: string, source: MondayTokenSource): void {
  SHARED.delete(key);
  SHARED.set(key, source);
  while (SHARED.size > SHARED_MAX) {
    const oldest = SHARED.keys().next().value;
    if (oldest === undefined) break;
    SHARED.delete(oldest);
  }
}

const clientIdOf = new WeakMap<MondayTokenSource, string>();

function renewed(source: MondayTokenSource, _from: string, to: string): void {
  const clientId = clientIdOf.get(source);
  if (clientId !== undefined) remember(sharedKey(clientId, to), source);
}

/** The person's source in this process: the one already there for the app and refresh token, or a new one. */
export function sharedMondayTokenSource(options: MondayTokenSourceOptions): MondayTokenSource {
  const key = sharedKey(options.clientId, options.refreshToken);
  const found = SHARED.get(key);
  if (found && !found.isStopped) {
    found.useCallbacks({
      ...(options.onRefreshToken ? { onRefreshToken: options.onRefreshToken } : {}),
      ...(options.onAccessToken ? { onAccessToken: options.onAccessToken } : {}),
    });
    remember(key, found);
    return found;
  }
  const source = new MondayTokenSource(options);
  clientIdOf.set(source, options.clientId);
  remember(key, source);
  return source;
}

/** For tests: forget every shared source. */
export function forgetSharedMondayTokenSources(): void {
  SHARED.clear();
}
