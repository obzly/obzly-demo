// Real users (v1.3.7): the web apps and the reports on their visitors. The two
// seeded web apps have generated visitors (gen/rum.ts); one a visitor of the
// demo adds has none, so it shows the script to install.
import type {
  RumApp,
  RumAppRequest,
  RumAppsResponse,
  RumFilter,
  RumFilterType,
  RumRange,
} from '../../entity/rum';
import {
  RUM_EVENT_BYTES,
  type Source,
  isLong,
  rumError,
  rumErrors,
  rumOverview,
  rumPage,
  rumPages,
  rumSession,
  rumSessions,
  rumVolume,
} from '../gen/rum';
import type { WebApp } from '../gen/rumModel';
import { hashString, hex, uuidFrom } from '../lib/rng';
import { DemoError, type DemoRequest, type Router } from '../router';
import { recordAudit } from '../seed/audit';
import { DAY, HOUR, type When, ago, isoOf, resolveWhen } from '../seed/people';
import { collection, newId } from '../store';
import { PROJECT_ID } from '../world';
import { requireProject } from './bootstrap';

const MAX_APPS = 20;
const MIN_DAILY_LIMIT = 1_000;
const MAX_DAILY_LIMIT = 1_000_000_000;

type Settings = RumAppRequest;

interface WebAppRecord extends Settings {
  id: string;
  projectId: string;
  publicKey: string;
  createdAt: When;
  updatedAt: When;
  /** Whose generated visitors it has. */
  visitors?: WebApp;
  /** Turned off then: nothing after it was collected. */
  offSince?: number;
}

const DEFAULTS: Omit<Settings, 'name' | 'allowedOrigins'> = {
  sampleRate: 100,
  rateLimitsEnabled: true,
  dailyLimit: 2_000_000,
  traceEnabled: false,
  traceOrigins: [],
  waitForConsent: false,
  rememberSession: true,
  countryEnabled: true,
  enabled: true,
};

const seedApp = (
  visitors: WebApp,
  createdAgo: number,
  settings: Pick<Settings, 'name' | 'allowedOrigins'> & Partial<Settings>,
): WebAppRecord => ({
  ...DEFAULTS,
  ...settings,
  id: uuidFrom(`rum app ${visitors}`),
  projectId: PROJECT_ID,
  publicKey: `obz_rum_${hex(hashString(`rum key ${visitors}`), 32)}`,
  createdAt: ago(createdAgo),
  updatedAt: ago(createdAgo - 2 * HOUR),
  visitors,
});

const webApps = collection<WebAppRecord>('rumApps', () => [
  seedApp('shop', 24 * DAY, {
    name: 'harborline-shop',
    allowedOrigins: ['https://www.harborline.example.com'],
    sampleRate: 30,
    traceEnabled: true,
  }),
  seedApp('help', 16 * DAY, {
    name: 'help-center',
    allowedOrigins: ['https://help.harborline.example.com'],
    waitForConsent: true,
  }),
]);

const sourceOf = (app: WebAppRecord, now: number): Source | undefined =>
  app.visitors && {
    app: app.visitors,
    since: resolveWhen(app.createdAt, now),
    until: app.offSince,
  };

/** The project's web apps that have visitors: their data source rows and usage. */
export const visitedApps = (projectId: string, now = Date.now()) =>
  webApps
    .find((app) => app.projectId === projectId)
    .flatMap((app) => {
      const source = sourceOf(app, now);
      return source ? [{ name: app.name, source }] : [];
    });

// --- answers are kept for half a minute, as the server does -----------------------------

const KEEP_MS = 30_000;
const answers = new Map<string, { at: number; value: unknown }>();

/** For tests: each one starts without another's reports. */
export const forgetReports = () => answers.clear();

function cached<T>(key: unknown[], now: number, compute: () => T): T {
  const id = JSON.stringify(key);
  const hit = answers.get(id);
  if (hit && now >= hit.at && now - hit.at < KEEP_MS) return hit.value as T;
  const value = compute();
  if (answers.size >= 40) answers.clear();
  answers.set(id, { at: now, value });
  return value;
}

function toRumApp(app: WebAppRecord, now: number): RumApp {
  const { projectId: _project, visitors: _visitors, offSince, ...settings } = app;
  void [_project, _visitors];
  const source = sourceOf(app, now);
  const today = source
    ? cached(['today', app.id, offSince], now, () => {
        const midnight = Math.floor(now / DAY) * DAY;
        // Just after midnight the last event is yesterday's.
        const recent = rumVolume(source, now - HOUR, now);
        return { ...rumVolume(source, midnight, now), last: recent.last, midnight };
      })
    : undefined;
  return {
    ...settings,
    createdAt: isoOf(app.createdAt, now),
    updatedAt: isoOf(app.updatedAt, now),
    lastEventAt: today?.last ? new Date(today.last).toISOString() : null,
    eventsToday: today?.events ?? 0,
    bytesToday: (today?.events ?? 0) * RUM_EVENT_BYTES,
    // A copy of the shop somewhere else sends with its key now and then.
    refusedToday:
      today && app.visitors === 'shop' ? Math.floor((now - today.midnight) / (2.4 * HOUR)) * 9 : 0,
  };
}

// --- settings ------------------------------------------------------------------------------

const bad = (message: string): never => {
  throw new DemoError(400, message);
};

function normalizeSites(raw: unknown): string[] {
  const sites: string[] = [];
  for (const entry of Array.isArray(raw) ? raw : []) {
    const match = /^(https?):\/\/(\*\.)?([a-z0-9_-]+(?:\.[a-z0-9_-]+)*)(:\d+)?$/i.exec(
      String(entry).trim(),
    );
    const [, scheme, wildcard, host] = match ?? [];
    const isLocal = host === 'localhost' || host === '127.0.0.1';
    if (!match || (scheme === 'http' && !isLocal) || (wildcard && !host.includes('.')))
      bad(
        `"${entry}" must look like https://www.example.com or https://*.example.com, without a path`,
      );
    const site = String(entry).trim().toLowerCase();
    if (!sites.includes(site)) sites.push(site);
  }
  if (sites.length > 20) bad('at most 20 sites');
  return sites;
}

/** The stored settings with the request's on top, checked. */
function apply(current: Settings, body: Partial<Settings>): Settings {
  const next: Settings = { ...current };
  if (body.name !== undefined) next.name = String(body.name).trim();
  if (!next.name || next.name.length > 64) bad('the name is 1 to 64 characters');
  if (body.allowedOrigins) next.allowedOrigins = normalizeSites(body.allowedOrigins);
  if (!next.allowedOrigins.length) bad('enter at least one allowed site');
  if (body.traceOrigins) next.traceOrigins = normalizeSites(body.traceOrigins);
  if (next.traceOrigins.some((site) => site.includes('*')))
    bad("addresses for trace links can't use *");
  next.sampleRate = Number(body.sampleRate ?? next.sampleRate);
  if (!(next.sampleRate >= 1 && next.sampleRate <= 100)) bad('sessions kept is 1 to 100 percent');
  next.dailyLimit = Number(body.dailyLimit ?? next.dailyLimit);
  if (!(next.dailyLimit >= MIN_DAILY_LIMIT && next.dailyLimit <= MAX_DAILY_LIMIT))
    bad(`the daily limit is ${MIN_DAILY_LIMIT} to ${MAX_DAILY_LIMIT} events`);
  for (const key of [
    'rateLimitsEnabled',
    'traceEnabled',
    'waitForConsent',
    'rememberSession',
    'countryEnabled',
    'enabled',
  ] as const)
    if (typeof body[key] === 'boolean') next[key] = body[key];
  return next;
}

function changes(before: Settings, after: Settings): string[] {
  const list = (sites: string[]) => sites.join(', ') || 'none';
  const rows: [string, unknown, unknown][] = [
    ['enabled', before.enabled, after.enabled],
    ['allowed sites', list(before.allowedOrigins), list(after.allowedOrigins)],
    ['sessions kept (percent)', before.sampleRate, after.sampleRate],
    ['daily limit', before.dailyLimit, after.dailyLimit],
    ['trace links', before.traceEnabled, after.traceEnabled],
    ['trace link addresses', list(before.traceOrigins), list(after.traceOrigins)],
    ['wait for consent', before.waitForConsent, after.waitForConsent],
    ['remember session', before.rememberSession, after.rememberSession],
    ['country', before.countryEnabled, after.countryEnabled],
  ];
  return [
    ...(before.name === after.name ? [] : [`name -> "${after.name}"`]),
    ...rows.filter(([, a, b]) => a !== b).map(([name, a, b]) => `${name} ${a} -> ${b}`),
  ];
}

function auditLimits(app: Settings, projectId: string) {
  recordAudit(
    app.rateLimitsEnabled
      ? `RUM rate limits turned on for web app "${app.name}"`
      : `RUM rate limits turned off for web app "${app.name}": no events per second, daily or address limit`,
    projectId,
  );
}

const refuseTaken = (projectId: string, name: string, except?: string) => {
  if (webApps.all().some((a) => a.projectId === projectId && a.id !== except && a.name === name))
    throw new DemoError(409, 'this project already has a web app with that name');
};

function requireApp(projectId: string, id: string | null): WebAppRecord {
  const app = id ? webApps.get(id) : undefined;
  if (!app || app.projectId !== projectId) throw new DemoError(404, 'Web app not found');
  return app;
}

// --- reading a report's query -----------------------------------------------------------------

const RANGES: RumRange[] = ['1h', '24h', '7d', '30d'];
const FILTERS: RumFilterType[] = ['page', 'browser', 'device', 'country', 'release'];

interface Report {
  /** Absent for a web app nobody has visited. */
  source: Source | undefined;
  range: RumRange;
  filter?: RumFilter;
  key: unknown[];
  now: number;
}

function reportOf(req: DemoRequest): Report {
  requireProject(req.params.id);
  const app = requireApp(req.params.id, req.query.get('app'));
  const range = req.query.get('range') as RumRange;
  const type = req.query.get('filterType') as RumFilterType | null;
  const value = req.query.get('filterValue');
  if (!RANGES.includes(range) || (type && (!FILTERS.includes(type) || !value)))
    bad('Invalid time range, filter or value');
  const now = Date.now();
  const filter = type && value ? { type, value } : undefined;
  return {
    source: sourceOf(app, now),
    range,
    filter,
    now,
    key: [app.id, app.offSince, range, filter],
  };
}

const notFound = (): never => {
  throw new DemoError(404, 'Not found in this time range');
};

/** Generated visits start after "now" for a web app without any: every number is 0. */
const nobody = (now: number): Source => ({ app: 'help', since: now });

export function register(r: Router) {
  r.get('/projects/:id/rum/apps', (req): RumAppsResponse => {
    requireProject(req.params.id);
    const now = Date.now();
    return {
      apps: webApps
        .find((app) => app.projectId === req.params.id)
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((app) => toRumApp(app, now)),
      canManage: true,
      clientIpWarning: null,
    };
  });

  r.post('/projects/:id/rum/apps', (req) => {
    const { id: projectId } = requireProject(req.params.id);
    const settings = apply(
      { ...DEFAULTS, name: '', allowedOrigins: [] },
      (req.body ?? {}) as Partial<Settings>,
    );
    refuseTaken(projectId, settings.name);
    if (webApps.find((app) => app.projectId === projectId).length >= MAX_APPS)
      bad('a project can have at most 20 web apps');
    const now = Date.now();
    const app = webApps.insert({
      ...settings,
      id: newId(),
      projectId,
      publicKey: `obz_rum_${newId().replace(/-/g, '')}`,
      createdAt: now,
      updatedAt: now,
    });
    const usual = { ...DEFAULTS, name: app.name, allowedOrigins: app.allowedOrigins };
    recordAudit(
      `RUM web app "${app.name}" created: ${[`allowed sites ${app.allowedOrigins.join(', ')}`, ...changes(usual, app)].join('; ')}`,
      projectId,
    );
    if (!app.rateLimitsEnabled) auditLimits(app, projectId);
    return toRumApp(app, now);
  });

  r.put('/projects/:id/rum/apps/:appId', (req) => {
    const app = requireApp(req.params.id, req.params.appId);
    const settings = apply(app, (req.body ?? {}) as Partial<Settings>);
    refuseTaken(app.projectId, settings.name, app.id);
    const now = Date.now();
    const changed = changes(app, settings);
    const updated = webApps.update(app.id, {
      ...settings,
      updatedAt: now,
      offSince: settings.enabled ? undefined : (app.offSince ?? now),
    })!;
    if (changed.length)
      recordAudit(`RUM web app "${app.name}" changed: ${changed.join('; ')}`, app.projectId);
    if (app.rateLimitsEnabled !== updated.rateLimitsEnabled) auditLimits(updated, app.projectId);
    return toRumApp(updated, now);
  });

  r.delete('/projects/:id/rum/apps/:appId', (req) => {
    const app = requireApp(req.params.id, req.params.appId);
    webApps.remove(app.id);
    recordAudit(`RUM web app "${app.name}" deleted`, app.projectId);
    return { success: true };
  });

  r.get('/projects/:id/rum/overview', (req) => {
    const { source, range, filter, key, now } = reportOf(req);
    return cached(['overview', ...key], now, () =>
      rumOverview(source ?? nobody(now), range, filter, now),
    );
  });

  r.get('/projects/:id/rum/pages', (req) => {
    const { source, range, filter, key, now } = reportOf(req);
    return cached(['pages', ...key], now, () =>
      rumPages(source ?? nobody(now), range, filter, now),
    );
  });

  const refuseLongFilter = (range: RumRange, filter?: RumFilter) => {
    if (filter && isLong(range)) bad('Remove the filter or choose 24 hours or less');
  };

  r.get('/projects/:id/rum/page', (req) => {
    const { source, range, filter, key, now } = reportOf(req);
    const page = req.query.get('page') || bad('Invalid time range, filter or value');
    if (filter?.type !== 'page') refuseLongFilter(range, filter);
    return cached(['page', page, ...key], now, () =>
      rumPage(source ?? nobody(now), range, filter, page, now),
    );
  });

  r.get('/projects/:id/rum/errors', (req) => {
    const { source, range, filter, key, now } = reportOf(req);
    return cached(['errors', ...key], now, () => ({
      errors: rumErrors(source ?? nobody(now), range, filter, now),
      partial: false,
    }));
  });

  r.get('/projects/:id/rum/errors/:group', (req) => {
    const { source, range, filter, key, now } = reportOf(req);
    refuseLongFilter(range, filter);
    const detail = cached(['error', req.params.group, ...key], now, () =>
      rumError(source ?? nobody(now), range, filter, req.params.group, now),
    );
    return detail ?? notFound();
  });

  r.get('/projects/:id/rum/sessions', (req) => {
    const { source, range, filter, key, now } = reportOf(req);
    const limit = Math.min(100, Math.max(1, Number(req.query.get('limit')) || 50));
    const cursor = req.query.get('cursor') ?? undefined;
    const page = cached(['sessions', cursor, limit, ...key], now, () =>
      rumSessions(source ?? nobody(now), range, filter, { cursor, limit }, now),
    );
    return page ?? bad('Invalid time range, filter or value');
  });

  r.get('/projects/:id/rum/sessions/:sessionId', (req) => {
    const { source, range, now } = reportOf(req);
    return (source && rumSession(source, range, req.params.sessionId, now)) ?? notFound();
  });
}
