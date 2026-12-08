// The tools across boards (src/monday/across.ts): workload per person, deadlines in a period by date and timeline
// columns, a search by name, a time report from the time tracking sessions, and the limit on requests per call.
// Answers are in the form monday.com documents, with invented data.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deadlines, MAX_REQUESTS, searchItems, timeReport, weekOf, workload } from '../src/monday/across.js';
import { listItems } from '../src/monday/items.js';
import { boardData, COLUMNS, itemData, itemsPageData, makeClient, opName, vars } from './helpers.js';

const originalEnv = { ...process.env };
beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('MONDAY_')) delete process.env[name];
});
afterEach(() => {
  process.env = { ...originalEnv };
});

const json = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200, headers: { 'content-type': 'application/json' } });

const TIMELINE = { id: 'timeline', title: 'Timeline', type: 'timeline', settings: {} };

/** A board answer for several boards; board 1002 has a timeline column as well. */
function boards(ids: string[]) {
  return {
    boards: ids.map(id => ({ ...boardData(id).boards[0], columns: id === '1002' ? [...COLUMNS, TIMELINE] : COLUMNS })),
  };
}

/** A fetch stand-in: `answer(op, variables)` gives the data. */
function fetchWith(answer: (op: string | undefined, variables: Record<string, unknown>) => unknown) {
  return vi.fn(async (_input: string | URL | Request, init?: RequestInit) => json(answer(opName(init), vars(init))));
}

describe('weekOf', () => {
  it('gives Monday to Sunday of the week a day is in', () => {
    expect(weekOf('2026-12-08')).toEqual({ from: '2026-12-07', to: '2026-12-13' });
    expect(weekOf('2026-12-13')).toEqual({ from: '2026-12-07', to: '2026-12-13' });
    expect(weekOf('2027-01-01')).toEqual({ from: '2026-12-28', to: '2027-01-03' });
  });
});

describe('workload', () => {
  it('counts open, overdue and this week per person across boards, with names in one request', async () => {
    const fetchImpl = fetchWith((op, v) => {
      if (op === 'Board') return boards(v.ids as string[]);
      if (op === 'UsersByIds') return { users: [{ id: '11', name: 'Anna Berg' }, { id: '12', name: 'Bo Holm' }] };
      if (op === 'ItemsPage' && (v.ids as string[])[0] === '1001') {
        return itemsPageData([
          itemData('1', 'a', { people: ['11'], date: '2026-12-01' }),
          itemData('2', 'b', { people: ['11', '12'], date: '2026-12-10' }),
          itemData('3', 'c', { people: ['12'], status: 'Done', done: true, date: '2026-12-09' }),
          itemData('4', 'd', {}),
        ]);
      }
      return itemsPageData([itemData('5', 'e', { people: ['11'], date: '2027-02-01' })]);
    });
    const result = await workload(makeClient(fetchImpl), { boardIds: ['1001', '1002'], today: '2026-12-08' });
    expect(result).toMatchObject({ today: '2026-12-08', week: { from: '2026-12-07', to: '2026-12-13' }, complete: true, unassigned: 1 });
    expect(result.people).toEqual([
      { userId: '11', name: 'Anna Berg', open: 3, overdue: 1, dueThisWeek: 1, boards: 2 },
      { userId: '12', name: 'Bo Holm', open: 1, overdue: 0, dueThisWeek: 1, boards: 1 },
    ]);
    expect(fetchImpl.mock.calls.map(([, init]) => opName(init))).toEqual(['Board', 'ItemsPage', 'ItemsPage', 'UsersByIds']);
  });
});

describe('deadlines', () => {
  it('asks per date column with between and per timeline by its end date, and lists this week earliest first', async () => {
    const fetchImpl = fetchWith((op, v) => {
      if (op === 'Board') return boards(v.ids as string[]);
      const rules = (v.queryParams as { rules: Array<{ column_id: string }> }).rules;
      if (rules[0]?.column_id === 'timeline') {
        const item = itemData('7', 'Launch window', { people: ['12'] }) as { column_values: unknown[] };
        return itemsPageData([
          { ...item, column_values: [...item.column_values, { id: 'timeline', type: 'timeline', text: '', value: null, column: { title: 'Timeline' }, from: '2026-12-01', to: '2026-12-09' }] },
        ]);
      }
      return itemsPageData([
        itemData('8', 'Send offer', { people: ['11'], date: '2026-12-11' }),
        itemData('9', 'Done thing', { people: ['11'], date: '2026-12-08', status: 'Done', done: true }),
        itemData('10', 'Outside', { people: ['11'], date: '2026-12-20' }),
      ]);
    });
    const result = await deadlines(makeClient(fetchImpl), { boardIds: ['1002'], today: '2026-12-08' });
    expect(result).toMatchObject({ from: '2026-12-07', to: '2026-12-13', complete: true, count: 2 });
    expect(result.deadlines.map(entry => [entry.itemId, entry.due, entry.column])).toEqual([
      ['7', '2026-12-09', 'Timeline'],
      ['8', '2026-12-11', 'Due date'],
    ]);
    const sent = fetchImpl.mock.calls.filter(([, init]) => opName(init) === 'ItemsPage').map(([, init]) => vars(init).queryParams);
    expect(sent).toEqual([
      { operator: 'and', rules: [{ column_id: 'date4', compare_value: ['2026-12-07', '2026-12-13'], operator: 'between' }] },
      {
        operator: 'and',
        rules: [
          { column_id: 'timeline', compare_value: ['EXACT', '2026-12-07'], operator: 'greater_than_or_equals', compare_attribute: 'END_DATE' },
          { column_id: 'timeline', compare_value: ['EXACT', '2026-12-13'], operator: 'lower_than_or_equal', compare_attribute: 'END_DATE' },
        ],
      },
    ]);
    const mine = await deadlines(makeClient(fetchImpl), { boardIds: ['1002'], today: '2026-12-08', assignedTo: ['12'] });
    expect(mine.deadlines.map(entry => entry.itemId)).toEqual(['7']);
  });

  it('refuses a period that ends before it starts, before anything is sent', async () => {
    const fetchImpl = fetchWith(() => ({}));
    await expect(deadlines(makeClient(fetchImpl), { from: '2026-12-10', to: '2026-12-01' })).rejects.toThrow('to is before from');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('list_items by a timeline', () => {
  it('filters a timeline column by its last day', async () => {
    const fetchImpl = fetchWith(op => (op === 'BoardColumns' ? { boards: [{ id: '1001', columns: [...COLUMNS.filter(c => c.type !== 'date'), TIMELINE] }] } : itemsPageData([])));
    await listItems(makeClient(fetchImpl), { boardId: '1001', dueTo: '2026-12-31' });
    expect(vars(fetchImpl.mock.calls.at(-1)?.[1]).queryParams).toEqual({
      operator: 'and',
      rules: [{ column_id: 'timeline', compare_value: ['EXACT', '2026-12-31'], operator: 'lower_than_or_equal', compare_attribute: 'END_DATE' }],
    });
  });
});

describe('search_items', () => {
  it('searches item names on each board and leaves out boards with no hit', async () => {
    const fetchImpl = fetchWith((op, v) => {
      if (op === 'Boards') return { boards: [{ id: '1001', type: 'board' }, { id: '1002', type: 'board' }] };
      if (op === 'Board') return boards(v.ids as string[]);
      return (v.ids as string[])[0] === '1001' ? itemsPageData([itemData('1', 'Offer for Nordby')]) : itemsPageData([]);
    });
    const result = await searchItems(makeClient(fetchImpl), { query: 'offer' });
    expect(result.boards.map(board => [board.id, board.items.map(item => item.id)])).toEqual([['1001', ['1']]]);
    expect(vars(fetchImpl.mock.calls.at(-1)?.[1]).queryParams).toEqual({
      operator: 'and',
      rules: [{ column_id: 'name', compare_value: ['offer'], operator: 'contains_text' }],
    });
  });
});

describe('time_report', () => {
  it('sums the sessions per person, board and item, inside the period, a running one up to now', async () => {
    const tracked = [...COLUMNS, { id: 'time', title: 'Time', type: 'time_tracking', settings: {} }];
    const fetchImpl = fetchWith(op => {
      if (op === 'Board') return { boards: [{ ...boardData('1001').boards[0], columns: tracked }] };
      if (op === 'UsersByIds') return { users: [{ id: '11', name: 'Anna Berg' }] };
      return itemsPageData([
        {
          id: '1',
          name: 'Design',
          state: 'active',
          url: null,
          column_values: [
            {
              id: 'time',
              column: { title: 'Time' },
              duration: 9000,
              running: true,
              history: [
                { started_user_id: '11', started_at: '2026-12-07T09:00:00Z', ended_at: '2026-12-07T10:30:00Z' },
                // Half inside the period: from 23:00 on the 6th to 01:00 on the 7th.
                { started_user_id: '12', started_at: '2026-12-06T23:00:00Z', ended_at: '2026-12-07T01:00:00Z' },
                { started_user_id: '11', started_at: '2026-12-08T08:00:00Z', ended_at: null },
              ],
            },
          ],
        },
      ]);
    });
    const now = Date.parse('2026-12-08T08:30:00Z');
    const result = await timeReport(makeClient(fetchImpl), { boardIds: ['1001'], from: '2026-12-07', to: '2026-12-08', now });
    expect(result.people).toEqual([
      { userId: '11', name: 'Anna Berg', seconds: 7200, hours: 2 },
      { userId: '12', name: null, seconds: 3600, hours: 1 },
    ]);
    expect(result).toMatchObject({ totalSeconds: 10800, totalHours: 3, complete: true });
    expect(result.items).toEqual([{ itemId: '1', name: 'Design', boardId: '1001', seconds: 10800, running: true, hours: 3 }]);
  });
});

describe('requests per call', () => {
  it(`makes at most ${MAX_REQUESTS} requests, and says when it had to stop`, async () => {
    // Ten boards, each with a date and a timeline column, would need 1 + 20 requests; with a budget hit, complete is false.
    const ids = Array.from({ length: 10 }, (_, index) => String(1100 + index));
    const fetchImpl = fetchWith((op, v) =>
      op === 'Board'
        ? { boards: (v.ids as string[]).map(id => ({ ...boardData(id).boards[0], columns: [...COLUMNS, TIMELINE, { ...TIMELINE, id: 'timeline2' }] })) }
        : itemsPageData([]),
    );
    const result = await deadlines(makeClient(fetchImpl), { boardIds: ids, today: '2026-12-08' });
    expect(fetchImpl.mock.calls.length).toBe(MAX_REQUESTS);
    expect(result.complete).toBe(false);
  });
});
