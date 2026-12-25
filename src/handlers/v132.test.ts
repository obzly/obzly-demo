// The v1.3.1 and v1.3.2 screens: Site health, browser monitors, the probe
// wizard's connect check and alert grouping.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildRouter } from '.';
import type { AlertRule, TemplatePreviewResponse } from '../../entity/alerting';
import type { CheckView, ImportPreview, Probe, TestRun } from '../../entity/synthetics';
import type { SiteHealth } from '../../entity/system';
import { defaultTemplate } from '../gen/messageTemplates';
import { simulateRun, syntheticsSeries } from '../gen/synthetics';
import { rng } from '../lib/rng';
import { DEMO_SITE_ID } from '../seed/site';
import { checkId, checks } from '../seed/synthetics';
import { resetDemo } from '../store';
import { INCIDENT_LENGTH, PROJECT_ID, incidentStart } from '../world';
import { BROWSER_AFTER, CONNECT_AFTER } from './synthetics';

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

const MINUTE = 60_000;

afterEach(() => {
  vi.useRealTimers();
  resetDemo();
});

describe('site health', () => {
  it('shows one warning on the Site and only process checks on the control plane', async () => {
    const site = await call<SiteHealth>('GET', '/system/site-health');
    expect(site.status).toBe('warning');
    expect(site.checks.filter((c) => c.status !== 'ok' && !c.quiet).map((c) => c.id)).toEqual([
      'label-index',
    ]);
    expect(site.alerts?.mode).toBe('all');
    const control = await call<SiteHealth>('GET', '/system/site-health', undefined, false);
    expect(control.checks.map((c) => c.id)).toEqual(['replicas', 'database', 'valkey']);
    expect(control.alerts).toBeUndefined();
  });

  it('keeps the chosen channels', async () => {
    const before = await call<SiteHealth>('GET', '/system/site-health');
    const channelIds = [before.alerts!.channels[0].id];
    await call('PUT', '/system/site-health/alerts', { mode: 'custom', channelIds });
    const after = await call<SiteHealth>('GET', '/system/site-health');
    expect(after.alerts).toMatchObject({ mode: 'custom', channelIds });
    await expect(
      call('PUT', '/system/site-health/alerts', { mode: 'custom', channelIds: ['nope'] }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      call('PUT', '/system/site-health/alerts', { mode: 'all' }, false),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe('browser monitors', () => {
  // A finished incident, so no run is still to come.
  const peak = incidentStart(Date.now() - 6 * 3_600_000) + 10 * MINUTE;
  const calm = incidentStart(Date.now() - 6 * 3_600_000) + INCIDENT_LENGTH + 90 * MINUTE;
  const monitor = () => checks.get(checkId('checkout-browser'))!;

  const run = (t: number) =>
    simulateRun(monitor(), 'aws-eu-west-1', 'eks', t, rng(Math.round(t / 1000)), 300_000);

  it('lists the locations without a browser', async () => {
    const list = await call<CheckView[]>('GET', '/synthetics/checks');
    expect(list.find((c) => c.id === monitor().id)?.noBrowserAt).toEqual(['aws-us-east-1']);
    const probes = await call<Probe[]>('GET', '/synthetics/probes');
    expect(probes.filter((p) => p.browser).map((p) => p.location)).toEqual(
      expect.arrayContaining(['aws-eu-west-1', 'office-london']),
    );
    expect(probes.find((p) => p.location === 'aws-us-east-1')?.members[0].browsers).toEqual([
      { name: 'chromium', problem: 'sandbox' },
    ]);
  });

  it('fails during the incident with a screenshot that can be fetched', async () => {
    const runs = [...Array(40).keys()].map((i) => run(peak + i * 7_000));
    const failed = runs.filter((run) => run.status === 'down' && run.browser?.screenshotId);
    const pictures = await Promise.all(
      failed.map((run) =>
        call<string>(
          'GET',
          `/projects/${PROJECT_ID}/synthetics/screenshots/${run.browser!.screenshotId}`,
        ),
      ),
    );
    for (const svg of pictures) expect(svg).toContain('Demo screenshot');
    // Some runs got the gateway's 503 instead of the shop's page.
    expect(pictures.some((svg) => svg.includes('Harborline'))).toBe(true);
    const healthy = run(calm);
    expect(healthy.status).not.toBe('down');
    expect(healthy.browser?.lcpMs).toBeGreaterThan(0);
  });

  it('reports Web Vitals for browser monitors only', () => {
    const series = syntheticsSeries(
      PROJECT_ID,
      'synthetics_web_vital_seconds',
      [{ name: 'check_id', op: '=', value: monitor().id }],
      calm,
      calm + 30 * MINUTE,
      5 * MINUTE,
    );
    expect(new Set(series.map((s) => s.labels.vital))).toEqual(new Set(['lcp', 'fcp', 'ttfb']));
    expect(series.every((s) => s.labels.location !== 'aws-us-east-1')).toBe(true);
  });

  it('runs a test on the probes with a browser', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T10:00:00Z'));
    const [check] = (await call<CheckView[]>('GET', '/synthetics/checks')).filter(
      (c) => c.id === monitor().id,
    );
    const run = await call<TestRun>('POST', '/synthetics/tests', {
      check: { ...check, destinationId: check.destination.id },
    });
    expect(run.tasks.find((t) => t.location === 'aws-us-east-1')?.status).toBe('no_browser');
    vi.setSystemTime(new Date('2026-12-01T10:00:05Z'));
    const done = await call<TestRun>('GET', `/synthetics/tests/${run.id}`);
    const result = done.tasks.find((t) => t.location === 'office-london')?.result;
    expect(result?.browser?.title).toContain('Harborline');
  });

  it('round-trips through YAML', async () => {
    const yaml = await call<string>('GET', '/synthetics/checks/export');
    expect(yaml).toContain('type: browser');
    expect(yaml).toContain('wait_for: selector');
    expect(yaml).toContain('page_errors: none');
    const preview = await call<ImportPreview>('POST', '/synthetics/checks/import/preview', {
      yaml,
    });
    expect(preview.errors).toEqual([]);
    expect(preview.create).toEqual([]);
    expect(preview.update).toEqual([]);
  });

  it('connects a new probe and then its browser', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T10:00:00Z'));
    await call('POST', '/synthetics/probes', { name: 'lab', location: 'lab', description: '' });
    const lab = async () =>
      (await call<Probe[]>('GET', '/synthetics/probes')).find((p) => p.name === 'lab')!;
    expect((await lab()).members).toHaveLength(0);
    vi.setSystemTime(Date.now() + CONNECT_AFTER);
    expect((await lab()).members[0]).toMatchObject({ live: true, browser: false });
    vi.setSystemTime(Date.now() + BROWSER_AFTER - CONNECT_AFTER);
    expect((await lab()).browser).toBe(true);
  });
});

describe('alert grouping', () => {
  it('keeps the setting and previews a grouped message', async () => {
    const path = `/projects/${PROJECT_ID}/alert-rules`;
    const [rule] = (await call<AlertRule[]>('GET', path)).filter((r) => !r.managedBy);
    expect(rule.groupAlerts).toBe(true);
    await call('PUT', `${path}/${rule.id}`, { ...rule, groupAlerts: false });
    const saved = (await call<AlertRule[]>('GET', path)).find((r) => r.id === rule.id);
    expect(saved?.groupAlerts).toBe(false);
    for (const kind of ['email', 'slack'] as const) {
      const preview = await call<TemplatePreviewResponse>(
        'POST',
        '/settings/message-templates/preview',
        { kind, ...defaultTemplate(kind) },
      );
      const group = preview.samples.find((s) => s.key === 'firing-group')!;
      expect(preview.errors).toEqual([]);
      expect(group.text).toContain('(3 alerts)');
      expect(group.text).toContain('service_name=payments');
      expect(group.text).not.toContain('service_name=payments, env');
    }
  });
});
