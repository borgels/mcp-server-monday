// Answers in a fixed form (outputSchema): a tool that declares one maps the vendor's response into it, lists it on the
// MCP server and in the gateway catalog, and returns its data as structuredContent in that form. An answer that does
// not fit is never refused: it goes on as text only.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mondayGatewayTools, mondayToolCatalog } from '../src/gateway.js';
import { MONDAY_TOOLS, mcpToolResult, OUTPUT_NOT_IN_FORM_NOTE } from '../src/tools/monday.js';
import { boardData, connect, gateway, itemData, texts } from './helpers.js';

const originalEnv = { ...process.env };

beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('MONDAY_')) delete process.env[name];
  }
});

afterEach(() => {
  process.env = { ...originalEnv };
});

const ITEM_ANSWER = {
  items: [
    {
      ...itemData('2001', 'Write the launch post', { status: 'Done', done: true, people: ['11'], date: '2026-12-10' }),
      parent_item: null,
      subitems: [],
      updates: [{ id: '3001', text_body: 'Draft is ready', created_at: '2026-12-02T09:00:00Z', creator: { id: '11', name: 'Anna Berg' } }],
    },
  ],
};
const ROUTES = { Item: { body: ITEM_ANSWER }, Board: { body: boardData() } };

describe('the form', () => {
  it('is declared as an object schema on the tools that have one, without format or $schema', () => {
    const item = mondayGatewayTools.find(t => t.name === 'get_item')!;
    expect(item.outputSchema?.type).toBe('object');
    expect(item.outputSchema?.additionalProperties).toBe(false);
    expect(JSON.stringify(item.outputSchema)).not.toMatch(/"format"|\$schema/);
    expect(mondayGatewayTools.find(t => t.name === 'list_updates')).not.toHaveProperty('outputSchema');
    expect(mondayToolCatalog.find(t => t.name === 'get_item')?.outputSchema).toEqual(item.outputSchema);
  });

  it('has an object root on every tool that declares one', () => {
    for (const tool of mondayGatewayTools.filter(t => t.outputSchema)) expect(tool.outputSchema?.type, tool.name).toBe('object');
  });
});

describe('the gateway', () => {
  it('returns an item in the form: typed column values, not raw JSON strings', async () => {
    const { gw } = gateway(ROUTES);
    const result = await gw.callTool('get_item', { itemId: '2001' });
    expect(result.isError).toBeUndefined();
    const content = result.structuredContent as Record<string, unknown>;
    const tool = MONDAY_TOOLS.find(t => t.name === 'monday_get_item')!;
    expect(tool.outputSchema!.safeParse(content).success).toBe(true);
    expect(content).toMatchObject({ id: '2001', name: 'Write the launch post', group: { id: 'topics' }, board: { id: '1001' } });
    const columns = content.columns as Array<Record<string, unknown>>;
    expect(columns.find(c => c.id === 'status')).toMatchObject({ type: 'status', text: 'Done', done: true });
    expect(columns.find(c => c.id === 'person')).toMatchObject({ type: 'people', ids: ['11'] });
    expect(columns.find(c => c.id === 'date4')).toMatchObject({ type: 'date', date: '2026-12-10' });
    expect(columns.find(c => c.id === 'formula')).toMatchObject({ text: '12' });
    expect(content.updates).toEqual([
      { id: '3001', text: 'Draft is ready', createdAt: '2026-12-02T09:00:00Z', creator: { id: '11', name: 'Anna Berg' } },
    ]);
  });

  it('returns a board with its status labels and which count as done', async () => {
    const { gw } = gateway(ROUTES);
    const result = await gw.callTool('get_board', { boardId: '1001' });
    expect(result.isError).toBeUndefined();
    const content = result.structuredContent as { columns: Array<{ id: string; labels?: unknown }> };
    expect(content.columns.find(c => c.id === 'status')?.labels).toEqual([
      { index: 0, label: 'Working on it', done: false },
      { index: 1, label: 'Done', done: true },
      { index: 2, label: 'Stuck', done: false },
    ]);
    expect(MONDAY_TOOLS.find(t => t.name === 'monday_get_board')!.outputSchema!.safeParse(content).success).toBe(true);
  });
});

describe('the MCP server', () => {
  it('lists the form and returns structuredContent the SDK client checks against it', async () => {
    const { mcpClient } = await connect(ROUTES);
    const { tools } = await mcpClient.listTools();
    expect(tools.find(t => t.name === 'monday_get_item')?.outputSchema?.type).toBe('object');
    expect(tools.find(t => t.name === 'monday_list_updates')?.outputSchema).toBeUndefined();
    const result = await mcpClient.callTool({ name: 'monday_get_item', arguments: { itemId: '2001' } });
    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { id: string }).id).toBe('2001');
  });

  it('passes an answer that does not fit on as text only, never refused', () => {
    const tool = MONDAY_TOOLS.find(t => t.name === 'monday_check_connection')!;
    const wrong = { user: { id: 1 } };
    const result = mcpToolResult(tool, wrong);
    expect(result).not.toHaveProperty('structuredContent');
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toBe(OUTPUT_NOT_IN_FORM_NOTE);
    expect(texts(result)[1]).toBe(JSON.stringify(wrong));
  });

  it('leaves a tool without a form as it was: text only', () => {
    const tool = MONDAY_TOOLS.find(t => t.name === 'monday_list_updates')!;
    expect(mcpToolResult(tool, { updates: [] })).not.toHaveProperty('structuredContent');
  });
});
