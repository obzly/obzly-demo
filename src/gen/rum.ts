// Real users (v1.3.7): visitors' sessions on Harborline's websites, and the
// reports read from them. A session is generated from its start minute alone,
// so every range, filter and detail shows the same visits. The payments
// incident reaches visitors too: the checkout's quote and order requests fail,
// and the page breaks the way the browser monitors see it break.
import type {
  RumCount,
  RumDist,
  RumErrorDetail,
  RumErrorRow,
  RumFilter,
  RumOverview,
  RumPageDetail,
  RumPageRow,
  RumPagesResponse,
  RumRange,
  RumRequestRow,
  RumSessionDetail,
  RumSessionEvent,
  RumSessionRow,
  RumSessionsResponse,
  RumShare,
  RumTotals,
  RumVitals,
} from '../../entity/rum';
import { type Rng, hashString, hex, mix, poisson, rng, weighted } from '../lib/rng';
import { dataStart, incidentLevel, traceIdAt, traffic } from '../world';
import {
  BROWSERS,
  type BrowserFamily,
  CHUNK_ERROR,
  COUNTRIES,
  DEVICES,
  DEVICE_FACTOR,
  type ErrorModel,
  MODELS,
  NETWORK_ERROR,
  ORDER_ERROR,
  type PageModel,
  QUOTE_ERROR,
  RESIZE_ERROR,
  type RequestModel,
  STALE_TABS,
  type WebApp,
  errorGroup,
  releaseAt,
  stackOf,
} from './rumModel';
import { type Flow, type Plan, buildTrace, planHasErrors, planTrace } from './traces';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Generated sessions end within this. */
const MAX_SESSION = 90 * MINUTE;
const LIST_ROWS = 10;
const SAMPLE_SESSIONS = 20;

// --- sessions --------------------------------------------------------------------

type VitalKey = keyof RumVitals;
const VITAL_KEYS: VitalKey[] = ['lcp', 'inp', 'cls', 'fcp', 'ttfb'];
type Measured = Record<VitalKey, number | null>;

interface GenEvent {
  at: number;
  type: 'view' | 'vitals' | 'error' | 'request' | 'leave';
  page: string;
  vitals?: Measured;
  /** The vitals as counted, worked out once. */
  readings?: Reading[];
  error?: ErrorModel;
  request?: RequestModel;
  status?: number;
  durationMs?: number;
  seed?: number;
}

interface GenSession {
  id: string;
  app: WebApp;
  start: number;
  browser: string;
  version: string;
  family: BrowserFamily;
  device: string;
  country: string | null;
  release: string;
  events: GenEvent[];
}

const normal = (r: Rng) =>
  Math.sqrt(-2 * Math.log(Math.max(r(), 1e-9))) * Math.cos(2 * Math.PI * r());
/** Log-normal around a median. */
const spread = (r: Rng, median: number, sigma: number) => median * Math.exp(sigma * normal(r));

function measure(
  r: Rng,
  page: PageModel,
  path: string,
  family: BrowserFamily,
  slow: number,
  touch: boolean,
  incident: number,
): Measured {
  const lcp = spread(r, page.lcp * slow, 0.42);
  const fcp = lcp * (0.5 + 0.35 * r());
  const interacted = r() < 0.72;
  const inp = spread(r, (touch ? 118 : 66) * (path === '/products/{id}' ? 1.35 : 1), 0.62);
  const shift = spread(r, path === '/products' || path === '/search' ? 0.045 : 0.018, 0.95);
  const broken = incident > 0 && path === '/checkout' ? 0.12 * incident : 0;
  return {
    // Left before the main content showed.
    lcp: r() < 0.03 ? null : lcp,
    inp: interacted ? inp * (1 + 0.8 * incident) : null,
    cls: family === 'chromium' ? shift + broken : null,
    fcp,
    ttfb: fcp * (0.16 + 0.24 * r()),
  };
}

/** What a request answers: the incident hits the checkout, the rest rarely fails. */
function outcome(
  r: Rng,
  request: RequestModel,
  incident: number,
): { status: number; factor: number } {
  const roll = r();
  if (request.url.endsWith('/checkout/quote') && roll < 0.42 * incident)
    return { status: 503, factor: 2.4 };
  if (request.url === '/checkout') {
    if (roll < 0.4 * incident) return { status: 503, factor: 6 };
    if (roll < 0.55 * incident) return { status: 504, factor: 13 };
    if (roll > 0.972) return { status: 402, factor: 1.1 };
  }
  if (request.url === '/login' && roll > 0.93) return { status: 401, factor: 0.8 };
  if (roll > 0.9965) return { status: 0, factor: 8 };
  if (roll > 0.995) return { status: 500, factor: 1.5 };
  return { status: request.method === 'POST' && request.url !== '/login' ? 201 : 200, factor: 1 };
}

const appSeed = (app: WebApp) => hashString(`rum ${app}`);

/** How many kept sessions start in a minute. */
const countIn = (app: WebApp, minute: number): number =>
  poisson(rng(mix(appSeed(app), minute)), MODELS[app].perMinute * traffic(minute * MINUTE));

function sessionAt(app: WebApp, minute: number, i: number): GenSession {
  const site = MODELS[app];
  const seed = mix(appSeed(app), minute, i + 1);
  const r = rng(seed);
  const start = Math.floor((minute + r()) * MINUTE);
  const device = weighted(r, DEVICES);
  const [browser, version, family] = weighted(r, BROWSERS[device]);
  const [country, distance] = weighted(r, COUNTRIES);
  const release = releaseAt(app, start);
  // One visitor's connection and computer, for all of their pages.
  const visitor = DEVICE_FACTOR[device] * distance * spread(r, 1, 0.28) * release.factor;

  const events: GenEvent[] = [];
  let path = weighted(r, site.start);
  let t = start;
  for (let views = 0; path && views < 16 && t < start + MAX_SESSION - 15 * MINUTE; views++) {
    const page = site.pages[path];
    const incident = incidentLevel(t);
    const slow = visitor * (path === '/checkout' ? 1 + 0.9 * incident : 1);
    const vitals = measure(r, page, path, family, slow, device !== 'Desktop', incident);
    const leave = t + Math.min(10 * MINUTE, 2_500 + spread(r, page.dwell * 1_000, 0.8));
    const on = path;
    events.push({ at: t, type: 'view', page: on });
    const fail = (at: number, error: ErrorModel) =>
      events.push({ at: Math.min(at, leave), type: 'error', page: on, error });

    let ordered = false;
    page.requests.forEach((request, n) => {
      if (r() >= request.share) return;
      const { status, factor } = outcome(r, request, incident);
      const durationMs = Math.round(
        spread(r, request.ms * factor * (0.8 + 0.2 * distance), status === 504 ? 0.03 : 0.45),
      );
      // Loads fetch at once; what the visitor does comes later.
      const wait = request.method === 'GET' ? 300 + 500 * n : (leave - t) * (0.45 + 0.4 * r());
      const at = t + wait;
      events.push({
        at,
        type: 'request',
        page: on,
        request,
        status,
        durationMs,
        seed: mix(seed, views, n),
      });
      const done = at + durationMs;
      if (status === 503 && request.method === 'GET') fail(done + 6, QUOTE_ERROR);
      if (request.url === '/checkout') {
        ordered = status === 201;
        if (status >= 500 && r() < 0.7) fail(done + 9, ORDER_ERROR);
      }
      if (status === 0 && r() < 0.5) fail(done + 4, NETWORK_ERROR);
    });
    if (on === '/products/{id}') {
      if (release.bug && r() < 0.018) fail(t + (leave - t) * r(), release.bug);
      if (t - release.since < STALE_TABS && r() < 0.05) fail(t + 900, CHUNK_ERROR);
    }
    if (family === 'chromium' && (on === '/products' || on === '/search') && r() < 0.003)
      fail(t + 1_400, RESIZE_ERROR);

    events.push({ at: leave, type: 'leave', page: on });
    events.push({ at: leave + 1, type: 'vitals', page: on, vitals });
    path = ordered ? '/checkout/confirmation' : weighted(r, page.next);
    t = leave + 150 + 700 * r();
  }
  for (const event of events) event.at = Math.floor(event.at);
  events.sort((a, b) => a.at - b.at);
  return {
    // Random first, as real ids are; the end carries the start time, to find it again.
    id: hex(seed, 20) + start.toString(16).padStart(12, '0'),
    app,
    start,
    browser,
    version,
    family,
    device,
    country,
    release: release.name,
    events,
  };
}

const SESSION_ID = /^[0-9a-f]{32}$/;

function findSession(app: WebApp, id: string): GenSession | undefined {
  if (!SESSION_ID.test(id)) return undefined;
  const minute = Math.floor(parseInt(id.slice(20), 16) / MINUTE);
  if (minute * MINUTE > Date.now()) return undefined;
  for (let i = 0; i < countIn(app, minute); i++) {
    const session = sessionAt(app, minute, i);
    if (session.id === id) return session;
  }
  return undefined;
}

// --- what a report covers ------------------------------------------------------------

/** One web app's data: nothing before it was added, nothing after it was turned off. */
export interface Source {
  app: WebApp;
  since: number;
  until?: number;
}

interface Window {
  now: number;
  from: number;
  to: number;
  bucket: number;
}

/** A range ending now, on whole buckets; 30 days are UTC days. */
function windowOf(range: RumRange, now: number): Window {
  const bucket = range === '1h' ? MINUTE : range === '30d' ? DAY : HOUR;
  const span = { '1h': HOUR, '24h': DAY, '7d': 7 * DAY, '30d': 30 * DAY }[range];
  const to = (Math.floor(now / bucket) + 1) * bucket;
  return { now, from: to - span, to, bucket };
}

/** Longer ranges are read from summaries, which hold less. */
export const isLong = (range: RumRange): boolean => range === '7d' || range === '30d';

const matchesVisitor = (session: GenSession, filter: RumFilter): boolean =>
  filter.type === 'page' || session[filter.type] === filter.value;

/** The matching events of every session with any in [from, to). */
function scan(
  source: Source,
  from: number,
  to: number,
  filters: RumFilter[],
  visit: (session: GenSession, events: GenEvent[]) => void,
) {
  const first = Math.max(from, source.since);
  const last = Math.min(to, source.until ?? Infinity);
  const pages = filters.filter((f) => f.type === 'page').map((f) => f.value);
  for (let m = Math.floor((first - MAX_SESSION) / MINUTE); m * MINUTE < last; m++) {
    const count = countIn(source.app, m);
    for (let i = 0; i < count; i++) {
      const session = sessionAt(source.app, m, i);
      if (!filters.every((filter) => matchesVisitor(session, filter))) continue;
      const all = session.events;
      const whole = !pages.length && all[0].at >= first && all[all.length - 1].at < last;
      const events = whole
        ? all
        : all.filter((e) => e.at >= first && e.at < last && pages.every((page) => e.page === page));
      if (events.length) visit(session, events);
    }
  }
}

// --- counting --------------------------------------------------------------------------

/** Values in steps of 1%, enough for percentiles. */
class Histogram {
  private counts: number[] = [];
  count = 0;

  constructor(private scale = 1) {}

  static step = (value: number, scale = 1) => Math.round(Math.log(value * scale + 1) * 100);

  add(step: number) {
    while (this.counts.length <= step) this.counts.push(0);
    this.counts[step]++;
    this.count++;
  }

  p75(): number | null {
    if (!this.count) return null;
    let left = Math.ceil(this.count * 0.75);
    for (let step = 0; step < this.counts.length; step++) {
      left -= this.counts[step];
      if (left <= 0) return Math.round(Math.exp(step / 100) - 1) / this.scale;
    }
    return null;
  }
}

/** Google's limits: [good, poor]. */
const LIMITS: Record<VitalKey, [number, number]> = {
  lcp: [2500, 4000],
  inp: [200, 500],
  cls: [0.1, 0.25],
  fcp: [1800, 3000],
  ttfb: [800, 1800],
};

const scaleOf = (key: VitalKey) => (key === 'cls' ? 1000 : 1);

/** A measured value, ready to count: every group of events counts the same ones. */
interface Reading {
  key: VitalKey;
  step: number;
  grade: 'good' | 'needsImprovement' | 'poor';
}

function readingsOf(vitals: Measured): Reading[] {
  const out: Reading[] = [];
  for (const key of VITAL_KEYS) {
    const value = vitals[key];
    if (value === null) continue;
    const [good, poor] = LIMITS[key];
    const grade = value <= good ? 'good' : value <= poor ? 'needsImprovement' : 'poor';
    out.push({ key, step: Histogram.step(value, scaleOf(key)), grade });
  }
  return out;
}

class Vital {
  values: Histogram;
  good = 0;
  needsImprovement = 0;
  poor = 0;

  constructor(key: VitalKey) {
    this.values = new Histogram(scaleOf(key));
  }

  add({ step, grade }: Reading) {
    this.values.add(step);
    this[grade]++;
  }

  dist = (): RumDist => ({
    p75: this.values.p75(),
    count: this.values.count,
    good: this.good,
    needsImprovement: this.needsImprovement,
    poor: this.poor,
  });
}

/** Counts of one group of events: all of them, or one page's, browser's, hour's... */
class Cell {
  views = 0;
  errors = 0;
  requests = 0;
  failed = 0;
  sessions = 0;
  errorSessions = 0;
  vitals = Object.fromEntries(VITAL_KEYS.map((key) => [key, new Vital(key)])) as Record<
    VitalKey,
    Vital
  >;
  private seen?: GenSession;
  private seenError?: GenSession;

  add(session: GenSession, event: GenEvent) {
    // Events come session by session.
    if (this.seen !== session) {
      this.seen = session;
      this.sessions++;
    }
    if (event.type === 'view') this.views++;
    else if (event.type === 'request') {
      this.requests++;
      if (isFailed(event.status!)) this.failed++;
    } else if (event.type === 'error') {
      this.errors++;
      if (this.seenError !== session) {
        this.seenError = session;
        this.errorSessions++;
      }
    } else if (event.vitals) {
      event.readings ??= readingsOf(event.vitals);
      for (const reading of event.readings) this.vitals[reading.key].add(reading);
    }
  }

  p75 = (key: VitalKey) => this.vitals[key].values.p75();

  totals = (): RumTotals => ({
    views: this.views,
    sessions: this.sessions,
    errorSessions: this.errorSessions,
    requests: this.requests,
    failedRequests: this.failed,
  });

  distributions = (): RumVitals =>
    Object.fromEntries(VITAL_KEYS.map((key) => [key, this.vitals[key].dist()])) as Record<
      VitalKey,
      RumDist
    >;
}

const isFailed = (status: number) => status === 0 || status >= 400;

class Cells {
  byKey = new Map<string, Cell>();

  add(key: string | null, session: GenSession, event: GenEvent) {
    if (key === null) return;
    let cell = this.byKey.get(key);
    if (!cell) this.byKey.set(key, (cell = new Cell()));
    cell.add(session, event);
  }

  /** Most viewed first. */
  ranked = (): [string, Cell][] =>
    [...this.byKey]
      .filter(([, cell]) => cell.views > 0)
      .sort((a, b) => b[1].views - a[1].views || (a[0] < b[0] ? -1 : 1));
}

interface ErrorGroup {
  name: string;
  message: string;
  model: ErrorModel;
  pages: Map<string, number>;
  count: number;
  sessions: number;
  first: number;
  last: number;
  seen?: GenSession;
}

interface RequestGroup {
  request: RequestModel;
  calls: number;
  failed: number;
  durations: Histogram;
  /** The newest failed call and the newest that worked: a trace of one is linked. */
  lastFailed?: GenEvent;
  lastDone?: GenEvent;
}

interface Tally {
  total: Cell;
  series: Map<number, Cell>;
  pages: Cells;
  browsers: Cells;
  devices: Cells;
  countries: Cells;
  releases: Cells;
  errors: Map<string, ErrorGroup>;
  requests: Map<string, RequestGroup>;
}

const countUp = (counts: Map<string, number>, key: string) =>
  counts.set(key, (counts.get(key) ?? 0) + 1);

const mostFirst = (counts: Map<string, number>): [string, number][] =>
  [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));

function noteError(errors: Tally['errors'], session: GenSession, event: GenEvent) {
  const model = event.error!;
  const message = model.message[session.family];
  const id = errorGroup(session.app, model.name, message);
  let group = errors.get(id);
  if (!group) {
    group = {
      name: model.name,
      message,
      model,
      pages: new Map(),
      count: 0,
      sessions: 0,
      first: event.at,
      last: event.at,
    };
    errors.set(id, group);
  }
  group.count++;
  countUp(group.pages, event.page);
  group.first = Math.min(group.first, event.at);
  group.last = Math.max(group.last, event.at);
  if (group.seen !== session) {
    group.seen = session;
    group.sessions++;
  }
}

function noteRequest(requests: Tally['requests'], event: GenEvent) {
  const request = event.request!;
  const key = `${request.method} ${request.url}`;
  let group = requests.get(key);
  if (!group) {
    group = { request, calls: 0, failed: 0, durations: new Histogram() };
    requests.set(key, group);
  }
  const failed = isFailed(event.status!);
  group.calls++;
  if (failed) group.failed++;
  group.durations.add(Histogram.step(event.durationMs!));
  const last = failed ? 'lastFailed' : 'lastDone';
  if (event.at > (group[last]?.at ?? 0)) group[last] = event;
}

function tally(source: Source, w: Window, filters: RumFilter[]): Tally {
  const out: Tally = {
    total: new Cell(),
    series: new Map(),
    pages: new Cells(),
    browsers: new Cells(),
    devices: new Cells(),
    countries: new Cells(),
    releases: new Cells(),
    errors: new Map(),
    requests: new Map(),
  };
  scan(source, w.from, Math.min(w.to, w.now), filters, (session, events) => {
    for (const event of events) {
      out.total.add(session, event);
      const bucket = Math.floor(event.at / w.bucket) * w.bucket;
      let cell = out.series.get(bucket);
      if (!cell) out.series.set(bucket, (cell = new Cell()));
      cell.add(session, event);
      out.pages.add(event.page, session, event);
      out.browsers.add(session.browser, session, event);
      out.devices.add(session.device, session, event);
      out.countries.add(session.country, session, event);
      out.releases.add(session.release, session, event);
      if (event.type === 'error') noteError(out.errors, session, event);
      if (event.type === 'request') noteRequest(out.requests, event);
    }
  });
  return out;
}

// --- traces ------------------------------------------------------------------------------

const fits = (plan: Plan, status: number): boolean => {
  if (status === 503) return plan.mode === 'pool';
  if (status === 504) return plan.mode === 'timeout';
  if (status === 402) return plan.mode === 'declined';
  return status < 400 && plan.mode !== 'declined' && !planHasErrors(plan);
};

/**
 * The backend trace behind an own-site request, or null when it has none to
 * open. A trace's id decides its content, so this looks for one that did what
 * the request asked, with the same outcome.
 */
function traceIdOf(event: GenEvent, now: number): string | null {
  const flow: Flow | undefined = event.request?.flow;
  if (!flow || event.at < dataStart(now)) return null;
  for (let k = 0; k < 5_000; k++) {
    const id = traceIdAt(event.at, mix(event.seed!, k));
    const plan = planTrace(id);
    if (plan.flow === flow && fits(plan, event.status!)) return id;
  }
  return null;
}

// --- reports -----------------------------------------------------------------------------

const iso = (t: number) => new Date(t).toISOString();

const pageRow = ([page, cell]: [string, Cell]): RumPageRow => ({
  page,
  views: cell.views,
  lcp: cell.p75('lcp'),
  inp: cell.p75('inp'),
  cls: cell.p75('cls'),
  ttfb: cell.p75('ttfb'),
  errorSessions: cell.errorSessions,
});

const shares = (cells: Cells): RumShare[] =>
  cells
    .ranked()
    .slice(0, LIST_ROWS)
    .map(([key, cell]) => ({ key, views: cell.views }));

/** A deploy's bug starts with it; the others were there soon after the web app was added. */
const firstSeen = (source: Source, id: string, group: ErrorGroup): number => {
  const since = group.model.since ?? source.since + (hashString(id) % (30 * HOUR));
  return Math.max(source.since, Math.min(group.first, since));
};

function errorRow(source: Source, id: string, group: ErrorGroup, now: number): RumErrorRow {
  const first = firstSeen(source, id, group);
  return {
    group: id,
    name: group.name,
    message: group.message,
    page: mostFirst(group.pages)[0][0],
    count: group.count,
    sessions: group.sessions,
    firstSeen: iso(first),
    isNew: now - first < DAY,
  };
}

const errorRows = (source: Source, errors: Tally['errors'], now: number): RumErrorRow[] =>
  [...errors]
    .map(([id, group]) => errorRow(source, id, group, now))
    .sort((a, b) => b.count - a.count || (a.group < b.group ? -1 : 1));

/** Slowest first, without calls made too rarely (under 1%) to matter. */
function requestRows(out: Tally, now: number): RumRequestRow[] {
  return [...out.requests.values()]
    .filter((group) => group.calls * 100 >= out.total.requests)
    .map(({ request, calls, failed, durations, lastFailed, lastDone }) => {
      const failedTrace = lastFailed && traceIdOf(lastFailed, now);
      const sample = failedTrace ? lastFailed : lastDone;
      const traceId = failedTrace || (sample ? traceIdOf(sample, now) : null);
      return {
        method: request.method,
        url: request.url,
        calls,
        failed,
        p75: durations.p75(),
        traceId,
        traceAt: traceId && iso(sample!.at),
      };
    })
    .sort((a, b) => (b.p75 ?? 0) - (a.p75 ?? 0) || b.calls - a.calls)
    .slice(0, LIST_ROWS);
}

function overviewOf(source: Source, range: RumRange, filters: RumFilter[], now: number) {
  const w = windowOf(range, now);
  const out = tally(source, w, filters);
  const span = w.to - w.from;
  let before: Cell | undefined;
  // Compared only with a period that is known from its start.
  if (source.since <= w.from - span) {
    before = new Cell();
    scan(source, w.from - span, now - span, filters, (session, events) => {
      for (const event of events) before!.add(session, event);
    });
  }
  // Summaries can't combine a filter with their lists.
  const lists = !(isLong(range) && filters.length);
  const overview: RumOverview = {
    from: iso(w.from),
    to: iso(w.to),
    bucketSeconds: w.bucket / 1000,
    partial: false,
    totals: out.total.totals(),
    previous: before?.totals() ?? null,
    vitals: out.total.distributions(),
    previousVitals: before?.distributions() ?? null,
    series: [],
    pages: null,
    errors: null,
    requests: null,
    browsers: null,
    devices: null,
    countries: null,
    releases: null,
  };
  for (let t = w.from; t < w.to; t += w.bucket) {
    const cell = out.series.get(t);
    overview.series.push({
      time: iso(t),
      views: cell?.views ?? 0,
      errors: cell?.errors ?? 0,
      lcp: cell?.p75('lcp') ?? null,
      inp: cell?.p75('inp') ?? null,
      cls: cell?.p75('cls') ?? null,
    });
  }
  if (lists) {
    overview.pages = out.pages
      .ranked()
      .filter(([, cell]) => cell.views * 100 >= out.total.views)
      .map(pageRow)
      .sort((a, b) => (b.lcp ?? 0) - (a.lcp ?? 0))
      .slice(0, LIST_ROWS);
    overview.errors = errorRows(source, out.errors, now).slice(0, LIST_ROWS);
    overview.requests = requestRows(out, now);
    overview.browsers = shares(out.browsers);
    overview.devices = shares(out.devices);
    overview.countries = shares(out.countries);
    overview.releases = out.releases
      .ranked()
      .slice(0, LIST_ROWS)
      .map(([release, cell]) => ({
        release,
        views: cell.views,
        lcp: cell.p75('lcp'),
        errorSessions: cell.errorSessions,
      }));
  }
  return overview;
}

const listOf = (filter?: RumFilter): RumFilter[] => (filter ? [filter] : []);

export const rumOverview = (
  source: Source,
  range: RumRange,
  filter: RumFilter | undefined,
  now = Date.now(),
): RumOverview => overviewOf(source, range, listOf(filter), now);

export function rumPages(
  source: Source,
  range: RumRange,
  filter: RumFilter | undefined,
  now = Date.now(),
): RumPagesResponse {
  if (isLong(range) && filter) return { pages: null, other: null, partial: false };
  const out = tally(source, windowOf(range, now), listOf(filter));
  return { pages: out.pages.ranked().map(pageRow), other: null, partial: false };
}

/** One page: its numbers and what its LCP is made of. */
export function rumPage(
  source: Source,
  range: RumRange,
  filter: RumFilter | undefined,
  page: string,
  now = Date.now(),
): RumPageDetail {
  const others = listOf(filter).filter((f) => f.type !== 'page');
  const overview = overviewOf(source, range, [{ type: 'page', value: page }, ...others], now);
  const model = MODELS[source.app].pages[page];
  const lcp = overview.vitals.lcp.p75;
  const known = !isLong(range) && model && lcp !== null;
  // Each part has its own 75th percentile, so together they are over LCP's.
  const [ttfb, delay, load, render] = (model?.parts ?? [0, 0, 0, 0]).map((share) =>
    Math.round((lcp ?? 0) * share * 1.08),
  );
  return {
    overview,
    lcpParts: known ? { ttfb, delay, load, render } : null,
    lcpElement: known ? model.element : null,
    requests: overview.requests,
  };
}

export const rumErrors = (
  source: Source,
  range: RumRange,
  filter: RumFilter | undefined,
  now = Date.now(),
): RumErrorRow[] | null =>
  isLong(range) && filter
    ? null
    : errorRows(source, tally(source, windowOf(range, now), listOf(filter)).errors, now);

function sessionRow(session: GenSession, events: GenEvent[]): RumSessionRow {
  const count = (type: GenEvent['type']) => events.filter((e) => e.type === type).length;
  const started = events[0].at;
  return {
    id: session.id,
    startedAt: iso(started),
    durationMs: events[events.length - 1].at - started,
    views: count('view'),
    errors: count('error'),
    browser: `${session.browser} ${session.version}`,
    device: session.device,
    country: session.country,
    release: session.release,
  };
}

/** One error with samples from the newest day it was seen; undefined when not in the range. */
export function rumError(
  source: Source,
  range: RumRange,
  filter: RumFilter | undefined,
  id: string,
  now = Date.now(),
): RumErrorDetail | undefined {
  const w = windowOf(range, now);
  const group = tally(source, w, listOf(filter)).errors.get(id);
  if (!group) return undefined;
  const from = isLong(range) ? group.last - DAY : w.from;
  const [browsers, devices, releases] = [0, 1, 2].map(() => new Map<string, number>());
  const sessions: RumSessionRow[] = [];
  let family: BrowserFamily = 'chromium';
  scan(source, from, group.last + 1, listOf(filter), (session, events) => {
    const hits = events.filter(
      (e) =>
        e.error && errorGroup(session.app, e.error.name, e.error.message[session.family]) === id,
    );
    if (!hits.length) return;
    family = session.family;
    for (const _hit of hits) {
      void _hit;
      countUp(browsers, session.browser);
      countUp(devices, session.device);
      countUp(releases, session.release);
    }
    sessions.push(sessionRow(session, visible(source, session, now)));
  });
  const counts = (of: Map<string, number>): RumCount[] =>
    mostFirst(of)
      .slice(0, LIST_ROWS)
      .map(([key, count]) => ({ key, count }));
  return {
    error: errorRow(source, id, group, now),
    stack: stackOf(source.app, group.model, family),
    browsers: counts(browsers),
    devices: counts(devices),
    releases: counts(releases),
    sessions: sessions
      .sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))
      .slice(0, SAMPLE_SESSIONS),
  };
}

/** A session's events so far. */
const visible = (source: Source, session: GenSession, now: number): GenEvent[] =>
  session.events.filter(
    (e) => e.at >= source.since && e.at < Math.min(now, source.until ?? Infinity),
  );

const cursorOf = (row: RumSessionRow) =>
  btoa(`${Date.parse(row.startedAt)}:${row.id}`).replace(/=+$/, '');

function parseCursor(cursor: string): { started: number; id: string } | undefined {
  try {
    const [started, id] = atob(cursor).split(':');
    if (/^\d+$/.test(started) && SESSION_ID.test(id)) return { started: Number(started), id };
  } catch {
    /* not one of ours */
  }
  return undefined;
}

/** Sessions, newest first; undefined for a cursor that isn't one. */
export function rumSessions(
  source: Source,
  range: RumRange,
  filter: RumFilter | undefined,
  { cursor, limit }: { cursor?: string; limit: number },
  now = Date.now(),
): RumSessionsResponse | undefined {
  const w = windowOf(range, now);
  const from = Math.max(source.since, isLong(range) ? now - DAY : w.from);
  const before = cursor ? parseCursor(cursor) : undefined;
  if (cursor && !before) return undefined;
  const newest = Math.min(before?.started ?? now, source.until ?? now, now);
  const rows: RumSessionRow[] = [];
  for (let m = Math.floor(newest / MINUTE); (m + 1) * MINUTE > from && rows.length <= limit; m--) {
    const started: RumSessionRow[] = [];
    for (let i = 0; i < countIn(source.app, m); i++) {
      const session = sessionAt(source.app, m, i);
      const events = visible(source, session, now);
      if (session.start < from || !events.length) continue;
      if (filter && !matchesVisitor(session, filter)) continue;
      if (filter?.type === 'page' && !events.some((e) => e.page === filter.value)) continue;
      const row = sessionRow(session, events);
      const at = Date.parse(row.startedAt);
      if (before && (at > before.started || (at === before.started && row.id >= before.id)))
        continue;
      started.push(row);
    }
    rows.push(
      ...started.sort((a, b) =>
        a.startedAt === b.startedAt ? (a.id < b.id ? 1 : -1) : a.startedAt < b.startedAt ? 1 : -1,
      ),
    );
  }
  const sessions = rows.slice(0, limit);
  return {
    sessions,
    nextCursor: rows.length > limit ? cursorOf(sessions[limit - 1]) : null,
    from: iso(from),
  };
}

function eventDto(session: GenSession, event: GenEvent, now: number): RumSessionEvent {
  const { error, request } = event;
  const message = error?.message[session.family] ?? null;
  const traceId = request ? traceIdOf(event, now) : null;
  let durationMs = event.durationMs ?? null;
  if (traceId && durationMs !== null) {
    // The visitor waits for the backend and the network.
    const { spans, start } = buildTrace(traceId, '');
    durationMs = Math.max(durationMs, Math.round(spans[0].end - start) + 24);
  }
  return {
    at: iso(event.at),
    type: event.type,
    page: event.page,
    message,
    name: error?.name ?? null,
    group: error ? errorGroup(session.app, error.name, message!) : null,
    method: request?.method ?? null,
    url: request?.url ?? null,
    status: event.status ?? null,
    durationMs,
    lcp: event.vitals?.lcp ? Math.round(event.vitals.lcp) : null,
    traceId,
  };
}

/** A session's events in order; undefined when it isn't in the range. */
export function rumSession(
  source: Source,
  range: RumRange,
  id: string,
  now = Date.now(),
): RumSessionDetail | undefined {
  const session = findSession(source.app, id);
  const events = session ? visible(source, session, now) : [];
  const from = Math.max(windowOf(range, now).from, dataStart(now));
  if (!session || !events.length || events[events.length - 1].at < from) return undefined;
  return {
    session: sessionRow(session, events),
    events: events.map((event) => eventDto(session, event, now)),
    truncated: false,
  };
}

// --- how much arrives -----------------------------------------------------------------------

/** Stored size of an event, on average. */
export const RUM_EVENT_BYTES = 640;

/** Events between from and to, and when the last one arrived. */
export function rumVolume(source: Source, from: number, to: number) {
  let events = 0;
  let last: number | null = null;
  scan(source, from, to, [], (_session, found) => {
    events += found.length;
    last = Math.max(last ?? 0, found[found.length - 1].at);
  });
  return { events, last: last as number | null };
}
