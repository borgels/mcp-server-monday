import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMondayGateway } from '../src/gateway.js';
import { columnsData, itemData, stubFetch, texts } from './helpers.js';

const originalEnv = { ...process.env };
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'monday-policy-'));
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

const KEY = `tenant-${'x'.repeat(12)}`;

function routes() {
  return stubFetch({
    Item: { body: { items: [{ ...itemData('2001', 'n'), parent_item: null, subitems: [], updates: [] }] } },
    BoardColumns: { body: columnsData() },
    CreateItem: { body: { create_item: itemData('2002', 'n') } },
  });
}

/** Records every environment variable read while `work` runs. */
async function envReads(work: () => Promise<void>): Promise<Set<string>> {
  const reads = new Set<string>();
  const env = { ...process.env };
  process.env = new Proxy(env, {
    get(target, property, receiver) {
      if (typeof property === 'string') {
        reads.add(property);
      }
      return Reflect.get(target, property, receiver);
    },
  });
  try {
    await work();
  } finally {
    process.env = env;
  }
  return reads;
}

describe('instance policy from the host', () => {
  it('reads no policy or audit variable from the environment', async () => {
    process.env.MONDAY_ENABLE_WRITES = 'true';
    process.env.MONDAY_DISABLED_TOOLS = 'get_item';
    process.env.MONDAY_AUDIT_LOG = join(dir, 'audit.jsonl');
    process.env.MONDAY_ALLOW_CUSTOM_BASE_URL = 'true';

    const reads = await envReads(async () => {
      const gw = createMondayGateway({ apiKey: KEY, fetchImpl: routes() as unknown as typeof fetch, policy: {} });
      expect(gw.tools.map(tool => tool.name)).toContain('get_item');
      const read = await gw.callTool('get_item', { itemId: '2001' });
      expect(read.isError).toBeUndefined();
      const write = await gw.callTool('create_item', { boardId: '1001', name: 'n' });
      expect(write.isError).toBe(true);
      expect(texts(write).join(' ')).toMatch(/host has not enabled writes/);
    });

    for (const name of ['MONDAY_ENABLE_WRITES', 'MONDAY_DISABLED_TOOLS', 'MONDAY_AUDIT_LOG', 'MONDAY_ALLOW_CUSTOM_BASE_URL']) {
      expect(reads.has(name), name).toBe(false);
    }
    expect(existsSync(join(dir, 'audit.jsonl'))).toBe(false);
  });

  it('keeps two instances in one process apart', async () => {
    const fetchImpl = routes() as unknown as typeof fetch;
    const a = createMondayGateway({ apiKey: KEY, fetchImpl, policy: { disabledTools: ['get_item'] } });
    const b = createMondayGateway({ apiKey: KEY, fetchImpl, policy: { enableWrites: true } });

    expect(a.tools.map(tool => tool.name)).not.toContain('get_item');
    expect(b.tools.map(tool => tool.name)).toContain('get_item');

    const [denied, allowed] = await Promise.all([
      a.callTool('get_item', { itemId: '2001' }),
      b.callTool('create_item', { boardId: '1001', name: 'n' }),
    ]);
    expect(denied.isError).toBe(true);
    expect(texts(denied).join(' ')).toMatch(/disabled on this instance/);
    expect(allowed.isError).toBeUndefined();
  });

  it('sends audit records to the host and refuses a write whose start record is refused', async () => {
    const records: Array<Record<string, unknown>> = [];
    const gw = createMondayGateway({
      apiKey: KEY,
      fetchImpl: routes() as unknown as typeof fetch,
      policy: { enableWrites: true, audit: record => void records.push({ ...record }) },
    });
    await gw.callTool('get_item', { itemId: '2001' }, { requestId: 'r1', caller: 'person-1' });
    expect(records.map(r => [r.requestId, r.action, r.caller])).toEqual([
      ['r1', 'start', 'person-1'],
      ['r1', 'finish', 'person-1'],
    ]);

    const fetchImpl = routes();
    const refusing = createMondayGateway({
      apiKey: KEY,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      policy: {
        enableWrites: true,
        audit: () => {
          throw new Error('sink down');
        },
      },
    });
    const write = await refusing.callTool('create_item', { boardId: '1001', name: 'n' });
    expect(write.isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects an unclear policy when the instance is created', () => {
    const create = (policy: unknown) => () =>
      createMondayGateway({ apiKey: KEY, policy: policy as never });
    expect(create({ disabledTools: ['no_such_tool'] })).toThrow(/is not a known tool/);
    expect(create({ enableWrites: 'yes' })).toThrow(/enableWrites/);
    expect(create({ audit: 'file.jsonl' })).toThrow(/audit/);
    expect(create(null)).toThrow(/policy/);
  });

  it('still uses the environment without a host policy', async () => {
    process.env.MONDAY_ENABLE_WRITES = 'true';
    const gw = createMondayGateway({ apiKey: KEY, fetchImpl: routes() as unknown as typeof fetch });
    const write = await gw.callTool('create_item', { boardId: '1001', name: 'n' });
    expect(write.isError).toBeUndefined();
  });
});
