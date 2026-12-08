// The batch tools through the gateway (src/batch.ts, src/monday/items.ts).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mondayToolCatalog, MAX_BATCH_ITEMS } from '../src/gateway.js';
import { columnsData, gateway, itemData, opName, texts, vars } from './helpers.js';

const originalEnv = { ...process.env };
beforeEach(() => {
  process.env.MONDAY_ENABLE_WRITES = 'true';
});
afterEach(() => {
  process.env = { ...originalEnv };
});

const COLUMNS = { BoardColumns: { body: columnsData() } };

describe('batch tools through the gateway', () => {
  it('exports the limit', () => {
    expect(MAX_BATCH_ITEMS).toBe(200);
  });

  it('publishes the batch in the catalog, with the fields a host may log per row', () => {
    expect(mondayToolCatalog.find(entry => entry.name === 'update_items')?.batch).toEqual({
      itemsField: 'items',
      maxItems: 100,
      itemLogFields: ['itemId', 'boardId'],
    });
    expect(mondayToolCatalog.find(entry => entry.name === 'create_item')?.batch).toBeUndefined();
    for (const entry of mondayToolCatalog.filter(e => e.batch)) {
      for (const field of entry.batch!.itemLogFields) {
        const items = (entry.inputSchema.properties as Record<string, { items: { properties: Record<string, unknown> } }>).items;
        expect(items?.items.properties, `${entry.name}.${field}`).toHaveProperty(field);
      }
    }
  });

  it('refuses a bad row before any change is sent, naming the column', async () => {
    const { gw, fetchImpl } = gateway(COLUMNS);
    const result = await gw.callTool('update_items', {
      items: [
        { itemId: '2001', boardId: '1001', values: { Status: 'Done' } },
        { itemId: '2002', boardId: '1001', values: { Total: '5' } },
      ],
    });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toContain('Nothing was sent');
    expect(texts(result)[0]).toContain('Total');
    expect(fetchImpl.mock.calls.every(([, init]) => opName(init) === 'BoardColumns')).toBe(true);
  });

  it('refuses duplicate rows before anything is sent', async () => {
    const { gw, fetchImpl } = gateway(COLUMNS);
    const same = { boardId: '1001', name: 'A' };
    const result = await gw.callTool('create_items', { items: [same, same] });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toContain('Nothing was sent');
    expect(fetchImpl).not.toHaveBeenCalled();

    const twice = await gw.callTool('update_items', {
      items: [
        { itemId: '2001', boardId: '1001', name: 'A' },
        { itemId: '2001', boardId: '1001', name: 'B' },
      ],
    });
    expect(twice.isError).toBe(true);
    expect(texts(twice)[0]).toContain('the same item as an earlier row');
  });

  it('creates each row on its own, reads each board once, and answers per row', async () => {
    const { gw, fetchImpl } = gateway({ ...COLUMNS, CreateItem: { body: { create_item: itemData('2009', 'x') } } });
    const result = await gw.callTool('create_items', {
      items: [
        { boardId: '1001', name: 'A', values: { Status: 'Stuck' } },
        { boardId: '1001', name: 'B', values: { date4: '2026-12-24' } },
        { boardId: '1001', name: 'C' },
      ],
    });
    expect(result.isError).toBeUndefined();
    const ops = fetchImpl.mock.calls.map(([, init]) => opName(init));
    expect(ops).toEqual(['BoardColumns', 'CreateItem', 'CreateItem', 'CreateItem']);
    expect(JSON.parse(String(vars(fetchImpl.mock.calls[1]?.[1]).values))).toEqual({ status: { label: 'Stuck' } });
    expect(result.structuredContent).toMatchObject({ total: 3, ok: 3, failed: 0, unknown: 0 });
    expect(texts(result)[0]).toContain('All 3 rows were carried out.');
  });

  it('changes many statuses in one call', async () => {
    const { gw, fetchImpl } = gateway({ ...COLUMNS, ChangeValues: { body: { change_multiple_column_values: itemData('2001', 'x') } } });
    const result = await gw.callTool('update_items', {
      items: [
        { itemId: '2001', boardId: '1001', values: { Status: 'Done' } },
        { itemId: '2002', boardId: '1001', values: { Status: 'Done', Owner: null } },
      ],
    });
    expect(result.structuredContent).toMatchObject({ total: 2, ok: 2 });
    const second = vars(fetchImpl.mock.calls.at(-1)?.[1]);
    expect(second).toMatchObject({ boardId: '1001', itemId: '2002' });
    expect(JSON.parse(String(second.values))).toEqual({ status: { label: 'Done' }, person: null });
  });

  it('is an error, with the outcome per row, only when every row failed', async () => {
    const { gw } = gateway({
      ...COLUMNS,
      CreateItem: { body: { errors: [{ message: 'bad', extensions: { code: 'InvalidBoardIdException' } }] } },
    });
    const result = await gw.callTool('create_items', { items: [{ boardId: '1001', name: 'A' }, { boardId: '1001', name: 'B' }] });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ ok: 0, failed: 2, unknown: 0 });
    expect(texts(result)[0]).toContain('changed nothing');
  });

  it('is not an error when the system answered with a 5xx: the rows may have been carried out', async () => {
    const { gw } = gateway({ ...COLUMNS, CreateItem: { status: 500, body: {} } });
    const result = await gw.callTool('create_items', { items: [{ boardId: '1001', name: 'A' }] });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ ok: 0, failed: 0, unknown: 1 });
    expect(texts(result)[0]).not.toContain('changed nothing');
  });
});
