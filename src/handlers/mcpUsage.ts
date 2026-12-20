// AI Observability › Obzly MCP (v1.3.4): the audited MCP calls, summed up.
import type { McpUsage, McpUsageRow } from '../../entity/aiUsage';
import { niceBucketSeconds, quantile } from '../gen/aiUsage';
import { hashString, mix } from '../lib/rng';
import { type McpCall, mcpCalls } from '../seed/mcpActivity';
import { PEOPLE } from '../seed/people';
import {
  DEMO_USER_ID,
  PROJECT_ID,
  PROJECT_NAME,
  STAGING_PROJECT_ID,
  STAGING_PROJECT_NAME,
} from '../world';

const PROJECT_NAMES: Record<string, string> = {
  [PROJECT_ID]: PROJECT_NAME,
  [STAGING_PROJECT_ID]: STAGING_PROJECT_NAME,
};

/** How long a call took; the audit log keeps it since v1.3.4. */
const durationOf = (call: McpCall) => {
  const n = mix(hashString(call.id), 3) % 1000;
  const slow = /search_logs|query_logs_sql|get_trace|log_patterns/.test(call.name) ? 4 : 1;
  return Math.round((40 + n * 0.6 + (n > 960 ? 3000 : 0)) * slow);
};

const userOf = (call: McpCall) =>
  Object.values(PEOPLE).find((p) => p.id === call.userId)?.email ?? call.userId;

/** The token's or app's name, from the audit message. */
const clientOf = (call: McpCall) =>
  /by (?:access token|OAuth app) "([^"]+)"/.exec(call.message)?.[1] ?? '';

function rows(calls: McpCall[], key: (call: McpCall) => string): McpUsageRow[] {
  const groups = new Map<string, McpCall[]>();
  for (const call of calls) {
    const k = key(call);
    if (!k) continue;
    const list = groups.get(k);
    if (list) list.push(call);
    else groups.set(k, [call]);
  }
  return [...groups]
    .map(([k, list]) => ({
      key: k,
      calls: list.length,
      failed: list.filter((c) => c.outcome === 'failed').length,
      refused: list.filter((c) => c.outcome === 'refused').length,
      users: new Set(list.map((c) => c.userId)).size,
      p95Ms: quantile(list.map(durationOf), 0.95),
      bytes: list.reduce((sum, c) => sum + (c.bytes ?? 0), 0),
      lastSeen: Math.max(...list.map((c) => c.at)),
    }))
    .sort((a, b) => b.calls - a.calls);
}

/** Calls between from and to: the signed-in user's, or everyone's (admins). */
export function mcpUsage(from: number, to: number, all: boolean): McpUsage {
  const calls = mcpCalls().filter(
    (c) => c.at >= from && c.at <= to && (all || c.userId === DEMO_USER_ID),
  );
  const bucketSeconds = niceBucketSeconds(Math.ceil((to - from) / 60_000));
  const bucketMs = bucketSeconds * 1000;
  const series = new Map<number, { bucket: number; calls: number; failed: number }>();
  for (const call of calls) {
    const bucket = Math.floor(call.at / bucketMs) * bucketMs;
    const point = series.get(bucket) ?? { bucket, calls: 0, failed: 0 };
    point.calls++;
    if (call.outcome !== 'ok') point.failed++;
    series.set(bucket, point);
  }
  const durations = calls.map(durationOf);
  return {
    summary: {
      calls: calls.length,
      users: new Set(calls.map((c) => c.userId)).size,
      tokens: new Set(calls.map((c) => c.tokenId)).size,
      failed: calls.filter((c) => c.outcome === 'failed').length,
      refused: calls.filter((c) => c.outcome === 'refused').length,
      bytes: calls.reduce((sum, c) => sum + (c.bytes ?? 0), 0),
      p50Ms: quantile(durations, 0.5),
      p95Ms: quantile(durations, 0.95),
    },
    timeseries: [...series.values()].sort((a, b) => a.bucket - b.bucket),
    bucketSeconds,
    tools: rows(calls, (c) => c.name),
    users: rows(calls, userOf),
    clients: rows(calls, clientOf),
    projects: rows(calls, (c) => (c.project ? (PROJECT_NAMES[c.project] ?? c.project) : '')),
    failures: rows(
      calls.filter((c) => c.outcome !== 'ok'),
      (c) => c.name,
    ),
    all,
  };
}
