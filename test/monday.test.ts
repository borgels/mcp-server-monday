// The monday.com side: column values in the form monday.com documents, filters, the board summary, my items,
// status and assignment. Answers are in the documented form, with invented data.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { activityTime, boardSummary } from '../src/monday/items.js';
import { READ_QUERIES } from '../src/monday/documents.js';
import { DAILY_LIMIT_REFUSED, MondayClient, nextMidnightUtc } from '../src/monday/client.js';
import { columnJson, columnValuesJson, findColumn, statusLabels, toColumn, type BoardColumn } from '../src/monday/values.js';
import {
  STATUS_SETTINGS,
  boardData,
  COLUMNS,
  columnsData,
  gateway,
  itemContextAsData,
  itemContextData,
  itemData,
  itemsPageData,
  makeClient,
  ME,
  opName,
  stubFetch,
  texts,
  vars,
  guardAnswer,
} from './helpers.js';

const originalEnv = { ...process.env };
beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('MONDAY_')) delete process.env[name];
  process.env.MONDAY_ENABLE_WRITES = 'true';
});
afterEach(() => {
  process.env = { ...originalEnv };
});

const me = () => '11';
const column = (type: string, settings?: unknown): BoardColumn => ({ id: `${type}1`, title: type, type, settings });

describe('column values', () => {
  it('turns plain values into the JSON monday.com documents for each column type', () => {
    expect(columnJson(column('text'), 'k', 'Hello', me)).toBe('Hello');
    expect(columnJson(column('long_text'), 'k', 'Many words', me)).toEqual({ text: 'Many words' });
    expect(columnJson(column('numbers'), 'k', 7.5, me)).toBe('7.5');
    expect(columnJson(column('numbers'), 'k', '-3', me)).toBe('-3');
    expect(columnJson(column('status'), 'k', 'Done', me)).toEqual({ label: 'Done' });
    expect(columnJson(column('status'), 'k', 2, me)).toEqual({ index: 2 });
    expect(columnJson(column('dropdown'), 'k', ['Red', 'Blue'], me)).toEqual({ labels: ['Red', 'Blue'] });
    expect(columnJson(column('people'), 'k', ['me', 12], me)).toEqual({
      personsAndTeams: [
        { id: 11, kind: 'person' },
        { id: 12, kind: 'person' },
      ],
    });
    expect(columnJson(column('date'), 'k', '2026-12-24', me)).toEqual({ date: '2026-12-24' });
    expect(columnJson(column('date'), 'k', '2026-12-24 09:30', me)).toEqual({ date: '2026-12-24', time: '09:30:00' });
    expect(columnJson(column('timeline'), 'k', { from: '2026-12-01', to: '2026-12-24' }, me)).toEqual({ from: '2026-12-01', to: '2026-12-24' });
    expect(columnJson(column('checkbox'), 'k', true, me)).toEqual({ checked: 'true' });
    expect(columnJson(column('checkbox'), 'k', false, me)).toBeNull();
    expect(columnJson(column('email'), 'k', 'anna@example-co.test', me)).toEqual({ email: 'anna@example-co.test', text: 'anna@example-co.test' });
    expect(columnJson(column('link'), 'k', 'https://example.test/brief', me)).toEqual({ url: 'https://example.test/brief', text: 'https://example.test/brief' });
    expect(columnJson(column('rating'), 'k', 4, me)).toEqual({ rating: 4 });
    expect(columnJson(column('hour'), 'k', '14:05', me)).toEqual({ hour: 14, minute: 5 });
    expect(columnJson(column('board_relation'), 'k', [2001, '2002'], me)).toEqual({ item_ids: [2001, 2002] });
    expect(columnJson(column('dependency'), 'k', '2001', me)).toEqual({ item_ids: [2001] });
  });

  it('clears any column with null, and passes an object on as the column JSON', () => {
    for (const type of ['text', 'status', 'people', 'date', 'numbers', 'timeline']) {
      expect(columnJson(column(type), 'k', null, me), type).toBeNull();
    }
    expect(columnJson(column('location'), 'k', { lat: '55.6', lng: '12.5', address: 'Somewhere' }, me)).toEqual({
      lat: '55.6',
      lng: '12.5',
      address: 'Somewhere',
    });
  });

  it('refuses a value the column cannot take, before anything is sent, naming only the key', () => {
    const cases: Array<[string, unknown]> = [
      ['numbers', 'twelve'],
      ['date', '24.12.2026'],
      ['date', '2026-02-30'],
      ['people', ['Anna']],
      ['people', ['1234567890123456789']],
      ['email', 'not an email'],
      ['link', 'javascript:alert(1)'],
      ['rating', 11],
      ['hour', '25:00'],
      ['timeline', '2026-12-01'],
      ['formula', '1+1'],
      ['mirror', 'x'],
      ['location', 'Somewhere'],
    ];
    for (const [type, value] of cases) {
      expect(() => columnJson(column(type), 'My column', value as never, me), `${type} ${String(value)}`).toThrow(
        /Refused: the value for column "My column".*nothing was sent/,
      );
    }
  });

  it('finds a column by id, or by a title only one column has', () => {
    const columns: BoardColumn[] = [
      { id: 'status', title: 'Status', type: 'status' },
      { id: 'date4', title: 'Due', type: 'date' },
      { id: 'date5', title: 'Due', type: 'date' },
    ];
    expect(findColumn(columns, 'status')?.id).toBe('status');
    expect(findColumn(columns, ' STATUS ')?.id).toBe('status');
    expect(findColumn(columns, 'Due')).toBeUndefined();
    expect(() => columnValuesJson(columns, { Due: '2026-12-24' }, me)).toThrow(/names no column/);
    expect(() => columnValuesJson(columns, { status: 'Done', Status: 'Stuck' }, me)).toThrow(/given twice/);
    expect(columnValuesJson(columns, { date5: '2026-12-24' }, me)).toBe('{"date5":{"date":"2026-12-24"}}');
  });

  it('reads status labels and which count as done, in both settings forms', () => {
    const asObject = statusLabels(column('status', { labels: { '0': 'Working on it', '1': 'Done', '5': '' }, done_colors: [1] }));
    expect(asObject.labels).toEqual([
      { index: 0, label: 'Working on it' },
      { index: 1, label: 'Done' },
    ]);
    expect([...asObject.done]).toEqual([1]);
    const asArray = statusLabels(column('status', JSON.stringify({ labels: [{ id: 3, label: 'Stuck' }, { index: 1, label: 'Done' }] })));
    expect(asArray.labels).toEqual([
      { index: 1, label: 'Done' },
      { index: 3, label: 'Stuck' },
    ]);
    expect(statusLabels(column('status', 'not json')).labels).toEqual([]);
  });

  it('reads column values into the fixed form, with typed fields where monday.com gives them', () => {
    expect(toColumn({ id: 'tl', type: 'timeline', text: '', column: { title: 'Plan' }, from: '2026-12-01', to: '2026-12-24' })).toMatchObject({
      id: 'tl',
      title: 'Plan',
      from: '2026-12-01',
      to: '2026-12-24',
    });
    expect(toColumn({ id: 'rel', type: 'board_relation', text: null, column: { title: 'Client' }, display_value: 'Example Co', linked_item_ids: ['9'] })).toMatchObject({
      text: 'Example Co',
      ids: ['9'],
    });
  });

  it('reads the activity log time, a count of 100-nanosecond steps', () => {
    expect(activityTime('17651808000000000')).toBe('2025-12-08T08:00:00.000Z');
    expect(activityTime('soon')).toBeNull();
  });
});

describe('list_items', () => {
  it('builds the documented filter rules from labels, people, dates and words', async () => {
    const { gw, fetchImpl } = gateway({ BoardColumns: { body: columnsData() }, Me: { body: ME }, ItemsPage: { body: itemsPageData([itemData('2001', 'n')], 'c-1') } });
    const result = await gw.callTool('list_items', {
      boardId: '1001',
      groupId: 'topics',
      search: 'launch',
      assignedTo: ['me', 12],
      status: ['done', 'Stuck'],
      dueFrom: '2026-12-01',
      dueTo: '2026-12-31',
      limit: 100,
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ nextCursor: 'c-1', items: [{ id: '2001' }] });
    const sent = vars(fetchImpl.mock.calls.find(([, init]) => opName(init) === 'ItemsPage')?.[1]);
    expect(sent).toEqual({
      ids: ['1001'],
      limit: 100,
      queryParams: {
        operator: 'and',
        rules: [
          { column_id: 'group', compare_value: ['topics'], operator: 'any_of' },
          { column_id: 'name', compare_value: ['launch'], operator: 'contains_text' },
          { column_id: 'person', compare_value: ['person-11', 'person-12'], operator: 'any_of' },
          { column_id: 'status', compare_value: [1, 2], operator: 'any_of' },
          { column_id: 'date4', compare_value: ['2026-12-01', '2026-12-31'], operator: 'between' },
        ],
      },
    });
  });

  it('refuses a label the board does not have, and a cursor with filters', async () => {
    const { gw, fetchImpl } = gateway({ BoardColumns: { body: columnsData() } });
    const unknown = await gw.callTool('list_items', { boardId: '1001', status: ['Waiting'] });
    expect(unknown.isError).toBe(true);
    expect(texts(unknown)[0]).toContain('"Waiting" is not a label');
    expect(fetchImpl.mock.calls.some(([, init]) => opName(init) === 'ItemsPage')).toBe(false);

    const mixed = await gw.callTool('list_items', { cursor: 'c-1', groupId: 'topics' });
    expect(mixed.isError).toBe(true);
    expect(texts(mixed)[0]).toContain('Give cursor alone');
  });

  it('reads the next page with the cursor alone', async () => {
    const { gw, fetchImpl } = gateway({ NextItemsPage: { body: { next_items_page: { cursor: null, items: [itemData('2003', 'm')] } } } });
    const result = await gw.callTool('list_items', { cursor: 'c-1' });
    expect(result.structuredContent).toMatchObject({ nextCursor: null, items: [{ id: '2003' }] });
    expect(vars(fetchImpl.mock.calls[0]?.[1])).toEqual({ cursor: 'c-1', limit: 50 });
  });
});

describe('board_summary', () => {
  it('counts per group, status and person, and lists what is past its date and not done', async () => {
    const page = itemsPageData(
      [
        itemData('1', 'Brief', { status: 'Done', done: true, people: ['11'], date: '2026-11-01', group: 'group_done' }),
        itemData('2', 'Wireframes', { status: 'Working on it', people: ['11', '12'], date: '2026-12-01' }),
        itemData('3', 'Copy', { status: 'Stuck', date: '2026-11-15' }),
        itemData('4', 'Launch', { status: 'Working on it', people: ['12'], date: '2026-12-20' }),
      ],
      'c-1',
    );
    const fetchImpl = stubFetch({
      Board: { body: boardData() },
      ItemsPage: { body: page },
      NextItemsPage: { body: { next_items_page: { cursor: null, items: [itemData('5', 'Archived thing', { date: '2026-10-01', state: 'archived' })] } } },
    });
    const summary = await boardSummary(makeClient(fetchImpl), { boardId: '1001', today: '2026-12-08' });
    expect(summary).toMatchObject({ counted: 5, complete: true, done: 1, overdueCount: 2 });
    expect(summary.groups).toEqual([
      { id: 'topics', title: 'This week', count: 4 },
      { id: 'group_done', title: 'Done', count: 1 },
    ]);
    expect(summary.statuses[0]?.counts).toEqual([
      { label: 'Working on it', count: 3 },
      { label: 'Done', count: 1 },
      { label: 'Stuck', count: 1 },
    ]);
    expect(summary.people[0]).toMatchObject({ unassigned: 2, counts: [{ userId: '11', count: 2 }, { userId: '12', count: 2 }] });
    expect(summary.overdue.map(entry => [entry.id, entry.date, entry.status])).toEqual([
      ['3', '2026-11-15', 'Stuck'],
      ['2', '2026-12-01', 'Working on it'],
    ]);
  });
});

describe('my_items', () => {
  const SUB_COLUMNS = [
    { id: 'name', title: 'Name', type: 'name', settings: {} },
    { id: 'status', title: 'Status', type: 'status', settings: STATUS_SETTINGS },
    { id: 'owner', title: 'Owner', type: 'people', settings: {} },
    { id: 'timeline', title: 'Timeline', type: 'timeline', settings: {} },
  ];
  const withSubitems = () => {
    const data = boardData();
    const board = data.boards[0]!;
    return { boards: [{ ...board, columns: [...board.columns, { id: 'subitems', title: 'Subitems', type: 'subtasks', settings: { boardIds: [1002] } }] }] };
  };
  const subitem = {
    id: '2101',
    name: 'Write the copy',
    state: 'active',
    url: null,
    created_at: null,
    updated_at: null,
    group: { id: 'topics', title: 'Subitems' },
    board: { id: '1002', name: 'Subitems of Website relaunch' },
    column_values: [
      { id: 'owner', type: 'people', text: 'Mette', value: null, column: { title: 'Owner' }, persons_and_teams: [{ id: '41', kind: 'person' }] },
      { id: 'timeline', type: 'timeline', text: '', value: null, column: { title: 'Timeline' }, from: '2026-12-01', to: '2026-12-10' },
    ],
    parent_item: { id: '2001', name: 'Open task' },
  };

  it('finds the items and subitems the person is on in any people column, leaving out what is done', async () => {
    const { gw, fetchImpl } = gateway({
      UserByEmail: { body: { users: [{ id: '41', email: 'mette@example-co.test', status: 'ACTIVE', is_guest: false, is_view_only: false }] } },
      Board: { body: withSubitems() },
      BoardColumns: { body: { boards: [{ id: '1002', columns: SUB_COLUMNS }] } },
      MyItemsPage: {
        body: itemsPageData([
          { ...itemData('2001', 'Open task', { people: ['41'], date: '2026-12-12' }), parent_item: null },
          { ...itemData('2002', 'Finished task', { people: ['41'], status: 'Done', done: true }), parent_item: null },
        ]),
      },
    });
    // The subitem board answers with the subitem, the main board with its items.
    fetchImpl.mockImplementation(async (_input, init) => {
      const op = opName(init);
      const v = vars(init);
      const guard = guardAnswer(init);
      if (guard) return new Response(JSON.stringify({ data: guard }), { status: 200, headers: { 'content-type': 'application/json' } });
      const body =
        op === 'MyItemsPage' && (v.ids as string[])[0] === '1002'
          ? { data: itemsPageData([subitem]) }
          : op === 'MyItemsPage'
            ? { data: itemsPageData([
                { ...itemData('2001', 'Open task', { people: ['41'], date: '2026-12-12' }), parent_item: null },
                { ...itemData('2002', 'Finished task', { people: ['41'], status: 'Done', done: true }), parent_item: null },
              ]) }
            : op === 'UserByEmail'
              ? { data: { users: [{ id: '41', email: 'mette@example-co.test', status: 'ACTIVE', is_guest: false, is_view_only: false }] } }
              : op === 'Board'
                ? { data: withSubitems() }
                : { data: { boards: [{ id: '1002', columns: SUB_COLUMNS }] } };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const result = await gw.callTool('my_items', { boardIds: ['1001'] }, { actAs: { email: 'mette@example-co.test' } });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    const data = result.structuredContent as { personId: string; complete: boolean; boards: Array<{ id: string; subitemsOf: string | null; items: Array<{ id: string; due: string | null; parentItem: unknown }> }> };
    expect(data).toMatchObject({ personId: '41', complete: true });
    expect(data.boards.map(board => [board.id, board.subitemsOf, board.items.map(item => [item.id, item.due])])).toEqual([
      ['1001', null, [['2001', '2026-12-12']]],
      ['1002', '1001', [['2101', '2026-12-10']]],
    ]);
    expect(data.boards[1]?.items[0]?.parentItem).toEqual({ id: '2001', name: 'Open task' });
    const pages = fetchImpl.mock.calls.filter(([, init]) => opName(init) === 'MyItemsPage').map(([, init]) => vars(init));
    expect(pages.map(v => v.queryParams)).toEqual([
      { operator: 'or', rules: [{ column_id: 'person', compare_value: ['person-41'], operator: 'any_of' }] },
      { operator: 'or', rules: [{ column_id: 'owner', compare_value: ['person-41'], operator: 'any_of' }] },
    ]);
    // With the shared key and a person, the board guard reads the main board and the subitem board once each.
    expect(fetchImpl.mock.calls.map(([, init]) => opName(init))).toEqual(['UserByEmail', 'GuardBoards', 'Board', 'GuardBoards', 'BoardColumns', 'MyItemsPage', 'MyItemsPage']);
  });

  it('refuses a person who is not an active user of the account', async () => {
    const { gw } = gateway({ UserByEmail: { body: { users: [{ id: '41', email: 'mette@example-co.test', status: 'INACTIVE' }] } } });
    const result = await gw.callTool('my_items', {}, { actAs: { email: 'mette@example-co.test' } });
    expect(result).toMatchObject({ isError: true, actAsRefused: 'no_user' });
  });
});

describe('the person', () => {
  const user = (flags: Record<string, unknown>) => ({
    UserByEmail: { body: { users: [{ id: '41', email: 'mette@example-co.test', status: 'ACTIVE', ...flags }] } },
    BoardColumns: { body: columnsData() },
    CreateItem: { body: { create_item: itemData('2002', 'n') } },
  });

  it('must be a member or an admin: a viewer, a guest or a user without the flags is no user, and nothing is sent', async () => {
    for (const flags of [{ is_guest: true, is_view_only: false }, { is_guest: false, is_view_only: true }, {}]) {
      const { gw, fetchImpl } = gateway(user(flags));
      const result = await gw.callTool('create_item', { boardId: '1001', name: 'n' }, { actAs: { email: 'mette@example-co.test' } });
      expect(result, JSON.stringify(flags)).toMatchObject({ isError: true, actAsRefused: 'no_user' });
      expect(fetchImpl.mock.calls.some(([, init]) => opName(init) === 'CreateItem')).toBe(false);
    }
    const { gw } = gateway(user({ is_guest: false, is_view_only: false }));
    const ok = await gw.callTool('create_item', { boardId: '1001', name: 'n' }, { actAs: { email: 'mette@example-co.test' } });
    expect(ok.isError).toBeUndefined();
  });

  it("edits only the person's own update with a person, and asks monday.com nothing extra without one", async () => {
    const routes = (creator: string) => ({
      ...user({ is_guest: false, is_view_only: false }),
      UpdateAuthor: { body: { updates: [{ id: '3002', creator_id: creator, item_id: '2001' }] } },
      EditUpdate: { body: { edit_update: { id: '3002' } } },
    });
    const asPerson = { actAs: { email: 'mette@example-co.test' } };
    const others = gateway(routes('11'));
    const refused = await others.gw.callTool('edit_update', { updateId: '3002', body: 'new' }, asPerson);
    expect(refused.isError).toBe(true);
    expect(texts(refused)[0]).toContain("only the person's own updates");
    expect(others.fetchImpl.mock.calls.some(([, init]) => opName(init) === 'EditUpdate')).toBe(false);

    const own = gateway(routes('41'));
    expect((await own.gw.callTool('edit_update', { updateId: '3002', body: 'new' }, asPerson)).isError).toBeUndefined();

    const missing = gateway({ ...routes('41'), UpdateAuthor: { body: { updates: [] } } });
    expect((await missing.gw.callTool('edit_update', { updateId: '3002', body: 'new' }, asPerson)).isError).toBe(true);

    const token = gateway(routes('11'));
    expect((await token.gw.callTool('edit_update', { updateId: '3002', body: 'new' })).isError).toBeUndefined();
    expect(token.fetchImpl.mock.calls.map(([, init]) => opName(init))).toEqual(['EditUpdate']);
  });
});

describe('set_status and assign_item', () => {
  const ROUTES = {
    ItemContext: { body: itemContextData(itemData('2001', 'n', { people: ['12', '13'] })) },
    Me: { body: ME },
    ChangeValues: { body: { change_multiple_column_values: { id: '2001', name: 'n' } } },
  };

  it('sets a status by the index of its label, whatever the case of the label given', async () => {
    const { gw, fetchImpl } = gateway(ROUTES);
    const result = await gw.callTool('set_status', { itemId: '2001', label: 'stuck' });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ columnId: 'status', label: 'Stuck' });
    const sent = vars(fetchImpl.mock.calls.at(-1)?.[1]);
    expect(sent).toEqual({ boardId: '1001', itemId: '2001', values: '{"status":{"index":2}}', labels: false });
  });

  it('adds, removes and replaces people, keeping who is already on the item', async () => {
    const cases: Array<[string, Array<string | number>, unknown]> = [
      ['add', ['me'], { person: { personsAndTeams: [{ id: 12, kind: 'person' }, { id: 13, kind: 'person' }, { id: 11, kind: 'person' }] } }],
      ['remove', [12], { person: { personsAndTeams: [{ id: 13, kind: 'person' }] } }],
      ['replace', [14], { person: { personsAndTeams: [{ id: 14, kind: 'person' }] } }],
      ['replace', [], { person: null }],
    ];
    for (const [mode, userIds, expected] of cases) {
      const { gw, fetchImpl } = gateway(ROUTES);
      const result = await gw.callTool('assign_item', { itemId: '2001', userIds, mode });
      expect(result.isError, `${mode} ${texts(result).join(' ')}`).toBeUndefined();
      expect(JSON.parse(String(vars(fetchImpl.mock.calls.at(-1)?.[1]).values)), mode).toEqual(expected);
    }
  });

  it('keeps a team on the column a team, also when a user has the same id', async () => {
    const item = itemData('2001', 'n', { people: ['12'] }) as { column_values: Array<Record<string, unknown>> };
    const withTeam = {
      ...item,
      column_values: item.column_values.map(value =>
        value.id === 'person' ? { ...value, persons_and_teams: [{ id: '12', kind: 'person' }, { id: '13', kind: 'team' }] } : value,
      ),
    };
    const routes = { ...ROUTES, ItemContext: { body: itemContextData(withTeam as { id: string; column_values: unknown[] }) } };
    const cases: Array<[string, Array<string | number>, unknown]> = [
      ['add', [14], { person: { personsAndTeams: [{ id: 12, kind: 'person' }, { id: 13, kind: 'team' }, { id: 14, kind: 'person' }] } }],
      ['remove', [13], { person: { personsAndTeams: [{ id: 12, kind: 'person' }, { id: 13, kind: 'team' }] } }],
      ['remove', [12], { person: { personsAndTeams: [{ id: 13, kind: 'team' }] } }],
    ];
    for (const [mode, userIds, expected] of cases) {
      const { gw, fetchImpl } = gateway(routes);
      const result = await gw.callTool('assign_item', { itemId: '2001', userIds, mode });
      expect(result.isError, `${mode} ${texts(result).join(' ')}`).toBeUndefined();
      expect(JSON.parse(String(vars(fetchImpl.mock.calls.at(-1)?.[1]).values)), `${mode} ${userIds}`).toEqual(expected);
    }
  });

  it('declares the emails of a user lookup as non-null strings, as monday.com 2026-10 requires', () => {
    expect(READ_QUERIES.userByEmail).toContain('$emails: [String!]');
    expect(READ_QUERIES.users).toContain('$emails: [String!]');
  });

  it('asks which column when the board has two of the kind', async () => {
    const twoStatus = [...COLUMNS, { id: 'status_2', title: 'Approval', type: 'status', settings: { labels: { '0': 'Yes' } } }];
    const { gw, fetchImpl } = gateway({ ...ROUTES, ItemContext: { body: itemContextData(itemData('2001', 'n'), twoStatus) } });
    const result = await gw.callTool('set_status', { itemId: '2001', label: 'Done' });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toContain('status');
    expect(fetchImpl.mock.calls.some(([, init]) => opName(init) === 'ChangeValues')).toBe(false);
    const named = await gw.callTool('set_status', { itemId: '2001', label: 'Yes', columnId: 'status_2' });
    expect(named.isError).toBeUndefined();
  });
});

describe('requests per change', () => {
  const asPerson = { actAs: { email: 'mette@example-co.test' } };
  const ops = (fetchImpl: { mock: { calls: unknown[][] } }) => fetchImpl.mock.calls.map(call => opName(call[1] as RequestInit));

  it('sets a status in two requests, also for a person: the item with its board and the person, then the change', async () => {
    const routes = {
      ItemContext: { body: itemContextData(itemData('2001', 'n')) },
      ItemContextAs: { body: itemContextAsData(itemData('2001', 'n'), { id: '41', email: 'mette@example-co.test' }) },
      ChangeValues: { body: { change_multiple_column_values: { id: '2001', name: 'n' } } },
    };
    const token = gateway(routes);
    expect((await token.gw.callTool('set_status', { itemId: '2001', label: 'Done' })).isError).toBeUndefined();
    expect(ops(token.fetchImpl)).toEqual(['ItemContext', 'ChangeValues']);
    const person = gateway(routes);
    expect((await person.gw.callTool('set_status', { itemId: '2001', label: 'Done' }, asPerson)).isError).toBeUndefined();
    expect(ops(person.fetchImpl)).toEqual(['ItemContextAs', 'ChangeValues']);
    expect(vars(person.fetchImpl.mock.calls[0]?.[1])).toEqual({ ids: ['2001'], emails: ['mette@example-co.test'] });
  });

  it('refuses a viewer in the same request, before the change', async () => {
    const { gw, fetchImpl } = gateway({
      ItemContextAs: { body: itemContextAsData(itemData('2001', 'n'), { id: '41', email: 'mette@example-co.test', is_view_only: true }) },
    });
    const result = await gw.callTool('set_status', { itemId: '2001', label: 'Done' }, asPerson);
    expect(result).toMatchObject({ isError: true, actAsRefused: 'no_user' });
    expect(ops(fetchImpl)).toEqual(['ItemContextAs']);
  });

  it('assigns, and changes an item without its board, in two requests', async () => {
    const routes = {
      ItemContextAs: { body: itemContextAsData(itemData('2001', 'n', { people: ['12'] }), { id: '41', email: 'mette@example-co.test' }) },
      ChangeValues: { body: { change_multiple_column_values: { id: '2001', name: 'n' } } },
    };
    const assign = gateway(routes);
    const assigned = await assign.gw.callTool('assign_item', { itemId: '2001', userIds: ['me'] }, asPerson);
    expect(assigned.isError).toBeUndefined();
    expect(ops(assign.fetchImpl)).toEqual(['ItemContextAs', 'ChangeValues']);
    expect(JSON.parse(String(vars(assign.fetchImpl.mock.calls[1]?.[1]).values))).toEqual({
      person: { personsAndTeams: [{ id: 12, kind: 'person' }, { id: 41, kind: 'person' }] },
    });
    const change = gateway(routes);
    expect((await change.gw.callTool('update_item', { itemId: '2001', values: { status: 'Done' } }, asPerson)).isError).toBeUndefined();
    expect(ops(change.fetchImpl)).toEqual(['ItemContextAs', 'ChangeValues']);
  });
});

describe('the daily limit', () => {
  const limited = { errors: [{ message: 'Daily limit exceeded', extensions: { code: 'DAILY_LIMIT_EXCEEDED' } }] };

  it('sends nothing more after monday.com says the daily limit is used up, until midnight UTC', async () => {
    for (const answer of [{ status: 200, body: limited }, { status: 429, body: limited }]) {
      let now = Date.UTC(2026, 11, 8, 15, 0, 0);
      const fetchImpl = stubFetch({ Me: answer });
      const client = new MondayClient({ apiKey: 'fake-monday-token-aaaabbbbcccc', fetchImpl, now: () => now, maxAttempts: 1 }); // gitleaks:allow
      await expect(client.query('me')).rejects.toThrow('DAILY_LIMIT_EXCEEDED');
      await expect(client.query('me')).rejects.toThrow(DAILY_LIMIT_REFUSED);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      now = Date.UTC(2026, 11, 9, 0, 0, 1);
      await expect(client.query('me')).rejects.toThrow('DAILY_LIMIT_EXCEEDED');
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    }
  });

  it('keeps an ordinary 429 an ordinary error, and keeps sending', async () => {
    const fetchImpl = stubFetch({ Me: { status: 429, body: { errors: [{ extensions: { code: 'RATE_LIMIT_EXCEEDED' } }] } } });
    const client = new MondayClient({ apiKey: 'fake-monday-token-aaaabbbbcccc', fetchImpl, maxAttempts: 1 }); // gitleaks:allow
    await expect(client.query('me')).rejects.toThrow('429');
    await expect(client.query('me')).rejects.toThrow('429');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('finds the next midnight UTC', () => {
    expect(new Date(nextMidnightUtc(Date.UTC(2026, 11, 31, 23, 59))).toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });
});

describe('other changes', () => {
  it('writes an update and a reply as documented', async () => {
    const { gw, fetchImpl } = gateway({ CreateUpdate: { body: { create_update: { id: '3002', created_at: '2026-12-08T09:00:00Z' } } } });
    await gw.callTool('add_update', { itemId: '2001', body: 'Sent to the client', replyTo: '3001' });
    expect(vars(fetchImpl.mock.calls[0]?.[1])).toEqual({ itemId: '2001', body: 'Sent to the client', parentId: '3001' });
  });

  it('refuses values for a first subitem, which cannot be checked', async () => {
    const { gw, fetchImpl } = gateway({ Item: { body: { items: [{ ...itemData('2001', 'n'), parent_item: null, subitems: [], updates: [] }] } } });
    const result = await gw.callTool('create_subitem', { parentItemId: '2001', name: 'Sub', values: { Status: 'Done' } });
    expect(result.isError).toBe(true);
    expect(fetchImpl.mock.calls.some(([, init]) => opName(init) === 'CreateSubitem')).toBe(false);
  });

  it('marks delete tools destructive and keeps them off without writes', async () => {
    delete process.env.MONDAY_ENABLE_WRITES;
    const { gw, fetchImpl } = gateway({});
    const result = await gw.callTool('delete_item', { itemId: '2001' });
    expect(result.isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(gw.tools.find(tool => tool.name === 'delete_item')?.riskLevel).toBe('destructive');
  });
});

describe('search_capabilities', () => {
  it('finds the tools a word fits, best first, and calls nothing at monday.com', async () => {
    const { gw, fetchImpl } = gateway();
    const result = await gw.callTool('search_capabilities', { query: 'status' });
    expect(result.isError).toBeUndefined();
    const tools = (result.structuredContent as { tools: Array<{ name: string }> }).tools.map(t => t.name);
    expect(tools[0]).toBe('monday_set_status');
    expect(tools).not.toContain('monday_search_capabilities');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('lists every tool when nothing fits', async () => {
    const { gw } = gateway();
    const result = await gw.callTool('search_capabilities', { query: 'zzzz', limit: 50 });
    const data = result.structuredContent as { note?: string; tools: unknown[] };
    expect(data.note).toBeDefined();
    expect(data.tools.length).toBe(34);
  });
});
