import { guardOperationsFor } from '../monday/board-guard.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import {
  CREATE_TOOL_ANNOTATIONS,
  DELETE_TOOL_ANNOTATIONS,
  READ_TOOL_ANNOTATIONS,
  UNTRUSTED_CONTENT_NOTE,
  UNTRUSTED_RESULT_NOTE,
  WRITE_TOOL_ANNOTATIONS,
} from '../monday/annotations.js';
import { assertAuditLogWritable, auditTarget, newRequestId, writeAuditEvent } from '../monday/audit.js';
import { DEFAULT_API_VERSION, readOnlyClient, type UpstreamClient } from '../monday/client.js';
import type { MutationName, ReadQueryName } from '../monday/documents.js';
import type { ActAs } from '../act-as.js';
import { formatUnknownError, NotSentError, type SecretRedactor } from '../errors.js';
import {
  addUpdate,
  archiveItem,
  assignItem,
  boardActivity,
  boardSummary,
  checkConnection,
  createBoard,
  createColumn,
  createGroup,
  createItem,
  createItems,
  createSubitem,
  deleteItem,
  deleteUpdate,
  duplicateItem,
  editUpdate,
  getBoard,
  getItem,
  listBoards,
  listItems,
  listTeams,
  listUpdates,
  listUsers,
  listWorkspaces,
  moveItemToGroup,
  notifyUser,
  setStatus,
  SUMMARY_MAX_ITEMS,
  updateItem,
  updateItems,
} from '../monday/items.js';
import { deadlines, MAX_BOARDS, MAX_REQUESTS, myItems, searchItems, timeReport, workload } from '../monday/across.js';
import { columnOutputShape, isIsoDate, itemOutputShape, itemSchema, valuesSchema } from '../monday/values.js';
import type { FunctionId } from '../functions.js';
import { batchChangedNothing, batchItems, batchOutputShape, batchSummary, type BatchOutcome } from '../batch.js';
import { checkInputPolicy, checkToolPolicy, isToolDisabled, redactInScope, runInCallScope, validatePolicyConfig } from '../monday/policy.js';

/** Rows per call of the batch tools. */
const BATCH_LIMIT = 100;

/** The API version of a client (the gateway's and the server's clients say it; a test stand-in may not). */
function apiVersionOf(client: UpstreamClient): string {
  const version = (client as { apiVersion?: unknown }).apiVersion;
  return typeof version === 'string' ? version : DEFAULT_API_VERSION;
}

type ToolAnnotations =
  | typeof READ_TOOL_ANNOTATIONS
  | typeof WRITE_TOOL_ANNOTATIONS
  | typeof CREATE_TOOL_ANNOTATIONS
  | typeof DELETE_TOOL_ANNOTATIONS;

/**
 * One upstream request a tool may make: `read` or `write`, the HTTP method
 * and the path template relative to the base URL (`{name}` marks a
 * caller-supplied segment). Published in the gateway tool catalog so a host
 * can see what each tool touches; keep it in step with the handler.
 */
export interface UpstreamOperation {
  access: 'read' | 'write';
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  path: string;
  /** The GraphQL document sent (a name in src/monday/documents.ts). */
  operation: string;
}

/** A client that carries the redactor of its instance (MondayClient does). */
export interface RedactingClient extends UpstreamClient {
  readonly redactor: SecretRedactor;
}

/**
 * One definition per tool, shared by the MCP server and the gateway entry
 * point: same input schema, same handler, same policy and audit path.
 */
export interface ToolDefinition<S extends z.ZodRawShape = z.ZodRawShape> {
  /** MCP tool name (`monday_*`). The gateway exposes it without the prefix. */
  name: string;
  title: string;
  description: string;
  inputShape: S;
  /** Strict object built from inputShape: unknown arguments are rejected. */
  inputSchema: z.ZodObject;
  /**
   * The fixed form of the tool's answer (MCP outputSchema), when it has one: the handler maps the vendor's response
   * into exactly this shape (src/monday/invoices.ts has the conventions for amounts and dates). Declared on the MCP
   * server's tool and in the gateway catalog; an answer that does not fit is never refused, it goes on as text only
   * (mcpToolResult). Leave it out for a tool that passes the vendor's data on as it is.
   */
  outputShape?: z.ZodRawShape;
  /** Strict object built from outputShape. */
  outputSchema?: z.ZodObject;
  annotations: ToolAnnotations;
  /** Whether the result carries upstream content (vs. server metadata). */
  returnsUpstreamContent: boolean;
  /** Short human-readable summary used by the gateway result text. */
  summary: string;
  /** Every upstream request the handler may make. */
  upstream: readonly UpstreamOperation[];
  /**
   * True when the tool can read more than its name says: anything in the
   * system, chosen by the input (a generic get-by-path, a raw query).
   * Published as `broad` in the gateway catalog, so a host that grants tools
   * per role gives it only to roles that may read everything. Default false.
   */
  broad?: boolean;
  /**
   * A batch tool (src/batch.ts): its input has `items` with 1 to `maxItems` rows, and its answer one outcome per row.
   * `itemLogFields` names the fields of a row that a host may log per row before the call (ids and numbers, never
   * free text). Published as `batch` in the gateway catalog.
   */
  batch?: { maxItems: number; itemLogFields: readonly string[] };
  /**
   * The business functions the tool carries out against the vendor's API (src/functions.ts), published as `functions`
   * in the gateway catalog so a host can warn about segregation of duties. A read tool has `[]`. A write tool that
   * carries out none of them also has `[]`, with a comment saying so. A tool that does two (creates a supplier and sets
   * its bank details) names both.
   */
  functions: readonly FunctionId[];
  /** Cross-field checks the schema shape cannot express, before anything is sent. Returns a refusal or undefined. */
  check?: (input: Record<string, unknown>) => string | undefined;
  /**
   * Read-only tools (readOnlyHint) receive a client view that refuses
   * non-GET requests, so a mis-annotated tool cannot write.
   */
  handler: (client: UpstreamClient, input: z.infer<z.ZodObject<S>>) => Promise<unknown>;
}

function defineTool<S extends z.ZodRawShape>(definition: Omit<ToolDefinition<S>, 'inputSchema' | 'outputSchema'>): ToolDefinition {
  const description = definition.returnsUpstreamContent
    ? `${definition.description} ${UNTRUSTED_CONTENT_NOTE}`
    : definition.description;
  return {
    ...definition,
    description,
    inputSchema: z.strictObject(definition.inputShape),
    ...(definition.outputShape ? { outputSchema: z.strictObject(definition.outputShape) } : {}),
  } as unknown as ToolDefinition;
}

const GRAPHQL_PATH = '/v2';
const read = (operation: ReadQueryName): UpstreamOperation => ({ access: 'read', method: 'POST', path: GRAPHQL_PATH, operation });
const write = (operation: MutationName): UpstreamOperation => ({ access: 'write', method: 'POST', path: GRAPHQL_PATH, operation });

const numericId = (what: string) =>
  z
    .union([
      z.string().trim().regex(/^\d{1,19}$/, 'a monday.com id (digits)'),
      z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    ])
    .transform(value => String(value))
    .describe(what);
const groupIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9_-]+$/, 'a group id as monday.com gives it')
  .describe('Group id (from get_board), e.g. "topics".');
const columnKey = z.string().trim().min(1).max(200);
const dateSchema = z.string().trim().refine(isIsoDate, 'a date written YYYY-MM-DD');
const userRef = z.union([z.string().trim().min(1).max(30), z.number().int().nonnegative()]);
const limitSchema = (max: number, fallback: number) =>
  z.number().int().min(1).max(max).optional().describe(`How many (default ${fallback}, at most ${max}).`);
const pageSchema = z.number().int().min(1).max(10_000).optional().describe('Page number, from 1.');
const nameSchema = z.string().trim().min(1).max(255);
const updateBody = z
  .string()
  .trim()
  .min(1)
  .max(20_000)
  .describe('The text of the update. monday.com takes simple HTML (<p>, <b>, <a>, line breaks).');
const labelsFlag = z
  .boolean()
  .optional()
  .describe('Create a status or dropdown label that does not exist yet (default false). Changes the board.');

const WRITE_NOTE = 'Off unless writes are enabled (MONDAY_ENABLE_WRITES, or the gateway host policy enableWrites).';
const ACT_AS_NOTE =
  'Made with the token; with a person from the host it is made only when the person is a member or admin in monday.com (not a viewer or guest).';
const BATCH_NOTE =
  'Every row is checked against the board before anything is sent; the answer has one outcome per row: ok, failed (not changed, with the reason) or unknown (may have been changed: check it before repeating it). Repeat only failed rows.';

const ref = z.strictObject({ id: z.string(), name: z.string().nullable() });

const connectionOutputShape = {
  user: z.strictObject({ id: z.string(), name: z.string().nullable(), email: z.string().nullable() }),
  account: z.strictObject({ id: z.string(), name: z.string().nullable(), slug: z.string().nullable() }),
  apiVersion: z.string(),
};

const boardOutputShape = {
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  state: z.string().nullable(),
  kind: z.string().nullable().describe('public, private or share.'),
  workspaceId: z.string().nullable(),
  itemsCount: z.number().nullable(),
  updatedAt: z.string().nullable(),
  url: z.string().nullable(),
  owners: z.array(ref),
  groups: z.array(z.strictObject({ id: z.string(), title: z.string().nullable(), archived: z.boolean() })),
  columns: z.array(
    z.strictObject({
      id: z.string(),
      title: z.string(),
      type: z.string(),
      labels: z.array(z.strictObject({ index: z.number(), label: z.string(), done: z.boolean() })).optional(),
    }),
  ),
};

const itemsPageOutputShape = {
  items: z.array(itemSchema),
  nextCursor: z.string().nullable().describe('Give it as cursor for the next page; null when there are no more.'),
};

const itemDetailOutputShape = {
  ...itemOutputShape,
  parentItem: ref.nullable(),
  subitems: z.array(
    z.strictObject({
      id: z.string(),
      name: z.string(),
      state: z.string().nullable(),
      columns: z.array(z.strictObject(columnOutputShape)),
    }),
  ),
  updates: z.array(
    z.strictObject({ id: z.string(), text: z.string().nullable(), createdAt: z.string().nullable(), creator: ref.nullable() }),
  ),
};

const summaryOutputShape = {
  board: z.strictObject({ id: z.string(), name: z.string(), url: z.string().nullable() }),
  today: z.string(),
  counted: z.number().describe('Items counted.'),
  complete: z.boolean().describe('False when the board has more items than were counted.'),
  done: z.number().describe('Items whose first status column counts as done.'),
  groups: z.array(z.strictObject({ id: z.string(), title: z.string().nullable(), count: z.number() })),
  statuses: z.array(
    z.strictObject({
      columnId: z.string(),
      title: z.string(),
      done: z.number(),
      counts: z.array(z.strictObject({ label: z.string(), count: z.number() })),
    }),
  ),
  people: z.array(
    z.strictObject({
      columnId: z.string(),
      title: z.string(),
      unassigned: z.number(),
      counts: z.array(z.strictObject({ userId: z.string(), count: z.number() })),
    }),
  ),
  overdueCount: z.number(),
  overdue: z.array(
    z.strictObject({
      id: z.string(),
      name: z.string(),
      date: z.string(),
      status: z.string().nullable(),
      group: z.string().nullable(),
    }),
  ),
};

const completeField = z
  .boolean()
  .describe(`False when not everything was read: a board had more items than one page, or the ${MAX_REQUESTS} requests one call may make were used.`);

const myItemsOutputShape = {
  personId: z.string(),
  complete: completeField,
  boards: z.array(
    z.strictObject({
      id: z.string(),
      name: z.string().nullable(),
      subitemsOf: z.string().nullable().describe('For a subitem board: the board its items are subitems on.'),
      items: z.array(
        z.strictObject({
          ...itemOutputShape,
          parentItem: ref.nullable().describe('For a subitem: the item it is a subitem of.'),
          due: z.string().nullable().describe('The earliest day in a date or timeline column (a timeline by its last day).'),
        }),
      ),
      more: z.boolean(),
    }),
  ),
};

const weekShape = z.strictObject({ from: z.string(), to: z.string() });

const workloadOutputShape = {
  today: z.string(),
  week: weekShape.describe('Monday to Sunday of the week of today.'),
  boardsRead: z.number(),
  complete: completeField,
  unassigned: z.number().describe('Open items with no one on them.'),
  people: z.array(
    z.strictObject({
      userId: z.string(),
      name: z.string().nullable(),
      open: z.number().describe('Open items (not done) the person is on.'),
      overdue: z.number().describe('Of those, past their date.'),
      dueThisWeek: z.number().describe('Of those, due this week (not yet past).'),
      boards: z.number().describe('Boards the open items are on.'),
    }),
  ),
};

const deadlinesOutputShape = {
  from: z.string(),
  to: z.string(),
  boardsRead: z.number(),
  complete: completeField,
  count: z.number(),
  deadlines: z.array(
    z.strictObject({
      itemId: z.string(),
      name: z.string(),
      board: ref,
      group: z.string().nullable(),
      column: z.string().describe('The date or timeline column the day is from.'),
      due: z.string(),
      status: z.string().nullable(),
      people: z.array(z.string()).describe('User ids on the item.'),
      url: z.string().nullable(),
    }),
  ),
};

const searchOutputShape = {
  query: z.string(),
  boardsRead: z.number(),
  complete: completeField,
  boards: z.array(z.strictObject({ id: z.string(), name: z.string().nullable(), items: z.array(itemSchema), more: z.boolean() })),
};

const timeOutputShape = {
  from: z.string().nullable(),
  to: z.string().nullable(),
  boardsRead: z.number(),
  complete: completeField,
  totalSeconds: z.number(),
  totalHours: z.number(),
  people: z.array(z.strictObject({ userId: z.string(), name: z.string().nullable(), seconds: z.number(), hours: z.number() })),
  boards: z.array(z.strictObject({ id: z.string(), name: z.string().nullable(), seconds: z.number(), hours: z.number() })),
  items: z.array(
    z.strictObject({ itemId: z.string(), name: z.string(), boardId: z.string(), seconds: z.number(), running: z.boolean(), hours: z.number() }),
  ),
};

const boardIdsInput = z
  .array(numericId('Board id.'))
  .min(1)
  .max(MAX_BOARDS)
  .optional()
  .describe(`The boards to look in (at most ${MAX_BOARDS}); the ${MAX_BOARDS} most recently used when left out.`);

const COLUMN_TYPES = [
  'text',
  'long_text',
  'numbers',
  'status',
  'dropdown',
  'date',
  'timeline',
  'people',
  'checkbox',
  'email',
  'link',
  'phone',
  'rating',
  'hour',
  'tags',
  'location',
  'country',
  'world_clock',
  'week',
  'file',
  'board_relation',
  'dependency',
] as const;

const createItemRow = z.strictObject({
  boardId: numericId('Board id.'),
  groupId: groupIdSchema.optional(),
  name: nameSchema.describe('Item name.'),
  values: valuesSchema.optional(),
});
const updateItemRow = z.strictObject({
  itemId: numericId('Item id.'),
  boardId: numericId('The board the item is on.'),
  name: nameSchema.optional().describe('New name.'),
  values: valuesSchema.optional(),
});

const TOOLS: ToolDefinition[] = [
  defineTool({
    name: 'monday_search_capabilities',
    title: 'Search monday.com capabilities',
    description: 'Find the monday.com tools that fit a question, by words in their names and descriptions. Calls nothing at monday.com.',
    inputShape: {
      query: z.string().trim().max(200).optional().describe('Words to look for, e.g. "status" or "assign".'),
      limit: z.number().int().min(1).max(50).optional().describe('Most tools to list (default 20).'),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'monday.com tools that fit.',
    upstream: [],
    functions: [],
    handler: async (_client, input) => searchCapabilities(input),
  }),
  defineTool({
    name: 'monday_check_connection',
    title: 'Check monday.com connection',
    description: "Check that the token works: the token's user and account, and the API version in use.",
    inputShape: {},
    outputShape: connectionOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Checked the connection.',
    upstream: [read('me')],
    functions: [],
    handler: async (client, _input) => checkConnection(client, apiVersionOf(client)),
  }),
  defineTool({
    name: 'monday_list_workspaces',
    title: 'List workspaces',
    description: 'List the active workspaces the token can see.',
    inputShape: { limit: limitSchema(100, 50), page: pageSchema },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed workspaces.',
    upstream: [read('workspaces')],
    functions: [],
    handler: async (client, input) => listWorkspaces(client, input),
  }),
  defineTool({
    name: 'monday_list_boards',
    title: 'List boards',
    description:
      'List boards, most recently used first, optionally in one workspace: id, name, kind, workspace, item count and link. Subitem boards and docs are left out.',
    inputShape: {
      workspaceId: numericId('Only boards in this workspace.').optional(),
      includeArchived: z.boolean().optional().describe('Also archived boards (default false).'),
      limit: limitSchema(100, 50),
      page: pageSchema,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed boards.',
    upstream: [read('boards')],
    functions: [],
    handler: async (client, input) => listBoards(client, input),
  }),
  defineTool({
    name: 'monday_get_board',
    title: 'Get board',
    description:
      'One board: its groups, its columns (id, title, type, and the labels of each status column with which count as done) and its owners. Read it before changing items, to know the column ids.',
    inputShape: { boardId: numericId('Board id.') },
    outputShape: boardOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched board.',
    upstream: [read('board')],
    functions: [],
    handler: async (client, input) => getBoard(client, input),
  }),
  defineTool({
    name: 'monday_list_items',
    title: 'List items',
    description:
      'Items on a board with their column values, filtered by group, name, people, status labels and a date range (a date or timeline column), a page at a time. With more people, status or date columns on the board, name the column. For the next page give only cursor.',
    inputShape: {
      boardId: numericId('Board id. Leave out with cursor.').optional(),
      cursor: z
        .string()
        .trim()
        .min(1)
        .max(2000)
        .optional()
        .describe('The nextCursor of an earlier page (other filters are then not given).'),
      groupId: groupIdSchema.optional(),
      search: z.string().trim().min(1).max(200).optional().describe('Words in the item name.'),
      assignedTo: z.array(userRef).min(1).max(20).optional().describe('User ids, or "me", in a people column.'),
      peopleColumnId: columnKey.optional().describe('The people column for assignedTo (needed when the board has more than one).'),
      status: z
        .array(z.string().trim().min(1).max(100))
        .min(1)
        .max(20)
        .optional()
        .describe('Status labels, e.g. ["Working on it", "Stuck"].'),
      statusColumnId: columnKey.optional().describe('The status column for status (needed when the board has more than one).'),
      dueFrom: dateSchema.optional().describe('First day of a date range in the date column.'),
      dueTo: dateSchema.optional().describe('Last day of a date range in the date column.'),
      dateColumnId: columnKey
        .optional()
        .describe('The date or timeline column for dueFrom and dueTo (needed when the board has more than one); a timeline by its last day.'),
      limit: limitSchema(500, 50),
    },
    outputShape: itemsPageOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed items.',
    upstream: [read('itemsPage'), read('nextItemsPage'), read('boardColumns'), read('me'), read('userByEmail')],
    functions: [],
    check: input =>
      input.cursor !== undefined && Object.keys(input).some(key => key !== 'cursor' && key !== 'limit')
        ? 'Give cursor alone (with limit): the filters are part of the cursor.'
        : input.cursor === undefined && input.boardId === undefined
          ? 'Give boardId, or the nextCursor of an earlier page.'
          : undefined,
    handler: async (client, input) => listItems(client, input),
  }),
  defineTool({
    name: 'monday_get_item',
    title: 'Get item',
    description: 'One item: its column values, group and board, its subitems and its latest updates (comments).',
    inputShape: {
      itemId: numericId('Item id.'),
      updates: z.number().int().min(0).max(100).optional().describe('How many of the latest updates to include (default 5).'),
    },
    outputShape: itemDetailOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched item.',
    upstream: [read('item')],
    functions: [],
    handler: async (client, input) => getItem(client, input),
  }),
  defineTool({
    name: 'monday_my_items',
    title: 'My items',
    description: `The items the person is on in a people column, across the boards given or the ${MAX_BOARDS} most recently used, and the subitems the person is on in those boards (with the item each is under). Each has its earliest date or timeline day as due. Done items are left out unless includeDone.`,
    inputShape: {
      boardIds: boardIdsInput,
      includeDone: z.boolean().optional(),
      includeSubitems: z.boolean().optional().describe('Also subitems (default true).'),
      limit: limitSchema(500, 100),
    },
    outputShape: myItemsOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed my items.',
    upstream: [read('me'), read('userByEmail'), read('boards'), read('board'), read('boardColumns'), read('myItemsPage')],
    functions: [],
    handler: async (client, input) => myItems(client, input),
  }),
  defineTool({
    name: 'monday_workload',
    title: 'Workload per person',
    description: `Per person, across the boards given or the ${MAX_BOARDS} most recently used: open items, how many are past their date and how many are due this week, and on how many boards. For who has too much, or who can take more.`,
    inputShape: {
      boardIds: boardIdsInput,
      userIds: z.array(numericId('User id.')).min(1).max(50).optional().describe('Only these people.'),
    },
    outputShape: workloadOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Counted workload per person.',
    upstream: [read('boards'), read('board'), read('itemsPage'), read('usersByIds')],
    functions: [],
    handler: async (client, input) => workload(client, input),
  }),
  defineTool({
    name: 'monday_deadlines',
    title: 'Deadlines in a period',
    description: `The items due in a period (default this week, Monday to Sunday) across the boards given or the ${MAX_BOARDS} most recently used, by every date and timeline column (a timeline by its last day), earliest first. Done items are left out unless includeDone.`,
    inputShape: {
      boardIds: boardIdsInput,
      from: dateSchema.optional().describe('First day (default Monday this week).'),
      to: dateSchema.optional().describe('Last day (default Sunday this week).'),
      assignedTo: z.array(numericId('User id.')).min(1).max(50).optional().describe('Only items these people are on.'),
      includeDone: z.boolean().optional(),
    },
    outputShape: deadlinesOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed deadlines.',
    upstream: [read('boards'), read('board'), read('itemsPage')],
    functions: [],
    check: input =>
      input.from !== undefined && input.to !== undefined && String(input.to) < String(input.from) ? 'to is before from.' : undefined,
    handler: async (client, input) => deadlines(client, input),
  }),
  defineTool({
    name: 'monday_search_items',
    title: 'Search items across boards',
    description: `Items whose name holds the words, across the boards given or the ${MAX_BOARDS} most recently used, with their column values.`,
    inputShape: {
      query: z.string().trim().min(1).max(200).describe('Words in the item name.'),
      boardIds: boardIdsInput,
      limit: limitSchema(100, 25).describe('Items per board (default 25, at most 100).'),
    },
    outputShape: searchOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Searched items.',
    upstream: [read('boards'), read('board'), read('itemsPage')],
    functions: [],
    handler: async (client, input) => searchItems(client, input),
  }),
  defineTool({
    name: 'monday_time_report',
    title: 'Time report',
    description: `Time tracked in the time tracking columns of the boards given or the ${MAX_BOARDS} most recently used: per person (who started each session), per board and per item, in seconds and hours. With from and to only the time inside those days (UTC); a running timer counts up to now. Reads only.`,
    inputShape: {
      boardIds: boardIdsInput,
      from: dateSchema.optional().describe('First day (UTC).'),
      to: dateSchema.optional().describe('Last day (UTC).'),
    },
    outputShape: timeOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Made a time report.',
    upstream: [read('boards'), read('board'), read('timeItemsPage'), read('usersByIds')],
    functions: [],
    check: input =>
      input.from !== undefined && input.to !== undefined && String(input.to) < String(input.from) ? 'to is before from.' : undefined,
    handler: async (client, input) => timeReport(client, input),
  }),
  defineTool({
    name: 'monday_board_summary',
    title: 'Board summary',
    description: `How a board stands, counted from its items (up to ${SUMMARY_MAX_ITEMS}): items per group, per status label and per person, how many are done, and the items past their date (date or timeline column) that are not done.`,
    inputShape: { boardId: numericId('Board id.') },
    outputShape: summaryOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Summarised board.',
    upstream: [read('board'), read('itemsPage'), read('nextItemsPage')],
    functions: [],
    handler: async (client, input) => boardSummary(client, input),
  }),
  defineTool({
    name: 'monday_list_updates',
    title: 'List updates',
    description: 'The updates (comments) on an item, newest first, with their replies and who wrote them.',
    inputShape: { itemId: numericId('Item id.'), limit: limitSchema(100, 25), page: pageSchema },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed updates.',
    upstream: [read('updates')],
    functions: [],
    handler: async (client, input) => listUpdates(client, input),
  }),
  defineTool({
    name: 'monday_list_users',
    title: 'List users',
    description:
      'Users in the account, optionally found by name or email: id, name, email, title, status and teams. Use the id to assign people.',
    inputShape: {
      name: z.string().trim().min(1).max(100).optional().describe('Part of the name.'),
      email: z.string().trim().email().max(254).optional(),
      limit: limitSchema(1000, 100),
      page: pageSchema,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed users.',
    upstream: [read('users')],
    functions: [],
    handler: async (client, input) => listUsers(client, input),
  }),
  defineTool({
    name: 'monday_list_teams',
    title: 'List teams',
    description: 'Teams in the account with their members.',
    inputShape: {},
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed teams.',
    upstream: [read('teams')],
    functions: [],
    handler: async (client, _input) => listTeams(client),
  }),
  defineTool({
    name: 'monday_board_activity',
    title: 'Board activity',
    description: "What happened on a board in a period: the board's activity log (who changed what and when), newest first.",
    inputShape: {
      boardId: numericId('Board id.'),
      from: dateSchema.optional().describe('First day (UTC).'),
      to: dateSchema.optional().describe('Last day (UTC).'),
      limit: limitSchema(500, 50),
      page: pageSchema,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Read board activity.',
    upstream: [read('activity')],
    functions: [],
    check: input =>
      input.from !== undefined && input.to !== undefined && String(input.to) < String(input.from) ? 'to is before from.' : undefined,
    handler: async (client, input) => boardActivity(client, input),
  }),
  defineTool({
    name: 'monday_create_item',
    title: 'Create item',
    description: `Create an item on a board, optionally in a group and with column values. ${ACT_AS_NOTE} ${WRITE_NOTE}`,
    inputShape: {
      boardId: numericId('Board id.'),
      groupId: groupIdSchema.optional(),
      name: nameSchema.describe('Item name.'),
      values: valuesSchema.optional(),
      createLabelsIfMissing: labelsFlag,
    },
    annotations: CREATE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created item.',
    upstream: [read('userByEmail'), read('me'), read('boardColumns'), write('createItem')],
    functions: [],
    handler: async (client, input) => createItem(client, input),
  }),
  defineTool({
    name: 'monday_update_item',
    title: 'Change item',
    description: `Change an item's name and column values (status, people, dates, numbers, text and more) in one change. ${ACT_AS_NOTE} ${WRITE_NOTE}`,
    inputShape: {
      itemId: numericId('Item id.'),
      boardId: numericId('The board the item is on (read when left out).').optional(),
      name: nameSchema.optional().describe('New name.'),
      values: valuesSchema.optional(),
      createLabelsIfMissing: labelsFlag,
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Changed item.',
    upstream: [read('userByEmail'), read('me'), read('itemContext'), read('itemContextAs'), read('boardColumns'), write('changeValues')],
    functions: [],
    check: input => (input.name === undefined && input.values === undefined ? 'Give a new name or at least one column value.' : undefined),
    handler: async (client, input) => updateItem(client, input),
  }),
  defineTool({
    name: 'monday_set_status',
    title: 'Set status',
    description: `Set an item's status to one of the labels of the board's status column. Two requests to monday.com: one to read the item's board, one to change it. ${ACT_AS_NOTE} ${WRITE_NOTE}`,
    inputShape: {
      itemId: numericId('Item id.'),
      label: z.string().trim().min(1).max(100).describe('The status label, e.g. "Done".'),
      columnId: columnKey.optional().describe('The status column (needed when the board has more than one).'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Set status.',
    upstream: [read('itemContext'), read('itemContextAs'), write('changeValues')],
    functions: [],
    handler: async (client, input) => setStatus(client, input),
  }),
  defineTool({
    name: 'monday_assign_item',
    title: 'Assign item',
    description: `Add people to an item's people column, take them off, or replace who is on it. "me" is the person. ${ACT_AS_NOTE} ${WRITE_NOTE}`,
    inputShape: {
      itemId: numericId('Item id.'),
      userIds: z.array(userRef).max(50).describe('User ids, or "me". Empty with mode replace clears the column.'),
      columnId: columnKey.optional().describe('The people column (needed when the board has more than one).'),
      mode: z.enum(['add', 'remove', 'replace']).optional().describe('add (default), remove or replace.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Assigned item.',
    upstream: [read('itemContext'), read('itemContextAs'), read('me'), write('changeValues')],
    functions: [],
    check: input =>
      Array.isArray(input.userIds) && input.userIds.length === 0 && input.mode !== 'replace' ? 'Give at least one user id.' : undefined,
    handler: async (client, input) => assignItem(client, input),
  }),
  defineTool({
    name: 'monday_move_item_to_group',
    title: 'Move item to group',
    description: `Move an item to another group on its board. ${ACT_AS_NOTE} ${WRITE_NOTE}`,
    inputShape: { itemId: numericId('Item id.'), groupId: groupIdSchema },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Moved item.',
    upstream: [read('userByEmail'), write('moveToGroup')],
    functions: [],
    handler: async (client, input) => moveItemToGroup(client, input),
  }),
  defineTool({
    name: 'monday_create_subitem',
    title: 'Create subitem',
    description: `Create a subitem under an item, optionally with column values (checked against an existing subitem's board). ${ACT_AS_NOTE} ${WRITE_NOTE}`,
    inputShape: {
      parentItemId: numericId('The parent item id.'),
      name: nameSchema.describe('Subitem name.'),
      values: valuesSchema.optional(),
      createLabelsIfMissing: labelsFlag,
    },
    annotations: CREATE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created subitem.',
    upstream: [read('userByEmail'), read('me'), read('item'), read('itemContext'), write('createSubitem')],
    functions: [],
    handler: async (client, input) => createSubitem(client, input),
  }),
  defineTool({
    name: 'monday_add_update',
    title: 'Add update',
    description: `Write an update (comment) on an item, or a reply to an update. It stands in the name of the token's user. ${ACT_AS_NOTE} ${WRITE_NOTE}`,
    inputShape: { itemId: numericId('Item id.'), body: updateBody, replyTo: numericId('The update to reply to.').optional() },
    annotations: CREATE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Added update.',
    upstream: [read('userByEmail'), write('createUpdate')],
    functions: [],
    handler: async (client, input) => addUpdate(client, input),
  }),
  defineTool({
    name: 'monday_edit_update',
    title: 'Edit update',
    description: `Change the text of an update: only the person's own (with a person from the host, one the person wrote; without, one the token's user wrote). ${ACT_AS_NOTE} ${WRITE_NOTE}`,
    inputShape: { updateId: numericId('Update id.'), body: updateBody },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Edited update.',
    upstream: [read('userByEmail'), read('updateAuthor'), write('editUpdate')],
    functions: [],
    handler: async (client, input) => editUpdate(client, input),
  }),
  defineTool({
    name: 'monday_delete_update',
    title: 'Delete update',
    description: `Delete an update (comment). It cannot be brought back. ${ACT_AS_NOTE} ${WRITE_NOTE}`,
    inputShape: { updateId: numericId('Update id.') },
    annotations: DELETE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Deleted update.',
    upstream: [read('userByEmail'), write('deleteUpdate')],
    functions: [],
    handler: async (client, input) => deleteUpdate(client, input),
  }),
  defineTool({
    name: 'monday_archive_item',
    title: 'Archive item',
    description: `Archive an item. It can be restored from the board's archive in monday.com. ${ACT_AS_NOTE} ${WRITE_NOTE}`,
    inputShape: { itemId: numericId('Item id.') },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Archived item.',
    upstream: [read('userByEmail'), write('archiveItem')],
    functions: [],
    handler: async (client, input) => archiveItem(client, input),
  }),
  defineTool({
    name: 'monday_delete_item',
    title: 'Delete item',
    description: `Delete an item, with its updates and history. Prefer archive_item. ${ACT_AS_NOTE} ${WRITE_NOTE}`,
    inputShape: { itemId: numericId('Item id.') },
    annotations: DELETE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Deleted item.',
    upstream: [read('userByEmail'), write('deleteItem')],
    functions: [],
    handler: async (client, input) => deleteItem(client, input),
  }),
  defineTool({
    name: 'monday_duplicate_item',
    title: 'Duplicate item',
    description: `Make a copy of an item on its board, optionally with its updates. ${ACT_AS_NOTE} ${WRITE_NOTE}`,
    inputShape: {
      itemId: numericId('Item id.'),
      boardId: numericId('The board the item is on (read when left out).').optional(),
      withUpdates: z.boolean().optional(),
    },
    annotations: CREATE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Duplicated item.',
    upstream: [read('userByEmail'), read('itemContext'), read('itemContextAs'), write('duplicateItem')],
    functions: [],
    handler: async (client, input) => duplicateItem(client, input),
  }),
  defineTool({
    name: 'monday_create_group',
    title: 'Create group',
    description: `Create a group on a board (a phase, a week, a sprint). ${ACT_AS_NOTE} ${WRITE_NOTE}`,
    inputShape: { boardId: numericId('Board id.'), name: nameSchema.describe('Group name.') },
    annotations: CREATE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created group.',
    upstream: [read('userByEmail'), write('createGroup')],
    functions: [],
    handler: async (client, input) => createGroup(client, input),
  }),
  defineTool({
    name: 'monday_create_board',
    title: 'Create board',
    description: `Create a board, empty or from a template, in a workspace. ${ACT_AS_NOTE} ${WRITE_NOTE}`,
    inputShape: {
      name: nameSchema.describe('Board name.'),
      kind: z.enum(['public', 'private', 'share']).optional().describe('public (default), private or share.'),
      workspaceId: numericId('The workspace (the main workspace when left out).').optional(),
      templateId: numericId('A board template id, or a board to copy the structure of.').optional(),
      description: z.string().trim().max(2000).optional(),
    },
    annotations: CREATE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created board.',
    upstream: [read('userByEmail'), write('createBoard')],
    functions: [],
    handler: async (client, input) => createBoard(client, input),
  }),
  defineTool({
    name: 'monday_create_column',
    title: 'Create column',
    description: `Add a column to a board. ${ACT_AS_NOTE} ${WRITE_NOTE}`,
    inputShape: {
      boardId: numericId('Board id.'),
      title: z.string().trim().min(1).max(255),
      type: z.enum(COLUMN_TYPES),
      description: z.string().trim().max(1000).optional(),
    },
    annotations: CREATE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created column.',
    upstream: [read('userByEmail'), write('createColumn')],
    functions: [],
    handler: async (client, input) => createColumn(client, input),
  }),
  defineTool({
    name: 'monday_notify_user',
    title: 'Notify user',
    description: `Send a user a monday.com notification about an item, from the token's user. ${ACT_AS_NOTE} ${WRITE_NOTE}`,
    inputShape: {
      userId: numericId('The user to notify.'),
      itemId: numericId('The item it is about.'),
      text: z.string().trim().min(1).max(1000),
    },
    annotations: CREATE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Sent notification.',
    upstream: [read('userByEmail'), write('notify')],
    functions: [],
    handler: async (client, input) => notifyUser(client, input),
  }),
  defineTool({
    name: 'monday_create_items',
    title: 'Create items',
    description: `Create up to ${BATCH_LIMIT} items in one call, on one or more boards. ${BATCH_NOTE} ${ACT_AS_NOTE} ${WRITE_NOTE}`,
    inputShape: { items: batchItems(createItemRow, BATCH_LIMIT) },
    outputShape: batchOutputShape(),
    annotations: CREATE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created items.',
    upstream: [read('userByEmail'), read('me'), read('boardColumns'), write('createItem')],
    batch: { maxItems: BATCH_LIMIT, itemLogFields: ['boardId', 'groupId'] },
    functions: [],
    handler: async (client, input) => createItems(client, input),
  }),
  defineTool({
    name: 'monday_update_items',
    title: 'Change items',
    description: `Change the name and column values of up to ${BATCH_LIMIT} items in one call (for example set many statuses or dates at once). ${BATCH_NOTE} ${ACT_AS_NOTE} ${WRITE_NOTE}`,
    inputShape: { items: batchItems(updateItemRow, BATCH_LIMIT) },
    outputShape: batchOutputShape(),
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Changed items.',
    upstream: [read('userByEmail'), read('me'), read('boardColumns'), write('changeValues')],
    batch: { maxItems: BATCH_LIMIT, itemLogFields: ['itemId', 'boardId'] },
    functions: [],
    handler: async (client, input) => updateItems(client, input),
  }),
];

/**
 * The tools, with the requests the board guard sends for a person under the shared key (src/monday/board-guard.ts)
 * added to each tool's declared requests.
 */
export const MONDAY_TOOLS: ToolDefinition[] = TOOLS.map(tool => {
  const declared = new Set(tool.upstream.map(op => op.operation));
  const extra = guardOperationsFor([...declared]).filter(op => !declared.has(op));
  return extra.length === 0 ? tool : { ...tool, upstream: [...tool.upstream, ...extra.map(read)] };
});

/** The answer of a batch tool, as its handler returns it (src/batch.ts). */
export function asBatchOutcome(tool: ToolDefinition, data: unknown): BatchOutcome | undefined {
  if (!tool.batch || typeof data !== 'object' || data === null) return undefined;
  const outcome = data as Partial<BatchOutcome>;
  return Array.isArray(outcome.items) && typeof outcome.total === 'number' ? (outcome as BatchOutcome) : undefined;
}

/** Lowercase words of a text, letters and digits only. */
function words(text: string): string[] {
  return text.normalize('NFC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(word => word.length >= 2);
}

/** The tools whose name, title or description share a word with the query, best first; all tools when none fits. */
export function searchCapabilities(input: { query?: string; limit?: number }) {
  const limit = input.limit ?? 20;
  const asked = words(input.query ?? '');
  const tools = MONDAY_TOOLS.filter(tool => tool.name !== 'monday_search_capabilities' && !isToolDisabled(tool.name));
  const scored = tools.map((tool, order) => {
    // A word in the name or title weighs more than one in the description.
    const named = words(`${tool.name.replace(/_/g, ' ')} ${tool.title}`);
    const described = words(tool.description);
    const fits = (own: string[], word: string) => own.some(o => o === word || (o.length >= 4 && word.startsWith(o)));
    const score = asked.reduce((sum, word) => sum + (fits(named, word) ? 2 : fits(described, word) ? 1 : 0), 0);
    return { tool, order, score };
  });
  const hits = scored.filter(entry => entry.score > 0).sort((a, b) => b.score - a.score || a.order - b.order);
  const listed = asked.length === 0 || hits.length === 0 ? scored : hits;
  return {
    query: input.query ?? '',
    ...(asked.length > 0 && hits.length === 0 ? { note: 'Nothing fitted; every tool is listed.' } : {}),
    tools: listed.slice(0, limit).map(({ tool }) => ({ name: tool.name, title: tool.title, description: tool.description })),
  };
}

export function findTool(name: string): ToolDefinition | undefined {
  return MONDAY_TOOLS.find(tool => tool.name === name);
}

/** Validate the tool policy environment. Cheap; runs for every server instance. */
export function validateToolConfig(): void {
  validatePolicyConfig(MONDAY_TOOLS.map(tool => tool.name));
}

/**
 * Startup checks for entry points (transports, gateway): tool policy plus a
 * writable audit log. The audit check is not repeated per HTTP request, so
 * read tools keep working if the log becomes unwritable later; write tools
 * then fail closed when their start record cannot be written.
 */
export function validateStartupConfig(): void {
  validateToolConfig();
  assertAuditLogWritable();
}

/** Tools enabled on this instance (MONDAY_DISABLED_TOOLS removes them entirely). */
export function enabledTools(): ToolDefinition[] {
  return MONDAY_TOOLS.filter(tool => !isToolDisabled(tool.name));
}

export function registerTools(server: McpServer, client: RedactingClient): void {
  validateToolConfig();
  for (const tool of enabledTools()) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
        annotations: tool.annotations,
      },
      async (input: Record<string, unknown>) => {
        try {
          // In a scope with this server's redactor, like a gateway call: audit records and context are redacted.
          return mcpToolResult(tool, await runInCallScope({ redactor: client.redactor }, () => executeTool(tool, client, input)));
        } catch (error) {
          // Central redaction with this instance's secrets: no error text reaches the client unredacted.
          return {
            isError: true,
            content: [{ type: 'text' as const, text: formatUnknownError(error, client.redactor) }],
          };
        }
      },
    );
  }
}

/** Optional call context supplied by an embedding host. */
export interface CallContext {
  /** Caller identity, recorded in audit events. */
  caller?: string;
  /** Request id to reuse in audit events, for correlation with the host's own log. */
  requestId?: string;
  /**
   * Gateway only: the person to act as, as the host verified them (src/act-as.ts). Never written to audit events.
   * Without it the call runs as the key's own user.
   */
  actAs?: ActAs;
}

function contextString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  // Redacted before it is cut short: a cut key would no longer match the redactor.
  const trimmed = redactInScope(value).trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

/** Normalise a host-supplied context; malformed values are ignored. */
export function normaliseCallContext(context: unknown): { requestId: string; caller?: string } {
  const value = (context && typeof context === 'object' ? context : {}) as Record<string, unknown>;
  return {
    requestId: contextString(value.requestId, 200) ?? newRequestId(),
    caller: contextString(value.caller, 320),
  };
}

/**
 * Run one validated tool call through the instance policy and the audit
 * log. Used by both the MCP server and the gateway entry point.
 */
export async function executeTool(
  tool: ToolDefinition,
  client: RedactingClient,
  input: Record<string, unknown>,
  context?: CallContext,
): Promise<unknown> {
  const { requestId, caller } = normaliseCallContext(context);
  // A batch is audited as one call with its number of rows; the outcome per row goes in the finish record as counts.
  const rows = tool.batch && Array.isArray(input.items) ? input.items.length : undefined;
  const target = rows === undefined ? auditTarget(input) : { ...auditTarget(input), items: rows };
  const { redactor } = client;

  const policy = checkToolPolicy(tool.name, tool.annotations.readOnlyHint);
  const refusal = policy.allowed ? tool.check?.(input) : undefined;
  if (refusal !== undefined) {
    await writeAuditEvent({ requestId, tool: tool.name, caller, action: 'rejected', target, reason: 'invalid input' }, { redactor });
    throw new NotSentError(`Refused: ${refusal} Nothing was sent.`);
  }
  const inputPolicy = policy.allowed ? checkInputPolicy(tool.name, input) : policy;
  if (!inputPolicy.allowed) {
    await writeAuditEvent(
      { requestId, tool: tool.name, caller, action: 'policy_denied', target, reason: inputPolicy.reason },
      { redactor },
    );
    throw new Error(inputPolicy.reason);
  }

  // Write tools fail closed: no write runs without its start record.
  await writeAuditEvent(
    { requestId, tool: tool.name, caller, action: 'start', target, reason: policy.reason },
    { required: !tool.annotations.readOnlyHint, redactor },
  );
  const startedAt = performance.now();

  try {
    const handlerClient = tool.annotations.readOnlyHint ? readOnlyClient(client, tool.name) : client;
    const result = await tool.handler(handlerClient, input as never);
    const batch = asBatchOutcome(tool, result);
    await writeAuditEvent({
      requestId,
      tool: tool.name,
      caller,
      action: 'finish',
      target: batch ? { ...target, ok: batch.ok, failed: batch.failed, unknown: batch.unknown } : target,
      status: batch && batchChangedNothing(batch) ? 'error' : 'ok',
      durationMs: Math.round(performance.now() - startedAt),
    }, { redactor });
    return result;
  } catch (error) {
    await writeAuditEvent({
      requestId,
      tool: tool.name,
      caller,
      action: 'error',
      target,
      status: 'error',
      durationMs: Math.round(performance.now() - startedAt),
      error,
    }, { redactor });
    throw error;
  }
}

const MAX_REJECTED_FIELDS = 20;
const MAX_REJECTED_FIELD_LENGTH = 64;

/** Audit a call rejected before execution (unknown tool or invalid input); field names only. */
export async function auditRejectedCall(
  toolName: string,
  input: unknown,
  reason: string,
  context?: unknown,
): Promise<void> {
  const { requestId, caller } = normaliseCallContext(context);
  const fields =
    input && typeof input === 'object' && !Array.isArray(input)
      ? Object.keys(input)
          .sort()
          .slice(0, MAX_REJECTED_FIELDS)
          .map(key => redactInScope(key).slice(0, MAX_REJECTED_FIELD_LENGTH))
      : [];
  await writeAuditEvent({
    requestId,
    tool: redactInScope(toolName).slice(0, 100),
    caller,
    action: 'rejected',
    target: { fields },
    reason: redactInScope(reason).slice(0, 200),
  });
}

/** Compact JSON (no pretty-printing): indentation only costs tokens. */
export function compactJson(data: unknown): string {
  return JSON.stringify(data ?? null);
}

/** In front of an answer that did not fit the tool's fixed form: the call went through, the data is below as text. */
export const OUTPUT_NOT_IN_FORM_NOTE =
  "The call succeeded, but the answer did not match the tool's declared output form, so it is given as text only below. Do not repeat the call.";

/**
 * The MCP result of a successful call. A tool with a fixed form returns its data as structuredContent too, after
 * checking it against the form; the JSON text stays first for clients that read only text. An answer that does not fit
 * is never refused: it goes on as text only, behind a note that the call succeeded, marked as an error for the protocol
 * only, because a client that has the form refuses a successful answer without structuredContent (and so does the
 * SDK's own server).
 */
export function mcpToolResult(tool: ToolDefinition, data: unknown) {
  const content: Array<{ type: 'text'; text: string }> = [{ type: 'text', text: compactJson(data) }];
  // A batch says first what happened to its rows (src/batch.ts). It is an error only when every row certainly failed.
  const batch = asBatchOutcome(tool, data);
  if (batch) {
    content.unshift({ type: 'text', text: batchSummary(batch) });
    if (batchChangedNothing(batch)) {
      if (tool.returnsUpstreamContent) content.push({ type: 'text', text: UNTRUSTED_RESULT_NOTE });
      return { isError: true, content };
    }
  }
  if (tool.returnsUpstreamContent) {
    content.push({ type: 'text', text: UNTRUSTED_RESULT_NOTE });
  }
  if (!tool.outputSchema) return { content };
  if (!tool.outputSchema.safeParse(data).success) {
    return { isError: true, content: [{ type: 'text' as const, text: OUTPUT_NOT_IN_FORM_NOTE }, ...content] };
  }
  return { content, structuredContent: data as Record<string, unknown> };
}
