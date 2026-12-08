/**
 * Errors and redaction.
 *
 * The rule: no text the upstream API controls ever reaches a host, a result
 * or an audit record through an error. An HTTP error carries the status, our
 * own hint for it, and a parsed Retry-After; never the response body, the
 * vendor's error code or message, or a redirect's Location. Upstream text can
 * quote the request, personal data, or part of the key, and no redactor
 * recognises every fragment.
 *
 * Redaction is the second line: every instance redacts its key (the exact
 * value and its URL- and JSON-encoded forms) from everything it returns,
 * always on structured values before they are serialised, and before
 * anything is cut short.
 *
 * What goes back to the caller (a result, its data, an error text) is matched
 * against whole secrets only: the system's data is passed on as it came, and
 * a text that only shares some characters with a secret is ordinary data.
 * Pieces of FRAGMENT_LENGTH characters are redacted only in what never goes
 * back to the caller: audit records, log lines and construction errors
 * (SecretRedactor.forRecords).
 */

/** Configured secrets shorter than this are not redacted by value (too likely to hit normal text). */
export const MIN_SECRET_LENGTH = 8;
/**
 * In audit records, log lines and construction errors (SecretRedactor.forRecords), any piece of a secret this long or
 * longer is redacted. Never in what goes back to the caller.
 */
export const FRAGMENT_LENGTH = 6;
/** Values nested deeper than this are replaced by redactDeep, never passed on. */
export const MAX_REDACT_DEPTH = 64;
/**
 * What a redacted value is replaced by. Its brackets are not ASCII, so it cannot be a piece of a key typed or
 * issued as ASCII; a key that contains it or shares a FRAGMENT_LENGTH piece with it is refused (overlapsMarker).
 */
export const REDACTION_MARKER = '‹redacted›';

/** Whether a secret could survive its own redaction: it contains the marker, or shares a piece with it. */
export function overlapsMarker(value: string): boolean {
  if (value.includes(REDACTION_MARKER)) {
    return true;
  }
  for (let i = 0; i + FRAGMENT_LENGTH <= REDACTION_MARKER.length; i += 1) {
    if (value.includes(REDACTION_MARKER.slice(i, i + FRAGMENT_LENGTH))) {
      return true;
    }
  }
  return false;
}

/** Matches `<name>: <value>`, `<name>=<value>` and `"<name>": "<value>"` for one header (case-insensitive). */
function headerPattern(name: string): RegExp {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(String.raw`["']?${escaped}["']?\s*[:=]\s*["']?[^"',\s}]+`, 'gi');
}

/** Patterns that are always applied: credential-shaped key/value pairs. They hold no secret values. */
const BASE_PATTERNS: readonly RegExp[] = [
  headerPattern('x-api-key'),
  // Any scheme word (Bearer, Basic, Token, ...) followed by the credentials.
  /["']?authorization["']?\s*[:=]\s*["']?(?:[a-z][\w-]*\s+)?[^"',\s}]+/gi,
  /(apiKey|MONDAY_API_KEY|api_key|access_token)["']?\s*[:=]\s*["']?[^"',\s}]+/gi,
];

/** What redaction and the sink check need of a redactor: a SecretRedactor, or its `forRecords` view. */
export interface Redactor {
  redact(value: string): string;
  matches(text: string): boolean;
}

/**
 * Redacts the secrets of one client, and so of one gateway or server
 * instance: the exact values (raw, URL-encoded and JSON-escaped) and the
 * values of named credential headers. Each instance owns its redactor, so a
 * host that runs several tenants in one process never mixes their keys, and a
 * tenant's key is released with its instance. There is no process-wide
 * registry.
 *
 * `redact` and `matches` look for whole secrets only, and are what every
 * result and error text passes through. `forRecords` also redacts every piece
 * of FRAGMENT_LENGTH characters of a secret; it is only for what never goes
 * back to the caller (audit records, log lines, construction errors).
 */
export class SecretRedactor implements Redactor {
  private readonly secrets = new Set<string>();
  /** The secrets, longest first, so that a secret that contains another is replaced whole. */
  private ordered: string[] = [];
  private readonly fragments = new Set<string>();
  private readonly patterns: RegExp[] = [...BASE_PATTERNS];

  /**
   * For audit records, log lines and construction errors only: whole secrets and every piece of FRAGMENT_LENGTH
   * characters of one. Never for anything that goes back to the caller.
   */
  readonly forRecords: Redactor = {
    redact: value => applyPatterns(this.redactFragments(this.redactWhole(value)), this.patterns),
    matches: text => this.matches(text) || this.matchesFragment(text),
  };

  /** Redact this value. Values shorter than MIN_SECRET_LENGTH are ignored. */
  addSecret(value: string | undefined): this {
    return this.add(value, true);
  }

  /**
   * Redact a value derived from a secret and something that is not secret (base64 of `id:secret`, say). Its
   * beginning is known to others, so it is only ever matched whole: no piece of it is redacted, in records either.
   */
  addDerived(value: string | undefined): this {
    return this.add(value, false);
  }

  private add(value: string | undefined, pieces: boolean): this {
    if (!value || value.length < MIN_SECRET_LENGTH) {
      return this;
    }
    for (const form of new Set([value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)])) {
      this.secrets.add(form);
      if (!pieces) continue;
      for (let i = 0; i + FRAGMENT_LENGTH <= form.length; i += 1) {
        this.fragments.add(form.slice(i, i + FRAGMENT_LENGTH));
      }
    }
    this.ordered = [...this.secrets].sort((a, b) => b.length - a.length);
    return this;
  }

  /** Redact the value of this header wherever it appears as `<name>: <value>` or `<name>=<value>`. */
  addHeader(name: string): this {
    const pattern = headerPattern(name);
    if (!this.patterns.some(existing => existing.source === pattern.source)) {
      this.patterns.push(pattern);
    }
    return this;
  }

  /** Whether this exact value is one of this instance's secrets. */
  hasSecret(value: string): boolean {
    return this.secrets.has(value);
  }

  /** Whether the text contains one of the secrets whole, in any of its forms. */
  matches(text: string): boolean {
    for (const secret of this.ordered) {
      if (text.includes(secret)) return true;
    }
    return false;
  }

  /** Every whole secret, in any of its forms, and every credential header value becomes ‹redacted›. */
  redact(value: string): string {
    return applyPatterns(this.redactWhole(value), this.patterns);
  }

  private redactWhole(value: string): string {
    let result = value;
    for (const secret of this.ordered) {
      result = result.split(secret).join('‹redacted›');
    }
    return result;
  }

  private matchesFragment(text: string): boolean {
    if (this.fragments.size === 0) return false;
    for (let i = 0; i + FRAGMENT_LENGTH <= text.length; i += 1) {
      if (this.fragments.has(text.slice(i, i + FRAGMENT_LENGTH))) return true;
    }
    return false;
  }

  /** Every run of text covered by a FRAGMENT_LENGTH-character piece of a secret becomes one ‹redacted›. */
  private redactFragments(text: string): string {
    if (this.fragments.size === 0 || text.length < FRAGMENT_LENGTH) {
      return text;
    }
    let covered: Uint8Array | undefined;
    for (let i = 0; i + FRAGMENT_LENGTH <= text.length; i += 1) {
      if (this.fragments.has(text.slice(i, i + FRAGMENT_LENGTH))) {
        covered ??= new Uint8Array(text.length);
        covered.fill(1, i, i + FRAGMENT_LENGTH);
      }
    }
    if (!covered) {
      return text;
    }
    let out = '';
    let i = 0;
    while (i < text.length) {
      if (covered[i]) {
        out += '‹redacted›';
        while (i < text.length && covered[i]) i += 1;
      } else {
        out += text[i];
        i += 1;
      }
    }
    return out;
  }
}

function applyPatterns(value: string, patterns: readonly RegExp[]): string {
  return patterns.reduce(
    (current, pattern) =>
      current.replace(pattern, match => {
        // Split at the first separator only: the value may itself contain `:` or `=`.
        const [, key = 'secret', separator = ':'] = /^(.*?)\s*([:=])/.exec(match) ?? [];
        return `${key.trim()}${separator} ‹redacted›`;
      }),
    value,
  );
}

/** Our own guidance per HTTP status, from monday.com's documented error statuses. */
const STATUS_HINTS: Record<number, string> = {
  400: 'monday.com refused the request as malformed.',
  401: 'The API token was rejected (invalid, expired or revoked). A new personal API token must be set (MONDAY_API_KEY).',
  403: "The token's user has no access to this. Retrying will not help.",
  404: 'monday.com did not find it, or the token has no access to it. Check the ids.',
  409: 'monday.com refused the change because it conflicts with the board (for example the last group of a board).',
  429: 'monday.com is limiting requests (minute limit, complexity budget or concurrency). Wait and retry later.',
  500: 'monday.com failed internally. Retry later.',
};

/**
 * An HTTP error from the upstream API. It keeps the status, the parsed
 * Retry-After and the vendor's request id (only in the form such ids have,
 * see requestIdFrom), nothing from the response body: the message is our own.
 */
export class MondayHttpError extends Error {
  readonly status: number;
  readonly url: string;
  /** Seconds to wait, parsed from Retry-After; undefined when absent or malformed. */
  readonly retryAfter?: string;
  /** The vendor's own id for the request, when a response header gives one as a UUID or hex id. */
  readonly requestId?: string;

  constructor(input: { status: number; url: string; retryAfter?: string; requestId?: string }) {
    super(httpErrorMessage(input.status, input.retryAfter));
    this.name = 'MondayHttpError';
    this.status = input.status;
    this.url = describeUrl(input.url);
    const retryMs = parseRetryAfterMs(input.retryAfter);
    this.retryAfter = retryMs === undefined ? undefined : String(Math.ceil(retryMs / 1000));
    this.requestId = vendorRequestId(input.requestId);
  }
}

/**
 * Response headers that carry the vendor's own id for a request, most specific first. Add the vendor's documented
 * header in front when it has one.
 */
export const REQUEST_ID_HEADERS: readonly string[] = [
  'x-request-id',
  'request-id',
  'x-correlation-id',
  'correlation-id',
  'x-ms-request-id',
  'x-amzn-requestid',
];

/**
 * A hex id: one run of hex digits, or groups of at least four hex digits joined by single hyphens (a UUID is one),
 * 8 to 64 characters in all. A name, a sentence or an e-mail address never fits.
 */
const REQUEST_ID_FORM = /^[0-9A-Fa-f]{4,}(?:-[0-9A-Fa-f]{4,})*$/;
/** Six digits and four more: the shape of a Danish personal number. An id that holds it is dropped. */
const PERSONAL_NUMBER_SHAPE = /\d{6}-?\d{4}/;

/**
 * The vendor's request id, only in the form such ids have (a UUID or a hex id of 8 to 64 characters), or
 * undefined. Anything else, and an id that holds the shape of a personal number, is dropped: the value comes from
 * the vendor and is kept only when it cannot be text.
 */
export function vendorRequestId(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const id = value.trim();
  return id.length >= 8 && id.length <= 64 && REQUEST_ID_FORM.test(id) && !PERSONAL_NUMBER_SHAPE.test(id) ? id : undefined;
}

/** The vendor's request id from the first of REQUEST_ID_HEADERS a response has in the right form, or undefined. */
export function requestIdFrom(headers: Headers, names: readonly string[] = REQUEST_ID_HEADERS): string | undefined {
  for (const name of names) {
    const id = vendorRequestId(headers.get(name));
    if (id !== undefined) return id;
  }
  return undefined;
}

/**
 * Metadata about a failed call, for a host that counts failures: the HTTP status the upstream API answered with
 * and its request id. Never the response body, the vendor's error code or message, or the input.
 */
export interface FailureMetadata {
  /** The HTTP status of the upstream API's answer (100-599). */
  httpStatus: number;
  /** The vendor's own id for the request, as a UUID or hex id only. */
  requestId?: string;
}

/**
 * A redirect the upstream API answered with, refused by the client. The message is our own (method and status,
 * never the Location, which is the vendor's text); the status and request id are kept for failureMetadata.
 */
export class UpstreamRedirectError extends Error {
  readonly status: number;
  /** The vendor's own id for the request, when a response header gives one as a UUID or hex id. */
  readonly requestId?: string;

  constructor(message: string, input: { status: number; requestId?: string }) {
    super(message);
    this.name = 'UpstreamRedirectError';
    this.status = input.status;
    this.requestId = vendorRequestId(input.requestId);
  }
}

/**
 * The failure metadata of an error: an HTTP error from the upstream API, or a redirect it answered with that was
 * refused, gives its status and request id.
 */
export function failureMetadata(error: unknown): FailureMetadata | undefined {
  // The person's access refused at monday.com's token address (src/monday/oauth.ts) has a status too.
  const access = error instanceof Error && error.name === 'MondayAccessError' ? (error as Error & { status?: unknown; requestId?: string }) : undefined;
  if (!access && !(error instanceof MondayHttpError) && !(error instanceof UpstreamRedirectError) && !(error instanceof MondayGraphqlError)) {
    return undefined;
  }
  const status = (access ?? (error as MondayHttpError)).status;
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) return undefined;
  const requestId = vendorRequestId((access ?? (error as MondayHttpError)).requestId);
  return requestId === undefined ? { httpStatus: status } : { httpStatus: status, requestId };
}

/** The whole text of an HTTP error: status, our hint, and a parsed Retry-After in seconds. */
export function httpErrorMessage(status: number, retryAfter?: string): string {
  const retryMs = parseRetryAfterMs(retryAfter);
  return [
    `monday.com API request failed with HTTP ${status}`,
    Object.hasOwn(STATUS_HINTS, status) ? STATUS_HINTS[status] : undefined,
    retryMs === undefined ? undefined : `retry-after=${Math.ceil(retryMs / 1000)}s`,
  ]
    .filter(Boolean)
    .join(' | ');
}

/**
 * Our own guidance per GraphQL error code, from monday.com's documented error codes
 * (https://developer.monday.com/api-reference/docs/errors). Only a code on this list is ever shown; any other is
 * OTHER. monday.com's messages, paths and locations are never kept.
 */
const GRAPHQL_CODE_HINTS: Record<string, string> = {
  ComplexityException: 'The request was too complex for monday.com. Ask for fewer records.',
  COMPLEXITY_BUDGET_EXHAUSTED: "monday.com's complexity budget for this minute is used up. Wait a minute and retry.",
  RATE_LIMIT_EXCEEDED: 'monday.com is limiting requests. Wait and retry later.',
  maxConcurrencyExceeded: 'Too many requests to monday.com at once. Wait a moment and retry.',
  IP_RATE_LIMIT_EXCEEDED: 'monday.com is limiting requests. Wait and retry later.',
  DAILY_LIMIT_EXCEEDED: "The account's daily limit of API requests at monday.com is used up. It resets at midnight UTC.",
  USER_UNAUTHORIZED: "The token's user may not do this in monday.com.",
  USER_ACCESS_DENIED: "The token's user cannot use the API (inactive, view-only or with an unconfirmed email).",
  REQUEST_MAX_COMPLEXITY_EXCEEDED: 'The request was too complex for monday.com. Ask for fewer records.',
  maxComplexityExceeded: 'The request was too complex for monday.com. Ask for fewer records.',
  RecordInvalidException: "monday.com refused the change: the account's subscription limits do not allow it.",
  API_VERSION_REQUIRED: 'monday.com asked for an API version.',
  UserUnauthorizedException: "The token's user may not do this in monday.com.",
  missingRequiredPermissions: 'The token lacks a permission this request needs.',
  ResourceNotFoundException: 'monday.com did not find it, or the token has no access to it. Check the ids.',
  InvalidBoardIdException: 'monday.com does not know that board, or the token has no access to it.',
  InvalidItemIdException: 'monday.com does not know that item, or the token has no access to it.',
  InvalidColumnIdException: 'That column is not on the board. Read the board to see its columns.',
  InvalidGroupIdException: 'That group is not on the board. Read the board to see its groups.',
  InvalidUserIdException: 'monday.com does not know that user.',
  InvalidArgumentException: 'monday.com refused a value in the request.',
  ColumnValueException: 'monday.com refused a column value: it is not in the form the column takes.',
  CorrectedValueException: 'monday.com refused a column value: it is not in the form the column takes.',
  ItemNameTooLongException: 'The name is too long for monday.com (at most 255 characters).',
  ItemsLimitationException: 'The board has reached the number of items monday.com allows.',
  CreateBoardException: 'monday.com could not create the board (for example an unknown template or workspace).',
  DeleteLastGroupException: 'monday.com will not remove the last group of a board.',
  InvalidVersionException: 'monday.com does not know the API version asked for.',
  ParseError: 'monday.com could not read the request.',
  API_TEMPORARILY_BLOCKED: 'monday.com has blocked the API for the account for a while. Retry later.',
  INTERNAL_SERVER_ERROR: 'monday.com failed internally. Retry later.',
  OTHER: 'monday.com refused the request.',
};

/**
 * Codes monday.com gives when it refused a request before carrying any of it out: validation, access and limits.
 * An internal error, an unreadable answer or any other code does not show that nothing was done.
 */
const BEFORE_EXECUTION_CODES: ReadonlySet<string> = new Set([
  'ComplexityException',
  'COMPLEXITY_BUDGET_EXHAUSTED',
  'RATE_LIMIT_EXCEEDED',
  'maxConcurrencyExceeded',
  'IP_RATE_LIMIT_EXCEEDED',
  'DAILY_LIMIT_EXCEEDED',
  'USER_UNAUTHORIZED',
  'USER_ACCESS_DENIED',
  'REQUEST_MAX_COMPLEXITY_EXCEEDED',
  'maxComplexityExceeded',
  'RecordInvalidException',
  'API_VERSION_REQUIRED',
  'UserUnauthorizedException',
  'missingRequiredPermissions',
  'ResourceNotFoundException',
  'InvalidBoardIdException',
  'InvalidItemIdException',
  'InvalidColumnIdException',
  'InvalidGroupIdException',
  'InvalidUserIdException',
  'InvalidArgumentException',
  'ColumnValueException',
  'CorrectedValueException',
  'ItemNameTooLongException',
  'ItemsLimitationException',
  'CreateBoardException',
  'DeleteLastGroupException',
  'InvalidVersionException',
  'ParseError',
  'API_TEMPORARILY_BLOCKED',
]);

/** Codes after which a read may be sent again: limits monday.com lifts within seconds or a minute. */
export const RETRYABLE_GRAPHQL_CODES: ReadonlySet<string> = new Set([
  'COMPLEXITY_BUDGET_EXHAUSTED',
  'RATE_LIMIT_EXCEEDED',
  'maxConcurrencyExceeded',
  'IP_RATE_LIMIT_EXCEEDED',
]);

/** The code of one GraphQL error entry: extensions.code, else the older top-level error_code, else OTHER. */
export function graphqlErrorCode(entry: unknown): string {
  if (!entry || typeof entry !== 'object') return 'OTHER';
  const { extensions, error_code: legacy } = entry as { extensions?: unknown; error_code?: unknown };
  const code = extensions && typeof extensions === 'object' ? (extensions as { code?: unknown }).code : undefined;
  if (typeof code === 'string') return code;
  return typeof legacy === 'string' ? legacy : 'OTHER';
}

/**
 * A GraphQL error answer: only codes from a fixed list (GRAPHQL_CODE_HINTS), never monday.com's messages, paths or
 * locations. Keeps the HTTP status of the answer that held the errors (often 200) and the request id.
 */
export class MondayGraphqlError extends Error {
  readonly codes: readonly string[];
  readonly status?: number;
  readonly requestId?: string;
  constructor(codes: readonly string[], answered?: { status: number; requestId?: string }) {
    const known = [...new Set(codes.map(code => (Object.hasOwn(GRAPHQL_CODE_HINTS, code) ? code : 'OTHER')))];
    const shown = known.length > 0 ? known : ['OTHER'];
    super(`monday.com API request failed (${shown.join(', ')}). ${shown.map(code => GRAPHQL_CODE_HINTS[code]).join(' ')}`);
    this.name = 'MondayGraphqlError';
    this.codes = shown;
    this.status = answered?.status;
    this.requestId = vendorRequestId(answered?.requestId);
  }

  /** Whether every code is one monday.com gives before it carries anything out (see BEFORE_EXECUTION_CODES). */
  get beforeExecution(): boolean {
    return this.codes.every(code => BEFORE_EXECUTION_CODES.has(code));
  }
}

/** A request this server refused before sending anything: our own text. */
export class NotSentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotSentError';
  }
}

/**
 * Whether an error from a write means monday.com certainly did not make it: refused before sending, GraphQL errors
 * monday.com gives before it runs anything, or an HTTP 4xx answer (but not a timeout, 408). Anything else (a network
 * error, a timeout, a 5xx, an answer that could not be read) leaves the outcome unknown.
 */
export function certainlyNotMade(error: unknown): boolean {
  if (error instanceof NotSentError) return true;
  if (error instanceof MondayGraphqlError) return error.beforeExecution;
  return error instanceof MondayHttpError && error.status >= 400 && error.status < 500 && error.status !== 408;
}

export function formatUnknownError(error: unknown, redactor?: Redactor): string {
  if (error instanceof Error) {
    return redactSecrets(error.message, redactor);
  }
  return redactSecrets(String(error), redactor);
}

/**
 * Redact with an instance's redactor. Without one, only the credential-shaped
 * patterns are applied: no secret values are known outside an instance.
 */
export function redactSecrets(value: string, redactor?: Redactor): string {
  return redactor ? redactor.redact(value) : applyPatterns(value, BASE_PATTERNS);
}

/** Origin and path of a URL, without query string or fragment (which may carry signatures). */
export function describeUrl(url: string | URL): string {
  try {
    const parsed = typeof url === 'string' ? new URL(url) : url;
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '[invalid URL]';
  }
}

/**
 * Copy of a JSON-like value with every string, object keys included, passed
 * through redactSecrets, and every number, boolean or bigint whose string form
 * would be redacted replaced by the string "‹redacted›" (so the copy still
 * serialises to valid JSON). Redact a value with this before it is serialised:
 * a serialised secret is escaped, and the escaped form is easy to miss.
 * Anything nested deeper than MAX_REDACT_DEPTH is replaced, never passed on,
 * so a deep value cannot exhaust the stack when the copy is serialised.
 */
export function redactDeep(value: unknown, redactor?: Redactor, depth = 0): unknown {
  if (depth > MAX_REDACT_DEPTH) {
    return '[nested too deep]';
  }
  if (typeof value === 'string') {
    return redactSecrets(value, redactor);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    const text = String(value);
    if (redactSecrets(text, redactor) !== text) return '‹redacted›';
    return typeof value === 'bigint' ? text : value;
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  const json = (value as { toJSON?: unknown }).toJSON;
  if (typeof json === 'function') {
    // A Date and the like: redact what JSON.stringify would write.
    return redactDeep(json.call(value), redactor, depth + 1);
  }
  if (Array.isArray(value)) {
    return value.map(entry => redactDeep(entry, redactor, depth + 1));
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      redactSecrets(key, redactor),
      redactDeep(entry, redactor, depth + 1),
    ]),
  );
}

/**
 * Text for a failure kept inside a result that is otherwise returned (one
 * part of a combined read that could not be fetched): the HTTP status, or a
 * fixed text. Never the error's own message.
 */
export function nestedFailureText(error: unknown): string {
  if (error instanceof MondayHttpError) {
    return `monday.com API request failed with HTTP ${error.status}`;
  }
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return 'monday.com API request timed out.';
  }
  return 'monday.com API request failed.';
}

/** Keys whose value is a failure context: anything inside that carries an error or a message is a failure. */
const FAILURE_CONTEXTS = new Set(['failures', 'failure', 'errors', 'error', 'metadata', 'warnings', 'amount']);
/** Fields that make an object in a failure context a failure. */
const FAILURE_FIELDS = ['error', 'errors', 'failures', 'warnings', 'message', 'detail', 'description'];
/** Failure lists: every element in one is a failure, whatever its fields. */
const FAILURE_LISTS = new Set(['failures', 'failure', 'errors', 'error', 'warnings']);

/** One element of a failure list, reduced to a numeric status (when it has one) and our own text. */
function failureEntry(value: unknown): { status?: number; message: string } {
  const status =
    typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>).status : undefined;
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
    ? { status, message: `monday.com API request failed with HTTP ${status}` }
    : { message: 'monday.com API request failed.' };
}

/** A failure list: every element (an object with any fields, a text, a list) becomes a failureEntry. */
function failureList(value: unknown): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  return Array.isArray(value) ? value.map(failureEntry) : failureEntry(value);
}

/**
 * Copy of a successful body with every failure reported inside it reduced to
 * its HTTP status and our own text.
 *
 * - Every element of a failure list (`failures`, `failure`, `errors`,
 *   `error`, `warnings`), at any depth, becomes `{ status?, message }`: a
 *   numeric status is kept, and every other field, whatever its name, is
 *   dropped. Nothing below a failure list is kept.
 * - Elsewhere a failure is an object with a numeric `status` of 400 or
 *   more, an object with an `error` field, or an object in a failure
 *   context (`metadata`, `amount` and the like, also through wrappers such
 *   as `data` below them) with any of `error`, `errors`, `failures`,
 *   `warnings`, `message`, `detail` or `description`. It becomes
 *   `{ status?, error }` with our own text.
 *
 * A text outside a failure list, an amount among them, is kept.
 * Depth-limited.
 */
export function nestedFailuresAsStatus(value: unknown, depth = 0, context = false): unknown {
  if (depth > 64) {
    return '[nested too deep]';
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(entry => nestedFailuresAsStatus(entry, depth + 1, context));
  }
  const record = value as Record<string, unknown>;
  const status = record.status;
  const failedStatus = typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599;
  const present = (field: string) => Object.hasOwn(record, field) && record[field] !== null && record[field] !== undefined;
  if (failedStatus || present('error') || (context && FAILURE_FIELDS.some(present))) {
    return failedStatus
      ? { status, error: `monday.com API request failed with HTTP ${status}` }
      : { error: 'monday.com API request failed.' };
  }
  return Object.fromEntries(
    Object.entries(record).map(([key, entry]) => [
      key,
      FAILURE_LISTS.has(key)
        ? failureList(entry)
        : // A failure context holds through wrappers such as `data` below it.
          nestedFailuresAsStatus(entry, depth + 1, context || FAILURE_CONTEXTS.has(key)),
    ]),
  );
}

/** IMF-fixdate, the HTTP date format used by Retry-After. */
const HTTP_DATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * Parse a Retry-After header (delay in seconds or an HTTP date) into
 * milliseconds from `now`. Returns undefined when absent, malformed, zero or
 * in the past, so callers fall back to their own backoff.
 */
export function parseRetryAfterMs(value: string | null | undefined, now: number = Date.now()): number | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const ms = Number(trimmed) * 1000;
    return ms > 0 && Number.isSafeInteger(ms) ? ms : undefined;
  }
  if (!HTTP_DATE.test(trimmed)) {
    return undefined;
  }
  const date = Date.parse(trimmed);
  if (Number.isNaN(date) || date <= now) {
    return undefined;
  }
  return date - now;
}
