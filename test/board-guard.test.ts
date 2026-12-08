// The board guard (src/monday/board-guard.ts): with the shared key and a person, a board the person is not on in
// monday.com is not reached, for reading or changing. Invented boards, people and keys.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMondayGateway, MONDAY_TOKEN_URL } from '../src/gateway.js';
import { mondayToolCatalog } from '../src/gateway.js';
import { columnsData, itemData, itemsPageData, opName, texts, vars } from './helpers.js';

const originalEnv = { ...process.env };
beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('MONDAY_')) delete process.env[name];
});
afterEach(() => {
  process.env = { ...originalEnv };
});

const KEY = 'Zq7pX2vK9mWb4TnR8yLc3HdJ6fGs1QeU'; // gitleaks:allow
const EMAIL = 'mette@example-co.test';
const PERSON = { id: '41', email: EMAIL, status: 'ACTIVE', is_guest: false, is_view_only: false };

type Board = { id: string; board_kind: string; workspace?: { id: string; kind: string } | null; subscribers?: Array<{ id: string }>; team_subscribers?: unknown[] };
const board = (id: string, kind: string, more: Partial<Board> = {}): Board => ({
  id,
  board_kind: kind,
  workspace: { id: '501', kind: 'open' },
  subscribers: [],
  team_subscribers: [],
  ...more,
});

const BOARDS: Record<string, Board> = {
  '1001': board('1001', 'public'),
  '1002': board('1002', 'private'),
  '1003': board('1003', 'private', { subscribers: [{ id: '41' }] }),
  '1004': board('1004', 'share', { team_subscribers: [{ id: '9', users: [{ id: '41' }] }] }),
  '1005': board('1005', 'public', { workspace: { id: '502', kind: 'closed' } }),
};
const ITEM_BOARD: Record<string, string> = { '2001': '1001', '2002': '1002', '2003': '1003' };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function gateway(person: Record<string, unknown> = PERSON, extra: Record<string, unknown> = {}) {
  const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const op = opName(init) ?? '';
    const v = vars(init);
    const users = [person];
    if (op === 'GuardBoards') return json({ data: { boards: (v.ids as string[]).map(id => BOARDS[id]).filter(Boolean), users } });
    if (op === 'GuardItems') {
      const items = (v.ids as string[]).filter(id => ITEM_BOARD[id]).map(id => ({ id, board: BOARDS[ITEM_BOARD[id]!] }));
      return json({ data: { items, users } });
    }
    if (op in extra) return json({ data: extra[op] });
    switch (op) {
      case 'UserByEmail':
        return json({ data: { users } });
      case 'BoardColumns':
        return json({ data: columnsData() });
      case 'CreateItem':
        return json({ data: { create_item: itemData('2009', 'n') } });
      case 'ItemsPage':
        return json({ data: itemsPageData([itemData('2001', 'a')], 'c1') });
      case 'Item':
        return json({ data: { items: [{ ...itemData('2001', 'n'), parent_item: null, subitems: [], updates: [] }] } });
      default:
        return json({ errors: [{ message: `no stub for ${op}` }] }, 404);
    }
  });
  const gw = createMondayGateway({ apiKey: KEY, fetchImpl: fetchImpl as unknown as typeof fetch, policy: { enableWrites: true } });
  const ops = () => fetchImpl.mock.calls.map(([, init]) => opName(init));
  return { gw, fetchImpl, ops };
}

const asPerson = { actAs: { email: EMAIL } };

describe('the board guard with the shared key and a person', () => {
  it('reads a main board, a private board the person is on, and a shareable board through a team', async () => {
    for (const boardId of ['1001', '1003', '1004']) {
      const { gw, ops } = gateway();
      const result = await gw.callTool('list_items', { boardId }, asPerson);
      expect(result.isError, `${boardId}: ${texts(result).join(' ')}`).toBeUndefined();
      expect(ops()[0]).toBe('GuardBoards');
    }
  });

  it('refuses a private board the person is not on, and a board in a closed workspace, before reading it', async () => {
    for (const boardId of ['1002', '1005']) {
      const { gw, ops } = gateway();
      const result = await gw.callTool('list_items', { boardId }, asPerson);
      expect(result.isError).toBe(true);
      expect(texts(result)[0]).toContain('the person is not on it');
      expect(ops()).toEqual(['GuardBoards']);
    }
  });

  it('refuses a guest on a main board, and a board monday.com does not give', async () => {
    const guest = gateway({ ...PERSON, is_guest: true });
    expect((await guest.gw.callTool('list_items', { boardId: '1001' }, asPerson)).isError).toBe(true);
    const missing = gateway();
    const result = await missing.gw.callTool('list_items', { boardId: '1999' }, asPerson);
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toContain('did not find');
  });

  it('refuses a change on a private board, or to an item on one, and sends nothing', async () => {
    const onBoard = gateway();
    expect((await onBoard.gw.callTool('create_item', { boardId: '1002', name: 'n' }, asPerson)).isError).toBe(true);
    expect(onBoard.ops()).not.toContain('CreateItem');

    for (const tool of ['archive_item', 'move_item_to_group', 'add_update'] as const) {
      const input: Record<string, string> =
        tool === 'move_item_to_group' ? { itemId: '2002', groupId: 'topics' } : tool === 'add_update' ? { itemId: '2002', body: 'b' } : { itemId: '2002' };
      const { gw, ops } = gateway();
      const result = await gw.callTool(tool, input, asPerson);
      expect(result.isError, tool).toBe(true);
      expect(ops().some(op => op === 'ArchiveItem' || op === 'MoveToGroup' || op === 'CreateUpdate'), tool).toBe(false);
    }
  });

  it('refuses to edit an update on an item on a private board', async () => {
    const { gw, ops } = gateway(PERSON, { UpdateAuthor: { updates: [{ id: '3002', creator_id: '41', item_id: '2002' }] } });
    const result = await gw.callTool('edit_update', { updateId: '3002', body: 'new' }, asPerson);
    expect(result.isError).toBe(true);
    expect(ops()).not.toContain('EditUpdate');
  });

  it('reads an item on a board the person is on, and refuses one on a board the person is not on', async () => {
    const ok = gateway();
    expect((await ok.gw.callTool('get_item', { itemId: '2001' }, asPerson)).isError).toBeUndefined();
    const refused = gateway();
    expect((await refused.gw.callTool('get_item', { itemId: '2002' }, asPerson)).isError).toBe(true);
    expect(refused.ops()).toEqual(['GuardItems']);
  });

  it('cuts a list of boards, and a next page of items, to the boards the person may reach', async () => {
    const all = Object.keys(BOARDS).map(id => ({ id, name: `Board ${id}`, board_kind: BOARDS[id]!.board_kind, state: 'active' }));
    const boards = gateway(PERSON, { Boards: { boards: all } });
    const listed = await boards.gw.callTool('list_boards', {}, asPerson);
    expect(listed.isError, texts(listed).join(' ')).toBeUndefined();
    const ids = ((listed.structuredContent as { boards: Array<{ id: string }> }).boards ?? []).map(b => b.id);
    expect(ids.sort()).toEqual(['1001', '1003', '1004']);

    const page = gateway(PERSON, {
      NextItemsPage: {
        next_items_page: {
          cursor: null,
          items: [{ ...itemData('2001', 'a'), board: { id: '1001', name: 'x' } }, { ...itemData('2002', 'b'), board: { id: '1002', name: 'y' } }],
        },
      },
    });
    const next = await page.gw.callTool('list_items', { cursor: 'c1' }, asPerson);
    expect(next.isError, texts(next).join(' ')).toBeUndefined();
    expect((next.structuredContent as { items: Array<{ id: string }> }).items.map(i => i.id)).toEqual(['2001']);
  });

  it('asks nothing extra without a person, or with the person\'s own access', async () => {
    const { gw, ops } = gateway();
    expect((await gw.callTool('list_items', { boardId: '1002' })).isError).toBeUndefined();
    expect(ops()).not.toContain('GuardBoards');

    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === MONDAY_TOKEN_URL) return json({ access_token: 'Ac1pO9iU8yT7rE6wQ5aS4dF3', refresh_token: 'Rf2zX5cV1bN7mL3kJ9hG4fD6', expires_in: 86400 }); // gitleaks:allow
      return opName(init) === 'ItemsPage' ? json({ data: itemsPageData([itemData('2001', 'a')]) }) : json({ data: columnsData() });
    });
    const own = createMondayGateway({
      oauth: { clientId: 'Qm9xC1ientIdent', clientSecret: 'Wv3Lq8Zr2Tn6Yb1Hk5Jd9Fs4', refreshToken: 'Rf9aQ7wE3rT9yU2iO6pA4sD8', onRefreshToken: () => undefined }, // gitleaks:allow
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect((await own.callTool('list_items', { boardId: '1002' }, asPerson)).isError).toBeUndefined();
    expect(fetchImpl.mock.calls.map(([, init]) => opName(init))).not.toContain('GuardBoards');
  });

  it('declares the guard\'s requests on every tool that reaches a board', () => {
    const byName = Object.fromEntries(mondayToolCatalog.map(entry => [entry.name, entry.upstream.map(op => op.operation)]));
    expect(byName.list_items).toContain('guardBoards');
    expect(byName.get_item).toContain('guardItems');
    expect(byName.edit_update).toEqual(expect.arrayContaining(['updateAuthor', 'guardItems']));
    expect(byName.list_users).not.toContain('guardBoards');
  });
});
