import { ActAsRefusedError } from '../act-as.js';
import { runBatch, type BatchOutcome } from '../batch.js';
import { certainlyNotMade, formatUnknownError, NotSentError } from '../errors.js';
import type { UpstreamClient } from './client.js';
import { currentActAs, redactInScope } from './policy.js';
import {
  asksForMe,
  columnValuesJson,
  findColumn,
  idOf,
  isIsoDate,
  obj,
  statusLabels,
  str,
  toColumn,
  toItem,
  toItems,
  type BoardColumn,
  type ColumnOut,
  type ColumnValueInput,
  type Item,
} from './values.js';

/**
 * The tools' work against the monday.com API. Every request is one of the
 * fixed documents in documents.ts. Values given for columns are checked
 * against the board's columns before anything is sent (values.ts).
 */

type Data = Record<string, unknown>;

function first(list: unknown): Data | undefined {
  return Array.isArray(list) && list.length > 0 ? obj(list[0]) : undefined;
}

const NO_BOARD = 'Refused: monday.com did not find that board, or the token has no access to it; nothing was sent.';
const NO_ITEM = 'Refused: monday.com did not find that item, or the token has no access to it; nothing was sent.';

// ---------------------------------------------------------------------------
// The person

/**
 * The monday.com user id of the person the call is made for. With an `actAs`
 * from the host: the one active user with that email (exact, case-insensitive
 * match) who is a member or an admin, else ActAsRefusedError('no_user'). A
 * viewer or a guest counts as no user: in monday.com a viewer cannot change
 * anything and a guest sees only the boards shared with them, so neither may
 * work through the token. Without an `actAs`: the token's own user.
 */
export async function personId(client: UpstreamClient): Promise<string> {
  const actAs = currentActAs();
  if (!actAs) {
    const data = await client.query<Data>('me');
    const id = idOf(obj(data.me).id);
    if (id === null) throw new Error('monday.com answered without the user of the token.');
    return id;
  }
  const data = await client.query<Data>('userByEmail', { emails: [actAs.email] });
  return personFromUsers(data.users, actAs.email);
}

/** The person's user id among the users a lookup by email gave (see personId), else ActAsRefusedError('no_user'). */
function personFromUsers(list: unknown, email: string): string {
  const users = Array.isArray(list) ? list.map(obj) : [];
  const matches = users.filter(
    user => typeof user.email === 'string' && user.email.trim().toLowerCase() === email && user.status === 'ACTIVE',
  );
  // Only a member or an admin: both flags must say so (a missing flag is not taken as false).
  if (matches.length === 1 && (matches[0]?.is_guest !== false || matches[0]?.is_view_only !== false)) {
    throw new ActAsRefusedError('no_user');
  }
  const id = matches.length === 1 ? idOf(matches[0]?.id) : null;
  if (id === null) throw new ActAsRefusedError('no_user');
  return id;
}

/**
 * What a change to one item needs, in one request: the item's board and its columns, the item's people values, and
 * with a person from the host the person's user (checked as personId does). Saves the separate requests for the board,
 * the columns, the item and the person: monday.com counts every request against the account's daily limit.
 */
async function itemContext(
  client: UpstreamClient,
  itemId: string,
  withPerson = true,
): Promise<{ boardId: string; columns: BoardColumn[]; item: Data; person?: string }> {
  const actAs = withPerson ? currentActAs() : undefined;
  const data = actAs
    ? await client.query<Data>('itemContextAs', { ids: [itemId], emails: [actAs.email] })
    : await client.query<Data>('itemContext', { ids: [itemId] });
  // The person first: a change for a person who may not make it is refused as such, whatever the item.
  const person = actAs ? personFromUsers(data.users, actAs.email) : undefined;
  const item = first(data.items);
  const board = obj(item?.board);
  const boardId = idOf(board.id);
  if (!item || boardId === null) throw new NotSentError(NO_ITEM);
  return { boardId, columns: columnsOf(board), item, ...(person !== undefined ? { person } : {}) };
}

/** Before a change made for a person the host named: the person must have a user, or nothing is sent. */
async function changeAsPerson(client: UpstreamClient): Promise<string | undefined> {
  return currentActAs() ? personId(client) : undefined;
}

/** The person's id, resolved once and only when a value asks for "me". */
async function meFor(client: UpstreamClient, known: string | undefined, needed: boolean): Promise<() => string> {
  const id = needed ? (known ?? (await personId(client))) : known;
  return () => {
    if (id === undefined) throw new NotSentError('Refused: "me" could not be resolved; nothing was sent.');
    return id;
  };
}

// ---------------------------------------------------------------------------
// Boards and columns

function toBoardColumn(raw: unknown): BoardColumn | null {
  const value = obj(raw);
  const id = str(value.id);
  if (id === null) return null;
  return { id, title: str(value.title) ?? '', type: str(value.type) ?? 'unknown', settings: value.settings };
}

function columnsOf(board: Data): BoardColumn[] {
  return (Array.isArray(board.columns) ? board.columns : []).map(toBoardColumn).filter((c): c is BoardColumn => c !== null);
}

export async function boardColumns(client: UpstreamClient, boardId: string): Promise<BoardColumn[]> {
  const data = await client.query<Data>('boardColumns', { ids: [boardId] });
  const board = first(data.boards);
  if (!board) throw new NotSentError(NO_BOARD);
  return columnsOf(board);
}

/** The column a tool names, or the board's only column of a type when none is named. */
function pickColumn(columns: readonly BoardColumn[], types: readonly string[], key: string | undefined, what: string): BoardColumn {
  if (key !== undefined) {
    const column = findColumn(columns, key);
    if (!column) throw new NotSentError(`Refused: "${key.slice(0, 100)}" names no column on the board; nothing was sent.`);
    if (!types.includes(column.type)) throw new NotSentError(`Refused: "${key.slice(0, 100)}" is not a ${what} column; nothing was sent.`);
    return column;
  }
  const ofType = columns.filter(column => types.includes(column.type));
  if (ofType.length === 0) throw new NotSentError(`Refused: the board has no ${what} column; nothing was sent.`);
  if (ofType.length > 1) {
    throw new NotSentError(
      `Refused: the board has more than one ${what} column; give its column id (read the board to see them). Nothing was sent.`,
    );
  }
  return ofType[0] as BoardColumn;
}

const STATUS_TYPES = ['status', 'color'];
const PEOPLE_TYPES = ['people', 'multiple-person', 'person'];
const DATE_TYPES = ['date'];

function userIdOf(entry: string | number, me: () => string, field: string): string {
  const text = String(entry).trim();
  const id = text.toLowerCase() === 'me' ? me() : text;
  if (!/^\d{1,15}$/.test(id)) throw new NotSentError(`Refused: ${field} takes user ids (numbers) or "me"; nothing was sent.`);
  return id;
}

function wantsMe(list: ReadonlyArray<string | number> | undefined): boolean {
  return (list ?? []).some(entry => String(entry).trim().toLowerCase() === 'me');
}

// ---------------------------------------------------------------------------
// Reads

export async function checkConnection(client: UpstreamClient, apiVersion: string) {
  const data = await client.query<Data>('me');
  const me = obj(data.me);
  const account = obj(me.account);
  return {
    user: { id: idOf(me.id) ?? '', name: str(me.name), email: str(me.email) },
    account: { id: idOf(account.id) ?? '', name: str(account.name), slug: str(account.slug) },
    apiVersion,
  };
}

export async function listWorkspaces(client: UpstreamClient, input: { limit?: number; page?: number }) {
  const data = await client.query<Data>('workspaces', { limit: input.limit ?? 50, page: input.page ?? 1 });
  return { workspaces: Array.isArray(data.workspaces) ? data.workspaces : [] };
}

/** Boards a person works in: subitem boards and documents are left out. */
export async function listBoards(
  client: UpstreamClient,
  input: { workspaceId?: string; includeArchived?: boolean; limit?: number; page?: number },
) {
  const data = await client.query<Data>('boards', {
    limit: input.limit ?? 50,
    page: input.page ?? 1,
    workspaceIds: input.workspaceId ? [input.workspaceId] : undefined,
    state: input.includeArchived ? 'all' : 'active',
  });
  const boards = Array.isArray(data.boards) ? data.boards.map(obj) : [];
  return { boards: boards.filter(board => board.type === undefined || board.type === null || board.type === 'board') };
}

export async function getBoard(client: UpstreamClient, input: { boardId: string }) {
  const data = await client.query<Data>('board', { ids: [input.boardId] });
  const board = first(data.boards);
  if (!board) throw new NotSentError(NO_BOARD);
  return boardForm(board, input.boardId);
}

function boardForm(board: Data, fallbackId: string) {
  return {
    id: idOf(board.id) ?? fallbackId,
    name: str(board.name) ?? '',
    description: str(board.description),
    state: str(board.state),
    kind: str(board.board_kind),
    workspaceId: idOf(board.workspace_id),
    itemsCount: typeof board.items_count === 'number' ? board.items_count : null,
    updatedAt: str(board.updated_at),
    url: str(board.url),
    owners: (Array.isArray(board.owners) ? board.owners : [])
      .map(owner => ({ id: idOf(obj(owner).id) ?? '', name: str(obj(owner).name) }))
      .filter(owner => owner.id !== ''),
    groups: (Array.isArray(board.groups) ? board.groups : [])
      .map(group => obj(group))
      .filter(group => idOf(group.id) !== null)
      .map(group => ({ id: idOf(group.id) as string, title: str(group.title), archived: group.archived === true })),
    columns: columnsOf(board).map(column => {
      const out: { id: string; title: string; type: string; labels?: Array<{ index: number; label: string; done: boolean }> } = {
        id: column.id,
        title: column.title,
        type: column.type,
      };
      if (STATUS_TYPES.includes(column.type)) {
        const { labels, done } = statusLabels(column);
        out.labels = labels.map(label => ({ ...label, done: done.has(label.index) }));
      }
      return out;
    }),
  };
}

export interface ListItemsInput {
  boardId?: string;
  cursor?: string;
  groupId?: string;
  search?: string;
  assignedTo?: Array<string | number>;
  peopleColumnId?: string;
  status?: string[];
  statusColumnId?: string;
  dueFrom?: string;
  dueTo?: string;
  dateColumnId?: string;
  limit?: number;
}

/** A page of items: the board's first page with filters, or the next page of an earlier answer (its cursor). */
export async function listItems(client: UpstreamClient, input: ListItemsInput) {
  const limit = input.limit ?? 50;
  if (input.cursor !== undefined) {
    const data = await client.query<Data>('nextItemsPage', { cursor: input.cursor, limit });
    const page = obj(data.next_items_page);
    return { items: toItems(page.items), nextCursor: str(page.cursor) };
  }
  if (input.boardId === undefined) {
    throw new NotSentError('Refused: give boardId, or the nextCursor of an earlier page; nothing was sent.');
  }
  const rules: Data[] = [];
  if (input.groupId) rules.push({ column_id: 'group', compare_value: [input.groupId], operator: 'any_of' });
  if (input.search) rules.push({ column_id: 'name', compare_value: [input.search], operator: 'contains_text' });
  const needsColumns =
    input.assignedTo !== undefined || input.status !== undefined || input.dueFrom !== undefined || input.dueTo !== undefined;
  if (needsColumns) {
    const columns = await boardColumns(client, input.boardId);
    if (input.assignedTo !== undefined) {
      const column = pickColumn(columns, PEOPLE_TYPES, input.peopleColumnId, 'people');
      const me = await meFor(client, undefined, wantsMe(input.assignedTo));
      const values = input.assignedTo.map(entry => `person-${userIdOf(entry, me, 'assignedTo')}`);
      rules.push({ column_id: column.id, compare_value: values, operator: 'any_of' });
    }
    if (input.status !== undefined) {
      const column = pickColumn(columns, STATUS_TYPES, input.statusColumnId, 'status');
      const { labels } = statusLabels(column);
      const indices = input.status.map(wanted => {
        const found = labels.find(label => label.label.trim().toLowerCase() === wanted.trim().toLowerCase());
        if (!found) throw new NotSentError(`Refused: "${wanted.slice(0, 100)}" is not a label of the status column; nothing was sent.`);
        return found.index;
      });
      rules.push({ column_id: column.id, compare_value: indices, operator: 'any_of' });
    }
    if (input.dueFrom !== undefined || input.dueTo !== undefined) {
      const column = pickColumn(columns, DATE_TYPES, input.dateColumnId, 'date');
      rules.push({
        column_id: column.id,
        compare_value: [input.dueFrom ?? '1970-01-01', input.dueTo ?? '2999-12-31'],
        operator: 'between',
      });
    }
  }
  const data = await client.query<Data>('itemsPage', {
    ids: [input.boardId],
    limit,
    queryParams: rules.length > 0 ? { rules, operator: 'and' } : undefined,
  });
  const board = first(data.boards);
  if (!board) throw new NotSentError(NO_BOARD);
  const page = obj(board.items_page);
  return { items: toItems(page.items), nextCursor: str(page.cursor) };
}

export async function getItem(client: UpstreamClient, input: { itemId: string; updates?: number }) {
  const data = await client.query<Data>('item', { ids: [input.itemId], updates: input.updates ?? 5 });
  const raw = first(data.items);
  const item = raw ? toItem(raw) : undefined;
  if (!raw || !item) throw new NotSentError(NO_ITEM);
  const parent = obj(raw.parent_item);
  const parentId = idOf(parent.id);
  return {
    ...item,
    parentItem: parentId === null ? null : { id: parentId, name: str(parent.name) },
    subitems: (Array.isArray(raw.subitems) ? raw.subitems : [])
      .map(entry => obj(entry))
      .filter(entry => idOf(entry.id) !== null)
      .map(entry => ({
        id: idOf(entry.id) as string,
        name: str(entry.name) ?? '',
        state: str(entry.state),
        columns: (Array.isArray(entry.column_values) ? entry.column_values : [])
          .map(toColumn)
          .filter((c): c is ColumnOut => c !== null),
      })),
    updates: (Array.isArray(raw.updates) ? raw.updates : []).map(toUpdate).filter(update => update.id !== ''),
  };
}

function toUpdate(raw: unknown) {
  const update = obj(raw);
  const creator = obj(update.creator);
  const creatorId = idOf(creator.id);
  return {
    id: idOf(update.id) ?? '',
    text: str(update.text_body),
    createdAt: str(update.created_at),
    creator: creatorId === null ? null : { id: creatorId, name: str(creator.name) },
  };
}

export async function listUpdates(client: UpstreamClient, input: { itemId: string; limit?: number; page?: number }) {
  const data = await client.query<Data>('updates', { ids: [input.itemId], limit: input.limit ?? 25, page: input.page ?? 1 });
  const item = first(data.items);
  if (!item) throw new NotSentError(NO_ITEM);
  return { itemId: idOf(item.id) ?? input.itemId, name: str(item.name), updates: Array.isArray(item.updates) ? item.updates : [] };
}

export async function listUsers(client: UpstreamClient, input: { name?: string; email?: string; limit?: number; page?: number }) {
  const data = await client.query<Data>('users', {
    limit: input.limit ?? 100,
    page: input.page ?? 1,
    name: input.name,
    emails: input.email ? [input.email] : undefined,
  });
  return { users: Array.isArray(data.users) ? data.users : [] };
}

export async function listTeams(client: UpstreamClient) {
  const data = await client.query<Data>('teams');
  return { teams: Array.isArray(data.teams) ? data.teams : [] };
}

/** monday.com's activity time: a 17-digit number of 100-nanosecond steps since 1970, as ISO 8601; null otherwise. */
export function activityTime(value: unknown): string | null {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!/^\d{16,18}$/.test(text)) return null;
  const date = new Date(Math.floor(Number(text) / 10_000));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export async function boardActivity(
  client: UpstreamClient,
  input: { boardId: string; from?: string; to?: string; limit?: number; page?: number },
) {
  const data = await client.query<Data>('activity', {
    ids: [input.boardId],
    limit: input.limit ?? 50,
    page: input.page ?? 1,
    from: input.from ? `${input.from}T00:00:00Z` : undefined,
    to: input.to ? `${input.to}T23:59:59Z` : undefined,
  });
  const board = first(data.boards);
  if (!board) throw new NotSentError(NO_BOARD);
  const logs = (Array.isArray(board.activity_logs) ? board.activity_logs : []).map(entry => {
    const log = obj(entry);
    return { ...log, at: activityTime(log.created_at) };
  });
  return { boardId: idOf(board.id) ?? input.boardId, name: str(board.name), activity: logs };
}

/** The most items board_summary reads (four pages of 500). */
export const SUMMARY_MAX_ITEMS = 2000;
const SUMMARY_PAGE = 500;
const MAX_OVERDUE = 50;

/** Today in UTC, YYYY-MM-DD. */
export function todayUtc(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** Every item of a board, page by page, up to `max`. */
async function allItems(client: UpstreamClient, boardId: string, max: number): Promise<{ items: Item[]; complete: boolean }> {
  const data = await client.query<Data>('itemsPage', { ids: [boardId], limit: Math.min(SUMMARY_PAGE, max) });
  const board = first(data.boards);
  if (!board) throw new NotSentError(NO_BOARD);
  let page = obj(board.items_page);
  const items = toItems(page.items);
  let cursor = str(page.cursor);
  while (cursor && items.length < max) {
    const next = await client.query<Data>('nextItemsPage', { cursor, limit: Math.min(SUMMARY_PAGE, max - items.length) });
    page = obj(next.next_items_page);
    items.push(...toItems(page.items));
    cursor = str(page.cursor);
  }
  return { items, complete: cursor === null };
}

/**
 * How a board stands: items per group, per status label, per person, and
 * the items past their date that are not done. Counted from the items
 * themselves (up to SUMMARY_MAX_ITEMS; `complete` says whether that was all).
 */
export async function boardSummary(client: UpstreamClient, input: { boardId: string; today?: string }) {
  const board = await getBoard(client, { boardId: input.boardId });
  const { items, complete } = await allItems(client, input.boardId, SUMMARY_MAX_ITEMS);
  const today = input.today ?? todayUtc();
  const statusColumns = board.columns.filter(column => STATUS_TYPES.includes(column.type));
  const peopleColumns = board.columns.filter(column => PEOPLE_TYPES.includes(column.type));
  const dateColumns = board.columns.filter(column => DATE_TYPES.includes(column.type) || column.type === 'timeline');

  const groups = board.groups.map(group => ({ id: group.id, title: group.title, count: 0 }));
  const statuses = statusColumns.map(column => ({ columnId: column.id, title: column.title, counts: new Map<string, number>(), done: 0 }));
  const people = peopleColumns.map(column => ({ columnId: column.id, title: column.title, counts: new Map<string, number>(), unassigned: 0 }));
  const overdue: Array<{ id: string; name: string; date: string; status: string | null; group: string | null }> = [];
  let overdueCount = 0;
  let doneCount = 0;

  for (const item of items) {
    const group = item.group ? groups.find(entry => entry.id === item.group?.id) : undefined;
    if (group) group.count += 1;
    const columnOf = (id: string) => item.columns.find(column => column.id === id);
    let isDone = false;
    statuses.forEach((status, index) => {
      const value = columnOf(status.columnId);
      const label = value?.text ?? '(empty)';
      status.counts.set(label, (status.counts.get(label) ?? 0) + 1);
      if (value?.done === true) {
        status.done += 1;
        if (index === 0) isDone = true;
      }
    });
    if (isDone) doneCount += 1;
    for (const person of people) {
      const ids = columnOf(person.columnId)?.ids ?? [];
      if (ids.length === 0) person.unassigned += 1;
      for (const id of ids) person.counts.set(id, (person.counts.get(id) ?? 0) + 1);
    }
    if (isDone || item.state === 'archived' || item.state === 'deleted') continue;
    for (const dateColumn of dateColumns) {
      const value = columnOf(dateColumn.id);
      const due = dateColumn.type === 'timeline' ? value?.to : value?.date;
      const day = typeof due === 'string' ? due.slice(0, 10) : null;
      if (day !== null && isIsoDate(day) && day < today) {
        overdueCount += 1;
        if (overdue.length < MAX_OVERDUE) {
          overdue.push({
            id: item.id,
            name: item.name,
            date: day,
            status: statuses[0] ? (columnOf(statuses[0].columnId)?.text ?? null) : null,
            group: item.group?.title ?? null,
          });
        }
        break;
      }
    }
  }

  return {
    board: { id: board.id, name: board.name, url: board.url },
    today,
    counted: items.length,
    complete,
    done: doneCount,
    groups,
    statuses: statuses.map(status => ({
      columnId: status.columnId,
      title: status.title,
      done: status.done,
      counts: [...status.counts].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count),
    })),
    people: people.map(person => ({
      columnId: person.columnId,
      title: person.title,
      unassigned: person.unassigned,
      counts: [...person.counts].map(([userId, count]) => ({ userId, count })).sort((a, b) => b.count - a.count),
    })),
    overdueCount,
    overdue: overdue.sort((a, b) => a.date.localeCompare(b.date)),
  };
}

/** The most boards my_items looks in. */
export const MY_ITEMS_MAX_BOARDS = 10;

/**
 * The items the person is assigned in a people column, on the boards given or
 * on the boards most recently used (up to MY_ITEMS_MAX_BOARDS). Items whose
 * first status column counts as done are left out unless includeDone.
 */
export async function myItems(client: UpstreamClient, input: { boardIds?: string[]; includeDone?: boolean; limit?: number }) {
  const person = await personId(client);
  let boardIds = input.boardIds;
  if (!boardIds || boardIds.length === 0) {
    const listed = await listBoards(client, { limit: MY_ITEMS_MAX_BOARDS });
    boardIds = listed.boards
      .map(board => idOf(board.id))
      .filter((id): id is string => id !== null)
      .slice(0, MY_ITEMS_MAX_BOARDS);
  }
  const limit = input.limit ?? 100;
  const out: Array<{ id: string; name: string | null; items: Item[]; more: boolean }> = [];
  if (boardIds.length === 0) return { personId: person, boards: out };
  const data = await client.query<Data>('board', { ids: boardIds });
  const boards = Array.isArray(data.boards) ? data.boards.map(obj) : [];
  for (const board of boards) {
    const boardId = idOf(board.id);
    if (boardId === null) continue;
    const columns = columnsOf(board);
    const peopleColumns = columns.filter(column => PEOPLE_TYPES.includes(column.type));
    if (peopleColumns.length === 0) continue;
    const page = await client.query<Data>('itemsPage', {
      ids: [boardId],
      limit,
      queryParams: {
        rules: peopleColumns.map(column => ({ column_id: column.id, compare_value: [`person-${person}`], operator: 'any_of' })),
        operator: 'or',
      },
    });
    const itemsPage = obj(first(page.boards)?.items_page);
    const firstStatus = columns.find(column => STATUS_TYPES.includes(column.type));
    const items = toItems(itemsPage.items).filter(
      item => input.includeDone || !firstStatus || item.columns.find(column => column.id === firstStatus.id)?.done !== true,
    );
    if (items.length > 0) out.push({ id: boardId, name: str(board.name), items, more: str(itemsPage.cursor) !== null });
  }
  return { personId: person, boards: out };
}

// ---------------------------------------------------------------------------
// Changes

type Values = Readonly<Record<string, ColumnValueInput>>;

/** The fields of a write's answer that are passed on; anything else monday.com adds beside them is left out. */
const RESULT_FIELDS = ['id', 'name', 'url', 'state', 'title', 'type', 'created_at', 'text'] as const;

/** A write's answer in a fixed, small form: the fields in RESULT_FIELDS, and the id and title of its group and board. */
function slim(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const field of RESULT_FIELDS) {
    const entry = value[field];
    if (entry === null || ['string', 'number', 'boolean'].includes(typeof entry)) out[field] = entry;
  }
  for (const nested of ['group', 'board'] as const) {
    const inner = value[nested];
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
      const { id, title, name } = inner as Record<string, unknown>;
      out[nested] = Object.fromEntries(Object.entries({ id, title, name }).filter(([, v]) => typeof v === 'string' || typeof v === 'number'));
    }
  }
  return out;
}

/** The name column, for a change of the name through change_multiple_column_values. */
function withNameColumn(columns: readonly BoardColumn[]): BoardColumn[] {
  return columns.some(column => column.id === 'name') ? [...columns] : [...columns, { id: 'name', title: 'Name', type: 'name' }];
}

export async function createItem(
  client: UpstreamClient,
  input: { boardId: string; groupId?: string; name: string; values?: Values; createLabelsIfMissing?: boolean },
) {
  const person = await changeAsPerson(client);
  const columns = input.values ? await boardColumns(client, input.boardId) : [];
  const me = await meFor(client, person, asksForMe(input.values));
  const values = input.values ? columnValuesJson(columns, input.values, me) : undefined;
  const data = await client.mutate<Data>('createItem', {
    boardId: input.boardId,
    groupId: input.groupId,
    name: input.name,
    values,
    labels: input.createLabelsIfMissing ?? false,
  });
  return { item: slim(data.create_item) };
}

export async function updateItem(
  client: UpstreamClient,
  input: { itemId: string; boardId?: string; name?: string; values?: Values; createLabelsIfMissing?: boolean },
) {
  if (input.name === undefined && (input.values === undefined || Object.keys(input.values).length === 0)) {
    throw new NotSentError('Refused: give a new name or at least one column value; nothing was sent.');
  }
  let person: string | undefined;
  let boardId: string;
  let columns: BoardColumn[];
  if (input.boardId === undefined) {
    ({ person, boardId, columns } = await itemContext(client, input.itemId));
  } else {
    person = await changeAsPerson(client);
    boardId = input.boardId;
    columns = await boardColumns(client, boardId);
  }
  const me = await meFor(client, person, asksForMe(input.values));
  const all: Record<string, ColumnValueInput> = { ...(input.values ?? {}) };
  if (input.name !== undefined) all.name = input.name;
  const data = await client.mutate<Data>('changeValues', {
    boardId,
    itemId: input.itemId,
    values: columnValuesJson(input.name !== undefined ? withNameColumn(columns) : columns, all, me),
    labels: input.createLabelsIfMissing ?? false,
  });
  return { item: slim(data.change_multiple_column_values) };
}

/** Two requests: the item's context (with the person) and the change. */
export async function setStatus(client: UpstreamClient, input: { itemId: string; label: string; columnId?: string }) {
  const { boardId, columns } = await itemContext(client, input.itemId);
  const column = pickColumn(columns, STATUS_TYPES, input.columnId, 'status');
  const { labels } = statusLabels(column);
  const found = labels.find(label => label.label.trim().toLowerCase() === input.label.trim().toLowerCase());
  if (!found) throw new NotSentError(`Refused: "${input.label.slice(0, 100)}" is not a label of the status column; nothing was sent.`);
  const data = await client.mutate<Data>('changeValues', {
    boardId,
    itemId: input.itemId,
    values: JSON.stringify({ [column.id]: { index: found.index } }),
    labels: false,
  });
  return { item: slim(data.change_multiple_column_values), columnId: column.id, label: found.label };
}

/** The people and teams on an item's people column, as monday.com gave them (kind kept). */
function currentPeople(item: Data | undefined, columnId: string): Array<{ id: string; kind: 'person' | 'team' }> {
  const values = Array.isArray(item?.column_values) ? item.column_values.map(obj) : [];
  const value = values.find(entry => idOf(entry.id) === columnId);
  const list = Array.isArray(value?.persons_and_teams) ? value.persons_and_teams.map(obj) : [];
  return list.flatMap(entry => {
    const id = idOf(entry.id);
    if (id === null || !/^\d{1,15}$/.test(id)) return [];
    return [{ id, kind: entry.kind === 'team' ? ('team' as const) : ('person' as const) }];
  });
}

export async function assignItem(
  client: UpstreamClient,
  input: { itemId: string; userIds: Array<string | number>; columnId?: string; mode?: 'replace' | 'add' | 'remove' },
) {
  const { person, boardId, columns, item } = await itemContext(client, input.itemId);
  const column = pickColumn(columns, PEOPLE_TYPES, input.columnId, 'people');
  const me = await meFor(client, person, wantsMe(input.userIds));
  const given = input.userIds.map(entry => userIdOf(entry, me, 'userIds'));
  const mode = input.mode ?? 'add';
  // Who is on the column now, people and teams apart: a team stays a team (only people are added or taken off).
  let entries: Array<{ id: string; kind: 'person' | 'team' }> = given.map(id => ({ id, kind: 'person' as const }));
  if (mode !== 'replace') {
    const now = currentPeople(item, column.id);
    const isGiven = (entry: { id: string; kind: string }) => entry.kind === 'person' && given.includes(entry.id);
    entries =
      mode === 'add'
        ? [...now, ...given.filter(id => !now.some(entry => entry.kind === 'person' && entry.id === id)).map(id => ({ id, kind: 'person' as const }))]
        : now.filter(entry => !isGiven(entry));
  }
  const ids = entries.filter(entry => entry.kind === 'person').map(entry => entry.id);
  const teamIds = entries.filter(entry => entry.kind === 'team').map(entry => entry.id);
  const value = entries.length === 0 ? null : { personsAndTeams: entries.map(entry => ({ id: Number(entry.id), kind: entry.kind })) };
  const data = await client.mutate<Data>('changeValues', {
    boardId,
    itemId: input.itemId,
    values: JSON.stringify({ [column.id]: value }),
    labels: false,
  });
  return { item: slim(data.change_multiple_column_values), columnId: column.id, userIds: ids, ...(teamIds.length > 0 ? { teamIds } : {}) };
}

export async function moveItemToGroup(client: UpstreamClient, input: { itemId: string; groupId: string }) {
  await changeAsPerson(client);
  const data = await client.mutate<Data>('moveToGroup', { itemId: input.itemId, groupId: input.groupId });
  return { item: slim(data.move_item_to_group) };
}

export async function createSubitem(
  client: UpstreamClient,
  input: { parentItemId: string; name: string; values?: Values; createLabelsIfMissing?: boolean },
) {
  const person = await changeAsPerson(client);
  let values: string | undefined;
  if (input.values && Object.keys(input.values).length > 0) {
    // A subitem's columns are those of the parent's subitem board: read them from an existing subitem.
    const parent = await client.query<Data>('item', { ids: [input.parentItemId], updates: 0 });
    const subId = idOf(first(first(parent.items)?.subitems)?.id);
    if (subId === null) {
      throw new NotSentError(
        'Refused: column values for a first subitem cannot be checked; create it with a name only, then change it. Nothing was sent.',
      );
    }
    const { columns } = await itemContext(client, subId, false);
    values = columnValuesJson(columns, input.values, await meFor(client, person, asksForMe(input.values)));
  }
  const data = await client.mutate<Data>('createSubitem', {
    parentId: input.parentItemId,
    name: input.name,
    values,
    labels: input.createLabelsIfMissing ?? false,
  });
  return { item: slim(data.create_subitem) };
}

export async function addUpdate(client: UpstreamClient, input: { itemId: string; body: string; replyTo?: string }) {
  await changeAsPerson(client);
  const data = await client.mutate<Data>('createUpdate', { itemId: input.itemId, body: input.body, parentId: input.replyTo });
  return { update: slim(data.create_update) };
}

const NOT_OWN_UPDATE =
  "Refused: the update was written by someone else; only the person's own updates can be changed. Nothing was sent.";

/**
 * With a person from the host the edit is made with the token, which may edit the token's user's updates: so the
 * update must have been written by the person, or nothing is sent. Without a person monday.com itself lets the token's
 * user edit only their own.
 */
export async function editUpdate(client: UpstreamClient, input: { updateId: string; body: string }) {
  const person = await changeAsPerson(client);
  if (person !== undefined) {
    const found = await client.query<Data>('updateAuthor', { ids: [input.updateId] });
    const update = first(found.updates);
    if (!update) throw new NotSentError('Refused: monday.com did not find that update, or the token has no access to it; nothing was sent.');
    if (idOf(update.creator_id) !== person) throw new NotSentError(NOT_OWN_UPDATE);
  }
  const data = await client.mutate<Data>('editUpdate', { id: input.updateId, body: input.body });
  return { update: slim(data.edit_update) };
}

export async function deleteUpdate(client: UpstreamClient, input: { updateId: string }) {
  await changeAsPerson(client);
  const data = await client.mutate<Data>('deleteUpdate', { id: input.updateId });
  return { update: slim(data.delete_update) };
}

export async function archiveItem(client: UpstreamClient, input: { itemId: string }) {
  await changeAsPerson(client);
  const data = await client.mutate<Data>('archiveItem', { itemId: input.itemId });
  return { item: slim(data.archive_item) };
}

export async function deleteItem(client: UpstreamClient, input: { itemId: string }) {
  await changeAsPerson(client);
  const data = await client.mutate<Data>('deleteItem', { itemId: input.itemId });
  return { item: slim(data.delete_item) };
}

export async function duplicateItem(client: UpstreamClient, input: { itemId: string; boardId?: string; withUpdates?: boolean }) {
  let boardId = input.boardId;
  if (boardId === undefined) boardId = (await itemContext(client, input.itemId)).boardId;
  else await changeAsPerson(client);
  const data = await client.mutate<Data>('duplicateItem', { boardId, itemId: input.itemId, withUpdates: input.withUpdates ?? false });
  return { item: slim(data.duplicate_item) };
}

export async function createGroup(client: UpstreamClient, input: { boardId: string; name: string }) {
  await changeAsPerson(client);
  const data = await client.mutate<Data>('createGroup', { boardId: input.boardId, name: input.name });
  return { group: slim(data.create_group) };
}

export async function createBoard(
  client: UpstreamClient,
  input: { name: string; kind?: 'public' | 'private' | 'share'; workspaceId?: string; templateId?: string; description?: string },
) {
  await changeAsPerson(client);
  const data = await client.mutate<Data>('createBoard', {
    name: input.name,
    kind: input.kind ?? 'public',
    workspaceId: input.workspaceId,
    templateId: input.templateId,
    description: input.description,
  });
  return { board: slim(data.create_board) };
}

export async function createColumn(
  client: UpstreamClient,
  input: { boardId: string; title: string; type: string; description?: string },
) {
  await changeAsPerson(client);
  const data = await client.mutate<Data>('createColumn', {
    boardId: input.boardId,
    title: input.title,
    type: input.type,
    description: input.description,
  });
  return { column: slim(data.create_column) };
}

export async function notifyUser(client: UpstreamClient, input: { userId: string; itemId: string; text: string }) {
  await changeAsPerson(client);
  const data = await client.mutate<Data>('notify', {
    userId: input.userId,
    targetId: input.itemId,
    text: input.text,
    targetType: 'Project',
  });
  return { notification: slim(data.create_notification) };
}

// ---------------------------------------------------------------------------
// Changes in batch

/** Our text for a row's error, redacted with the call's redactor. */
const describeError = (error: unknown): string => redactInScope(formatUnknownError(error));
const actAsRefused = (error: unknown): boolean => error instanceof ActAsRefusedError;
const rowNotSent = (error: unknown): boolean => actAsRefused(error) || certainlyNotMade(error);

/** The columns of each board the rows name, read before anything is sent. */
async function columnsOfBoards(client: UpstreamClient, boardIds: readonly string[]): Promise<Array<[string, BoardColumn[]]>> {
  const out: Array<[string, BoardColumn[]]> = [];
  for (const boardId of new Set(boardIds)) out.push([boardId, await boardColumns(client, boardId)]);
  return out;
}

function columnsFor(boards: ReadonlyArray<[string, BoardColumn[]]>, boardId: string): BoardColumn[] {
  return boards.find(([id]) => id === boardId)?.[1] ?? [];
}

/** The column JSON of a row, or why it cannot be made; worked out before anything is sent. */
function rowJson(columns: readonly BoardColumn[], values: Values | undefined, me: () => string): { json?: string; refusal?: string } {
  if (!values) return {};
  try {
    return { json: columnValuesJson(columns, values, me) };
  } catch (error) {
    return { refusal: error instanceof Error ? error.message : 'the values cannot be sent' };
  }
}

export async function createItems(
  client: UpstreamClient,
  input: { items: Array<{ boardId: string; groupId?: string; name: string; values?: Values }> },
): Promise<BatchOutcome> {
  const person = await changeAsPerson(client);
  const boards = await columnsOfBoards(client, input.items.filter(row => row.values).map(row => row.boardId));
  const me = await meFor(client, person, input.items.some(row => asksForMe(row.values)));
  const prepared = input.items.map(row => rowJson(columnsFor(boards, row.boardId), row.values, me));
  // The very same row twice is almost always a repeated row, not two items wanted: refused, so nothing is made twice.
  const keys = input.items.map((row, index) => JSON.stringify([row.boardId, row.groupId ?? null, row.name, prepared[index]?.json ?? null]));
  return runBatch(input.items, {
    check: (_row, index) =>
      prepared[index]?.refusal ?? (keys.indexOf(keys[index]!) !== index ? 'the same as an earlier row' : undefined),
    sendOne: (row, index) =>
      client
        .mutate<Data>('createItem', { boardId: row.boardId, groupId: row.groupId, name: row.name, values: prepared[index]?.json, labels: false })
        .then(data => slim(data.create_item)),
    describeError,
    notSent: rowNotSent,
    stopOn: actAsRefused,
  });
}

export async function updateItems(
  client: UpstreamClient,
  input: { items: Array<{ itemId: string; boardId: string; name?: string; values?: Values }> },
): Promise<BatchOutcome> {
  const person = await changeAsPerson(client);
  const boards = await columnsOfBoards(client, input.items.map(row => row.boardId));
  const me = await meFor(client, person, input.items.some(row => asksForMe(row.values)));
  const prepared = input.items.map(row => {
    const all: Record<string, ColumnValueInput> = { ...(row.values ?? {}) };
    if (row.name !== undefined) all.name = row.name;
    if (Object.keys(all).length === 0) return { refusal: 'give a new name or at least one column value' };
    const own = columnsFor(boards, row.boardId);
    return rowJson(row.name !== undefined ? withNameColumn(own) : own, all, me);
  });
  return runBatch(input.items, {
    check: (row, index) =>
      prepared[index]?.refusal ??
      (input.items.findIndex(other => other.itemId === row.itemId) !== index ? 'the same item as an earlier row' : undefined),
    sendOne: (row, index) =>
      client
        .mutate<Data>('changeValues', { boardId: row.boardId, itemId: row.itemId, values: prepared[index]?.json ?? '{}', labels: false })
        .then(data => slim(data.change_multiple_column_values)),
    describeError,
    notSent: rowNotSent,
    stopOn: actAsRefused,
  });
}
