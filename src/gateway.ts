import { z } from 'zod/v4';
import { UNTRUSTED_CONTENT_NOTE } from './monday/annotations.js';
import { DEFAULT_API_VERSION, DEFAULT_BASE_URL, MondayClient, type MondayClientOptions } from './monday/client.js';
import { sharedMondayTokenSource } from './monday/oauth.js';
import { boardGuardedClient } from './monday/board-guard.js';
import {
  currentActAs,
  isToolDisabled,
  resolveInstancePolicy,
  runInCallScope,
  TOOL_PREFIX,
  type InstancePolicy,
} from './monday/policy.js';
import { ActAsRefusedError, actAsRefusalInForm, normaliseActAs, type ActAs, type ActAsRefusal } from './act-as.js';
import { ConfigError } from './config-env.js';
import { failureMetadata, formatUnknownError, redactDeep, SecretRedactor, vendorRequestId, type FailureMetadata, type Redactor } from './errors.js';
import { fixedOutputs, withheldBatchResult, withheldResult } from './fallbacks.js';
import { admitsKey, keyRefusedText, leaksSecret, sealedError } from './key-admission.js';
import { batchChangedNothing, batchSummary, MAX_BATCH_ITEMS } from './batch.js';
import { FUNCTIONS_VERSION, type FunctionId } from './functions.js';
import {
  asBatchOutcome,
  auditRejectedCall,
  MONDAY_TOOLS,
  executeTool,
  findTool,
  validateStartupConfig,
  type CallContext,
  type ToolDefinition,
  type UpstreamOperation,
} from './tools/monday.js';

/**
 * Embeddable entry point (package export `./gateway`): an embedding host,
 * such as an MCP gateway that does its own per-user authorization, lists
 * `tools` and invokes `callTool`. Tool definitions, input validation,
 * instance policy and audit are shared with the MCP server in
 * src/tools/monday.ts.
 *
 * Several gateway instances (for example one per tenant) can run in one
 * process. Each instance uses only the credentials passed to
 * createMondayGateway (never MONDAY_API_KEY or MONDAY_BASE_URL from the
 * environment) and redacts errors with its own secrets only.
 *
 * Instance policy (writes, disabled tools, audit) comes from the host when it
 * passes `policy`: that instance then reads none of MONDAY_ENABLE_WRITES,
 * MONDAY_DISABLED_TOOLS, MONDAY_AUDIT_LOG or MONDAY_ALLOW_CUSTOM_BASE_URL,
 * so two tenants in one process can have different settings. Without
 * `policy` the instance uses the environment, as the MCP server does. Limits
 * (timeouts, retries) are still read from the environment and apply to every
 * instance.
 */

export type { AuditSink, InstancePolicy } from './monday/policy.js';
export {
  exchangeMondayCode,
  forgetSharedMondayTokenSources,
  MONDAY_AUTHORIZE_URL,
  MONDAY_OAUTH_SCOPES,
  MONDAY_TOKEN_URL,
  MondayAccessError,
  mondayAuthorizeUrl,
  type MondayTokens,
} from './monday/oauth.js';
export { ACT_AS_REFUSALS, ACT_AS_TEXTS } from './act-as.js';
export { MAX_BATCH_ITEMS } from './batch.js';
export { FUNCTIONS, FUNCTIONS_VERSION, functionLabelProblems, isFunctionId } from './functions.js';
export type { BusinessFunction as GatewayBusinessFunction, FunctionId as GatewayFunctionId } from './functions.js';
export type { BatchItemOutcome as GatewayBatchItemOutcome, BatchOutcome as GatewayBatchOutcome, BatchStatus as GatewayBatchStatus } from './batch.js';

/**
 * A batch tool (src/batch.ts): it changes many independent rows in one call. The rows are in the input field
 * `itemsField` (always `items`), 1 to `maxItems` of them (never more than MAX_BATCH_ITEMS, 200). Every row is checked
 * before anything is sent, and a successful answer's `structuredContent` is a GatewayBatchOutcome: counts, and one
 * outcome per row (`ok`, `failed` with a reason, or `unknown`: may have been carried out), tied to its row by `index`.
 *
 * For the host's log: `itemLogFields` names the fields of a row that are safe to log (ids, numbers, amounts; never free
 * text), so the host can write one line per row before it calls the tool, and one outcome per row after it. The call
 * is one call for the host's permission check: the role that may use the tool may use it for every row.
 */
export interface GatewayBatch {
  readonly itemsField: 'items';
  readonly maxItems: number;
  readonly itemLogFields: readonly string[];
}

/** The person a call is made for (CallContext.actAs; see src/act-as.ts). */
export type GatewayActAs = ActAs;
/** Why a call was not made as the person: `invalid` actAs, `no_user` in the system, or the key is `not_permitted` to. */
export type GatewayActAsRefusal = ActAsRefusal;

export type GatewayRiskLevel = 'read' | 'write' | 'destructive';
export type GatewayJsonValue = string | number | boolean | null | GatewayJsonValue[] | { [key: string]: GatewayJsonValue };
export type GatewayJsonObject = { [key: string]: GatewayJsonValue };

export interface GatewayToolDefinition {
  name: string;
  title: string;
  description: string;
  riskLevel: GatewayRiskLevel;
  enabledByDefault: boolean;
  inputSchema: GatewayJsonObject;
  /**
   * The fixed form of the tool's answer (MCP outputSchema), as JSON Schema with an object root, when the tool has one.
   * A successful call then returns its data as `structuredContent` in this form, so a host can list the form and check
   * each answer against it. Absent for a tool that passes the vendor's data on as it is.
   */
  outputSchema?: GatewayJsonObject;
  /** Present on a batch tool only (see GatewayBatch). */
  batch?: GatewayBatch;
  /** The business functions the tool carries out (src/functions.ts); `[]` for a read tool and a write tool that does none. */
  functions: readonly FunctionId[];
}

/**
 * Metadata about a failed call, on an error result whose cause is known: the HTTP status the upstream API answered
 * with, and the vendor's own request id when a response header gives one as a UUID or hex id. For a host that counts
 * failures without reading their text. Never the response body, the vendor's error code or message, or the input.
 */
export type GatewayFailure = FailureMetadata;

export interface GatewayToolResult {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: GatewayJsonValue;
  isError?: boolean;
  /** On an error result from the upstream API only: its HTTP status and request id (see GatewayFailure). */
  failure?: GatewayFailure;
  /**
   * On an error result only: the call was not made, because it could not be made as the person in `actAs`. The host
   * tells the person in its own words; the text is fixed and never holds the email.
   */
  actAsRefused?: GatewayActAsRefusal;
}

export type GatewayCallContext = CallContext;

/** Deeply read-only JSON, as found in the frozen tool catalog. */
export type GatewayReadonlyJsonValue =
  | string
  | number
  | boolean
  | null
  | readonly GatewayReadonlyJsonValue[]
  | { readonly [key: string]: GatewayReadonlyJsonValue };

/** One upstream request a tool may make (method and path template relative to the base URL). */
export type GatewayUpstreamOperation = Readonly<UpstreamOperation>;

/** A tool catalog entry: the gateway definition plus the upstream requests the tool may make. */
export interface GatewayToolCatalogEntry {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly riskLevel: GatewayRiskLevel;
  readonly enabledByDefault: boolean;
  readonly inputSchema: { readonly [key: string]: GatewayReadonlyJsonValue };
  /** The fixed form of the tool's answer, when it has one (see GatewayToolDefinition.outputSchema). */
  readonly outputSchema?: { readonly [key: string]: GatewayReadonlyJsonValue };
  /** Present on a batch tool only (see GatewayBatch). */
  readonly batch?: GatewayBatch;
  /** The business functions the tool carries out (see GatewayToolDefinition.functions). */
  readonly functions: readonly FunctionId[];
  readonly upstream: readonly GatewayUpstreamOperation[];
  /**
   * True when the tool can read more than its name says (anything in the
   * system, chosen by the input). A host that grants tools per role gives a
   * broad tool only to roles that may read everything. From the tool table
   * (`broad`), false unless a tool declares it.
   */
  readonly broad: boolean;
}

/**
 * A person's own access through the host's app at monday.com (src/monday/oauth.ts): calls are made as the person.
 * monday.com renews the refresh token on every renewal; the new one goes to `onRefreshToken`, which must keep it before
 * it returns. Without `onRefreshToken`, or when it fails, the instance sends nothing more.
 */
export interface MondayGatewayOAuth {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  onRefreshToken: (refreshToken: string) => void | Promise<void>;
  /** An access token the host kept (from `onAccessToken`), used while it has more than five minutes left. */
  accessToken?: { token: string; expiresAt: number };
  /** Takes each renewed access token, for a host with more than one process to share it. */
  onAccessToken?: (accessToken: string, expiresAt: number) => void | Promise<void>;
}

export interface MondayGatewayOptions extends Omit<MondayClientOptions, 'apiKey' | 'baseUrl' | 'credentialEnv' | 'tokenSource'> {
  /**
   * API key of this instance (a personal API token: calls run as its user). Give it or `oauth`, not both; never read
   * from the environment.
   */
  apiKey?: string;
  /** A person's own access instead of `apiKey`: every call runs as the person (see MondayGatewayOAuth). */
  oauth?: MondayGatewayOAuth;
  /**
   * API address of this instance. Optional: the documented https://api.monday.com is the default, and only that host
   * is accepted unless allowCustomBaseUrl is set. Never read from the environment.
   */
  baseUrl?: string;
  /**
   * Instance policy from the host. When given, the instance reads no policy
   * or audit variables from the environment (see InstancePolicy). A host
   * serving several tenants should always pass it.
   */
  policy?: InstancePolicy;
}

/**
 * JSON Schema for a gateway tool's input or answer, derived from the tool's zod schema.
 * `format` is dropped: validators such as Ajv reject unknown formats in
 * strict mode unless format plugins are installed, and zod already checks
 * these values when the call runs.
 */
function toGatewayJsonSchema(schemaOf: z.ZodObject, io: 'input' | 'output' = 'input'): GatewayJsonObject {
  const { $schema: _ignored, ...schema } = z.toJSONSchema(schemaOf, {
    io,
    override: ctx => {
      delete (ctx.jsonSchema as Record<string, unknown>).format;
    },
  }) as Record<string, unknown>;
  return schema as GatewayJsonObject;
}

function stripPrefix(name: string): string {
  return name.startsWith(TOOL_PREFIX) ? name.slice(TOOL_PREFIX.length) : name;
}

function toGatewayDefinition(tool: ToolDefinition): GatewayToolDefinition {
  return {
    name: stripPrefix(tool.name),
    title: tool.title,
    description: tool.description,
    riskLevel: tool.annotations.readOnlyHint ? 'read' : tool.annotations.destructiveHint ? 'destructive' : 'write',
    enabledByDefault: tool.annotations.readOnlyHint,
    inputSchema: toGatewayJsonSchema(tool.inputSchema),
    ...(tool.outputSchema ? { outputSchema: toGatewayJsonSchema(tool.outputSchema, 'output') } : {}),
    ...(tool.batch ? { batch: gatewayBatch(tool) } : {}),
    functions: [...tool.functions],
  };
}

function gatewayBatch(tool: ToolDefinition): GatewayBatch {
  const batch = tool.batch as NonNullable<ToolDefinition['batch']>;
  if (!Number.isInteger(batch.maxItems) || batch.maxItems < 1 || batch.maxItems > MAX_BATCH_ITEMS) {
    throw new Error(`${tool.name}: a batch tool takes 1 to ${MAX_BATCH_ITEMS} rows per call.`);
  }
  // The limit the catalog names is the one the input schema enforces.
  const items = (toGatewayJsonSchema(tool.inputSchema).properties as Record<string, { maxItems?: unknown }> | undefined)?.items;
  if (items?.maxItems !== batch.maxItems) {
    throw new Error(`${tool.name}: batch.maxItems must equal the limit of its items (batchItems).`);
  }
  return { itemsField: 'items', maxItems: batch.maxItems, itemLogFields: [...batch.itemLogFields] };
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const entry of Object.values(value)) {
      deepFreeze(entry);
    }
    Object.freeze(value);
  }
  return value;
}

/** All tools, as gateway definitions (names without the prefix). */
export const mondayGatewayTools: GatewayToolDefinition[] = MONDAY_TOOLS.map(toGatewayDefinition);

/**
 * The tool catalog: every tool with its gateway definition and the upstream
 * requests it may make. Generated from the same tool table as the MCP server
 * and `mondayGatewayTools`, and deeply frozen. Hosts can use it to build
 * their own permission model without creating a gateway instance.
 */
export const mondayToolCatalog: readonly GatewayToolCatalogEntry[] = deepFreeze(
  MONDAY_TOOLS.map(tool => ({
    ...toGatewayDefinition(tool),
    upstream: tool.upstream.map(operation => ({ ...operation })),
    broad: tool.broad === true,
  })),
);

/**
 * What the server says about itself for a host that labels and checks tools: the version of the business function
 * list its tools are labelled against (src/functions.ts), and the vendor's API version when it is known (`"v2"`, a
 * date), so a host can see when either has changed: the monday.com API version the server sends by default.
 */
export interface GatewayServerInfo {
  readonly functionsVersion: number;
  readonly vendorApi: string | null;
}

export const mondayServerInfo: GatewayServerInfo = Object.freeze({ functionsVersion: FUNCTIONS_VERSION, vendorApi: DEFAULT_API_VERSION });

function admitted(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ConfigError(
      `createMondayGateway requires options.${name}. Embedded instances do not read credentials from the environment.`,
    );
  }
  // Key admission (src/key-admission.ts): printable ASCII of 16 characters or more, sharing no piece with any text of
  // ours. Checked before anything is built from the secret; the refusal is a fixed text that holds no piece of it.
  if (!admitsKey(value.trim())) throw new ConfigError(keyRefusedText(value.trim()));
  return value.trim();
}

/** The instance's secrets, admitted: the API key, or the app's secret and the person's refresh token. */
function requiredCredentials(options: MondayGatewayOptions): { apiKey?: string; oauth?: MondayGatewayOAuth; secrets: string[] } {
  const given = options as Partial<MondayGatewayOptions> | undefined;
  if (given?.oauth !== undefined && given.apiKey !== undefined) {
    throw new ConfigError('createMondayGateway takes options.apiKey or options.oauth, not both.');
  }
  if (given?.oauth === undefined) {
    const apiKey = admitted(given?.apiKey, 'apiKey');
    return { apiKey, secrets: [apiKey] };
  }
  const oauth = given.oauth as Partial<MondayGatewayOAuth> | null;
  if (!oauth || typeof oauth !== 'object') throw new ConfigError('createMondayGateway: options.oauth must be an object.');
  const clientSecret = admitted(oauth.clientSecret, 'oauth.clientSecret');
  const refreshToken = admitted(oauth.refreshToken, 'oauth.refreshToken');
  if (typeof oauth.clientId !== 'string' || !/^[\x21-\x7e]{1,200}$/.test(oauth.clientId.trim())) {
    throw new ConfigError('createMondayGateway requires options.oauth.clientId.');
  }
  if (typeof oauth.onRefreshToken !== 'function') {
    throw new ConfigError('createMondayGateway requires options.oauth.onRefreshToken: monday.com renews the refresh token on every renewal.');
  }
  let accessToken: { token: string; expiresAt: number } | undefined;
  if (oauth.accessToken !== undefined) {
    const kept = oauth.accessToken as Partial<{ token: string; expiresAt: number }> | null;
    if (!kept || typeof kept.expiresAt !== 'number' || !Number.isFinite(kept.expiresAt)) {
      throw new ConfigError('createMondayGateway: options.oauth.accessToken must have token and expiresAt.');
    }
    accessToken = { token: admitted(kept.token, 'oauth.accessToken.token'), expiresAt: kept.expiresAt };
  }
  if (oauth.onAccessToken !== undefined && typeof oauth.onAccessToken !== 'function') {
    throw new ConfigError('createMondayGateway: options.oauth.onAccessToken must be a function.');
  }
  return {
    oauth: {
      clientId: oauth.clientId.trim(),
      clientSecret,
      refreshToken,
      onRefreshToken: oauth.onRefreshToken,
      ...(accessToken ? { accessToken } : {}),
      ...(oauth.onAccessToken ? { onAccessToken: oauth.onAccessToken } : {}),
    },
    secrets: accessToken ? [clientSecret, refreshToken, accessToken.token] : [clientSecret, refreshToken],
  };
}

/**
 * Create one gateway instance. `apiKey` or `oauth` is required and is the only credential the instance uses; a
 * missing value fails here.
 */
export function createMondayGateway(options: MondayGatewayOptions) {
  let credentials: ReturnType<typeof requiredCredentials> | undefined;
  let guard: Redactor | undefined;
  // What the host gave, admitted or not: every error is masked against it.
  const raw = options as Partial<MondayGatewayOptions> | undefined;
  const given: unknown[] = [raw?.apiKey, raw?.oauth?.clientSecret, raw?.oauth?.refreshToken, raw?.oauth?.accessToken?.token];
  const secrets = given.flatMap(value => (typeof value === 'string' ? [value, value.trim()] : []));
  try {
    // Admission first, before a redactor is built from the secrets.
    credentials = requiredCredentials(options);
    // Our own fixed texts, the tool list and a construction error are checked by piece (forRecords): none of them
    // holds text from a caller or from the system.
    const redactor = new SecretRedactor();
    for (const secret of credentials.secrets) redactor.addSecret(secret);
    guard = redactor.forRecords;
    // The fixed outputs of the sink check (src/fallbacks.ts) must hold no piece of a secret.
    if (leaksSecret(fixedOutputs(), guard)) {
      throw new ConfigError(keyRefusedText(credentials.secrets[0] ?? ''));
    }
    const gateway = buildGateway(options, credentials);
    // The tool list leaves the gateway as it is: a secret that shares a piece with it is refused.
    if (leaksSecret(gateway.tools, guard)) {
      throw new ConfigError(keyRefusedText(credentials.secrets[0] ?? ''));
    }
    return gateway;
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    let message = rawMessage;
    const first = credentials?.secrets[0];
    if (guard && first !== undefined) {
      // Redacted, then checked whole as the very last step: a message that still holds a piece of a secret becomes
      // the fixed refusal.
      message = guard.redact(rawMessage);
      if (leaksSecret(message, guard)) message = keyRefusedText(first);
    }
    // A fresh error in final form (src/key-admission.ts, sealedError): no cause, a stack without frames, and name,
    // message and stack masked against the secrets. Then the sink check on the finished object.
    const final = sealedError(error instanceof ConfigError ? new ConfigError(message) : new Error(message), ...secrets);
    if (guard && first !== undefined && leaksSecret(final, guard)) {
      throw sealedError(new ConfigError(keyRefusedText(first)), ...secrets);
    }
    throw final;
  }
}

function buildGateway(options: MondayGatewayOptions, credentials: { apiKey?: string; oauth?: MondayGatewayOAuth; secrets: string[] }) {
  const given = (options as Partial<MondayGatewayOptions>).baseUrl;
  if (given !== undefined && (typeof given !== 'string' || given.trim() === '')) {
    throw new ConfigError('createMondayGateway: options.baseUrl must be a non-empty string when given.');
  }
  const baseUrl = given?.trim() ?? DEFAULT_BASE_URL;
  const { policy: hostPolicy, apiKey: _apiKey, oauth: _oauth, ...clientOptions } = options;
  const policy =
    hostPolicy === undefined ? undefined : resolveInstancePolicy(hostPolicy, MONDAY_TOOLS.map(tool => tool.name));
  if (policy === undefined) {
    // In a scope of its own: a gateway created from inside another instance's call (its audit sink or its fetch)
    // validates against the environment, never against that instance's policy.
    runInCallScope({}, () => validateStartupConfig());
  }
  const { oauth } = credentials;
  // Set below, once the client (and its redactor) exists: each renewed token is redacted before it is used.
  let addSecret: (value: string) => void = () => undefined;
  // One source per person in the process (sharedMondayTokenSource): a gateway is made per call, and two renewals with
  // the same refresh token would leave one of them with a token monday.com has stopped.
  const shared = oauth
    ? sharedMondayTokenSource({
        ...oauth,
        ...(clientOptions.fetchImpl ? { fetchImpl: clientOptions.fetchImpl } : {}),
        ...(clientOptions.timeoutMs !== undefined ? { timeoutMs: clientOptions.timeoutMs } : {}),
        ...(clientOptions.now ? { now: clientOptions.now } : {}),
        onTokens: (access, refresh) => {
          addSecret(access);
          addSecret(refresh);
        },
      })
    : undefined;
  // Each token this instance sends is in its redactor before it is used.
  const tokenSource = shared
    ? {
        accessToken: async () => {
          const token = await shared.accessToken();
          for (const secret of shared.secrets()) addSecret(secret);
          addSecret(token);
          return token;
        },
      }
    : undefined;
  const client = new MondayClient({
    ...clientOptions,
    ...(tokenSource ? { tokenSource } : { apiKey: credentials.apiKey }),
    baseUrl,
    credentialEnv: {},
    // Under a host's policy nothing is read from the environment, this switch included.
    ...(policy ? { allowCustomBaseUrl: clientOptions.allowCustomBaseUrl ?? false } : {}),
  });
  const redactor: SecretRedactor = client.redactor;
  for (const secret of credentials.secrets) redactor.addSecret(secret);
  addSecret = value => {
    redactor.addSecret(value);
  };
  // With the person's own access every call already runs as the person: a host's actAs is checked, then not used.
  const ownAccess = oauth !== undefined;
  // Every call in a scope of its own, with or without a host policy: a call made from inside another
  // instance's call (its audit sink or its fetch) never runs under that instance's policy, sink or redactor.
  const underPolicy = <T>(work: () => T, actAs?: Readonly<ActAs>): T =>
    runInCallScope({ ...(policy ? { policy } : {}), redactor, ...(actAs ? { actAs } : {}) }, work);

  return {
    /** Tools enabled on this instance (the policy's or MONDAY_DISABLED_TOOLS' disabled tools are left out). */
    tools: underPolicy(() => mondayGatewayTools.filter(tool => !isToolDisabled(tool.name))),
    callTool(toolName: string, input: GatewayJsonObject = {}, context?: GatewayCallContext): Promise<GatewayToolResult> {
      // The whole result, text and data (keys included, numbers by their string form), with this instance's secrets
      // redacted: upstream data can echo the key, and so can an error. Redacted first, as data and depth-limited, and
      // only then copied as JSON, so no key is serialised and no deep value can exhaust the stack.
      // Only a whole secret (as it is, URL-encoded or JSON-escaped) is matched here, never a piece of one: the
      // system's data is passed on as it came, and a text that only shares some characters with the key is ordinary
      // data. Pieces are redacted in audit records only (SecretRedactor.forRecords).
      // The person to act as, checked before anything else: a malformed one refuses the call, so it never runs as the
      // key's own user by mistake. The refusal goes through the same redaction and sink check as every other result.
      let actAs: Readonly<ActAs> | undefined;
      let invalid = false;
      try {
        actAs = normaliseActAs(context?.actAs);
      } catch {
        invalid = true;
      }
      if (ownAccess) actAs = undefined;
      return underPolicy(() =>
        (invalid ? Promise.resolve(actAsRefused('invalid')) : runCall(toolName, input, context)).then(
          // A second pass covers what the first one inserted (the depth placeholder). Then the sink check, as the very
          // last step: a result that still holds the whole key anywhere, outer fields included, is withheld whole.
          result => {
            // The data also goes into the text, built from this final, redacted copy, so the sink check covers it.
            const final = withDataInText(
              withFailureInForm(
                JSON.parse(JSON.stringify(redactDeep(redactDeep(result, redactor), redactor))) as GatewayToolResult,
              ),
            );
            // A withheld batch never reads as if nothing happened: its rows may have been carried out.
            if (!leaksSecret(final, redactor)) return final;
            return isBatchTool(toolName) ? withheldBatchResult() : withheldResult();
          },
        ),
      actAs);
    },
  };

  async function runCall(
    toolName: string,
    input: GatewayJsonObject,
    context: GatewayCallContext | undefined,
  ): Promise<GatewayToolResult> {
    try {
      const name = typeof toolName === 'string' ? toolName.trim() : '';
      const tool = name ? findTool(`${TOOL_PREFIX}${stripPrefix(name)}`) : undefined;
      if (!tool) {
        // Redacted before it is cut short: a cut key would no longer match the redactor.
        const reason = `Unsupported monday.com gateway tool: ${redactor.redact(String(toolName)).slice(0, 100)}`;
        await auditRejectedCall(String(toolName), input, reason, context);
        return errorResult(redactor.redact(reason));
      }

      const parsed = tool.inputSchema.safeParse(input ?? {});
      if (!parsed.success) {
        const reason = `Invalid input for ${name}: ${z.prettifyError(parsed.error)}`;
        await auditRejectedCall(tool.name, input, 'invalid input', context);
        return errorResult(redactor.redact(reason));
      }

      // With the shared key and a person, every board the call reaches is checked against the person first.
      const person = currentActAs();
      const reach = person ? Object.assign(boardGuardedClient(client, person), { redactor: client.redactor }) : client;
      const data = await executeTool(tool, reach, parsed.data as Record<string, unknown>, context ?? undefined);
      const batch = asBatchOutcome(tool, data);
      const summary = batch ? batchSummary(batch) : tool.summary;
      const text = tool.returnsUpstreamContent ? `${summary} ${UNTRUSTED_CONTENT_NOTE}` : summary;
      // A batch in which every row certainly failed is an error, with its outcome per row kept for the host's log.
      if (batch && batchChangedNothing(batch)) return { ...jsonResult(text, data), isError: true };
      return jsonResult(text, data);
    } catch (error) {
      if (error instanceof ActAsRefusedError) return actAsRefused(error.refusal);
      return errorResult(formatUnknownError(error, redactor), failureMetadata(error));
    }
  }
}

/** True for the name (with or without the prefix) of a batch tool. */
function isBatchTool(toolName: unknown): boolean {
  const name = typeof toolName === 'string' ? toolName.trim() : '';
  return name !== '' && findTool(`${TOOL_PREFIX}${stripPrefix(name)}`)?.batch !== undefined;
}

/** A call not made as the person: our fixed text and the refusal, nothing else. */
function actAsRefused(refusal: ActAsRefusal): GatewayToolResult {
  return { ...errorResult(new ActAsRefusedError(refusal).message), actAsRefused: refusal };
}

/** One gateway instance, as returned by createMondayGateway. */
export type MondayGateway = ReturnType<typeof createMondayGateway>;

/** The data as it came; callTool redacts it and only then copies it as JSON. */
function jsonResult(text: string, structuredContent: unknown): GatewayToolResult {
  return {
    content: [{ type: 'text', text }],
    structuredContent: (structuredContent ?? null) as GatewayJsonValue,
  };
}

/**
 * The redacted data, also as compact JSON in the text block after the summary, as the MCP spec asks of a tool
 * that returns structured content: many clients read only the text. Built from the final, redacted copy, so the
 * text holds exactly `structuredContent` and nothing more. Error results have no data and are left as they are.
 */
function withDataInText(result: GatewayToolResult): GatewayToolResult {
  if (result.isError || result.structuredContent === undefined) return result;
  const [first, ...rest] = result.content;
  const summary = first?.text ?? '';
  return {
    ...result,
    content: [{ type: 'text', text: `${summary}\n\n${JSON.stringify(result.structuredContent)}` }, ...rest],
  };
}

function errorResult(text: string, failure?: GatewayFailure): GatewayToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text }],
    ...(failure ? { failure } : {}),
  };
}

/**
 * The failure metadata as it must be after redaction: on an error result only, a status of 100-599 and a request id
 * still in the form of one (redaction can have changed it). Anything else is dropped, never passed on.
 */
function withFailureInForm(result: GatewayToolResult): GatewayToolResult {
  const { failure, actAsRefused: refusal, ...withoutRefusal } = result;
  // The refusal stays only on an error result, and only as one of ours.
  const kept = result.isError ? actAsRefusalInForm(refusal) : undefined;
  const rest: GatewayToolResult = kept ? { ...withoutRefusal, actAsRefused: kept } : withoutRefusal;
  if (!result.isError || failure === undefined || failure === null || typeof failure !== 'object') return rest;
  const status = failure.httpStatus;
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) return rest;
  const requestId = vendorRequestId(failure.requestId);
  return { ...rest, failure: requestId === undefined ? { httpStatus: status } : { httpStatus: status, requestId } };
}
