import { beforeEach, describe, expect, it } from 'vitest';

import type { ApiKey } from '../../entity/api-keys';
import type { GetAuditLogsResponse } from '../../entity/audit-logs';
import { type GenLog, walkLogs } from '../gen/logs';
import { jsonMessageLevel, messageFields, normalizeLevel } from '../gen/messageFields';
import { setParsing } from '../seed/logParsing';
import { DEMO_SITE_ID } from '../seed/site';
import { resetDemo } from '../store';
import { HOUR, PROJECT_ID } from '../world';
import { register as admin } from './admin';
import { call, routerWith } from './admin.testkit';
import { register as bootstrap } from './bootstrap';
import { register as sites } from './sites';

const router = routerWith(bootstrap, admin, sites);

// v1.3.0 fields, kept local so the tests also type check against older frontends.
interface RelaySite {
  id: string;
  name: string;
  apiUrl: string;
  enabled: boolean;
  ingestRelay?: boolean;
}
type Key = ApiKey & { scopes?: string[]; token?: string };

const MINUTE = 60_000;

describe('demo v1.3.0: telemetry through the control plane', () => {
  beforeEach(() => resetDemo());

  it('the Site takes relayed telemetry; editing it keeps the setting', async () => {
    const [site] = await call<RelaySite[]>(router, 'GET', '/control-plane/admin/sites');
    expect(site).toMatchObject({ id: DEMO_SITE_ID, ingestRelay: true });
    // Data Sources reads it from the non-admin list.
    expect(await call<RelaySite[]>(router, 'GET', '/control-plane/sites')).toEqual([
      expect.objectContaining({ id: DEMO_SITE_ID, ingestRelay: true }),
    ]);

    const off = await call<RelaySite>(router, 'PUT', `/control-plane/admin/sites/${DEMO_SITE_ID}`, {
      name: site.name,
      apiUrl: site.apiUrl,
      enabled: true,
      ingestRelay: false,
    });
    expect(off.ingestRelay).toBe(false);
    // The enable/disable toggle leaves it out: it keeps the stored value.
    await call(router, 'PUT', `/control-plane/admin/sites/${DEMO_SITE_ID}`, {
      name: site.name,
      apiUrl: site.apiUrl,
      enabled: true,
    });
    const [after] = await call<RelaySite[]>(router, 'GET', '/control-plane/sites');
    expect(after.ingestRelay).toBe(false);
    await expect(
      call(router, 'PUT', `/control-plane/admin/sites/${DEMO_SITE_ID}`, {
        name: site.name,
        apiUrl: site.apiUrl,
        enabled: true,
        ingestRelay: 'yes',
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('API keys take the "relay" scope, as Data Sources asks for it', async () => {
    const list = await call<{ apiKeys: Key[] }>(router, 'GET', `/projects/api-keys/${PROJECT_ID}`);
    expect(list.apiKeys.find((k) => k.name === 'claude-code (developer laptops)')?.scopes).toEqual([
      'ingest',
      'relay',
    ]);

    // A new key for Claude Code sent through the control plane.
    const created = await call<Key>(router, 'POST', `/projects/api-keys/${PROJECT_ID}`, {
      name: 'claude-code (contractors)',
      scopes: ['relay'],
    });
    expect(created.scopes).toEqual(['ingest', 'relay']);

    // An existing key without it: verified, then given the scope.
    const plain = await call<Key>(router, 'POST', `/projects/api-keys/${PROJECT_ID}`, {
      name: 'llm app',
      scopes: ['read'],
    });
    const verified = await call<{ isValid: boolean; scopes?: string[] }>(
      router,
      'POST',
      `/projects/api-keys/${PROJECT_ID}/verify`,
      { token: plain.token },
    );
    expect(verified).toMatchObject({ isValid: true, scopes: ['ingest', 'read'] });
    await call(router, 'PUT', `/projects/api-keys/${PROJECT_ID}/${plain.id}`, {
      scopes: ['read', 'relay'],
    });
    const again = await call<{ scopes?: string[] }>(
      router,
      'POST',
      `/projects/api-keys/${PROJECT_ID}/verify`,
      { token: plain.token },
    );
    expect(again.scopes).toEqual(['ingest', 'read', 'relay']);
    const log = await call<GetAuditLogsResponse>(
      router,
      'GET',
      `/projects/${PROJECT_ID}/audit-logs?limit=1`,
    );
    expect(log.auditLogs[0].message).toMatch(/: ingest read -> ingest read relay$/);
  });
});

describe('demo v1.3.0: a log without a level takes its JSON message level', () => {
  beforeEach(() => resetDemo());

  it('finds the level like the Site does', () => {
    expect(jsonMessageLevel({ level: 40, msg: 'x' })).toBe('warn');
    expect(jsonMessageLevel({ LevelName: 'WARNING' })).toBe('WARNING');
    expect(jsonMessageLevel({ log: { level: 'error' } })).toBe('error');
    // level comes before severity, whichever is listed first.
    expect(jsonMessageLevel({ severity: 'debug', level: 'error' })).toBe('error');
    expect(jsonMessageLevel({ level: 35 })).toBe('');
    expect(normalizeLevel('WARNING')).toBe('warn');
    expect(normalizeLevel('trace')).toBe('debug');
    expect(normalizeLevel('GOLD')).toBe('');
    expect(messageFields('{"level":60,"msg":"down"}').level).toBe('fatal');
    expect(messageFields('level=error done').level).toBe('');
  });

  it('applies to raw JSON lines received while JSON parsing is on', () => {
    const now = Date.now();
    setParsing(PROJECT_ID, 'json', true, now - 3 * HOUR);
    const seen = new Map<string, GenLog[]>();
    walkLogs(PROJECT_ID, now - 6 * HOUR, now, 'asc', (log) => {
      if (
        log.template === 'storefront.price_stale' ||
        log.template === 'storefront.recs_failed' ||
        log.template === 'catalog.thumbnail_slow'
      )
        seen.set(log.template, [...(seen.get(log.template) ?? []), log]);
      return true;
    });
    const expected: Record<string, string> = {
      'storefront.price_stale': 'warn',
      'storefront.recs_failed': 'error',
      'catalog.thumbnail_slow': 'warn',
    };
    for (const [template, level] of Object.entries(expected)) {
      const logs = seen.get(template) ?? [];
      const before = logs.filter((log) => log.ts < now - 3 * HOUR);
      const after = logs.filter((log) => log.ts >= now - 3 * HOUR + MINUTE);
      expect(before.length, template).toBeGreaterThan(0);
      expect(after.length, template).toBeGreaterThan(0);
      for (const log of before) expect(log.level).toBe('info');
      for (const log of after) expect(log.level).toBe(level);
    }
    // A level the sender set still wins: the payments routing line says INFO, sent as info.
    const routing: GenLog[] = [];
    walkLogs(PROJECT_ID, now - HOUR, now, 'asc', (log) => {
      if (log.template === 'payments.routing') routing.push(log);
      return routing.length < 5;
    });
    expect(routing.every((log) => log.level === 'info')).toBe(true);
  });
});
