import { beforeEach, describe, expect, it } from 'vitest';

import { type GenLog, walkLogs } from '../gen/logs';
import { kvMessageFields, messageFields } from '../gen/messageFields';
import { setParsing } from '../seed/logParsing';
import { resetDemo } from '../store';
import { HOUR, PROJECT_ID, STAGING_PROJECT_ID } from '../world';
import { call, routerWith } from './admin.testkit';
import { register as bootstrap } from './bootstrap';
import { register as logs } from './logs';

const router = routerWith(bootstrap, logs);

// v1.2.6 fields, kept local so the tests also type check against v1.2.5's frontend.
interface Parsing {
  id: string;
  parseJsonMessages: boolean;
  parseKvMessages: boolean;
}

const MINUTE = 60_000;

function recent(minutes: number, projectId = PROJECT_ID): GenLog[] {
  const out: GenLog[] = [];
  const now = Date.now();
  walkLogs(projectId, now - minutes * MINUTE, now, 'asc', (log) => {
    out.push(log);
    return true;
  });
  return out;
}

describe('demo v1.2.6: Log parsing switches', () => {
  beforeEach(() => resetDemo());

  it('starts off, saves each switch and keeps it', async () => {
    const before = await call<Parsing>(router, 'GET', `/projects/${PROJECT_ID}`);
    expect(before).toMatchObject({ parseJsonMessages: false, parseKvMessages: false });

    const saved = await call<Parsing>(router, 'PUT', `/projects/${PROJECT_ID}`, {
      ...before,
      parseJsonMessages: true,
    });
    expect(saved).toMatchObject({ parseJsonMessages: true, parseKvMessages: false });
    await call(router, 'PUT', `/projects/${PROJECT_ID}`, { ...saved, parseKvMessages: true });
    expect(await call<Parsing>(router, 'GET', `/projects/${PROJECT_ID}`)).toMatchObject({
      parseJsonMessages: true,
      parseKvMessages: true,
    });
    // An app from before v1.2.6 doesn't send them: they stay as they are.
    const { parseJsonMessages: _j, parseKvMessages: _k, ...old } = saved;
    void _j;
    void _k;
    expect(await call<Parsing>(router, 'PUT', `/projects/${PROJECT_ID}`, old)).toMatchObject({
      parseJsonMessages: true,
      parseKvMessages: true,
    });
    await expect(
      call(router, 'PUT', `/projects/${PROJECT_ID}`, { parseKvMessages: 'yes' }),
    ).rejects.toMatchObject({ status: 400 });
    // Per project.
    expect(await call<Parsing>(router, 'GET', `/projects/${STAGING_PROJECT_ID}`)).toMatchObject({
      parseJsonMessages: false,
      parseKvMessages: false,
    });
  });

  it('adds fields to logs received while a switch is on, and only those', () => {
    const now = Date.now();
    setParsing(PROJECT_ID, 'json', true, now - 30 * MINUTE);
    setParsing(PROJECT_ID, 'kv', true, now - 20 * MINUTE);
    const routing = recent(60).filter((log) => log.template === 'payments.routing');
    const before = routing.filter((log) => log.ts < now - 30 * MINUTE);
    const after = routing.filter((log) => log.ts >= now - 30 * MINUTE);
    expect(before.length).toBeGreaterThan(0);
    expect(after.length).toBeGreaterThan(0);
    for (const log of before) expect(log.fields.selectedMid).toBeUndefined();
    for (const log of after) {
      expect(log.fields.selectedMid).toMatch(/^MID-\d{3}$/);
      expect(log.fields.purchaseId).toMatch(/^[0-9a-f]{24}$/);
      expect(log.fields.event).toBe('routing.decision');
      expect(log.fields.routing_region).toMatch(/^(eu|uk)$/);
      expect(log.fields.eligibleMids).toMatch(/^\[\{"mid":"MID-\d{3}","weight":\d+\}/);
      // The log's columns aren't repeated as fields; its attributes are kept.
      expect(log.fields.level).toBeUndefined();
      expect(log.fields.message).toBeUndefined();
      expect(log.fields.service_name).toBe('payments');
    }
    // The stored message is the indented JSON, keys sorted, as the Site keeps it.
    expect(after[0].message.startsWith('{\n  "@timestamp": "')).toBe(true);

    const fulfilment = recent(60).filter((log) => log.template === 'checkout.fulfilment');
    const parsed = fulfilment.filter((log) => log.ts >= now - 20 * MINUTE);
    expect(parsed.length).toBeGreaterThan(0);
    for (const log of parsed) {
      expect(log.fields.orderId).toMatch(/^ORD-\d{6}$/);
      expect(log.fields.shipping).toMatch(/^(standard|next day|click and collect)$/);
    }
    for (const log of fulfilment.filter((l) => l.ts < now - 20 * MINUTE))
      expect(log.fields.orderId).toBeUndefined();
    // A JSON message isn't split into key=value pairs.
    for (const log of routing.filter((l) => l.ts < now - 30 * MINUTE))
      expect(Object.keys(log.fields).some((k) => k.startsWith('"'))).toBe(false);
  });

  it('keeps the fields of logs received before a switch was turned off', () => {
    const now = Date.now();
    setParsing(PROJECT_ID, 'json', true, now - 50 * MINUTE);
    setParsing(PROJECT_ID, 'json', false, now - 25 * MINUTE);
    const routing = recent(60).filter((log) => log.template === 'payments.routing');
    const inside = routing.filter((l) => l.ts >= now - 50 * MINUTE && l.ts < now - 25 * MINUTE);
    const later = routing.filter((l) => l.ts >= now - 25 * MINUTE);
    expect(inside.length).toBeGreaterThan(0);
    expect(later.length).toBeGreaterThan(0);
    expect(inside.every((l) => l.fields.selectedMid)).toBe(true);
    expect(later.every((l) => !l.fields.selectedMid)).toBe(true);
  });

  it('lists parsed fields for the search filters right after a switch is turned on', async () => {
    const fields = async () =>
      (
        await call<{ fields: { name: string }[] }>(
          router,
          'GET',
          `/logs/query/fields/${PROJECT_ID}`,
        )
      ).fields.map((f) => f.name);
    expect(await fields()).not.toContain('selectedMid');
    setParsing(PROJECT_ID, 'json', true, Date.now() - 3 * MINUTE);
    setParsing(PROJECT_ID, 'kv', true, Date.now() - 3 * MINUTE);
    const names = await fields();
    expect(names).toContain('selectedMid');
    expect(names).toContain('purchaseId');
    expect(names).toContain('orderId');
  });

  it('filters a search on a parsed field', async () => {
    setParsing(PROJECT_ID, 'json', true, Date.now() - HOUR);
    const to = Date.now();
    const page = await call<{ logs: { fields: Record<string, string> }[]; total: number }>(
      router,
      'POST',
      `/logs/query/execute/${PROJECT_ID}`,
      {
        query: {
          type: 'condition',
          condition: { field: 'selectedMid', operator: 'equals', value: 'MID-204' },
        },
        timeRange: { from: new Date(to - HOUR).toISOString(), to: new Date(to).toISOString() },
        limit: 20,
      },
    );
    expect(page.logs.length).toBeGreaterThan(0);
    expect(page.logs.every((l) => l.fields.selectedMid === 'MID-204')).toBe(true);
  });
});

describe('demo v1.2.6: fields taken from a message', () => {
  it('flattens a JSON object like the Site', () => {
    const { isJson, fields } = messageFields(
      JSON.stringify({
        '@timestamp': '2026-12-04T10:00:00Z',
        level: 'INFO',
        msg: 'hi',
        routing: { selected: { mid: 'MID-1', deeper: { x: 1 } } },
        list: [{ b: 2, a: 1 }],
        none: null,
        ok: true,
        'http.route': '/checkout',
      }),
    );
    expect(isJson).toBe(true);
    expect(fields).toEqual({
      routing_selected_mid: 'MID-1',
      routing_selected_deeper: '{"x":1}',
      list: '[{"a":1,"b":2}]',
      ok: 'true',
      http_route: '/checkout',
    });
  });

  it('takes key=value pairs, not a URL query string', () => {
    expect(
      kvMessageFields(
        'Routing done purchaseId=5f2b9c0e rule=EU-cards, mid=MID-204 note="two words" ' +
          "tag='x' rule=other GET /cart?order=7&step=2 (attempt=2) level=GOLD",
      ),
    ).toEqual({
      purchaseId: '5f2b9c0e',
      rule: 'EU-cards',
      mid: 'MID-204',
      note: 'two words',
      tag: 'x',
      attempt: '2',
    });
    expect(messageFields('{"a":1}').isJson).toBe(true);
    expect(messageFields('a=1 {not json').fields).toEqual({ a: '1' });
  });
});

describe('demo v1.2.6: logs kept instead of refused', () => {
  it('has a few logs with the fields saying what the Site changed', () => {
    const now = Date.now();
    const seen = new Map<string, GenLog>();
    walkLogs(PROJECT_ID, now - 24 * HOUR, now, 'desc', (log) => {
      for (const key of [
        'obzly_original_level',
        'obzly_truncated_bytes',
        'obzly_original_timestamp',
      ])
        if (log.fields[key] && !seen.has(key)) seen.set(key, log);
      return seen.size < 3;
    });
    const level = seen.get('obzly_original_level');
    expect(level?.level).toBe('info');
    expect(level?.message).toContain(`level=${level?.fields.obzly_original_level}`);

    const cut = seen.get('obzly_truncated_bytes');
    expect(cut?.message.length).toBeLessThan(64 * 1024);
    expect(Number(cut?.fields.obzly_truncated_bytes)).toBeGreaterThan(64 * 1024);

    const late = seen.get('obzly_original_timestamp');
    expect(
      Date.parse(late?.fields.obzly_original_timestamp ?? '') - (late?.ts ?? 0),
    ).toBeGreaterThan(5 * MINUTE);
  });
});
