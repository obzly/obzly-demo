// The v1.3.3 features: Keep fast, Obzly dashboard export and import, SQL panel
// filters, quiet health checks and channels that refuse health alerts.
import { afterEach, describe, expect, it } from 'vitest';

import { buildRouter } from '.';
import type { SettingsChannel } from '../../entity/alerting';
import type { Dashboard, ImportDashboardResponse } from '../../entity/dashboards';
import type { SiteHealth } from '../../entity/system';
import { DEMO_SITE_ID } from '../seed/site';
import { resetDemo } from '../store';
import { PROJECT_ID } from '../world';

const router = buildRouter();

async function call<T>(method: string, path: string, body?: unknown, site = true): Promise<T> {
  const url = new URL(path, 'http://demo.test');
  const route = router.match(method, url.pathname);
  if (!route) throw new Error(`no route for ${method} ${url.pathname}`);
  const result = await route.handler({
    method,
    path: url.pathname,
    params: route.params,
    query: url.searchParams,
    body,
    siteId: site ? DEMO_SITE_ID : undefined,
  });
  if (result instanceof Response) return (await result.text()) as T;
  return result as T;
}

afterEach(resetDemo);

const base = `/projects/dashboards/${PROJECT_ID}`;
const list = async () => (await call<{ dashboards: Dashboard[] }>('GET', base)).dashboards;

describe('dashboards', () => {
  it('keeps a dashboard fast, and stops', async () => {
    const [first] = await list();
    await call('PUT', `${base}/${first.id}/keep-warm`, { keepWarm: true });
    expect((await list()).find((d) => d.id === first.id)?.keepWarm).toBe(true);
    await call('PUT', `${base}/${first.id}/keep-warm`, { keepWarm: false });
    expect((await list()).find((d) => d.id === first.id)?.keepWarm).toBe(false);
  });

  it('imports an Obzly export with its queries, SQL panel filter included', async () => {
    const panel = {
      id: 'p1',
      title: 'Errors',
      type: 'stat',
      source: 'logs_sql',
      sql: 'SELECT count(*) AS errors FROM logs',
      query: {
        type: 'condition',
        condition: { field: 'level', operator: 'equals', value: 'error' },
      },
      gridPos: { x: 0, y: 0, w: 3, h: 4 },
    };
    const json = JSON.stringify({
      obzlyDashboard: 1,
      title: 'Harborline edge',
      tabs: [{ id: 't1', title: 'Overview', panels: [panel] }],
      variables: [],
    });
    const { dashboard } = await call<ImportDashboardResponse>('POST', `${base}/import`, {
      format: 'obzly',
      json,
    });
    expect(dashboard.title).toBe('Harborline edge');
    expect(dashboard.tabs[0].panels[0]).toMatchObject({ sql: panel.sql, query: panel.query });
  });

  it("refuses another tool's JSON as an Obzly export", async () => {
    await expect(
      call('POST', `${base}/import`, { format: 'obzly', json: '{"panels": []}' }),
    ).rejects.toThrow('no tabs');
  });
});

describe('health alerts', () => {
  it('shows a blip as not alerting', async () => {
    const site = await call<SiteHealth>('GET', '/system/site-health');
    expect(site.checks.find((c) => c.id === 'valkey')).toMatchObject({ quiet: true });
  });

  it('leaves out a channel with health alerts turned off', async () => {
    const channels = await call<SettingsChannel[]>('GET', '/settings/channels', undefined, false);
    const channel = channels[0];
    const { name, kind, allProjects, projectIds } = channel;
    const saved = await call<SettingsChannel>(
      'PUT',
      `/settings/channels/${channel.id}`,
      { name, kind, allProjects, projectIds, healthAlerts: false },
      false,
    );
    expect(saved.healthAlerts).toBe(false);
    const site = await call<SiteHealth>('GET', '/system/site-health');
    expect(site.alerts?.channels.find((c) => c.id === channel.id)?.healthAlerts).toBe(false);
    await expect(
      call('PUT', '/system/site-health/alerts', { mode: 'custom', channelIds: [channel.id] }),
    ).rejects.toThrow();
  });
});
