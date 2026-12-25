// Real users (v1.3.7): the reports agree with each other and with the rest of
// the demo's world, and web apps follow the server's rules.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildRouter } from '.';
import type { IngestionStatus } from '../../entity/projects';
import type {
  RumApp,
  RumAppsResponse,
  RumErrorDetail,
  RumErrorsResponse,
  RumOverview,
  RumPageDetail,
  RumPagesResponse,
  RumSessionDetail,
  RumSessionsResponse,
} from '../../entity/rum';
import type { GetTraceResponse } from '../../entity/traces';
import { DEMO_SITE_ID } from '../seed/site';
import { resetDemo } from '../store';
import { INCIDENT_LENGTH, PROJECT_ID, STAGING_PROJECT_ID, incidentStart, traffic } from '../world';
import { forgetReports } from './rum';

const router = buildRouter();

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const url = new URL(path, 'http://demo.test');
  const route = router.match(method, url.pathname);
  if (!route) throw new Error(`no route for ${method} ${url.pathname}`);
  return (await route.handler({
    method,
    path: url.pathname,
    params: route.params,
    query: url.searchParams,
    body,
    siteId: DEMO_SITE_ID,
  })) as T;
}

const HOUR = 3_600_000;
const RUM = `/projects/${PROJECT_ID}/rum`;

/** Right after the last day's busiest payments incident. */
function afterIncident() {
  const ends = [1, 2, 3, 4].map((n) => incidentStart(Date.now() - 6 * n * HOUR) + INCIDENT_LENGTH);
  vi.setSystemTime(ends.sort((a, b) => traffic(b) - traffic(a))[0]);
}

async function shop(): Promise<RumApp> {
  const { apps } = await call<RumAppsResponse>('GET', `${RUM}/apps`);
  return apps.find((app) => app.name === 'harborline-shop')!;
}

const query = (app: RumApp, range: string, extra: Record<string, string> = {}) =>
  new URLSearchParams({ app: app.id, range, ...extra }).toString();

// Visitors keep arriving and reports are kept for 30 s. The clock stands still and
// nothing is kept from another test, so the reports of one test cover the same visits.
beforeEach(() => {
  forgetReports();
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
  resetDemo();
});

describe('reports', () => {
  it('has visitors in the shop and none on staging', async () => {
    const app = await shop();
    expect(Date.now() - Date.parse(app.lastEventAt!)).toBeLessThan(15 * 60_000);
    expect(app.publicKey).toMatch(/^obz_rum_[0-9a-f]{32}$/);
    const staging = await call<RumAppsResponse>('GET', `/projects/${STAGING_PROJECT_ID}/rum/apps`);
    expect(staging.apps).toEqual([]);
  });

  it('adds up in every range', async () => {
    const app = await shop();
    for (const [range, points] of [
      ['1h', 60],
      ['24h', 24],
      ['7d', 168],
      ['30d', 30],
    ] as const) {
      const o = await call<RumOverview>('GET', `${RUM}/overview?${query(app, range)}`);
      expect(o.series).toHaveLength(points);
      expect(o.series.reduce((sum, p) => sum + p.views, 0)).toBe(o.totals.views);
      expect(o.devices!.reduce((sum, d) => sum + d.views, 0)).toBe(o.totals.views);
      const { good, needsImprovement, poor, count } = o.vitals.lcp;
      expect(good + needsImprovement + poor).toBe(count);
      expect(o.vitals.lcp.p75).toBeGreaterThan(1_500);
      expect(o.vitals.lcp.p75).toBeLessThan(4_500);
      // The web app is 24 days old: a month has nothing to compare with.
      expect(o.previous === null).toBe(range === '30d');
    }
  });

  it('narrows to a filter, and leaves out the lists for long ranges', async () => {
    const app = await shop();
    const all = await call<RumOverview>('GET', `${RUM}/overview?${query(app, '24h')}`);
    const mobile = { filterType: 'device', filterValue: 'Mobile' };
    const day = await call<RumOverview>('GET', `${RUM}/overview?${query(app, '24h', mobile)}`);
    expect(day.totals.views).toBe(all.devices!.find((d) => d.key === 'Mobile')!.views);
    expect(day.devices).toHaveLength(1);
    const week = await call<RumOverview>('GET', `${RUM}/overview?${query(app, '7d', mobile)}`);
    expect(week.totals.views).toBeGreaterThan(day.totals.views);
    expect(week.pages).toBeNull();
    const pages = await call<RumPagesResponse>('GET', `${RUM}/pages?${query(app, '7d', mobile)}`);
    expect(pages.pages).toBeNull();
    await expect(
      call('GET', `${RUM}/page?${query(app, '7d', { ...mobile, page: '/checkout' })}`),
    ).rejects.toThrow('Remove the filter');
  });

  it('explains a page', async () => {
    const app = await shop();
    const page = await call<RumPageDetail>(
      'GET',
      `${RUM}/page?${query(app, '24h', { page: '/products/{id}' })}`,
    );
    expect(page.lcpElement).toBe('img.product-gallery__main');
    expect(page.lcpParts!.load).toBeGreaterThan(page.lcpParts!.ttfb!);
    expect(page.requests!.map((r) => r.url)).toContain('/cart/items');
  });

  it('shows the payments incident to visitors, down to the backend trace', async () => {
    afterIncident();
    const app = await shop();
    const { errors } = await call<RumErrorsResponse>('GET', `${RUM}/errors?${query(app, '24h')}`);
    const quote = errors!.find((e) => e.message.includes("reading 'total'"))!;
    expect(quote.page).toBe('/checkout');
    const detail = await call<RumErrorDetail>(
      'GET',
      `${RUM}/errors/${quote.group}?${query(app, '24h')}`,
    );
    expect(detail.stack).toContain('renderSummary');
    expect(detail.browsers!.map((b) => b.key)).not.toContain('Safari');
    const session = await call<RumSessionDetail>(
      'GET',
      `${RUM}/sessions/${detail.sessions![0].id}?${query(app, '24h')}`,
    );
    expect(session.events!.map((e) => e.group)).toContain(quote.group);

    const o = await call<RumOverview>('GET', `${RUM}/overview?${query(app, '24h')}`);
    const orders = o.requests!.find((r) => r.method === 'POST' && r.url === '/checkout')!;
    expect(orders.failed).toBeGreaterThan(0);
    expect(orders.traceId).toBeTruthy();

    // An order the shop couldn't place opens the backend trace that failed.
    const unplaced = errors!.find((e) => e.name === 'PaymentError')!;
    const { sessions } = await call<RumErrorDetail>(
      'GET',
      `${RUM}/errors/${unplaced.group}?${query(app, '24h')}`,
    );
    const details = await Promise.all(
      sessions!.map(({ id }) =>
        call<RumSessionDetail>('GET', `${RUM}/sessions/${id}?${query(app, '24h')}`),
      ),
    );
    const order = details
      .flatMap((detail) => detail.events!)
      .find((e) => e.url === '/checkout' && (e.status === 503 || e.status === 504))!;
    const { spans } = await call<GetTraceResponse>(
      'GET',
      `/traces/query/get/${PROJECT_ID}/${order.traceId}`,
    );
    expect(spans.some((s) => s.name.includes('/checkout'))).toBe(true);
    expect(spans.some((s) => s.statusCode === 'ERROR')).toBe(true);
    const starts = spans.map((s) => Date.parse(s.startTime));
    expect(Math.abs(Math.min(...starts) - Date.parse(order.at))).toBeLessThan(1_000);
  });

  it('pages through sessions without gaps or repeats', async () => {
    const app = await shop();
    const seen: string[] = [];
    let cursor = '';
    for (let i = 0; i < 4; i++) {
      const page = await call<RumSessionsResponse>(
        'GET',
        `${RUM}/sessions?${query(app, '24h', { limit: '40', ...(cursor ? { cursor } : {}) })}`,
      );
      expect(page.sessions).toHaveLength(40);
      seen.push(...page.sessions!.map((s) => s.id));
      cursor = page.nextCursor!;
    }
    expect(new Set(seen).size).toBe(160);
    // The first characters are what the list shows.
    expect(new Set(seen.map((id) => id.slice(0, 6))).size).toBe(160);
    await expect(
      call('GET', `${RUM}/sessions?${query(app, '24h', { cursor: 'nonsense' })}`),
    ).rejects.toThrow('Invalid');
  });
});

describe('web apps', () => {
  const settings = { name: 'careers', allowedOrigins: ['https://careers.harborline.example.com'] };

  it('adds one that waits for data, and checks its settings', async () => {
    const app = await call<RumApp>('POST', `${RUM}/apps`, settings);
    expect(app).toMatchObject({ sampleRate: 100, dailyLimit: 2_000_000, lastEventAt: null });
    const o = await call<RumOverview>('GET', `${RUM}/overview?${query(app, '24h')}`);
    expect(o.totals.views).toBe(0);
    await expect(call('POST', `${RUM}/apps`, settings)).rejects.toThrow('already has');
    for (const bad of [
      { name: '' },
      { allowedOrigins: [] },
      { allowedOrigins: ['http://careers.harborline.example.com'] },
      { allowedOrigins: ['https://careers.harborline.example.com/jobs'] },
      { sampleRate: 0 },
      { dailyLimit: 10 },
      { traceOrigins: ['https://*.harborline.example.com'] },
    ])
      await expect(
        call('POST', `${RUM}/apps`, { ...settings, name: 'other', ...bad }),
      ).rejects.toThrow();
    await call('DELETE', `${RUM}/apps/${app.id}`);
    await expect(call('GET', `${RUM}/overview?${query(app, '24h')}`)).rejects.toThrow('not found');
  });

  it('collects nothing while turned off', async () => {
    const app = await shop();
    await call('PUT', `${RUM}/apps/${app.id}`, { ...app, enabled: false });
    vi.setSystemTime(Date.now() + 2 * HOUR);
    const o = await call<RumOverview>('GET', `${RUM}/overview?${query(app, '1h')}`);
    expect(o.totals.views).toBe(0);
  });

  it('is a source on Ingestion', async () => {
    const { sources } = await call<IngestionStatus>(
      'GET',
      `/projects/${PROJECT_ID}/ingestion-status`,
    );
    const source = sources.find((s) => s.name === 'harborline-shop (web app)')!;
    expect(source.signals.map((s) => s.signal)).toEqual(['rum']);
  });
});
