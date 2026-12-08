import { NotSentError } from '../errors.js';
import type { UpstreamClient } from './client.js';
import {
  columnsOf,
  DATE_TYPES,
  listBoards,
  PEOPLE_TYPES,
  personId,
  STATUS_TYPES,
  TIMELINE_TYPES,
  todayUtc,
} from './items.js';
import { idOf, isIsoDate, obj, str, toItem, toItems, type BoardColumn, type Item } from './values.js';

/**
 * The tools that look across boards: the person's own items, workload per person, deadlines in a period, a search by
 * name and a time report. Each reads the boards it was given, or the boards most recently used, up to MAX_BOARDS, and
 * makes at most MAX_REQUESTS requests to monday.com in all (every request counts against the account's daily limit).
 * When it had to stop before it had read everything, its answer says `complete: false`.
 */

type Data = Record<string, unknown>;

/** The most boards a tool across boards looks at. */
export const MAX_BOARDS = 10;
/** The most requests one call of a tool across boards makes, the board list and the columns included. */
export const MAX_REQUESTS = 25;
/** Items per page read by these tools. */
const PAGE = 500;
/** The most entries a list in an answer holds. */
const MAX_LISTED = 200;

/** A request counter for one call: `take()` is false once MAX_REQUESTS have been made. */
function budget(max = MAX_REQUESTS) {
  let used = 0;
  return {
    take: () => {
      if (used >= max) return false;
      used += 1;
      return true;
    },
    get used() {
      return used;
    },
  };
}
type Budget = ReturnType<typeof budget>;

interface BoardInfo {
  id: string;
  name: string | null;
  columns: BoardColumn[];
  /** Subitem boards of the board, from the settings of its subitems column. */
  subitemBoards: string[];
}

/** The boards given, or the most recently used, with their columns. One or two requests. */
async function readBoards(client: UpstreamClient, boardIds: string[] | undefined, spend: Budget): Promise<BoardInfo[]> {
  let ids = boardIds && boardIds.length > 0 ? [...new Set(boardIds)].slice(0, MAX_BOARDS) : undefined;
  if (!ids) {
    spend.take();
    const listed = await listBoards(client, { limit: MAX_BOARDS });
    ids = listed.boards.map(board => idOf(board.id)).filter((id): id is string => id !== null).slice(0, MAX_BOARDS);
  }
  if (ids.length === 0) return [];
  spend.take();
  const data = await client.query<Data>('board', { ids });
  const boards = Array.isArray(data.boards) ? data.boards.map(obj) : [];
  return boards.flatMap(board => {
    const id = idOf(board.id);
    if (id === null) return [];
    const columns = columnsOf(board);
    return [{ id, name: str(board.name), columns, subitemBoards: columns.flatMap(subitemBoardsOf) }];
  });
}

/** The subitem board ids a subitems column names in its settings (`boardIds`). */
function subitemBoardsOf(column: BoardColumn): string[] {
  if (column.type !== 'subtasks' && column.type !== 'subitems') return [];
  let settings: unknown = column.settings;
  if (typeof settings === 'string') {
    try {
      settings = JSON.parse(settings);
    } catch {
      return [];
    }
  }
  const ids = obj(settings).boardIds;
  return Array.isArray(ids) ? ids.map(idOf).filter((id): id is string => id !== null && /^\d{1,19}$/.test(id)) : [];
}

const DEADLINE_TYPES = [...DATE_TYPES, ...TIMELINE_TYPES];

/** The day an item is due by a column: a date column's date, a timeline's last day; null when empty. */
function dueBy(item: Item, column: BoardColumn): string | null {
  const value = item.columns.find(entry => entry.id === column.id);
  const raw = TIMELINE_TYPES.includes(column.type) ? value?.to : value?.date;
  const day = typeof raw === 'string' ? raw.slice(0, 10) : null;
  return day !== null && isIsoDate(day) ? day : null;
}

/** The earliest day an item is due by any date or timeline column of its board. */
function earliestDue(item: Item, columns: readonly BoardColumn[]): string | null {
  let earliest: string | null = null;
  for (const column of columns) {
    if (!DEADLINE_TYPES.includes(column.type)) continue;
    const day = dueBy(item, column);
    if (day !== null && (earliest === null || day < earliest)) earliest = day;
  }
  return earliest;
}

/** Whether an item is done (its board's first status column counts as done) or no longer active. */
function isClosed(item: Item, columns: readonly BoardColumn[]): boolean {
  if (item.state === 'archived' || item.state === 'deleted') return true;
  const status = columns.find(column => STATUS_TYPES.includes(column.type));
  return status !== undefined && item.columns.find(column => column.id === status.id)?.done === true;
}

function statusText(item: Item, columns: readonly BoardColumn[]): string | null {
  const status = columns.find(column => STATUS_TYPES.includes(column.type));
  return status ? (item.columns.find(column => column.id === status.id)?.text ?? null) : null;
}

/** The user ids in an item's people columns. */
function peopleOf(item: Item, columns: readonly BoardColumn[]): string[] {
  const ids = new Set<string>();
  for (const column of columns) {
    if (!PEOPLE_TYPES.includes(column.type)) continue;
    for (const id of item.columns.find(entry => entry.id === column.id)?.ids ?? []) ids.add(id);
  }
  return [...ids];
}

/** Monday and Sunday of the week a day is in (ISO weeks start on Monday). */
export function weekOf(day: string): { from: string; to: string } {
  const date = new Date(`${day}T00:00:00Z`);
  const back = (date.getUTCDay() + 6) % 7;
  const monday = new Date(date.getTime() - back * 86_400_000);
  const sunday = new Date(monday.getTime() + 6 * 86_400_000);
  return { from: monday.toISOString().slice(0, 10), to: sunday.toISOString().slice(0, 10) };
}

/** One page of a board's items, or null when the budget is spent. */
async function page(
  client: UpstreamClient,
  spend: Budget,
  boardId: string,
  rules: Data[] | undefined,
  operator: 'and' | 'or',
  document: 'itemsPage' | 'myItemsPage' = 'itemsPage',
  limit = PAGE,
): Promise<{ raw: unknown[]; more: boolean } | null> {
  if (!spend.take()) return null;
  const data = await client.query<Data>(document, {
    ids: [boardId],
    limit,
    queryParams: rules && rules.length > 0 ? { rules, operator } : undefined,
  });
  const itemsPage = obj(obj(Array.isArray(data.boards) ? data.boards[0] : undefined).items_page);
  return { raw: Array.isArray(itemsPage.items) ? itemsPage.items : [], more: str(itemsPage.cursor) !== null };
}

// ---------------------------------------------------------------------------
// my_items

export interface MyItem extends Item {
  parentItem: { id: string; name: string | null } | null;
  due: string | null;
}

/**
 * The items the person is on in a people column, across the boards given or the most recently used, and with
 * includeSubitems (the default) the subitems the person is on in those boards' subitem boards, each with the item it is
 * a subitem of. Items that are done are left out unless includeDone. `due` is the earliest date or timeline day.
 */
export async function myItems(
  client: UpstreamClient,
  input: { boardIds?: string[]; includeDone?: boolean; includeSubitems?: boolean; limit?: number },
) {
  const spend = budget();
  const person = await personId(client);
  const boards = await readBoards(client, input.boardIds, spend);
  const limit = input.limit ?? 100;
  const out: Array<{ id: string; name: string | null; subitemsOf: string | null; items: MyItem[]; more: boolean }> = [];
  let complete = true;

  // The subitem boards' columns, all in one request.
  const subitems: BoardInfo[] = [];
  const subIds = input.includeSubitems === false ? [] : [...new Set(boards.flatMap(board => board.subitemBoards))];
  const parentOf = new Map(boards.flatMap(board => board.subitemBoards.map(id => [id, board.id] as const)));
  if (subIds.length > 0) {
    if (spend.take()) {
      const data = await client.query<Data>('boardColumns', { ids: subIds });
      for (const board of Array.isArray(data.boards) ? data.boards.map(obj) : []) {
        const id = idOf(board.id);
        if (id !== null) subitems.push({ id, name: null, columns: columnsOf(board), subitemBoards: [] });
      }
    } else {
      complete = false;
    }
  }

  for (const board of [...boards, ...subitems]) {
    const peopleColumns = board.columns.filter(column => PEOPLE_TYPES.includes(column.type));
    if (peopleColumns.length === 0) continue;
    const rules = peopleColumns.map(column => ({ column_id: column.id, compare_value: [`person-${person}`], operator: 'any_of' }));
    const got = await page(client, spend, board.id, rules, 'or', 'myItemsPage', limit);
    if (got === null) {
      complete = false;
      break;
    }
    const items = got.raw
      .flatMap((raw): MyItem[] => {
        const item = toItem(raw);
        if (!item) return [];
        const parent = obj(obj(raw).parent_item);
        const parentId = idOf(parent.id);
        return [{ ...item, parentItem: parentId === null ? null : { id: parentId, name: str(parent.name) }, due: earliestDue(item, board.columns) }];
      })
      .filter(item => input.includeDone || !isClosed(item, board.columns));
    if (got.more) complete = false;
    if (items.length > 0) {
      const subitemsOf = parentOf.get(board.id) ?? null;
      out.push({ id: board.id, name: board.name ?? items[0]?.board?.name ?? null, subitemsOf, items, more: got.more });
    }
  }
  return { personId: person, boards: out, complete };
}

// ---------------------------------------------------------------------------
// workload

/**
 * Per person, across the boards: open items (not done), how many are past their date, and how many are due in the
 * week of `today`. Counted from the items themselves, one page of up to 500 per board. With userIds only those people.
 */
export async function workload(client: UpstreamClient, input: { boardIds?: string[]; userIds?: string[]; today?: string }) {
  const spend = budget();
  const today = input.today ?? todayUtc();
  const week = weekOf(today);
  const boards = await readBoards(client, input.boardIds, spend);
  const wanted = input.userIds && input.userIds.length > 0 ? new Set(input.userIds) : undefined;
  const people = new Map<string, { open: number; overdue: number; dueThisWeek: number; boards: Set<string> }>();
  let unassigned = 0;
  let complete = true;
  for (const board of boards) {
    if (!board.columns.some(column => PEOPLE_TYPES.includes(column.type))) continue;
    const got = await page(client, spend, board.id, undefined, 'and');
    if (got === null) {
      complete = false;
      break;
    }
    if (got.more) complete = false;
    for (const item of toItems(got.raw)) {
      if (isClosed(item, board.columns)) continue;
      const ids = peopleOf(item, board.columns);
      if (ids.length === 0) unassigned += 1;
      const due = earliestDue(item, board.columns);
      for (const id of ids) {
        if (wanted && !wanted.has(id)) continue;
        const entry = people.get(id) ?? { open: 0, overdue: 0, dueThisWeek: 0, boards: new Set<string>() };
        entry.open += 1;
        if (due !== null && due < today) entry.overdue += 1;
        else if (due !== null && due >= week.from && due <= week.to) entry.dueThisWeek += 1;
        entry.boards.add(board.id);
        people.set(id, entry);
      }
    }
  }
  const names = await userNames(client, spend, [...people.keys()]);
  return {
    today,
    week,
    boardsRead: boards.length,
    complete,
    unassigned,
    people: [...people]
      .map(([userId, entry]) => ({
        userId,
        name: names.get(userId) ?? null,
        open: entry.open,
        overdue: entry.overdue,
        dueThisWeek: entry.dueThisWeek,
        boards: entry.boards.size,
      }))
      .sort((a, b) => b.open - a.open || a.userId.localeCompare(b.userId))
      .slice(0, MAX_LISTED),
  };
}

/** The names of users by id, in one request; empty when the budget is spent or there is no one. */
async function userNames(client: UpstreamClient, spend: Budget, ids: string[]): Promise<Map<string, string | null>> {
  const names = new Map<string, string | null>();
  const wanted = ids.slice(0, MAX_LISTED);
  if (wanted.length === 0 || !spend.take()) return names;
  const data = await client.query<Data>('usersByIds', { ids: wanted, limit: wanted.length });
  for (const user of Array.isArray(data.users) ? data.users.map(obj) : []) {
    const id = idOf(user.id);
    if (id !== null) names.set(id, str(user.name));
  }
  return names;
}

// ---------------------------------------------------------------------------
// deadlines

/**
 * The items due in a period (by default the week of today, Monday to Sunday) across the boards, by every date and
 * timeline column (a timeline by its last day), earliest first. Done items are left out unless includeDone; with
 * assignedTo only items those people are on.
 */
export async function deadlines(
  client: UpstreamClient,
  input: { boardIds?: string[]; from?: string; to?: string; assignedTo?: string[]; includeDone?: boolean; today?: string },
) {
  const today = input.today ?? todayUtc();
  const week = weekOf(today);
  const from = input.from ?? week.from;
  const to = input.to ?? week.to;
  if (to < from) throw new NotSentError('Refused: to is before from; nothing was sent.');
  const spend = budget();
  const boards = await readBoards(client, input.boardIds, spend);
  const wanted = input.assignedTo && input.assignedTo.length > 0 ? new Set(input.assignedTo) : undefined;
  const found = new Map<string, {
    itemId: string;
    name: string;
    board: { id: string; name: string | null };
    group: string | null;
    column: string;
    due: string;
    status: string | null;
    people: string[];
    url: string | null;
  }>();
  let complete = true;
  outer: for (const board of boards) {
    for (const column of board.columns.filter(entry => DEADLINE_TYPES.includes(entry.type))) {
      const rules = TIMELINE_TYPES.includes(column.type)
        ? [
            { column_id: column.id, compare_value: ['EXACT', from], operator: 'greater_than_or_equals', compare_attribute: 'END_DATE' },
            { column_id: column.id, compare_value: ['EXACT', to], operator: 'lower_than_or_equal', compare_attribute: 'END_DATE' },
          ]
        : [{ column_id: column.id, compare_value: [from, to], operator: 'between' }];
      const got = await page(client, spend, board.id, rules, 'and');
      if (got === null) {
        complete = false;
        break outer;
      }
      if (got.more) complete = false;
      for (const item of toItems(got.raw)) {
        const due = dueBy(item, column);
        // monday.com filtered; the day is checked here too, so an answer outside the period is never listed.
        if (due === null || due < from || due > to) continue;
        if (!input.includeDone && isClosed(item, board.columns)) continue;
        const people = peopleOf(item, board.columns);
        if (wanted && !people.some(id => wanted.has(id))) continue;
        const key = `${item.id}:${column.id}`;
        if (!found.has(key)) {
          found.set(key, {
            itemId: item.id,
            name: item.name,
            board: { id: board.id, name: board.name },
            group: item.group?.title ?? null,
            column: column.title,
            due,
            status: statusText(item, board.columns),
            people,
            url: item.url,
          });
        }
      }
    }
  }
  const list = [...found.values()].sort((a, b) => a.due.localeCompare(b.due) || a.name.localeCompare(b.name));
  return { from, to, boardsRead: boards.length, complete, count: list.length, deadlines: list.slice(0, MAX_LISTED) };
}

// ---------------------------------------------------------------------------
// search

/** Items whose name holds the words, across the boards, a page per board. */
export async function searchItems(client: UpstreamClient, input: { query: string; boardIds?: string[]; limit?: number }) {
  const spend = budget();
  const boards = await readBoards(client, input.boardIds, spend);
  const limit = input.limit ?? 25;
  const out: Array<{ id: string; name: string | null; items: Item[]; more: boolean }> = [];
  let complete = true;
  for (const board of boards) {
    const got = await page(client, spend, board.id, [{ column_id: 'name', compare_value: [input.query], operator: 'contains_text' }], 'and', 'itemsPage', limit);
    if (got === null) {
      complete = false;
      break;
    }
    const items = toItems(got.raw);
    if (got.more) complete = false;
    if (items.length > 0) out.push({ id: board.id, name: board.name, items, more: got.more });
  }
  return { query: input.query, boardsRead: boards.length, complete, boards: out };
}

// ---------------------------------------------------------------------------
// time_report

/** Seconds of a session inside [from, to] (ISO days, whole UTC days); a running session counts up to `now`. */
function secondsWithin(startedAt: string | null, endedAt: string | null, from: string | null, to: string | null, now: number): number {
  if (startedAt === null) return 0;
  const start = Date.parse(startedAt);
  const end = endedAt === null ? now : Date.parse(endedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 0;
  const lower = from === null ? start : Math.max(start, Date.parse(`${from}T00:00:00Z`));
  const upper = to === null ? end : Math.min(end, Date.parse(`${to}T00:00:00Z`) + 86_400_000);
  return upper > lower ? Math.round((upper - lower) / 1000) : 0;
}

/**
 * Time tracked in the boards' time tracking columns, per person (who started each session), per board and per item,
 * from the sessions monday.com keeps. With from and to, only the part of each session inside those days (UTC); a
 * running session counts up to now. Sessions typed in without a start are not in the sessions and so not counted.
 */
export async function timeReport(
  client: UpstreamClient,
  input: { boardIds?: string[]; from?: string; to?: string; now?: number },
) {
  if (input.from !== undefined && input.to !== undefined && input.to < input.from) {
    throw new NotSentError('Refused: to is before from; nothing was sent.');
  }
  const now = input.now ?? Date.now();
  const spend = budget();
  const boards = await readBoards(client, input.boardIds, spend);
  const perPerson = new Map<string, number>();
  const perBoard: Array<{ id: string; name: string | null; seconds: number }> = [];
  const perItem: Array<{ itemId: string; name: string; boardId: string; seconds: number; running: boolean }> = [];
  let complete = true;
  for (const board of boards) {
    if (!board.columns.some(column => column.type === 'time_tracking')) continue;
    if (!spend.take()) {
      complete = false;
      break;
    }
    const data = await client.query<Data>('timeItemsPage', { ids: [board.id], limit: PAGE });
    const itemsPage = obj(obj(Array.isArray(data.boards) ? data.boards[0] : undefined).items_page);
    if (str(itemsPage.cursor) !== null) complete = false;
    let boardSeconds = 0;
    for (const raw of Array.isArray(itemsPage.items) ? itemsPage.items.map(obj) : []) {
      const itemId = idOf(raw.id);
      if (itemId === null) continue;
      let itemSeconds = 0;
      let running = false;
      for (const value of Array.isArray(raw.column_values) ? raw.column_values.map(obj) : []) {
        if (value.running === true) running = true;
        for (const session of Array.isArray(value.history) ? value.history.map(obj) : []) {
          const seconds = secondsWithin(str(session.started_at), str(session.ended_at), input.from ?? null, input.to ?? null, now);
          if (seconds === 0) continue;
          itemSeconds += seconds;
          const who = idOf(session.started_user_id) ?? 'unknown';
          perPerson.set(who, (perPerson.get(who) ?? 0) + seconds);
        }
      }
      if (itemSeconds > 0) perItem.push({ itemId, name: str(raw.name) ?? '', boardId: board.id, seconds: itemSeconds, running });
      boardSeconds += itemSeconds;
    }
    perBoard.push({ id: board.id, name: board.name, seconds: boardSeconds });
  }
  const names = await userNames(client, spend, [...perPerson.keys()].filter(id => id !== 'unknown'));
  const hours = (seconds: number) => Math.round((seconds / 3600) * 100) / 100;
  const total = [...perPerson.values()].reduce((sum, seconds) => sum + seconds, 0);
  return {
    from: input.from ?? null,
    to: input.to ?? null,
    boardsRead: boards.length,
    complete,
    totalSeconds: total,
    totalHours: hours(total),
    people: [...perPerson]
      .map(([userId, seconds]) => ({ userId, name: names.get(userId) ?? null, seconds, hours: hours(seconds) }))
      .sort((a, b) => b.seconds - a.seconds),
    boards: perBoard.map(board => ({ ...board, hours: hours(board.seconds) })),
    items: perItem
      .sort((a, b) => b.seconds - a.seconds)
      .slice(0, MAX_LISTED)
      .map(item => ({ ...item, hours: hours(item.seconds) })),
  };
}
