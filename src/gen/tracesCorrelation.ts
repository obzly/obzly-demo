// Incident sessions (Incidents screen), grouped the way the backend's
// correlation worker does it: ERROR logs and ERROR spans are bucketed per
// service into fixed 5-minute windows, buckets of services that call each
// other merge when they share a trace id (trigger "trace_id_link"), and a
// group extends the incident of its services while less than 15 minutes pass,
// so an outage is one incident. A synthetic monitor's failed runs are an
// incident of the monitor.
//
// Incident windows are computed exactly from the generated logs and traces,
// so a session's signals are the real rows (the payments pool errors, the
// checkout timeouts, storefront's and ingress-nginx's 502s, all linked by
// trace). Between incidents, the odd cache timeout makes a small
// span-only session about once every hour or two.
import type { Session, SignalDetail } from '../../entity/correlation';
import { hashString, hex, mix } from '../lib/rng';
import { CALLS, dataStart, incidentsBetween, traceIdAt } from '../world';
import { slotLogs, slotOf } from './logs';
import { checksForProject, locationsOf, runIndices, runLog, runOf } from './synthetics';
import {
  type GenTrace,
  LEAF_ERROR_RATE,
  buildCandidate,
  buildTrace,
  candidateInfo,
  candidatesInSlot,
  isoMicro,
  leafRoll,
  planTrace,
} from './traces';

export const BUCKET_MS = 5 * 60_000;
/** The worker runs once a minute: the newest minute has no sessions yet. */
const SETTLE_MS = 60_000;
/** The worker reads at most this many rows per service and stream. */
const PER_STREAM_LIMIT = 500;
const MAX_LOOKBACK = 30 * 24 * 3_600_000;
/** An incident goes on while its failures are less than this apart. */
const QUIET_MS = 15 * 60_000;
/** This many empty buckets are longer than the quiet period: nothing joins across. */
const GAP_BUCKETS = 3;
/** A detail holds the first and the latest signals of a long incident. */
const FIRST_SIGNALS = 100;
const LATEST_SIGNALS = 200;
/** Monitors fail only around an outage: runs are looked at this far around one. */
const OUTAGE_PAD_MS = 5 * 60_000;

interface Signal {
  type: 'log' | 'span';
  service: string;
  at: number;
  traceId?: string;
  detail: SignalDetail;
}

export interface SessionWithSignals {
  session: Session;
  signals: SignalDetail[];
  signalCount: number;
}

/** The services of one 5-minute bucket that belong together, with their signals. */
interface Group {
  bucket: number;
  index: string;
  services: string[];
  signals: Signal[];
}

interface Incident extends Group {
  start: number;
  end: number;
  /** When the first group ended: the worker's next pass created the incident. */
  created: number;
}

const connected = new Set<string>();
for (const [src, targets] of Object.entries(CALLS)) {
  for (const dst of targets) {
    connected.add(`${src}>${dst}`);
    connected.add(`${dst}>${src}`);
  }
}

function sessionId(projectId: string, bucket: number, index: string): string {
  const h = hex(mix(bucket, hashString(index), hashString(projectId)), 18);
  return `${bucket.toString(16).padStart(8, '0')}-${index}-4${h.slice(0, 3)}-8${h.slice(3, 6)}-${h.slice(6, 18)}`;
}

const isIncidentBucket = (bucket: number) =>
  incidentsBetween(bucket * BUCKET_MS, bucket * BUCKET_MS + BUCKET_MS - 1).length > 0;

function spanSignals(trace: GenTrace, service?: string): Signal[] {
  const out: Signal[] = [];
  for (const span of trace.spans) {
    if (span.status !== 'ERROR' || (service && span.service !== service)) continue;
    const startTime = isoMicro(span.start);
    out.push({
      type: 'span',
      service: span.service,
      at: span.start,
      traceId: trace.traceId,
      detail: {
        signalType: 'span',
        occurredAt: startTime,
        available: true,
        span: {
          name: span.name,
          serviceName: span.service,
          statusCode: span.status,
          traceId: trace.traceId,
          spanId: span.spanId,
          startTime,
        },
      },
    });
  }
  return out;
}

/** Folds groups, oldest bucket first, into incidents. */
function foldGroups(groups: Group[]): Incident[] {
  const out: Incident[] = [];
  for (const group of groups) {
    let start = Infinity;
    let end = -Infinity;
    for (const signal of group.signals) {
      start = Math.min(start, signal.at);
      end = Math.max(end, signal.at);
    }
    const open = out
      .filter(
        (i) => start <= i.end + QUIET_MS && group.services.every((s) => i.services.includes(s)),
      )
      .sort((a, b) => a.services.length - b.services.length || b.end - a.end)[0];
    if (!open) {
      out.push({ ...group, signals: [...group.signals], start, end, created: end });
      continue;
    }
    for (const signal of group.signals) open.signals.push(signal);
    open.end = Math.max(open.end, end);
  }
  return out;
}

/** Created by the next worker pass after the first signals. */
const createdAt = (at: number, salt: number, now: number) =>
  new Date(Math.min(now, Math.ceil((at + 1000) / 60_000) * 60_000 + 2000 + salt)).toISOString();

/** The signals a detail holds, oldest first. */
function capped(signals: Signal[]): SignalDetail[] {
  const sorted = signals
    .map((signal) => signal.detail)
    .sort((a, b) => (a.occurredAt < b.occurredAt ? -1 : 1));
  if (sorted.length <= FIRST_SIGNALS + LATEST_SIGNALS) return sorted;
  return [...sorted.slice(0, FIRST_SIGNALS), ...sorted.slice(-LATEST_SIGNALS)];
}

function toSession(projectId: string, incident: Incident, now: number): SessionWithSignals {
  const { bucket, index, services, signals, start, end } = incident;
  let logs = 0;
  let spans = 0;
  for (const signal of signals) {
    if (signal.type === 'log') logs++;
    else spans++;
  }
  const trigger =
    services.length > 1 ? 'trace_id_link' : logs > 0 ? 'error_log' : 'span_error_status';
  return {
    session: {
      id: sessionId(projectId, bucket, index),
      projectId,
      serviceName: services[0],
      services,
      errorLogs: logs,
      errorSpans: spans,
      quietSeconds: QUIET_MS / 1000,
      windowStart: isoMicro(start),
      windowEnd: isoMicro(end),
      triggerType: trigger,
      triggerSummary: `${logs} error log(s), ${spans} error span(s) across service(s): [${services.join(' ')}] (dimensional+temporal correlation only, not semantic/ML)`,
      createdAt: createdAt(incident.created, mix(bucket, hashString(index)) % 5000, now),
    },
    signals: capped(signals),
    signalCount: signals.length,
  };
}

/** One bucket's groups, computed from every ERROR log and span in it. */
function exactGroups(projectId: string, bucket: number, now: number): Group[] {
  const start = bucket * BUCKET_MS;
  const end = Math.min(start + BUCKET_MS, now - SETTLE_MS);
  if (end <= start || start < dataStart(now)) return [];
  const byService = new Map<string, Signal[]>();
  const counts = new Map<string, number>();
  const add = (signal: Signal) => {
    const key = `${signal.type}:${signal.service}`;
    const count = counts.get(key) ?? 0;
    if (count >= PER_STREAM_LIMIT) return;
    counts.set(key, count + 1);
    const list = byService.get(signal.service) ?? [];
    list.push(signal);
    byService.set(signal.service, list);
  };
  for (let slot = slotOf(start); slot <= slotOf(end - 1); slot++) {
    for (const log of slotLogs(slot, projectId, now)) {
      if (log.ts < start || log.ts >= end || log.level !== 'error') continue;
      add({
        type: 'log',
        service: log.fields.service_name,
        at: log.ts,
        traceId: log.traceId,
        detail: {
          signalType: 'log',
          occurredAt: log.timestamp,
          available: true,
          log: { level: log.level, message: log.message, timestamp: log.timestamp },
        },
      });
    }
    for (const candidate of candidatesInSlot(slot, projectId, now)) {
      if (candidate.t0 < start || candidate.t0 >= end) continue;
      const info = candidateInfo(candidate);
      if (!info.errors) continue;
      for (const signal of spanSignals(buildCandidate(candidate, projectId, info.plan)))
        add(signal);
    }
  }
  if (!byService.size) return [];

  // Union services that share a trace id and call each other.
  const parent = new Map<string, string>([...byService.keys()].map((s) => [s, s]));
  const find = (s: string): string => {
    const p = parent.get(s)!;
    if (p === s) return s;
    const root = find(p);
    parent.set(s, root);
    return root;
  };
  const servicesByTrace = new Map<string, Set<string>>();
  for (const [service, signals] of byService) {
    for (const signal of signals) {
      if (!signal.traceId) continue;
      const set = servicesByTrace.get(signal.traceId) ?? new Set<string>();
      set.add(service);
      servicesByTrace.set(signal.traceId, set);
    }
  }
  for (const set of servicesByTrace.values()) {
    const members = [...set];
    for (let i = 0; i < members.length; i++) {
      for (let j = i + 1; j < members.length; j++) {
        if (!connected.has(`${members[i]}>${members[j]}`)) continue;
        const a = find(members[i]);
        const b = find(members[j]);
        if (a !== b) parent.set(a, b);
      }
    }
  }
  const groups = new Map<string, string[]>();
  for (const service of byService.keys()) {
    const root = find(service);
    groups.set(root, [...(groups.get(root) ?? []), service]);
  }
  return [...groups.values()]
    .map((services) => services.sort())
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map((services, i) => ({
      bucket,
      index: i.toString(16).padStart(4, '0'),
      services,
      signals: services.flatMap((s) => byService.get(s) ?? []),
    }));
}

/** Between incidents: now and then a cache timeout in one service. */
function backgroundGroups(projectId: string, bucket: number, now: number): Group[] {
  if (mix(bucket, hashString(projectId), 0xb6) % 30 !== 0) return [];
  const start = bucket * BUCKET_MS;
  if (start < dataStart(now) || start + BUCKET_MS > now - SETTLE_MS) return [];
  const want = 1 + (mix(bucket, 7) % 3);
  let service: string | undefined;
  const signals: Signal[] = [];
  let found = 0;
  for (let k = 0; k < 8000 && found < want; k++) {
    const t = start + (mix(bucket, k, 3) % BUCKET_MS);
    const traceId = traceIdAt(t, mix(bucket, k, 0x5e55));
    if (leafRoll(traceId) >= LEAF_ERROR_RATE) continue;
    const plan = planTrace(traceId);
    if (!plan.leaf || (service && plan.leaf !== service)) continue;
    service = plan.leaf;
    signals.push(...spanSignals(buildTrace(traceId, projectId, undefined, plan), service));
    found++;
  }
  if (!service || !signals.length) return [];
  return [{ bucket, index: 'b000', services: [service], signals }];
}

const cache = new Map<string, Group[]>();

function bucketGroups(projectId: string, bucket: number, now: number): Group[] {
  const key = `${projectId}:${bucket}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const groups = isIncidentBucket(bucket)
    ? exactGroups(projectId, bucket, now)
    : backgroundGroups(projectId, bucket, now);
  if ((bucket + 1) * BUCKET_MS <= now - SETTLE_MS) {
    if (cache.size > 2000) cache.clear();
    cache.set(key, groups);
  }
  return groups;
}

/** The incidents of the busy stretch around a bucket, and the bucket it starts in. */
function stretchAt(projectId: string, bucket: number, now: number) {
  const oldest = Math.floor(dataStart(now) / BUCKET_MS);
  const newest = Math.floor(now / BUCKET_MS);
  const edge = (step: 1 | -1) => {
    let last = bucket;
    for (let b = bucket + step, empty = 0; empty < GAP_BUCKETS; b += step) {
      if (b < oldest || b > newest) break;
      if (bucketGroups(projectId, b, now).length) {
        last = b;
        empty = 0;
      } else empty++;
    }
    return last;
  };
  const first = edge(-1);
  const last = edge(1);
  const groups: Group[] = [];
  for (let b = first; b <= last; b++) groups.push(...bucketGroups(projectId, b, now));
  return { first, incidents: foldGroups(groups) };
}

/** The monitors' incidents around one outage: one per monitor that failed. */
function monitorSessions(
  projectId: string,
  outage: { start: number; end: number },
  now: number,
): SessionWithSignals[] {
  const from = outage.start - OUTAGE_PAD_MS;
  const to = Math.min(outage.end + OUTAGE_PAD_MS, now - SETTLE_MS);
  if (to <= from || from < dataStart(now)) return [];
  return checksForProject(projectId).flatMap((check) => {
    const signals: Signal[] = [];
    for (const location of locationsOf(check)) {
      const [first, last] = runIndices(check, location, from, to, now);
      for (let k = first; k <= last; k++) {
        if (runOf(check, location, k).status !== 'down') continue;
        const log = runLog(check, location, k, projectId);
        signals.push({
          type: 'log',
          service: check.name,
          at: Date.parse(log.timestamp),
          detail: {
            signalType: 'log',
            occurredAt: log.timestamp,
            available: true,
            log: { level: log.level, message: log.message, timestamp: log.timestamp },
          },
        });
      }
    }
    if (!signals.length) return [];
    let start = Infinity;
    let end = -Infinity;
    for (const signal of signals) {
      start = Math.min(start, signal.at);
      end = Math.max(end, signal.at);
    }
    const bucket = Math.floor(outage.start / BUCKET_MS);
    const index = `c${hex(hashString(check.id), 3)}`;
    // Twice the interval plus 5 minutes, between 15 minutes and 6 hours.
    const quiet = Math.min(Math.max(QUIET_MS / 1000, 2 * check.intervalSeconds + 300), 6 * 3600);
    return [
      {
        session: {
          id: sessionId(projectId, bucket, index),
          projectId,
          serviceName: check.name,
          monitorId: check.id,
          errorLogs: signals.length,
          errorSpans: 0,
          quietSeconds: quiet,
          windowStart: isoMicro(start),
          windowEnd: isoMicro(end),
          triggerType: 'monitor_down',
          triggerSummary: `${signals.length} failed run(s) of monitor "${check.name}"`,
          createdAt: createdAt(start, mix(bucket, hashString(check.id)) % 5000, now),
        },
        signals: capped(signals),
        signalCount: signals.length,
      },
    ];
  });
}

const overlaps = (session: Session, from: number, to: number) =>
  Date.parse(session.windowEnd) >= from && Date.parse(session.windowStart) <= to;

/** Sessions overlapping [from, to], latest activity first. */
export function listSessions(
  projectId: string,
  from: number,
  to: number,
  limit: number,
  now = Date.now(),
): Session[] {
  const end = Math.min(to, now);
  const start = Math.max(from, end - MAX_LOOKBACK, dataStart(now));
  if (start > end) return [];
  const services: Session[] = [];
  // An incident can be quiet all through a short range: look a little past it.
  let bucket = Math.min(Math.floor(end / BUCKET_MS) + GAP_BUCKETS, Math.floor(now / BUCKET_MS));
  while (bucket >= Math.floor(start / BUCKET_MS) && services.length < limit) {
    if (!bucketGroups(projectId, bucket, now).length) {
      bucket--;
      continue;
    }
    const stretch = stretchAt(projectId, bucket, now);
    for (const incident of stretch.incidents) {
      const { session } = toSession(projectId, incident, now);
      if (overlaps(session, from, to)) services.push(session);
    }
    bucket = stretch.first - 1;
  }
  const monitors: Session[] = [];
  for (const outage of incidentsBetween(start - OUTAGE_PAD_MS, end + OUTAGE_PAD_MS).reverse()) {
    for (const { session } of monitorSessions(projectId, outage, now))
      if (overlaps(session, from, to)) monitors.push(session);
    if (monitors.length >= limit) break;
  }
  return [...services, ...monitors]
    .sort((a, b) => (a.windowEnd < b.windowEnd ? 1 : a.windowEnd > b.windowEnd ? -1 : 0))
    .slice(0, limit);
}

export function getSession(
  projectId: string,
  id: string,
  now = Date.now(),
): SessionWithSignals | undefined {
  const match = /^([0-9a-f]{8})-([0-9a-f]{4})-/.exec(id);
  if (!match) return undefined;
  const bucket = parseInt(match[1], 16);
  if (match[2].startsWith('c')) {
    const at = bucket * BUCKET_MS;
    return incidentsBetween(at, at + BUCKET_MS - 1)
      .flatMap((outage) => monitorSessions(projectId, outage, now))
      .find((s) => s.session.id === id);
  }
  if (!bucketGroups(projectId, bucket, now).length) return undefined;
  return stretchAt(projectId, bucket, now)
    .incidents.map((incident) => toSession(projectId, incident, now))
    .find((s) => s.session.id === id);
}
