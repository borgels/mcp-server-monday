// A batch result withheld by the key check (src/gateway.ts) never reads as if nothing happened. The check itself is
// replaced here so that it finds a key in every batch answer; test/gateway-threat.test.ts tests the real check.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/key-admission.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/key-admission.js')>();
  return {
    ...actual,
    // Any result whose data has a `total` (a batch outcome), and the item named WITHHELD read below.
    leaksSecret: (value: unknown, guard: unknown) => {
      const data = typeof value === 'object' && value !== null ? (value as { structuredContent?: { total?: unknown; name?: unknown } }).structuredContent : undefined;
      return typeof data?.total === 'number' || data?.name === 'WITHHELD' || actual.leaksSecret(value, guard as never);
    },
  };
});

const { columnsData, gateway, itemData, texts } = await import('./helpers.js');

const originalEnv = { ...process.env };
beforeEach(() => {
  process.env.MONDAY_ENABLE_WRITES = 'true';
});
afterEach(() => {
  process.env = { ...originalEnv };
});

describe('a withheld batch', () => {
  it('says that its rows may have been carried out', async () => {
    const { gw } = gateway({ BoardColumns: { body: columnsData() }, CreateItem: { body: { create_item: itemData('2009', 'A') } } });
    const result = await gw.callTool('create_items', { items: [{ boardId: '1001', name: 'A' }] });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toContain('rows may have been carried out');
    expect(texts(result)[0]).not.toContain('changed nothing');
    expect(result.structuredContent).toBeUndefined();
  });

  it('keeps the plain text for any other tool', async () => {
    const { gw } = gateway({ Item: { body: { items: [{ ...itemData('2001', 'WITHHELD'), parent_item: null, subitems: [], updates: [] }] } } });
    const result = await gw.callTool('get_item', { itemId: '2001' });
    expect(texts(result)[0]).toContain('Withheld');
    expect(texts(result)[0]).not.toContain('batch');
  });
});
