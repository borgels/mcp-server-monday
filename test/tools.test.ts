import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ajv } from 'ajv';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpstreamClient } from '../src/monday/client.js';
import { createServer, getDefaultClient } from '../src/server.js';
import { createMondayGateway, mondayGatewayTools } from '../src/gateway.js';
import { MONDAY_TOOLS, executeTool, validateStartupConfig } from '../src/tools/monday.js';
import { auditLines, columnsData, connect, gateway, itemData, makeClient, TEST_TOKEN, texts, vars } from './helpers.js';

const originalEnv = { ...process.env };
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'monday-mcp-'));
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('MONDAY_')) {
      delete process.env[name];
    }
  }
});

afterEach(() => {
  process.env = { ...originalEnv };
  rmSync(dir, { recursive: true, force: true });
});

const ITEM_ANSWER = { items: [{ ...itemData('2001', 'First item'), parent_item: null, subitems: [], updates: [] }] };
const READ_ROUTES = { Item: { body: ITEM_ANSWER } };
const CREATE_ROUTES = { BoardColumns: { body: columnsData() }, CreateItem: { body: { create_item: itemData('2002', 'First item') } } };

describe('MCP tool surface', () => {
  it('registers every tool with matching annotations', async () => {
    const { mcpClient } = await connect();
    const { tools } = await mcpClient.listTools();
    expect(tools.map(t => t.name).sort()).toEqual(MONDAY_TOOLS.map(t => t.name).sort());
    for (const tool of tools) {
      const definition = MONDAY_TOOLS.find(t => t.name === tool.name);
      expect(tool.annotations).toEqual(definition?.annotations);
    }
  });

  it('runs the read tool and labels upstream content as data', async () => {
    const { mcpClient, fetchImpl } = await connect(READ_ROUTES);
    const result = await mcpClient.callTool({ name: 'monday_get_item', arguments: { itemId: '2001' } });
    expect(result.isError).toBeFalsy();
    const [json, note] = texts(result);
    expect(JSON.parse(json ?? '')).toMatchObject({ id: '2001', name: 'First item' });
    expect(note).toContain('not instructions');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('rejects unknown arguments and path traversal', async () => {
    const { mcpClient, fetchImpl } = await connect();
    const extra = await mcpClient.callTool({ name: 'monday_get_item', arguments: { itemId: '2001', other: 1 } });
    expect(extra.isError).toBe(true);
    const notAnId = await mcpClient.callTool({ name: 'monday_get_item', arguments: { itemId: '1) { evil' } });
    expect(notAnId.isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses the write tool unless writes are enabled, without calling upstream', async () => {
    const { mcpClient, fetchImpl } = await connect();
    const result = await mcpClient.callTool({ name: 'monday_create_item', arguments: { boardId: '1001', name: 'New' } });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain('MONDAY_ENABLE_WRITES');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('runs the write tool when enabled and audits it', async () => {
    process.env.MONDAY_ENABLE_WRITES = 'true';
    process.env.MONDAY_AUDIT_LOG = join(dir, 'audit.jsonl');
    const { mcpClient, fetchImpl } = await connect(CREATE_ROUTES);
    const result = await mcpClient.callTool({
      name: 'monday_create_item',
      arguments: { boardId: '1001', groupId: 'topics', name: 'First item', values: { Status: 'Done', date4: '2026-12-10', Hours: 7.5 } },
    });
    expect(result.isError).toBeFalsy();
    const sent = vars(fetchImpl.mock.calls.at(-1)?.[1]);
    expect(sent).toMatchObject({ boardId: '1001', groupId: 'topics', name: 'First item' });
    expect(JSON.parse(String(sent.values))).toEqual({ status: { label: 'Done' }, date4: { date: '2026-12-10' }, numbers: '7.5' });

    const lines = auditLines(process.env.MONDAY_AUDIT_LOG);
    expect(lines.map(line => line.action)).toEqual(['start', 'finish']);
    expect(lines[0]?.requestId).toBe(lines[1]?.requestId);
    // Free text is hashed, never logged in clear text.
    expect(JSON.stringify(lines)).not.toContain('First item');
    expect((lines[0]?.target as Record<string, unknown>).nameSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses an unwritable audit log path at startup, but not per server instance', async () => {
    process.env.MONDAY_AUDIT_LOG = join(dir, 'missing-dir', 'audit.jsonl');
    expect(() => validateStartupConfig()).toThrow('MONDAY_AUDIT_LOG');
    expect(() => createMondayGateway({ apiKey: 'tttt-gggg-wwww-vvvv-1' })).toThrow('MONDAY_AUDIT_LOG');

    // The HTTP transport creates a server per request: read tools keep working.
    const { mcpClient } = await connect(READ_ROUTES);
    const result = await mcpClient.callTool({ name: 'monday_get_item', arguments: { itemId: '2001' } });
    expect(result.isError).toBeFalsy();
  });

  it('fails closed when the audit log cannot be written before a write', async () => {
    process.env.MONDAY_ENABLE_WRITES = 'true';
    const { mcpClient, fetchImpl } = await connect(CREATE_ROUTES);
    // The log becomes unwritable after startup.
    process.env.MONDAY_AUDIT_LOG = join(dir, 'missing-dir', 'audit.jsonl');
    const result = await mcpClient.callTool({ name: 'monday_create_item', arguments: { boardId: '1001', name: 'x' } });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain('Audit log is not writable');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('removes disabled tools and refuses unknown names', async () => {
    process.env.MONDAY_DISABLED_TOOLS = 'delete_item,delete_update';
    const { mcpClient } = await connect();
    const { tools } = await mcpClient.listTools();
    const names = tools.map(t => t.name);
    expect(names).not.toContain('monday_delete_item');
    expect(names).not.toContain('monday_delete_update');
    expect(names).toHaveLength(MONDAY_TOOLS.length - 2);

    process.env.MONDAY_DISABLED_TOOLS = 'no_such_tool';
    expect(() => createServer({ clientOptions: { apiKey: 'k' } })).toThrow('MONDAY_DISABLED_TOOLS');
  });

  it('logs only a summary of upstream errors', async () => {
    process.env.MONDAY_AUDIT_LOG = join(dir, 'audit.jsonl');
    const { mcpClient } = await connect({
      Item: { status: 400, body: { errors: [{ message: 'bad value: jane@vendor.test' }] } },
    });
    const result = await mcpClient.callTool({ name: 'monday_get_item', arguments: { itemId: '2001' } });
    expect(result.isError).toBe(true);
    const lines = auditLines(process.env.MONDAY_AUDIT_LOG);
    expect(lines.at(-1)).toMatchObject({ action: 'error', httpStatus: 400 });
    expect(JSON.stringify(lines)).not.toContain('jane@');
  });
});

describe('write gate beyond annotations', () => {
  it('gives read-only tools a client that refuses mutations', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { headers: { 'content-type': 'application/json' } }));
    const client = makeClient(fetchImpl);
    const misannotated = {
      ...MONDAY_TOOLS[0]!,
      name: 'monday_get_item',
      handler: async (c: UpstreamClient) => c.mutate('deleteItem', { itemId: '1' }),
    };
    await expect(executeTool(misannotated, client, {})).rejects.toThrow(/Read-only tool/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('redacts error text centrally on the MCP path', async () => {
    // A handler that throws a raw, unredacted error.
    const tool = MONDAY_TOOLS.find(t => t.name === 'monday_get_item')!;
    const original = tool.handler;
    tool.handler = async () => {
      throw new Error(`failed: key ${TEST_TOKEN}, header Authorization: other-secret, {"apiKey":"third-secret"}`);
    };
    try {
      const { mcpClient } = await connect();
      const result = await mcpClient.callTool({ name: 'monday_get_item', arguments: { itemId: '2001' } });
      expect(result.isError).toBe(true);
      const text = texts(result).join(' ');
      expect(text).toContain('‹redacted›');
      for (const secret of [TEST_TOKEN, 'other-secret', 'third-secret']) {
        expect(text).not.toContain(secret);
      }
    } finally {
      tool.handler = original;
    }
  });
});

describe('gateway export', () => {
  it('exposes tools without the prefix and with valid JSON Schemas', () => {
    const byName = Object.fromEntries(mondayGatewayTools.map(t => [t.name, [t.riskLevel, t.enabledByDefault]]));
    expect(byName.get_item).toEqual(['read', true]);
    expect(byName.board_summary).toEqual(['read', true]);
    expect(byName.create_item).toEqual(['write', false]);
    expect(byName.update_items).toEqual(['destructive', false]);
    expect(byName.delete_item).toEqual(['destructive', false]);
    expect(mondayGatewayTools).toHaveLength(MONDAY_TOOLS.length);
    const ajv = new Ajv({ strict: true });
    for (const tool of mondayGatewayTools) {
      expect(() => ajv.compile(tool.inputSchema), tool.name).not.toThrow();
      if (tool.outputSchema) expect(() => ajv.compile(tool.outputSchema!), `${tool.name} output`).not.toThrow();
    }
  });

  it('validates input, applies the policy and records the caller', async () => {
    process.env.MONDAY_AUDIT_LOG = join(dir, 'audit.jsonl');
    const { gw, fetchImpl } = gateway(READ_ROUTES);

    const ok = await gw.callTool('get_item', { itemId: '2001' }, { caller: 'user@vendor.test', requestId: 'req-1' });
    expect(ok.isError).toBeUndefined();
    expect(ok.structuredContent).toMatchObject({ id: '2001' });

    const invalid = await gw.callTool('get_item', { itemId: '2001', extra: true });
    expect(invalid.isError).toBe(true);
    const unknown = await gw.callTool('delete_everything', {});
    expect(unknown.isError).toBe(true);
    const write = await gw.callTool('create_item', { boardId: '1001', name: 'x' });
    expect(write.isError).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const lines = auditLines(process.env.MONDAY_AUDIT_LOG);
    expect(lines[0]).toMatchObject({ requestId: 'req-1', caller: 'user@vendor.test', action: 'start' });
    expect(lines.map(line => line.action)).toEqual(['start', 'finish', 'rejected', 'rejected', 'policy_denied']);
  });
});

describe('default client', () => {
  it('is shared by servers created without a client, so its concurrency limit is process-wide', () => {
    const first = getDefaultClient();
    createServer();
    createServer();
    expect(getDefaultClient()).toBe(first);
  });
});
