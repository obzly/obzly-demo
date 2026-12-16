// Settings -> Health: Obzly's own checks on a deployment. The Site is healthy
// but for a project near its metric label limit, and a Valkey blip that doesn't
// alert (v1.3.3); the control
// plane checks only its own processes. Which channels hear of a failing check
// is saved in the browser.
import type {
  CheckStatus,
  HealthAlertMode,
  HealthAlertSettings,
  HealthCheck,
  HealthReplica,
  SiteHealth,
} from '../../entity/system';
import { DemoError, type Router } from '../router';
import { recordAudit } from '../seed/audit';
import { DAY, HOUR, MINUTE } from '../seed/people';
import { isSiteCall } from '../seed/site';
import { value } from '../store';
import { channels } from './alerting';
import { DEMO_VERSION } from './sites';

const settings = value<{ mode: HealthAlertMode; channelIds: string[] }>('healthAlerts', () => ({
  mode: 'all',
  channelIds: [],
}));

/** Channels open to every project, by name: the only ones health alerts can use. */
const sharedChannels = () =>
  channels
    .all()
    .filter((channel) => channel.allProjects)
    .map(({ id, name, kind, healthAlerts }) => ({
      id,
      name,
      kind,
      healthAlerts: healthAlerts !== false,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

function alertSettings(): HealthAlertSettings {
  const shared = sharedChannels();
  const { mode, channelIds } = settings.get();
  return {
    mode,
    channelIds: channelIds.filter((id) => shared.some((channel) => channel.id === id)),
    channels: shared,
  };
}

const ok = (id: string, title: string, detail: string): HealthCheck => ({
  id,
  title,
  status: 'ok',
  detail,
});

const PROCESS_CHECKS = [
  ok('replicas', 'Replicas', '2 replicas reporting'),
  ok('database', 'Database connections', 'Every replica has free connections'),
  ok('valkey', 'Valkey', 'Reachable'),
];

function siteChecks(): HealthCheck[] {
  return [
    ...PROCESS_CHECKS.filter((check) => check.id !== 'valkey'),
    {
      id: 'valkey',
      title: 'Valkey',
      status: 'warning',
      detail: 'Unreachable for 1 of the last 10 minutes, reachable now',
      quiet: true,
    },
    ok('ingest', 'Ingest', '48210 requests in the last 10 minutes, none lost'),
    ok('queries', 'Queries', '312 in the last 10 minutes, 0 failed'),
    ok('ingest-buffer', 'Ingest buffer', '1% full at most'),
    ok('uploads', 'Uploads to object storage', '6 segments waiting, the oldest for 1m10s'),
    ok('object-storage', 'Object storage', '1284 requests in the last 10 minutes, 0 failed'),
    ok('integrity', 'Stored data', '500 segments checked 3 days ago, all good'),
    ok('disk', 'Disk', '41% used at most'),
    ok('memory', 'Memory', '58% used at most'),
    ok('compaction', 'Compaction', 'Running'),
    {
      id: 'label-index',
      title: 'Metric label index',
      status: 'warning',
      detail: 'A project is at 83% of the limit',
      hint: 'New label values stop showing in pickers, and lookups get slower. Drop labels with unique values, such as ids, before sending.',
    },
    ok('notifications', 'Alert delivery', 'No failures in the last hour'),
  ];
}

const GIB = 1024 ** 3;

function replicas(site: boolean, now: number): HealthReplica[] {
  const names = site
    ? ['obzly-7c9f5b6d8-4xk2p', 'obzly-7c9f5b6d8-n8wqd']
    : ['obzly-cp-5d8b7f9c4-h2mzt', 'obzly-cp-5d8b7f9c4-v6rjk'];
  return names.map((instance, i) => ({
    instance,
    serviceMode: site ? 'all' : 'control-plane',
    version: DEMO_VERSION,
    startedAt: new Date(Math.floor((now - 3 * DAY) / HOUR) * HOUR + i * MINUTE).toISOString(),
    reportedAt: new Date(now - (8 + i * 11) * 1000).toISOString(),
    crashes: null,
    stats: site
      ? {
          diskUsedBytes: [41, 37][i] * GIB,
          diskTotalBytes: 100 * GIB,
          memoryUsedBytes: [4.6, 4.1][i] * GIB,
          memoryLimitBytes: 8 * GIB,
        }
      : {
          diskUsedBytes: [6, 5][i] * GIB,
          diskTotalBytes: 40 * GIB,
          memoryUsedBytes: [0.4, 0.35][i] * GIB,
          memoryLimitBytes: GIB,
        },
  }));
}

function health(site: boolean, now = Date.now()): SiteHealth {
  const checks = site ? siteChecks() : PROCESS_CHECKS;
  const status: CheckStatus = checks.some((check) => check.status === 'critical')
    ? 'critical'
    : checks.some((check) => check.status === 'warning')
      ? 'warning'
      : 'ok';
  return {
    status,
    serviceMode: site ? 'all' : 'control-plane',
    version: DEMO_VERSION,
    checkedAt: new Date(now).toISOString(),
    checks,
    replicas: replicas(site, now),
    ...(site ? { alerts: alertSettings() } : {}),
  };
}

const MODES: HealthAlertMode[] = ['all', 'custom', 'none'];

export function register(r: Router) {
  r.get('/system/site-health', (req) => health(isSiteCall(req)));
  r.put('/system/site-health/alerts', (req) => {
    if (!isSiteCall(req)) {
      throw new DemoError(400, 'a control plane evaluates no alert rules; set this on each Site');
    }
    const body = (req.body ?? {}) as { mode?: HealthAlertMode; channelIds?: string[] };
    if (!body.mode || !MODES.includes(body.mode)) {
      throw new DemoError(400, 'mode must be all, custom or none');
    }
    const channelIds = body.mode === 'custom' ? [...new Set(body.channelIds ?? [])] : [];
    const known = new Set(
      sharedChannels()
        .filter((channel) => channel.healthAlerts)
        .map((channel) => channel.id),
    );
    if (channelIds.some((id) => !known.has(id))) {
      throw new DemoError(400, "a chosen channel doesn't exist or isn't available to all projects");
    }
    settings.set({ mode: body.mode, channelIds });
    recordAudit(`Site health alerts changed: ${body.mode} channels`);
    return alertSettings();
  });
}
