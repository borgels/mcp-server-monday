// The sink check (README, "Threat model"): every output is checked in its final form. The tool list, audit records
// and construction errors hold no piece of 6 characters of the key; a result never holds the whole key (a result is
// matched against whole secrets only, see test/gateway-whole-secret.test.ts). The round-7 countermondays and keys
// spliced from real outputs.
import { describe, expect, it } from 'vitest';
import { createMondayGateway } from '../src/gateway.js';
import { visibleTexts } from '../src/key-admission.js';
import { opName, STANDARD_ROUTES } from './helpers.js';

/** A fetch giving the standard answers with `extra` beside the data of each item: fields no form of ours has. */
function withExtra(extra: Record<string, unknown>): typeof fetch {
  return (async (_input: unknown, init?: RequestInit) => {
    const op = opName(init) ?? '';
    const stub = STANDARD_ROUTES[op];
    if (!stub) return json({ message: 'no stub' }, 404);
    const data = JSON.parse(JSON.stringify(stub.body)) as Record<string, unknown>;
    if (op === 'Item') Object.assign((data.items as Array<Record<string, unknown>>)[0]!, extra);
    if (op === 'CreateItem') Object.assign(data.create_item as Record<string, unknown>, extra);
    return json({ data });
  }) as typeof fetch;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A vendor-like value that our texts do not share. */
const PLAIN = 'Zq7pX2vK9mWb4TnR8yLc3HdJ6fGs1QeU';

function pieces(value: string): string[] {
  const out: string[] = [];
  for (let i = 0; i + 6 <= value.length; i += 1) out.push(value.slice(i, i + 6));
  return out;
}

/** The pieces of the key found in any text a host or a log could see. */
function leaked(key: string, outputs: unknown[]): string[] {
  const texts = outputs.flatMap(output => (typeof output === 'string' ? [output] : visibleTexts(output)));
  return pieces(key).filter(piece => texts.some(text => text.includes(piece)));
}

const upstream: typeof fetch = async (_input, init) => {
  const stub = STANDARD_ROUTES[opName(init) ?? ''];
  return stub ? json({ data: stub.body }) : json({ message: 'no stub' }, 404);
};

/** Whether the whole key is found in any text a host could see. */
function holdsKey(key: string, outputs: unknown[]): boolean {
  return outputs.flatMap(output => visibleTexts(output)).some(text => text.includes(key));
}

/**
 * Every output of a normal session with this key, or the refusal when the key is not admitted. `outputs` are the
 * ones checked by piece (the tool list, audit records, a refusal); `results` are the tool results.
 */
async function outputs(apiKey: string): Promise<{ refused?: string; outputs: unknown[]; results: unknown[] }> {
  const records: unknown[] = [];
  let gw: ReturnType<typeof createMondayGateway>;
  try {
    gw = createMondayGateway({
      apiKey,
      fetchImpl: upstream,
      maxAttempts: 1,
      policy: { enableWrites: true, audit: record => void records.push(record) },
    });
  } catch (error) {
    return { refused: (error as Error).message, outputs: [(error as Error).message, (error as Error).name], results: [] };
  }
  const results = [
    await gw.callTool('get_item', { itemId: '2001' }, { caller: 'person-1', requestId: 'r1' }),
    await gw.callTool('create_item', { boardId: '1001', name: 'n' }, { caller: 'person-1', requestId: 'r2' }),
    await gw.callTool('get_item', { itemId: '99' }),
    await gw.callTool('no_such_tool', {}),
    await gw.callTool('get_item', { unknown: 1 }),
  ];
  return { outputs: [gw.tools, ...records], results };
}

describe('the sink check', () => {
  it('holds for the round-7 countermondays', async () => {
    for (const apiKey of [
      'riskLevelQz7pX2vK9mWb',
      'Zq7pX2visError9mWb4TnR',
      'qz7":"staV8k2mP9',
      'Zq7pX2-kind,p-Wb4TnR',
      'x"ok":y-0123456789',
      'URI malformedQz7pX2vK9mWb\uD800',
    ]) {
      const { refused, outputs: seen, results } = await outputs(apiKey);
      if (refused !== undefined) expect(refused, apiKey).toMatch(/key was refused/);
      expect(leaked(apiKey, seen), apiKey).toEqual([]);
      expect(holdsKey(apiKey, results), apiKey).toBe(false);
    }
  });

  it('refuses a key that is not printable ASCII before anything is built from it', () => {
    for (const apiKey of ['URI malformedQz7pX2vK9mWb\uD800', 'Zq7pX2vK9mWb4TnRé', 'Zq7pX2 vK9mWb4TnR8y']) {
      expect(() => createMondayGateway({ apiKey }), apiKey).toThrow(/key was refused/);
    }
  });

  it('refuses a key that shares a piece with the tool list', () => {
    expect(() => createMondayGateway({ apiKey: 'riskLevelQz7pX2vK9mWb' })).toThrow(/key was refused/);
  });

  it('holds for keys spliced from the outputs of a normal session', async () => {
    const base = await outputs('Zq7pX2vK9mWb4TnR8yLc3HdJ6fGs1QeU');
    expect(base.refused).toBeUndefined();
    const texts = [...base.outputs, ...base.results].flatMap(output => visibleTexts(output)).filter(text => text.length >= 6);
    let seed = 7;
    const random = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % n;
    };
    const filler = (n: number) => Array.from({ length: n }, () => String.fromCharCode(0x30 + random(43))).join('');
    let admitted = 0;
    for (let round = 0; round < 200; round += 1) {
      const text = texts[random(texts.length)]!;
      const start = random(text.length - 5);
      const window = text.slice(start, start + 6);
      if (!/^[\x21-\x7E]{6}$/.test(window)) continue;
      const apiKey = `${filler(6)}${window}${filler(6)}`;
      const { refused, outputs: seen, results } = await outputs(apiKey);
      if (refused === undefined) admitted += 1;
      expect(leaked(apiKey, seen), apiKey).toEqual([]);
      expect(holdsKey(apiKey, results), apiKey).toBe(false);
    }
    expect(admitted).toBeGreaterThan(0);
  });
});

describe('failure texts', () => {
  it('replaces texts in failure lists of a successful answer, for reads and writes', async () => {
    const gw = createMondayGateway({
      apiKey: PLAIN,
      maxAttempts: 1,
      policy: { enableWrites: true },
      fetchImpl: withExtra({ failures: ['Vendor diagnostic'], errors: ['Vendor diagnostic'] }),
    });
    // Answers are mapped into our own forms: a field beside the data is not carried on.
    const read = await gw.callTool('get_item', { itemId: '2001' });
    expect(read.isError).toBeUndefined();
    for (const result of [read, await gw.callTool('create_item', { boardId: '1001', name: 'n' })]) {
      expect(JSON.stringify(result)).not.toContain('Vendor');
      expect(JSON.stringify(result)).not.toContain('failures');
    }
  });
});

describe('round 8', () => {
  it('throws construction errors in final form: no frames or paths in the stack, no cause', () => {
    for (const [apiKey, baseUrl] of [
      ['scratchpadQz7pX2vK9mWb', ' '],
      ['scratchpadQz7pX2vK9mWb', 'bad'],
      ['Zq7pX2-node:i-Wb4TnR', 'bad'],
      ['short', 'bad'],
    ] as const) {
      let caught: Error | undefined;
      try {
        createMondayGateway({ apiKey, baseUrl });
      } catch (error) {
        caught = error as Error;
      }
      expect(caught, apiKey).toBeInstanceOf(Error);
      const stack = String(caught!.stack);
      expect(stack).toBe(`${caught!.name}: ${caught!.message}`);
      expect(stack).not.toMatch(/\n\s+at /);
      expect((caught as { cause?: unknown }).cause).toBeUndefined();
      expect(leaked(apiKey, [stack, caught!.message, caught!.name, caught])).toEqual([]);
    }
  });

  it('reduces every element of a failure list, whatever its fields, also below a wrapper', async () => {
    for (const body of [
      { failures: [{ reason: 'Vendor diagnostic' }], errors: [{ code: 'Vendor diagnostic' }] },
      { failures: [{ code: 'Vendor diagnostic' }] },
    ]) {
      const gw = createMondayGateway({ apiKey: PLAIN, maxAttempts: 1, policy: { enableWrites: true }, fetchImpl: withExtra(body) });
      const read = await gw.callTool('get_item', { itemId: '2001' });
      expect(read.isError).toBeUndefined();
      for (const result of [read, await gw.callTool('create_item', { boardId: '1001', name: 'n' })]) {
        expect(JSON.stringify(result)).not.toContain('Vendor');
      }
    }
  });

  it('quotes no configured address in network, timeout or redirect errors', async () => {
    const ADDRESS = 'https://api.vendor-name.invalid/v1';
    for (const fetchImpl of [
      async () => {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'ENOTFOUND' }) });
      },
      async () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.invalid/' } }),
    ] as Array<typeof fetch>) {
      const gw = createMondayGateway({ apiKey: PLAIN, baseUrl: ADDRESS, allowCustomBaseUrl: true, maxAttempts: 1, fetchImpl });
      const result = await gw.callTool('get_item', { itemId: '2001' });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain('vendor-name');
    }
  });
});
