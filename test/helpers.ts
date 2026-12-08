import { readFileSync } from 'node:fs';
import { vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MondayClient } from '../src/monday/client.js';
import { createMondayGateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';

/** The documented API address; tests never reach it (every fetch is a stand-in). */
export const BASE = 'https://api.monday.com';
export const GQL = `${BASE}/v2`;

export type Stub = { status?: number; body?: unknown; raw?: string };

/** The operation name of a GraphQL request (Item, ChangeValues, ...), or undefined. */
export function opName(init?: RequestInit): string | undefined {
  try {
    const body = JSON.parse(String(init?.body ?? '')) as { query?: string };
    return /^(?:query|mutation) (\w+)/.exec(body.query ?? '')?.[1];
  } catch {
    return undefined;
  }
}

/** The variables of a GraphQL request. */
export function vars(init?: RequestInit): Record<string, unknown> {
  try {
    return (JSON.parse(String(init?.body ?? '')) as { variables?: Record<string, unknown> }).variables ?? {};
  } catch {
    return {};
  }
}

/** Whether a request was a write (a GraphQL mutation). */
export function isMutation(init?: RequestInit): boolean {
  try {
    return /^mutation /.test((JSON.parse(String(init?.body ?? '')) as { query?: string }).query ?? '');
  } catch {
    return false;
  }
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/**
 * A fetch stand-in keyed by GraphQL operation name (`Item`, `ChangeValues`).
 * A stub body without `data` or `errors` is wrapped in `{ data }`. An
 * unknown operation answers 404.
 */
/**
 * The board guard's answer (src/monday/board-guard.ts) when a test gives none: every board or item asked for is on a
 * public board in an open workspace, and the person asked for is an active member.
 */
export function guardAnswer(init?: RequestInit): Record<string, unknown> | undefined {
  const op = opName(init);
  if (op !== 'GuardBoards' && op !== 'GuardItems') return undefined;
  const variables = (JSON.parse(String(init?.body ?? '{}')) as { variables?: { ids?: string[]; emails?: string[] } }).variables ?? {};
  const board = (id: string) => ({ id, board_kind: 'public', workspace: { id: '501', kind: 'open' }, subscribers: [], team_subscribers: [] });
  const users = (variables.emails ?? []).map(email => ({ id: '11', email, status: 'ACTIVE', is_guest: false, is_view_only: false }));
  return op === 'GuardBoards'
    ? { boards: (variables.ids ?? []).map(board), users }
    : { items: (variables.ids ?? []).map(id => ({ id, board: board('1001') })), users };
}

export function stubFetch(routes: Record<string, Stub>) {
  return vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
    const key = opName(init) ?? '';
    const guard = routes[key] ? undefined : guardAnswer(init);
    if (guard) return jsonResponse({ data: guard }, 200);
    const stub = routes[key];
    if (!stub) return jsonResponse({ errors: [{ message: `no stub for ${key}` }] }, 404);
    if (stub.raw !== undefined) {
      return new Response(stub.raw, { status: stub.status ?? 200, headers: { 'content-type': 'text/plain' } });
    }
    const body = stub.body as Record<string, unknown> | undefined;
    const wrapped = body && typeof body === 'object' && ('data' in body || 'errors' in body) ? body : { data: body };
    return jsonResponse(wrapped, stub.status ?? 200);
  });
}

// ---------------------------------------------------------------------------
// Answers in the form monday.com documents (invented names and ids)

export const STATUS_SETTINGS = { labels: { '0': 'Working on it', '1': 'Done', '2': 'Stuck' }, done_colors: [1] };

export const COLUMNS = [
  { id: 'name', title: 'Name', type: 'name', settings: {} },
  { id: 'status', title: 'Status', type: 'status', settings: STATUS_SETTINGS },
  { id: 'person', title: 'Owner', type: 'people', settings: {} },
  { id: 'date4', title: 'Due date', type: 'date', settings: {} },
  { id: 'numbers', title: 'Hours', type: 'numbers', settings: {} },
  { id: 'text', title: 'Notes', type: 'text', settings: {} },
  { id: 'formula', title: 'Total', type: 'formula', settings: {} },
];

export function boardData(id = '1001') {
  return {
    boards: [
      {
        id,
        name: 'Website relaunch',
        description: null,
        state: 'active',
        type: 'board',
        board_kind: 'public',
        workspace_id: '501',
        items_count: 3,
        updated_at: '2026-12-01T09:00:00Z',
        url: `https://example-co.monday.com/boards/${id}`,
        owners: [{ id: '11', name: 'Anna Berg' }],
        columns: COLUMNS,
        groups: [
          { id: 'topics', title: 'This week', color: '#579bfc', position: '1', archived: false },
          { id: 'group_done', title: 'Done', color: '#00c875', position: '2', archived: false },
        ],
      },
    ],
  };
}

export function columnsData(id = '1001') {
  return { boards: [{ id, columns: COLUMNS }] };
}

export function itemData(
  id: string,
  name: string,
  options: { status?: string; done?: boolean; people?: string[]; date?: string | null; group?: string; state?: string } = {},
) {
  return {
    id,
    name,
    state: options.state ?? 'active',
    created_at: '2026-11-20T08:00:00Z',
    updated_at: '2026-12-01T10:00:00Z',
    url: `https://example-co.monday.com/boards/1001/pulses/${id}`,
    group: { id: options.group ?? 'topics', title: options.group === 'group_done' ? 'Done' : 'This week' },
    board: { id: '1001', name: 'Website relaunch' },
    column_values: [
      {
        id: 'status',
        type: 'status',
        text: options.status ?? 'Working on it',
        value: '{"index":0}',
        column: { title: 'Status' },
        index: 0,
        label: options.status ?? 'Working on it',
        is_done: options.done ?? false,
      },
      {
        id: 'person',
        type: 'people',
        text: (options.people ?? []).length > 0 ? 'Anna Berg' : '',
        value: null,
        column: { title: 'Owner' },
        persons_and_teams: (options.people ?? []).map(person => ({ id: person, kind: 'person' })),
      },
      {
        id: 'date4',
        type: 'date',
        text: options.date ?? '',
        value: null,
        column: { title: 'Due date' },
        date: options.date ?? null,
        time: null,
      },
      { id: 'formula', type: 'formula', text: null, value: null, column: { title: 'Total' }, display_value: '12' },
    ],
  };
}

/** The answer to ItemContext: an item with its board's columns and its column values (people kept). */
export function itemContextData(item: { id: string; column_values: unknown[] }, columns: unknown[] = COLUMNS, boardId = '1001') {
  const access = { board_kind: 'public', workspace: { id: '501', kind: 'open' }, subscribers: [], team_subscribers: [] };
  return { items: [{ id: item.id, board: { id: boardId, ...access, columns }, column_values: item.column_values }] };
}

/** The answer to ItemContextAs: ItemContext and the person's user. */
export function itemContextAsData(item: { id: string; column_values: unknown[] }, user: Record<string, unknown>, columns: unknown[] = COLUMNS) {
  return { ...itemContextData(item, columns), users: [{ status: 'ACTIVE', is_guest: false, is_view_only: false, ...user }] };
}

export function itemsPageData(items: unknown[], cursor: string | null = null) {
  return { boards: [{ items_page: { cursor, items } }] };
}

export const ME = {
  me: { id: '11', name: 'Anna Berg', email: 'anna@example-co.test', account: { id: '77', name: 'Example Co', slug: 'example-co' } },
};

// ---------------------------------------------------------------------------

/** The token in tests: plainly fake. */
export const TEST_TOKEN = 'fake-monday-token-aaaabbbbcccc'; // gitleaks:allow

export function makeClient(fetchImpl: unknown) {
  return new MondayClient({ apiKey: TEST_TOKEN, fetchImpl: fetchImpl as typeof fetch });
}

export async function connect(routes: Record<string, Stub> = {}) {
  const fetchImpl = stubFetch(routes);
  const server = createServer({ client: makeClient(fetchImpl) });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);
  return { mcpClient, fetchImpl };
}

export function gateway(routes: Record<string, Stub> = {}, policy?: Parameters<typeof createMondayGateway>[0]['policy']) {
  const fetchImpl = stubFetch(routes);
  const gw = createMondayGateway({
    apiKey: 'tttt-gggg-wwww-vvvv-1',
    fetchImpl: fetchImpl as unknown as typeof fetch,
    ...(policy ? { policy } : {}),
  });
  return { gw, fetchImpl };
}

export function texts(result: unknown): string[] {
  return (((result as { content?: unknown }).content ?? []) as Array<{ text: string }>).map(c => c.text);
}

export function auditLines(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as Record<string, unknown>);
}

/** Answers for the requests the common calls make: get_item on any id, create_item and update_item on board 1001. */
export const STANDARD_ROUTES: Record<string, Stub> = {
  Item: { body: { items: [{ ...itemData('2001', 'n'), parent_item: null, subitems: [], updates: [] }] } },
  ItemContext: { body: itemContextData(itemData('2001', 'n')) },
  BoardColumns: { body: columnsData() },
  CreateItem: { body: { create_item: itemData('2002', 'n') } },
  ChangeValues: { body: { change_multiple_column_values: itemData('2001', 'n') } },
  Me: { body: ME },
};

/** The standard answer to one request (see STANDARD_ROUTES), for a stand-in fetch written in a test. */
export function standardAnswer(init?: RequestInit): Response {
  const guard = guardAnswer(init);
  if (guard) return new Response(JSON.stringify({ data: guard }), { status: 200, headers: { 'content-type': 'application/json' } });
  const stub = STANDARD_ROUTES[opName(init) ?? ''];
  return new Response(JSON.stringify(stub ? { data: stub.body } : { errors: [{ message: 'no stub' }] }), {
    status: stub ? 200 : 404,
    headers: { 'content-type': 'application/json' },
  });
}

/** An answer for every document the server sends, in the form monday.com documents (invented data). */
export const UNIVERSAL_ROUTES: Record<string, Stub> = {
  ...STANDARD_ROUTES,
  UserByEmail: { body: { users: [{ id: '11', email: 'anna@example-co.test', status: 'ACTIVE', is_guest: false, is_view_only: false }] } },
  ItemContextAs: { body: itemContextAsData(itemData('2001', 'n'), { id: '11', email: 'anna@example-co.test' }) },
  Workspaces: { body: { workspaces: [{ id: '501', name: 'Projects', kind: 'open', description: null, state: 'active' }] } },
  Boards: {
    body: {
      boards: [
        { id: '1001', name: 'Website relaunch', type: 'board', board_kind: 'public', workspace_id: '501', items_count: 3, url: null, state: 'active' },
      ],
    },
  },
  Board: { body: boardData() },
  ItemsPage: { body: itemsPageData([itemData('2001', 'n', { people: ['11'], date: '2026-01-05' })]) },
  MyItemsPage: { body: itemsPageData([{ ...itemData('2001', 'n', { people: ['11'], date: '2026-01-05' }), parent_item: null }]) },
  TimeItemsPage: { body: itemsPageData([]) },
  UsersByIds: { body: { users: [{ id: '11', name: 'Anna Berg' }] } },
  NextItemsPage: { body: { next_items_page: { cursor: null, items: [itemData('2003', 'm')] } } },
  Updates: { body: { items: [{ id: '2001', name: 'n', updates: [{ id: '3001', text_body: 'ok', created_at: '2026-12-02T09:00:00Z', creator: { id: '11', name: 'Anna Berg' }, replies: [] }] }] } },
  Users: { body: { users: [{ id: '11', name: 'Anna Berg', email: 'anna@example-co.test', title: null, status: 'ACTIVE', teams: [] }] } },
  Teams: { body: { teams: [{ id: '7', name: 'Design', users: [{ id: '11', name: 'Anna Berg' }] }] } },
  Activity: {
    body: {
      boards: [
        { id: '1001', name: 'Website relaunch', activity_logs: [{ id: 'a1', event: 'update_column_value', entity: 'pulse', created_at: '17648448000000000', user_id: '11', data: '{}' }] },
      ],
    },
  },
  CreateSubitem: { body: { create_subitem: { id: '2101', name: 'n', url: null, board: { id: '1002' } } } },
  MoveToGroup: { body: { move_item_to_group: { id: '2001', group: { id: 'group_done', title: 'Done' } } } },
  ArchiveItem: { body: { archive_item: { id: '2001', state: 'archived' } } },
  DeleteItem: { body: { delete_item: { id: '2001' } } },
  DuplicateItem: { body: { duplicate_item: { id: '2004', name: 'n (copy)' } } },
  CreateUpdate: { body: { create_update: { id: '3002', created_at: '2026-12-08T09:00:00Z' } } },
  EditUpdate: { body: { edit_update: { id: '3002' } } },
  DeleteUpdate: { body: { delete_update: { id: '3002' } } },
  CreateGroup: { body: { create_group: { id: 'new_group', title: 'Week 50' } } },
  CreateBoard: { body: { create_board: { id: '1005', name: 'New board', url: null } } },
  CreateColumn: { body: { create_column: { id: 'text9', title: 'Notes', type: 'text' } } },
  Notify: { body: { create_notification: { text: 'ok' } } },
};
