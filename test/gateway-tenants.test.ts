import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_KEY_HEADER, MondayClient } from '../src/monday/client.js';
import { createMondayGateway, mondayGatewayTools, mondayToolCatalog, type GatewayJsonObject } from '../src/gateway.js';
import { MUTATIONS, READ_QUERIES } from '../src/monday/documents.js';
import { MONDAY_TOOLS } from '../src/tools/monday.js';
import { auditLines, connect, opName, STANDARD_ROUTES, stubFetch, TEST_TOKEN, texts, UNIVERSAL_ROUTES } from './helpers.js';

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

/** Placeholder credentials, built at runtime: long enough to be redacted by value. */
const fakeKey = (label: string) => `${label}-${'x'.repeat(12)}`;
// Keys with no piece of six characters in common: the redactor also removes any such piece of its own key.
const KEY_A = 'alpha-0123456789-kq';
const KEY_B = 'bravo-zyxwvutsrq-MP';
const ENV_KEY = 'envkey-ABCDEFGHIJ-77';

/** Upstream that answers every request with an error body echoing `echo`. */
function echoingFetch(echo: string) {
  return vi.fn(
    async () =>
      new Response(`upstream rejected credentials ${echo}`, { status: 400, headers: { 'content-type': 'text/plain' } }),
  ) as unknown as typeof fetch;
}

function headersOf(init?: RequestInit): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}

describe('explicit gateway credentials', () => {
  it('requires apiKey, takes the documented address by default, and ignores the environment', () => {
    process.env.MONDAY_API_KEY = ENV_KEY;
    process.env.MONDAY_BASE_URL = 'https://api.other.test';

    expect(() => createMondayGateway({} as never)).toThrow(/requires options\.apiKey/);
    expect(() => createMondayGateway({ apiKey: '  ' })).toThrow(/requires options\.apiKey/);
    expect(() => createMondayGateway(undefined as never)).toThrow(/requires options\.apiKey/);
    expect(() => createMondayGateway({ apiKey: KEY_A })).not.toThrow();
    expect(() => createMondayGateway({ apiKey: KEY_A, baseUrl: ' ' })).toThrow(/baseUrl/);
    expect(() => createMondayGateway({ apiKey: KEY_A, baseUrl: 'https://api.other.test' })).toThrow(/MONDAY_ALLOW_CUSTOM_BASE_URL|another host/);
  });

  it('never reads credential variables from process.env, even when they are set', async () => {
    const reads = new Set<string>();
    const env = { ...process.env, MONDAY_API_KEY: ENV_KEY, MONDAY_BASE_URL: 'https://api.other.test' };
    process.env = new Proxy(env, {
      get(target, property, receiver) {
        if (typeof property === 'string') {
          reads.add(property);
        }
        return Reflect.get(target, property, receiver);
      },
    });

    expect(() => createMondayGateway({} as never)).toThrow(/requires options\.apiKey/);

    const fetchImpl = stubFetch(STANDARD_ROUTES);
    const gw = createMondayGateway({ apiKey: KEY_A, fetchImpl: fetchImpl as unknown as typeof fetch });
    const result = await gw.callTool('get_item', { itemId: '2001' });
    expect(result.isError).toBeUndefined();
    expect(headersOf(fetchImpl.mock.calls[0]?.[1])[API_KEY_HEADER]).toBe(KEY_A);

    expect(reads.has('MONDAY_API_KEY')).toBe(false);
    expect(reads.has('MONDAY_BASE_URL')).toBe(false);
  });

  it('still reads credentials from the environment in the standalone client', async () => {
    process.env.MONDAY_API_KEY = ENV_KEY;
    const fetchImpl = vi.fn(async () => Response.json({ data: { me: { id: '1' } } })) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
    await new MondayClient({ fetchImpl }).query('me');
    expect(headersOf(fetchImpl.mock.calls[0]?.[1] as RequestInit)[API_KEY_HEADER]).toBe(ENV_KEY);
  });
});

describe('per-instance redaction', () => {
  it('redacts each instance’s own key in its tool results', async () => {
    const a = createMondayGateway({ apiKey: KEY_A, fetchImpl: echoingFetch(KEY_A) });
    const b = createMondayGateway({ apiKey: KEY_B, fetchImpl: echoingFetch(KEY_B) });

    const resultA = texts(await a.callTool('get_item', { itemId: '2001' })).join(' ');
    const resultB = texts(await b.callTool('get_item', { itemId: '2001' })).join(' ');
    // The echoing error body is never read into the result; the key is not there in any form.
    expect(resultA).not.toContain(KEY_A);
    expect(resultB).not.toContain(KEY_B);
  });

  it('keeps redactors separate: an instance holds only its own secrets', () => {
    const a = new MondayClient({ apiKey: KEY_A, credentialEnv: {} });
    const b = new MondayClient({ apiKey: KEY_B, credentialEnv: {} });
    expect(a.redactor.hasSecret(KEY_A)).toBe(true);
    expect(a.redactor.hasSecret(KEY_B)).toBe(false);
    expect(b.redactor.hasSecret(KEY_B)).toBe(true);
    expect(b.redactor.hasSecret(KEY_A)).toBe(false);
    // B neither knows nor needs A's key: its text is only redacted for its own.
    expect(b.redactor.redact(`a=${KEY_A} b ${KEY_B}`)).toBe(`a=${KEY_A} b ‹redacted›`);
  });

  it('does not accumulate keys of earlier instances', () => {
    for (let index = 0; index < 200; index += 1) {
      createMondayGateway({ apiKey: `short-lived-key-${index}` });
    }
    const fresh = new MondayClient({ apiKey: KEY_A, credentialEnv: {} });
    expect(fresh.redactor.redact('short-lived-key-7')).toBe('short-lived-key-7');
  });

  it('redacts audit records with the key of the instance that ran the call', async () => {
    process.env.MONDAY_AUDIT_LOG = join(dir, 'audit.jsonl');
    const failing = (key: string) =>
      vi.fn(async () => {
        throw new TypeError(`connection refused while sending ${key}`);
      }) as unknown as typeof fetch;
    const a = createMondayGateway({ apiKey: KEY_A, fetchImpl: failing(KEY_A), maxAttempts: 1 });
    const b = createMondayGateway({ apiKey: KEY_B, fetchImpl: failing(KEY_B), maxAttempts: 1 });
    await a.callTool('get_item', { itemId: '2001' }, { requestId: 'a' });
    await b.callTool('get_item', { itemId: '2001' }, { requestId: 'b' });

    const errors = auditLines(process.env.MONDAY_AUDIT_LOG).filter(line => line.action === 'error');
    expect(errors.map(line => line.requestId)).toEqual(['a', 'b']);
    const log = JSON.stringify(errors);
    expect(log).not.toContain(KEY_A);
    expect(log).not.toContain(KEY_B);
  });

  it('redacts with the server client’s key on the MCP path', async () => {
    const tool = MONDAY_TOOLS.find(t => t.name === 'monday_get_item')!;
    const original = tool.handler;
    tool.handler = async () => {
      throw new Error(`failed with ${TEST_TOKEN}`);
    };
    try {
      const { mcpClient } = await connect();
      const result = await mcpClient.callTool({ name: 'monday_get_item', arguments: { itemId: '2001' } });
      expect(texts(result).join(' ')).not.toContain(TEST_TOKEN);
    } finally {
      tool.handler = original;
    }
  });

  it('lets a dropped instance and its key be garbage collected', async () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    let gateway: ReturnType<typeof createMondayGateway> | undefined = createMondayGateway({
      apiKey: fakeKey('collectable'),
    });
    const ref = new WeakRef(gateway);
    gateway = undefined;
    for (let attempt = 0; attempt < 10 && ref.deref(); attempt += 1) {
      await new Promise(resolve => setImmediate(resolve));
      gc();
    }
    expect(ref.deref()).toBeUndefined();
  });
});

/** Sample input per tool, used to check each tool's declared upstream requests. */
const SAMPLE_INPUTS: Record<string, GatewayJsonObject> = {
  search_capabilities: { query: 'status' },
  check_connection: {},
  list_workspaces: {},
  list_boards: { workspaceId: '501' },
  get_board: { boardId: '1001' },
  list_items: { boardId: '1001', assignedTo: ['me'], status: ['Done'], dueFrom: '2026-01-01', dueTo: '2026-12-31' },
  get_item: { itemId: '2001' },
  my_items: {},
  workload: {},
  deadlines: {},
  search_items: { query: 'n' },
  time_report: {},
  board_summary: { boardId: '1001' },
  list_updates: { itemId: '2001' },
  list_users: { name: 'Anna' },
  list_teams: {},
  board_activity: { boardId: '1001', from: '2026-12-01', to: '2026-12-08' },
  create_item: { boardId: '1001', groupId: 'topics', name: 'New item', values: { Status: 'Done', Owner: 'me', Hours: 3 } },
  update_item: { itemId: '2001', name: 'Renamed', values: { date4: '2026-12-24' } },
  set_status: { itemId: '2001', label: 'Stuck' },
  assign_item: { itemId: '2001', userIds: ['me', 12] },
  move_item_to_group: { itemId: '2001', groupId: 'group_done' },
  create_subitem: { parentItemId: '2001', name: 'Sub' },
  add_update: { itemId: '2001', body: 'Done for today', replyTo: '3001' },
  edit_update: { updateId: '3001', body: 'Edited' },
  delete_update: { updateId: '3001' },
  archive_item: { itemId: '2001' },
  delete_item: { itemId: '2001' },
  duplicate_item: { itemId: '2001' },
  create_group: { boardId: '1001', name: 'Week 50' },
  create_board: { name: 'New board', kind: 'private' },
  create_column: { boardId: '1001', title: 'Notes', type: 'text' },
  notify_user: { userId: '12', itemId: '2001', text: 'Please look at this' },
  create_items: { items: [{ boardId: '1001', name: 'New item', values: { Status: 'Done' } }] },
  update_items: { items: [{ itemId: '2001', boardId: '1001', values: { Owner: ['me'] } }] },
};

/** The GraphQL operation name (Me, CreateItem) of each document, by its name in src/monday/documents.ts. */
const OPERATION_OF: Record<string, string> = Object.fromEntries(
  Object.entries({ ...READ_QUERIES, ...MUTATIONS }).map(([name, document]) => [name, /^(?:query|mutation) (\w+)/.exec(document)![1]!]),
);

describe('tool catalog', () => {
  it('lists every registered tool, matching the gateway definitions', async () => {
    expect(mondayToolCatalog.map(entry => entry.name)).toEqual(mondayGatewayTools.map(tool => tool.name));
    for (const entry of mondayToolCatalog) {
      const { upstream, broad, ...definition } = entry;
      expect(typeof broad).toBe('boolean');
      if (broad) expect(entry.riskLevel).toBe('read');
      expect(definition).toEqual(mondayGatewayTools.find(tool => tool.name === entry.name));
      // Only the tool search calls nothing at monday.com.
      if (entry.name === 'search_capabilities') expect(upstream).toEqual([]);
      else expect(upstream.length).toBeGreaterThan(0);
      for (const operation of upstream) {
        expect(operation.method).toBe('POST');
        expect(operation.path).toBe('/v2');
        expect(OPERATION_OF[operation.operation], operation.operation).toBeDefined();
        expect(operation.access).toBe(operation.operation in MUTATIONS ? 'write' : 'read');
        if (entry.riskLevel === 'read') {
          expect(operation.access).toBe('read');
        }
      }
    }

    const { mcpClient } = await connect();
    const { tools } = await mcpClient.listTools();
    expect(tools.map(tool => tool.name).sort()).toEqual(
      mondayToolCatalog.map(entry => `monday_${entry.name}`).sort(),
    );
    for (const tool of tools) {
      const entry = mondayToolCatalog.find(e => `monday_${e.name}` === tool.name)!;
      expect(entry.title).toBe(tool.title);
      expect(entry.description).toBe(tool.description);
      expect(Object.keys(entry.inputSchema.properties as object).sort()).toEqual(
        Object.keys(tool.inputSchema.properties ?? {}).sort(),
      );
    }
  });

  it('is deeply frozen', () => {
    expect(Object.isFrozen(mondayToolCatalog)).toBe(true);
    const visit = (value: unknown) => {
      if (typeof value === 'object' && value !== null) {
        expect(Object.isFrozen(value)).toBe(true);
        Object.values(value).forEach(visit);
      }
    };
    visit(mondayToolCatalog);
    expect(() => {
      (mondayToolCatalog[0] as { name: string }).name = 'changed';
    }).toThrow(TypeError);
  });

  it('declares exactly the upstream requests each tool makes', async () => {
    process.env.MONDAY_ENABLE_WRITES = 'true';
    for (const entry of mondayToolCatalog) {
      const input = SAMPLE_INPUTS[entry.name];
      expect(input, `sample input for ${entry.name}`).toBeDefined();
      const fetchImpl = stubFetch(UNIVERSAL_ROUTES);
      const gw = createMondayGateway({ apiKey: KEY_A, fetchImpl: fetchImpl as unknown as typeof fetch });
      const result = await gw.callTool(entry.name, input!);
      expect(result.isError, `${entry.name}: ${texts(result).join(' ')}`).toBeUndefined();

      const declared = entry.upstream.map(op => OPERATION_OF[op.operation]);
      const made = fetchImpl.mock.calls.map(([, init]) => opName(init));
      if (entry.name === 'search_capabilities') {
        expect(made).toEqual([]);
        continue;
      }
      expect(made.length, entry.name).toBeGreaterThan(0);
      for (const operation of made) {
        expect(declared, `${entry.name} sent ${operation}`).toContain(operation);
      }
    }
  });
});
