import { ActAsRefusedError, type ActAs } from '../act-as.js';
import { NotSentError } from '../errors.js';
import type { UpstreamClient } from './client.js';
import type { MutationName, ReadQueryName } from './documents.js';
import { idOf, obj, str } from './values.js';

/**
 * The boards a person may reach when calls are made with a shared API key for a person the host named (`actAs`).
 *
 * The key sees every board its own user sees in monday.com, also private and shareable boards the person is not on.
 * With the key and a person, every board a call names, or that an item, update or page it names is on, is checked
 * first: the person may reach it when the person is subscribed to it (directly or through a team), or when it is a
 * main board in a workspace that is not closed and the person is not a guest. Anything else is refused before anything
 * is sent, and a list of boards or a next page of items is cut to the boards the person may reach. With the person's
 * own access (OAuth) monday.com decides this itself, and no guard is used.
 */

type Data = Record<string, unknown>;

export const BOARD_NOT_REACHABLE =
  'Refused: that board is private or shareable in monday.com, or in a closed workspace, and the person is not on it. ' +
  'With the shared key only boards the person can see in monday.com are used; nothing was sent.';
const NOT_FOUND = 'Refused: monday.com did not find that board or item, or the token has no access to it; nothing was sent.';

/** Reads whose `ids` are board ids. */
const BOARD_READS: ReadonlySet<ReadQueryName> = new Set(['board', 'boardColumns', 'itemsPage', 'myItemsPage', 'timeItemsPage', 'activity']);
/** Reads whose `ids` are item ids. */
const ITEM_READS: ReadonlySet<ReadQueryName> = new Set(['item', 'itemContext', 'updates']);
/** Writes and the variables that name a board or an item. */
const WRITE_BOARD: Partial<Record<MutationName, string>> = {
  createItem: 'boardId',
  changeValues: 'boardId',
  duplicateItem: 'boardId',
  createGroup: 'boardId',
  createColumn: 'boardId',
};
const WRITE_ITEM: Partial<Record<MutationName, string>> = {
  changeValues: 'itemId',
  duplicateItem: 'itemId',
  moveToGroup: 'itemId',
  archiveItem: 'itemId',
  deleteItem: 'itemId',
  createUpdate: 'itemId',
  createSubitem: 'parentId',
  notify: 'targetId',
};
const WRITE_UPDATE: ReadonlySet<MutationName> = new Set(['editUpdate', 'deleteUpdate']);

/** The documents the guard itself sends, for each tool's declared requests (src/tools/monday.ts). */
export function guardOperationsFor(operations: readonly string[]): ReadQueryName[] {
  const out = new Set<ReadQueryName>();
  for (const op of operations) {
    if (BOARD_READS.has(op as ReadQueryName) || op === 'boards' || op === 'nextItemsPage' || op in WRITE_BOARD) out.add('guardBoards');
    if (ITEM_READS.has(op as ReadQueryName) || op in WRITE_ITEM) out.add('guardItems');
    if (WRITE_UPDATE.has(op as MutationName)) {
      out.add('updateAuthor');
      out.add('guardItems');
    }
  }
  return [...out];
}

function ids(value: unknown): string[] {
  const list = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  return list.map(v => idOf(v)).filter((v): v is string => v !== null);
}

interface Person {
  id: string;
  guest: boolean;
}

/** A client that checks every board a call reaches against the person (see above). One per call. */
export function boardGuardedClient(inner: UpstreamClient, actAs: Readonly<ActAs>): UpstreamClient {
  let person: Person | undefined;
  const verdicts = new Map<string, boolean>();
  /** The board of each item already judged in this call. */
  const boardOf = new Map<string, string>();

  const personFrom = (list: unknown): Person => {
    if (person) return person;
    const users = (Array.isArray(list) ? list : []).map(obj);
    const matches = users.filter(
      u => typeof u.email === 'string' && u.email.trim().toLowerCase() === actAs.email && u.status === 'ACTIVE',
    );
    const id = matches.length === 1 ? idOf(matches[0]?.id) : null;
    if (id === null) throw new ActAsRefusedError('no_user');
    // A missing flag counts as a guest: the narrower reading.
    person = { id, guest: matches[0]?.is_guest !== false };
    return person;
  };

  const reachable = (board: Data, who: Person): boolean => {
    const subscribers = Array.isArray(board.subscribers) ? board.subscribers.map(s => idOf(obj(s).id)) : [];
    const teamUsers = (Array.isArray(board.team_subscribers) ? board.team_subscribers : []).flatMap(team => {
      const users = obj(team).users;
      return Array.isArray(users) ? users.map(u => idOf(obj(u).id)) : [];
    });
    if (subscribers.includes(who.id) || teamUsers.includes(who.id)) return true;
    const workspace = board.workspace === null || board.workspace === undefined ? {} : obj(board.workspace);
    return str(board.board_kind) === 'public' && str(workspace.kind) !== 'closed' && !who.guest;
  };

  const judge = (board: Data, who: Person): void => {
    const id = idOf(board.id);
    if (id !== null) verdicts.set(id, reachable(board, who));
  };

  /** The verdict for each board, read once per call. */
  const checkBoards = async (boardIds: string[]): Promise<Map<string, boolean>> => {
    const unknown = [...new Set(boardIds)].filter(id => !verdicts.has(id));
    if (unknown.length > 0) {
      const data = await inner.query<Data>('guardBoards', { ids: unknown, emails: [actAs.email] });
      const who = personFrom(data.users);
      for (const board of Array.isArray(data.boards) ? data.boards : []) judge(obj(board), who);
    }
    return verdicts;
  };

  const requireBoards = async (boardIds: string[]): Promise<void> => {
    if (boardIds.length === 0) return;
    const known = await checkBoards(boardIds);
    for (const id of boardIds) {
      const verdict = known.get(id);
      if (verdict === undefined) throw new NotSentError(NOT_FOUND);
      if (!verdict) throw new NotSentError(BOARD_NOT_REACHABLE);
    }
  };

  /** Judge each item's board from an answer that holds the items with their board's access and the person. */
  const judgeItems = (data: Data, itemIds: string[]): void => {
    const who = personFrom(data.users);
    const items = (Array.isArray(data.items) ? data.items : []).map(obj);
    for (const id of new Set(itemIds)) {
      const item = items.find(i => idOf(i.id) === id);
      const board = item ? obj(item.board) : undefined;
      const boardId = board ? idOf(board.id) : null;
      if (!board || boardId === null) throw new NotSentError(NOT_FOUND);
      judge(board, who);
      boardOf.set(id, boardId);
      if (!verdicts.get(boardId)) throw new NotSentError(BOARD_NOT_REACHABLE);
    }
  };

  const requireItems = async (itemIds: string[]): Promise<void> => {
    const unknown = [...new Set(itemIds)].filter(id => !boardOf.has(id));
    for (const id of itemIds) {
      const board = boardOf.get(id);
      if (board !== undefined && !verdicts.get(board)) throw new NotSentError(BOARD_NOT_REACHABLE);
    }
    if (unknown.length === 0) return;
    judgeItems(await inner.query<Data>('guardItems', { ids: unknown, emails: [actAs.email] }), unknown);
  };

  const boardOfItem = (item: unknown): string | null => idOf(obj(obj(item).board).id);

  return {
    async query<T>(name: ReadQueryName, variables?: Record<string, unknown>): Promise<T> {
      if (BOARD_READS.has(name)) await requireBoards(ids(variables?.ids));
      if (ITEM_READS.has(name)) await requireItems(ids(variables?.ids));
      const data = await inner.query<Data>(name, variables);
      // A change's item context holds its board's access and the person: judged from it, before any change is sent.
      if (name === 'itemContextAs') judgeItems(data, ids(variables?.ids));
      if (name === 'boards' && Array.isArray(data.boards)) {
        const known = await checkBoards(data.boards.map(b => idOf(obj(b).id)).filter((v): v is string => v !== null));
        return { ...data, boards: data.boards.filter(b => known.get(idOf(obj(b).id) ?? '') === true) } as T;
      }
      if (name === 'nextItemsPage') {
        const page = obj(data.next_items_page);
        const items = Array.isArray(page.items) ? page.items : [];
        const known = await checkBoards(items.map(boardOfItem).filter((v): v is string => v !== null));
        return { ...data, next_items_page: { ...page, items: items.filter(i => known.get(boardOfItem(i) ?? '') === true) } } as T;
      }
      return data as T;
    },
    async mutate<T>(name: MutationName, variables: Record<string, unknown>): Promise<T> {
      const boardVar = WRITE_BOARD[name];
      const itemVar = WRITE_ITEM[name];
      if (boardVar) await requireBoards(ids(variables[boardVar]));
      if (itemVar) await requireItems(ids(variables[itemVar]));
      if (WRITE_UPDATE.has(name)) {
        const found = await inner.query<Data>('updateAuthor', { ids: ids(variables.id) });
        const update = Array.isArray(found.updates) ? obj(found.updates[0]) : {};
        const itemId = idOf(update.item_id);
        if (itemId === null) throw new NotSentError(NOT_FOUND);
        await requireItems([itemId]);
      }
      return inner.mutate<T>(name, variables);
    },
  };
}
