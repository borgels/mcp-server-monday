import { ConfigError, readEnvBoolean, readEnvInteger, readEnvString, type Env } from '../config-env.js';
import {
  MondayGraphqlError,
  MondayHttpError,
  NotSentError,
  RETRYABLE_GRAPHQL_CODES,
  describeUrl,
  graphqlErrorCode,
  nestedFailuresAsStatus,
  parseRetryAfterMs,
  requestIdFrom,
  SecretRedactor,
  UpstreamRedirectError,
} from '../errors.js';
import { MUTATIONS, READ_QUERIES, type MutationName, type ReadQueryName } from './documents.js';
import { USER_AGENT } from '../version.js';

export interface MondayClientOptions {
  /** Personal API token (or OAuth access token). When omitted, read from MONDAY_API_KEY in `credentialEnv`. */
  apiKey?: string;
  /**
   * API address. Default https://api.monday.com (the GraphQL endpoint is /v2 on it). When omitted, read from
   * MONDAY_BASE_URL in `credentialEnv`, else the default. Only api.monday.com is accepted unless
   * allowCustomBaseUrl is set (loopback http is always allowed for local mocks).
   */
  baseUrl?: string;
  /** API version sent as the API-Version header (YYYY-MM). Default DEFAULT_API_VERSION, env MONDAY_API_VERSION. */
  apiVersion?: string;
  /**
   * Where omitted credentials (apiKey, baseUrl) are read from. Defaults to
   * process.env for the standalone server. The gateway passes `{}`, so an
   * embedded instance only ever uses the credentials it was given.
   */
  credentialEnv?: Env;
  fetchImpl?: typeof fetch;
  /** Per-attempt timeout covering headers and body (default 30 s, env MONDAY_TIMEOUT_MS). */
  timeoutMs?: number;
  /** Maximum number of concurrent upstream requests from this client (default 4, env MONDAY_MAX_CONCURRENCY). */
  maxConcurrency?: number;
  /** Largest successful response body read, in bytes (default 10 MB, env MONDAY_MAX_RESPONSE_BYTES). */
  maxResponseBytes?: number;
  /** Total attempts for reads on 429/502/503/504, monday.com's rate-limit codes and transient network errors (default 3). */
  maxAttempts?: number;
  /** Base delay of the exponential backoff between retries (default 500 ms). */
  retryBaseDelayMs?: number;
  /**
   * Total time one call may spend waiting between retries (default 10 s). A
   * Retry-After that does not fit in the remaining budget is not waited for;
   * the response is returned to the caller instead.
   */
  retryBudgetMs?: number;
  /** Allow a base URL outside UPSTREAM_HOST_SUFFIXES (env MONDAY_ALLOW_CUSTOM_BASE_URL=true). */
  allowCustomBaseUrl?: boolean;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * A person's own access instead of apiKey (src/monday/oauth.ts): the token is asked for before each request and sent
   * as `Authorization: Bearer <token>`. Only the gateway sets it.
   */
  tokenSource?: { accessToken(): Promise<string> };
  /** The clock, for the daily limit (ms since 1970). Injectable for tests. */
  now?: () => number;
}

/** Our text for a request not sent because the account's daily limit at monday.com is used up. */
export const DAILY_LIMIT_REFUSED =
  "Refused: the account's daily limit of API requests at monday.com is used up; it resets at midnight UTC. Nothing was sent.";

/** The next midnight UTC after a moment (ms since 1970). */
export function nextMidnightUtc(at: number): number {
  const day = new Date(at);
  return Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1);
}

/** Header that carries the token: monday.com takes the bare token in Authorization. */
export const API_KEY_HEADER = 'Authorization';

/** Hosts the token may be sent to (exact host or any subdomain). Loopback http is always allowed for local mocks. */
export const UPSTREAM_HOST_SUFFIXES: readonly string[] = ['api.monday.com'];

/** The documented API address. */
export const DEFAULT_BASE_URL = 'https://api.monday.com';

/** The API version this server is written against (monday.com versions are YYYY-MM, four a year). */
export const DEFAULT_API_VERSION = '2026-10';
const API_VERSION_PATTERN = /^20\d\d-(01|04|07|10)$/;
/** The oldest API version the documents work with. */
const MIN_API_VERSION = '2026-07';

export const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_RESPONSE_BYTES_LIMIT = 100 * 1024 * 1024;

const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
/** Largest delay accepted by Node timers. */
const MAX_TIMER_MS = 2_147_483_647;
/** System error codes a network error may name: a fixed list, so no other text from a cause is ever shown. */
const SHOWN_NETWORK_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/** Error codes (on `error.cause`) of connection-level failures worth retrying. */
const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

/**
 * The client as handed to tool handlers. Read-only tools get a view without
 * a working `mutate` (see readOnlyClient), so the write gate does not depend
 * on tool annotations alone.
 */
export interface UpstreamClient {
  /** Run one of the fixed read documents (READ_QUERIES) and give its data. */
  query<T>(name: ReadQueryName, variables?: Record<string, unknown>): Promise<T>;
  /** Run one of the fixed writes (MUTATIONS) and give its data. */
  mutate<T>(name: MutationName, variables: Record<string, unknown>): Promise<T>;
}

/** A view of the client that can only read. */
export function readOnlyClient(client: UpstreamClient, toolName: string): UpstreamClient {
  return {
    query: (name, variables) => client.query(name, variables),
    mutate: async () => {
      throw new Error(`Read-only tool ${toolName} attempted an upstream write; refused.`);
    },
  };
}

/** The status and request id of the answer a GraphQL error came in. */
interface Answered {
  status: number;
  requestId?: string;
}

/**
 * Client for the monday.com platform API (GraphQL, POST /v2). Authenticates
 * with the token in the Authorization header and sends the API-Version
 * header.
 *
 * Only the fixed documents in documents.ts are ever sent. Redirects are
 * never followed, so the token cannot be forwarded to another origin. Reads
 * are retried with backoff on throttling (HTTP 429, or monday.com's
 * rate-limit codes in a 200 answer), gateway errors and transient network
 * failures; writes are never retried. A missing token only fails when a
 * request is made, so the tool list can be read without credentials.
 *
 * monday.com limits the requests an account may make per day; once it answers
 * that the limit is used up, the client sends nothing more until midnight UTC
 * and refuses with its own text instead (DAILY_LIMIT_REFUSED).
 *
 * Each client owns a SecretRedactor holding its own token and header;
 * errors raised by the client, and the audit and tool results of calls made
 * through it, are redacted with it.
 */
export class MondayClient implements UpstreamClient {
  readonly redactor: SecretRedactor;
  private readonly apiKey?: string;
  private readonly tokenSource?: { accessToken(): Promise<string> };
  readonly baseUrl: string;
  readonly apiVersion: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxAttempts: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryBudgetMs: number;
  private readonly semaphore: Semaphore;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  /**
   * Until when (ms since 1970) the account's daily limit of requests is used up: set when monday.com answers
   * DAILY_LIMIT_EXCEEDED, to the next midnight UTC, when monday.com resets it. Until then nothing more is sent.
   */
  private dailyLimitUntil = 0;

  constructor(options: MondayClientOptions = {}) {
    const credentialEnv = options.credentialEnv ?? process.env;
    this.tokenSource = options.tokenSource;
    this.apiKey = options.tokenSource ? undefined : (options.apiKey ?? readEnvString('MONDAY_API_KEY', credentialEnv));
    this.redactor = new SecretRedactor().addHeader(API_KEY_HEADER).addSecret(this.apiKey);
    const baseUrl = options.baseUrl ?? readEnvString('MONDAY_BASE_URL', credentialEnv);
    this.baseUrl = trimTrailingSlash(baseUrl ?? DEFAULT_BASE_URL);
    if (baseUrl !== undefined) {
      assertSafeBaseUrl(
        this.baseUrl,
        options.allowCustomBaseUrl ?? readEnvBoolean('MONDAY_ALLOW_CUSTOM_BASE_URL', false),
      );
    }
    const apiVersion = options.apiVersion ?? readEnvString('MONDAY_API_VERSION', credentialEnv) ?? DEFAULT_API_VERSION;
    // The documents use fields from 2026-07 (a user's status), so an older version is refused.
    if (!API_VERSION_PATTERN.test(apiVersion) || apiVersion < MIN_API_VERSION) {
      throw new ConfigError('MONDAY_API_VERSION must be a monday.com API version written YYYY-MM (01, 04, 07 or 10), 2026-07 or later.');
    }
    this.apiVersion = apiVersion;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = intOption('timeoutMs', options.timeoutMs, 'MONDAY_TIMEOUT_MS', 30_000, 1, MAX_TIMER_MS);
    this.maxResponseBytes = intOption(
      'maxResponseBytes',
      options.maxResponseBytes,
      'MONDAY_MAX_RESPONSE_BYTES',
      DEFAULT_MAX_RESPONSE_BYTES,
      1,
      MAX_RESPONSE_BYTES_LIMIT,
    );
    this.semaphore = new Semaphore(
      intOption('maxConcurrency', options.maxConcurrency, 'MONDAY_MAX_CONCURRENCY', 4, 1, 64),
    );
    this.maxAttempts = intOption('maxAttempts', options.maxAttempts, undefined, 3, 1, 10);
    this.retryBaseDelayMs = intOption('retryBaseDelayMs', options.retryBaseDelayMs, undefined, 500, 0, 60_000);
    this.retryBudgetMs = intOption('retryBudgetMs', options.retryBudgetMs, undefined, 10_000, 0, 600_000);
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.now = options.now ?? Date.now;
  }

  /** The GraphQL address: /v2 on the base URL. */
  get graphqlUrl(): string {
    return `${this.baseUrl}/v2`;
  }

  async query<T>(name: ReadQueryName, variables: Record<string, unknown> = {}): Promise<T> {
    const document = Object.hasOwn(READ_QUERIES, name) ? READ_QUERIES[name] : undefined;
    // Only a fixed read document, and never one that writes.
    if (typeof document !== 'string' || !document.startsWith('query ') || /\bmutation\b/.test(document)) {
      throw new NotSentError('Refused: that read is not among the documents this server sends.');
    }
    return this.graphql<T>(document, variables, true);
  }

  async mutate<T>(name: MutationName, variables: Record<string, unknown>): Promise<T> {
    const document = Object.hasOwn(MUTATIONS, name) ? MUTATIONS[name] : undefined;
    if (typeof document !== 'string' || !document.startsWith('mutation ')) {
      throw new NotSentError('Refused: that write is not among the writes this server sends.');
    }
    return this.graphql<T>(document, variables, false);
  }

  private async headers(): Promise<Record<string, string>> {
    const authorization = this.tokenSource ? `Bearer ${await this.tokenSource.accessToken()}` : this.apiKey;
    if (!authorization) {
      throw new NotSentError('Missing MONDAY_API_KEY. Set it in the MCP server environment.');
    }
    return {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      'API-Version': this.apiVersion,
      [API_KEY_HEADER]: authorization,
    };
  }

  private async graphql<T>(document: string, variables: Record<string, unknown>, read: boolean): Promise<T> {
    // The daily limit is the account's: once monday.com has said it is used up, nothing is sent until it resets.
    if (this.now() < this.dailyLimitUntil) throw new NotSentError(DAILY_LIMIT_REFUSED);
    try {
      return await this.send<T>(document, variables, read);
    } catch (error) {
      if (error instanceof MondayGraphqlError && error.codes.includes('DAILY_LIMIT_EXCEEDED')) {
        this.dailyLimitUntil = nextMidnightUtc(this.now());
      }
      throw error;
    }
  }

  private async send<T>(document: string, variables: Record<string, unknown>, read: boolean): Promise<T> {
    const url = this.graphqlUrl;
    const init: RequestInit = { method: 'POST', headers: await this.headers(), body: JSON.stringify({ query: document, variables }) };
    const result = await this.execute(read, url, init, async response => {
      if (isRedirect(response.status)) {
        await discardBody(response);
        throw new UpstreamRedirectError(this.redactor.redact(redirectRefusedMessage(response)), {
          status: response.status,
          requestId: requestIdFrom(response.headers),
        });
      }
      if (response.status === 429 && (await saysDailyLimit(response))) {
        throw new MondayGraphqlError(['DAILY_LIMIT_EXCEEDED'], { status: 429, requestId: requestIdFrom(response.headers) });
      }
      if (!response.ok) {
        // The body is monday.com's text: it is never read into an error, a result or an audit record.
        await discardBody(response);
        throw new MondayHttpError({
          status: response.status,
          url: describeUrl(url),
          retryAfter: response.headers.get('retry-after') ?? undefined,
          requestId: requestIdFrom(response.headers),
        });
      }
      const answer = await readResponseBody(response, this.maxResponseBytes);
      return graphqlOutcome<T>(answer, { status: response.status, requestId: requestIdFrom(response.headers) });
    });
    if ('throttled' in result) throw new MondayGraphqlError(result.codes, result.answered);
    return result.data;
  }

  /**
   * Run one logical request: limit concurrency, apply the timeout, and retry
   * reads on retryable statuses, monday.com's rate-limit codes and transient
   * network errors within the retry budget. `handle` runs while the
   * concurrency slot is held, so body reads count against it.
   */
  private async execute<R>(
    retryable: boolean,
    url: string,
    init: RequestInit,
    handle: (response: Response) => Promise<R>,
  ): Promise<R> {
    const maxAttempts = retryable ? this.maxAttempts : 1;
    let slept = 0;

    for (let attempt = 1; ; attempt += 1) {
      const canRetry = attempt < maxAttempts;
      let delayMs: number | undefined;
      const release = await this.semaphore.acquire();
      try {
        const signal = AbortSignal.timeout(this.timeoutMs);
        let response: Response | undefined;
        try {
          response = await this.fetchImpl(url, { ...init, redirect: 'manual', signal });
        } catch (error) {
          delayMs = canRetry && isTransientNetworkError(error) ? this.retryDelay(attempt, undefined, slept) : undefined;
          if (delayMs === undefined) {
            throw this.transportError(error);
          }
        }

        if (response) {
          if (canRetry && RETRYABLE_STATUS.has(response.status)) {
            delayMs = this.retryDelay(attempt, parseRetryAfterMs(response.headers.get('retry-after')), slept);
          }
          if (delayMs === undefined) {
            try {
              const handled = await handle(response);
              if (canRetry && handled && typeof handled === 'object' && 'throttled' in handled) {
                const wait = (handled as { retryInMs?: number }).retryInMs;
                delayMs = this.retryDelay(attempt, wait, slept);
                if (delayMs === undefined) return handled;
                response = undefined;
              } else {
                return handled;
              }
            } catch (error) {
              // Failures while reading the body surface as raw fetch errors.
              if (isTimeoutError(error)) {
                throw this.transportError(error);
              }
              if (!isTransientNetworkError(error)) {
                throw error;
              }
              delayMs = canRetry ? this.retryDelay(attempt, undefined, slept) : undefined;
              if (delayMs === undefined) {
                throw this.transportError(error);
              }
            }
          }
          if (response) await discardBody(response);
        }
      } finally {
        release();
      }
      // Wait outside the concurrency slot.
      const wait = delayMs ?? 0;
      slept += wait;
      await this.sleep(wait);
    }
  }

  /**
   * Delay before the next attempt: exponential backoff with jitter, or the
   * server's Retry-After if longer. Undefined when the wait would exceed the
   * remaining retry budget (the caller then gives up).
   */
  private retryDelay(attempt: number, retryAfterMs: number | undefined, slept: number): number | undefined {
    const backoff = this.retryBaseDelayMs * 2 ** (attempt - 1) + Math.random() * this.retryBaseDelayMs;
    const delay = Math.max(backoff, retryAfterMs ?? 0);
    return slept + delay > this.retryBudgetMs ? undefined : delay;
  }

  // Our own words only: the address is configuration and is not quoted.
  private transportError(error: unknown): Error {
    if (isTimeoutError(error)) {
      return new Error(this.redactor.redact(`monday.com API request timed out after ${this.timeoutMs} ms.`));
    }
    // Only a system error code (ECONNREFUSED, ENOTFOUND, ...) from the cause, never its message.
    const code = (error instanceof Error ? (error.cause as { code?: unknown } | undefined)?.code : undefined) ?? undefined;
    const shown = typeof code === 'string' && SHOWN_NETWORK_CODES.has(code) ? ` (${code})` : '';
    return new Error(this.redactor.redact(`Network error calling the monday.com API${shown}.`), { cause: error });
  }
}

/**
 * What a GraphQL body means: its data when there are no errors, a throttled
 * request (only rate-limit codes, with monday.com's retry_in_seconds when it
 * gives one as a number), or an error made of codes from a fixed list.
 * monday.com's messages, locations and paths are never kept. Errors next to
 * data are an error too: a partly carried-out answer is never passed on as if
 * it were whole.
 */
function graphqlOutcome<T>(
  answer: unknown,
  answered: Answered,
): { data: T } | { throttled: true; codes: string[]; answered: Answered; retryInMs?: number } {
  const body = answer && typeof answer === 'object' && !Array.isArray(answer) ? (answer as Record<string, unknown>) : undefined;
  if (!body) throw new MondayGraphqlError([], answered);
  const errors = Array.isArray(body.errors) ? body.errors : [];
  // An older error form: error_code at the top level of the body.
  if (typeof body.error_code === 'string') errors.push({ error_code: body.error_code });
  const data = body.data;
  if (errors.length === 0 && data && typeof data === 'object' && !Array.isArray(data)) {
    // A failure reported inside the data (a list of errors, an object with an error field) is reduced to its status
    // and our own text, as for every answer: a handler that passes a vendor object on never passes the vendor's text.
    return { data: nestedFailuresAsStatus(data) as T };
  }
  const codes = errors.map(graphqlErrorCode);
  const withId = answered.requestId === undefined ? { ...answered, requestId: extensionRequestId(errors) } : answered;
  if (codes.length > 0 && codes.every(code => RETRYABLE_GRAPHQL_CODES.has(code))) {
    return { throttled: true, codes, answered: withId, retryInMs: retryInMs(errors) };
  }
  throw new MondayGraphqlError(codes, withId);
}

/** The request id monday.com puts in extensions.request_id, for support (validated by the error class). */
function extensionRequestId(errors: unknown[]): string | undefined {
  for (const entry of errors) {
    const extensions = entry && typeof entry === 'object' ? (entry as { extensions?: unknown }).extensions : undefined;
    const id = extensions && typeof extensions === 'object' ? (extensions as { request_id?: unknown }).request_id : undefined;
    if (typeof id === 'string') return id;
  }
  return undefined;
}

/** The longest retry_in_seconds monday.com gave on a rate-limit error, in milliseconds (a number of 0-600 only). */
function retryInMs(errors: unknown[]): number | undefined {
  let longest: number | undefined;
  for (const entry of errors) {
    const extensions = entry && typeof entry === 'object' ? (entry as { extensions?: unknown }).extensions : undefined;
    const seconds = extensions && typeof extensions === 'object' ? (extensions as { retry_in_seconds?: unknown }).retry_in_seconds : undefined;
    if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0 && seconds <= 600) {
      longest = Math.max(longest ?? 0, seconds * 1000);
    }
  }
  return longest;
}

/** Option value if given (validated), else the environment variable (if any), else the default. */
function intOption(
  optionName: string,
  value: number | undefined,
  envName: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value !== undefined) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      // The value is not quoted: an option may hold a secret put there by mistake.
      throw new ConfigError(`${optionName} must be an integer between ${min} and ${max}.`);
    }
    return value;
  }
  return envName ? readEnvInteger(envName, fallback, { min, max }) : fallback;
}

class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async acquire(): Promise<() => void> {
    if (this.active >= this.limit) {
      await new Promise<void>(resolve => this.waiters.push(resolve));
    } else {
      this.active += 1;
    }
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const next = this.waiters.shift();
      if (next) {
        next(); // hand the slot over directly
      } else {
        this.active -= 1;
      }
    };
  }
}

/** The most of a 429 answer read to see whether it is the daily limit. */
const LIMIT_BODY_BYTES = 64 * 1024;

/**
 * Whether a 429 answer says the account's daily limit is used up (error code DAILY_LIMIT_EXCEEDED). Only that code is
 * looked for; nothing else of the body is kept. A body that cannot be read says no.
 */
async function saysDailyLimit(response: Response): Promise<boolean> {
  try {
    const { bytes, exceeded } = await readUpTo(response, LIMIT_BODY_BYTES);
    if (exceeded) return false;
    const body = JSON.parse(new TextDecoder().decode(bytes)) as { errors?: unknown; error_code?: unknown };
    if (body?.error_code === 'DAILY_LIMIT_EXCEEDED') return true;
    return Array.isArray(body?.errors) && body.errors.some(entry => graphqlErrorCode(entry) === 'DAILY_LIMIT_EXCEEDED');
  } catch {
    return false;
  }
}

function isRedirect(status: number): boolean {
  return status >= 300 && status < 400;
}

/** The redirect's Location is the vendor's text and is never quoted; only the status and our own request. */
function redirectRefusedMessage(response: Response): string {
  return `monday.com API responded with a redirect (HTTP ${response.status}); redirects are not followed. Check MONDAY_BASE_URL.`;
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

/** fetch reports connection failures as TypeError with a coded cause; only those are retried. */
function isTransientNetworkError(error: unknown): boolean {
  if (!(error instanceof TypeError)) {
    return false;
  }
  return causeCodes(error.cause).some(code => TRANSIENT_NETWORK_CODES.has(code));
}

function causeCodes(cause: unknown, depth = 0): string[] {
  if (typeof cause !== 'object' || cause === null || depth > 3) {
    return [];
  }
  const codes: string[] = [];
  const { code, errors, cause: inner } = cause as { code?: unknown; errors?: unknown; cause?: unknown };
  if (typeof code === 'string') {
    codes.push(code);
  }
  if (Array.isArray(errors)) {
    for (const entry of errors) {
      codes.push(...causeCodes(entry, depth + 1));
    }
  }
  codes.push(...causeCodes(inner, depth + 1));
  return codes;
}

/** Read at most `limit` bytes of the body; cancels the rest and reports whether it was longer. */
async function readUpTo(response: Response, limit: number): Promise<{ bytes: Uint8Array; exceeded: boolean }> {
  if (!response.body) {
    return { bytes: new Uint8Array(0), exceeded: false };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (total + value.byteLength > limit) {
      chunks.push(value.subarray(0, limit - total));
      total = limit;
      exceeded = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, exceeded };
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // ignore
  }
}

/** Successful bodies are read up to maxBytes; a larger response is an error, not a truncated result. */
async function readResponseBody(response: Response, maxBytes: number): Promise<unknown> {
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await discardBody(response);
    throw new Error(`monday.com API response of ${declared} bytes exceeds the ${maxBytes} byte limit (MONDAY_MAX_RESPONSE_BYTES).`);
  }
  let read: { bytes: Uint8Array; exceeded: boolean };
  try {
    read = await readUpTo(response, maxBytes);
  } catch (error) {
    // A timeout or a dropped connection goes on to execute(), which reports it as a transport error. Anything else
    // thrown while reading the body is replaced by a fixed text: its message is not ours.
    if (isTimeoutError(error) || isTransientNetworkError(error)) {
      throw error;
    }
    throw new Error('The monday.com API response could not be read.');
  }
  const { bytes, exceeded } = read;
  if (exceeded) {
    throw new Error(`monday.com API response exceeds the ${maxBytes} byte limit (MONDAY_MAX_RESPONSE_BYTES).`);
  }
  const text = new TextDecoder().decode(bytes);
  if (!text) {
    return null;
  }
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) {
    return text;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function trimTrailingSlash(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') {
    end -= 1;
  }
  return value.slice(0, end);
}

function assertSafeBaseUrl(baseUrl: string, allowCustomHost: boolean): void {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new ConfigError('MONDAY_BASE_URL is not a valid URL.');
  }

  if (parsed.username || parsed.password || baseUrl.includes('?') || baseUrl.includes('#')) {
    throw new ConfigError('MONDAY_BASE_URL must not contain credentials, a query string or a fragment.');
  }

  if (isLocalHost(parsed.hostname) && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
    return;
  }

  if (parsed.protocol !== 'https:') {
    throw new ConfigError(
      // The scheme is not quoted: it is part of a configuration value.
      'Refusing to send the API key over a scheme other than https://. Use https:// (loopback http:// is allowed for local mocks).',
    );
  }

  const host = parsed.hostname.toLowerCase();
  if (
    UPSTREAM_HOST_SUFFIXES.length === 0 ||
    allowCustomHost ||
    UPSTREAM_HOST_SUFFIXES.some(suffix => host === suffix || host.endsWith(`.${suffix}`))
  ) {
    return;
  }

  // The host is not quoted: it is a configuration value.
  throw new ConfigError(
    `Refusing to send the API key to that host: MONDAY_BASE_URL must be on ${UPSTREAM_HOST_SUFFIXES.join(', ')}. ` +
      'Set MONDAY_ALLOW_CUSTOM_BASE_URL=true to allow another host.',
  );
}

function isLocalHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}
