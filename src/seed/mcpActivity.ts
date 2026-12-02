// MCP activity (v1.2.5): every tool call and resource read an AI assistant
// makes with an access token or a connected app, as the Site's audit log keeps
// it. Generated per hour from a seed, so a token's calls stay the same between
// requests: its summary on the profile (calls and failures over 30 days), its
// newest 50 calls, and the admin audit log's "Only MCP activity" entries.
import { hashString, hex, mix, poisson, rng, weighted } from '../lib/rng';
import { DEMO_USER_ID, PROJECT_ID, STAGING_PROJECT_ID } from '../world';
import { DAY, HOUR, PERSON } from './people';
import { DEMO_SITE_ID } from './site';

/** The profile's activity period (the Site's ActivityDays). */
export const ACTIVITY_DAYS = 30;
/** The newest calls a token's "Recent calls" lists (recentCallsLimit). */
export const RECENT_CALLS = 50;
/**
 * The demo's Site took v1.2.5 this long ago (Updates shows its migrations
 * applied then): MCP calls are audited from that point on.
 */
export const MCP_AUDIT_SINCE = 9 * DAY;

export type McpCallKind = 'tool' | 'resource' | 'write';
export type McpOutcome = 'ok' | 'failed' | 'refused';

/** One audited MCP call (audit_logs.TokenCall plus who made it). */
export interface McpCall {
  /** Stable id for the audit log row. */
  id: string;
  at: number;
  kind: McpCallKind;
  name: string;
  site?: string;
  project?: string;
  outcome: McpOutcome;
  status?: number;
  bytes?: number;
  tokenId: string;
  userId: string;
  message: string;
}

type Pattern = 'workday' | 'steady';

interface Grant {
  id: string;
  userId: string;
  /** How the audit message names the caller (mcp writeCaller.describe). */
  caller: string;
  /** ms ago it was created; no calls before. */
  createdAgo: number;
  pattern: Pattern;
  /** Mean calls on a working day ('workday') or any day ('steady'). */
  perDay: number;
  tools: readonly (readonly [string, number])[];
  /** Project ids it works on (a project id, or a name an agent typed). */
  projects: readonly string[];
  /** A project outside the token's scope it sometimes asks for: refused. */
  outside?: string;
}

const CORE: readonly (readonly [string, number])[] = [
  ['search_logs', 24],
  ['query_logs_sql', 9],
  ['get_query_result', 5],
  ['log_context', 6],
  ['log_patterns', 6],
  ['explain_logs', 3],
  ['list_traces', 7],
  ['get_trace', 6],
  ['service_errors', 4],
  ['trace_summary', 2],
  ['service_map', 2],
  ['query_metrics', 6],
  ['list_metrics', 2],
  ['list_alerts', 4],
  ['alert_summary', 2],
  ['ingestion_status', 1],
  ['list_projects', 2],
  ['whoami', 1],
];

const with_ = (
  base: readonly (readonly [string, number])[],
  ...extra: (readonly [string, number])[]
): readonly (readonly [string, number])[] => [...base, ...extra];

const tokenId = (key: string) => `pat-${hashString(key).toString(16)}`;

/** Every grant with audited MCP calls: the demo user's and two colleagues'. */
const GRANTS: Grant[] = [
  {
    id: tokenId('claude-code'),
    userId: DEMO_USER_ID,
    caller: `access token "Claude Code MCP (laptop)" (${tokenId('claude-code')})`,
    createdAgo: 21 * DAY,
    pattern: 'workday',
    perDay: 34,
    tools: with_(
      CORE,
      ['list_dashboards', 2],
      ['query_dashboard_panel', 3],
      ['list_correlation_sessions', 2],
      ['incident_impact', 2],
    ),
    projects: [PROJECT_ID],
    outside: STAGING_PROJECT_ID,
  },
  {
    id: tokenId('ci-runbooks'),
    userId: DEMO_USER_ID,
    caller: `access token "Runbook automation" (${tokenId('ci-runbooks')})`,
    createdAgo: 48 * DAY,
    pattern: 'steady',
    perDay: 11,
    tools: [
      ['list_alerts', 8],
      ['alert_summary', 3],
      ['service_errors', 4],
      ['search_logs', 6],
      ['get_query_result', 2],
      ['ingestion_status', 3],
      ['list_silences', 2],
      ['monitor_status', 3],
    ],
    projects: [PROJECT_ID, STAGING_PROJECT_ID],
  },
  {
    id: tokenId('cursor-cost'),
    userId: DEMO_USER_ID,
    caller: `access token "Cursor (cloud cost review)" (${tokenId('cursor-cost')})`,
    createdAgo: 26 * HOUR,
    pattern: 'workday',
    perDay: 14,
    tools: [
      ['cost_summary', 6],
      ['cost_explore', 8],
      ['cost_anomalies', 3],
      ['cost_recommendations', 3],
      ['posture_scores', 2],
      ['posture_findings', 4],
      ['list_sites', 1],
      ['whoami', 1],
    ],
    projects: [PROJECT_ID],
  },
  {
    id: 'oauth-claude-desktop',
    userId: DEMO_USER_ID,
    caller:
      'OAuth app "Claude Desktop (MCP)" (client demo-client-claude-desktop, token oauth-claude-desktop)',
    createdAgo: 8 * DAY,
    pattern: 'workday',
    perDay: 16,
    tools: with_(
      CORE,
      ['list_dashboards', 2],
      ['get_dashboard', 2],
      ['inventory_summary', 1],
      ['cost_summary', 1],
      ['web_analytics_report', 2],
    ),
    projects: [PROJECT_ID, STAGING_PROJECT_ID],
  },
  {
    id: 'oauth-ops-bot',
    userId: DEMO_USER_ID,
    caller:
      'OAuth app "Harborline ops bot" (client demo-client-harborline-ops-bot, token oauth-ops-bot)',
    createdAgo: 40 * DAY,
    pattern: 'steady',
    perDay: 7,
    tools: [
      ['list_monitors', 2],
      ['monitor_status', 6],
      ['inventory_summary', 2],
      ['list_assets', 3],
      ['asset_changes', 2],
      ['list_alerts', 3],
    ],
    projects: [PROJECT_ID],
    outside: STAGING_PROJECT_ID,
  },
  {
    // Marcus's own token: only in the admin audit log.
    id: tokenId('marcus-claude-code'),
    userId: PERSON.marcus.id,
    caller: `access token "Claude Code MCP" (${tokenId('marcus-claude-code')})`,
    createdAgo: 8 * DAY + 9 * HOUR,
    pattern: 'workday',
    perDay: 26,
    tools: CORE,
    projects: [PROJECT_ID],
  },
  {
    id: tokenId('priya-cursor'),
    userId: PERSON.priya.id,
    caller: `access token "Cursor" (${tokenId('priya-cursor')})`,
    createdAgo: 6 * DAY,
    pattern: 'workday',
    perDay: 12,
    tools: with_(CORE, ['ai_usage_overview', 3], ['ai_budget_status', 2]),
    projects: [PROJECT_ID],
  },
];

/** Resource reads by name and URI path (after obzly://sites/<site>/). */
const RESOURCES: readonly (readonly [string, string, number])[] = [
  ['projects', 'projects', 3],
  ['dashboards', 'projects/{p}/dashboards', 1],
  ['data-sources', 'projects/{p}/data-sources', 1],
  ['alert-rules', 'projects/{p}/alert-rules', 1],
];

// Working hours in UTC (Harborline's engineers are in Europe): weight per hour of day.
const WORKDAY = [
  0.05, 0.03, 0.02, 0.02, 0.03, 0.1, 0.4, 0.9, 1.4, 1.6, 1.5, 1.3, 1.1, 1.4, 1.6, 1.5, 1.2, 0.8,
  0.4, 0.25, 0.2, 0.15, 0.1, 0.07,
];
const WORKDAY_SUM = WORKDAY.reduce((a, b) => a + b, 0);

function meanFor(grant: Grant, hourStart: number): number {
  if (grant.pattern === 'steady') return grant.perDay / 24;
  const date = new Date(hourStart);
  const weekday = date.getUTCDay();
  const dayFactor = weekday === 0 || weekday === 6 ? 0.08 : 1;
  return ((grant.perDay * WORKDAY[date.getUTCHours()]) / WORKDAY_SUM) * dayFactor;
}

/** Typical result sizes per tool (bytes returned). */
function bytesFor(name: string, r: () => number): number {
  const big = /search_logs|query_logs_sql|get_trace|list_traces|get_query_result|log_context/;
  const base = big.test(name) ? 9_000 : 1_400;
  return Math.round(base * (0.4 + r() * 3.2));
}

function callMessage(grant: Grant, call: Omit<McpCall, 'message'>, digest: string): string {
  // Like mcp's toolCallMessage: the site and project arguments (a resource read
  // passes only its URI and site), a digest of the arguments, then the outcome.
  const parts = [`site "${call.site}"`];
  if (call.kind !== 'resource' && call.project) parts.push(`project "${call.project}"`);
  parts.push(`arguments sha256:${digest}`);
  return `MCP ${call.kind} ${call.name} by ${grant.caller}: ${parts.join(', ')}; ${outcomeText(call)}`;
}

function outcomeText(call: Omit<McpCall, 'message'>): string {
  if (call.outcome === 'refused') return "refused (outside the token's scope)";
  if (call.outcome === 'failed') return call.status ? `failed (status ${call.status})` : 'failed';
  return `ok, ${call.bytes ?? 0} bytes returned`;
}

/** The calls one grant made in the hour starting at hourStart (epoch ms). */
function hourCalls(grant: Grant, hourStart: number): McpCall[] {
  const r = rng(mix(hashString(grant.id), Math.floor(hourStart / HOUR), 11));
  const count = poisson(r, meanFor(grant, hourStart));
  const calls: McpCall[] = [];
  for (let i = 0; i < count; i++) {
    const at = hourStart + Math.floor(r() * HOUR);
    const resource = r() < 0.06;
    let name: string;
    let project: string | undefined;
    if (resource) {
      const [resourceName, path] = weighted(
        r,
        RESOURCES.map(([n, p, w]) => [[n, p] as const, w] as const),
      );
      name = resourceName;
      project = path.includes('{p}') ? grant.projects[Math.floor(r() * grant.projects.length)] : '';
    } else {
      name = weighted(r, grant.tools);
      const global = /^(list_projects|list_sites|whoami)$/.test(name);
      project = global ? '' : grant.projects[Math.floor(r() * grant.projects.length)];
    }
    let outcome: McpOutcome = 'ok';
    let status: number | undefined;
    const roll = r();
    if (grant.outside && project && roll < 0.015) {
      outcome = 'refused';
      project = grant.outside;
    } else if (roll < 0.045) {
      outcome = 'failed';
      status = r() < 0.5 ? 400 : 408;
    }
    const call: Omit<McpCall, 'message'> = {
      id: `mcp-${hex(mix(hashString(grant.id), at, i), 12)}`,
      at,
      kind: resource ? 'resource' : 'tool',
      name,
      site: DEMO_SITE_ID,
      project: project || undefined,
      outcome,
      status,
      bytes: outcome === 'ok' ? bytesFor(name, r) : undefined,
      tokenId: grant.id,
      userId: grant.userId,
    };
    calls.push({ ...call, message: callMessage(grant, call, hex(mix(at, i, 7), 16)) });
  }
  return calls;
}

let cache: { hour: number; calls: McpCall[] } | undefined;

/**
 * Every audited MCP call up to the end of the current hour, oldest first
 * (rebuilt hourly; callers drop the ones after now).
 */
function allCalls(now: number): McpCall[] {
  const hour = Math.floor(now / HOUR);
  if (cache?.hour === hour) return cache.calls;
  const calls: McpCall[] = [];
  const firstHour = Math.floor((now - MCP_AUDIT_SINCE) / HOUR) * HOUR;
  for (const grant of GRANTS) {
    const created = now - grant.createdAgo;
    for (let start = firstHour; start <= hour * HOUR; start += HOUR) {
      for (const call of hourCalls(grant, start)) {
        if (call.at >= created && call.at >= now - MCP_AUDIT_SINCE) calls.push(call);
      }
    }
  }
  calls.sort((a, b) => a.at - b.at);
  cache = { hour, calls };
  return calls;
}

/** Audited MCP calls made by now. */
export const mcpCalls = (now = Date.now()): McpCall[] => allCalls(now).filter((c) => c.at <= now);

export interface McpActivity {
  calls: number;
  failed: number;
  lastCallAt: string | null;
}

/** A token's or app's calls over ACTIVITY_DAYS (failed counts refused too), or null with none. */
export function activityOf(id: string, now = Date.now()): McpActivity | null {
  const since = now - ACTIVITY_DAYS * DAY;
  let calls = 0;
  let failed = 0;
  let last = 0;
  for (const call of mcpCalls(now)) {
    if (call.tokenId !== id || call.at < since) continue;
    calls++;
    if (call.outcome !== 'ok') failed++;
    last = Math.max(last, call.at);
  }
  return calls ? { calls, failed, lastCallAt: new Date(last).toISOString() } : null;
}

/** The time of a token's newest call, if it made any. */
export const lastCallAt = (id: string, now = Date.now()): number | undefined => {
  const last = activityOf(id, now)?.lastCallAt;
  return last ? Date.parse(last) : undefined;
};

/** A user's newest calls with one token or app, newest first (the activity endpoint). */
export function recentCalls(userId: string, id: string, now = Date.now()) {
  return mcpCalls(now)
    .filter((call) => call.tokenId === id && call.userId === userId)
    .slice(-RECENT_CALLS)
    .reverse()
    .map((call) => ({
      createdAt: new Date(call.at).toISOString(),
      kind: call.kind,
      name: call.name,
      ...(call.site ? { site: call.site } : {}),
      ...(call.project ? { project: call.project } : {}),
      outcome: call.outcome,
      ...(call.status ? { status: call.status } : {}),
      ...(call.bytes ? { bytes: call.bytes } : {}),
    }));
}

/** Whether id names a grant with audited calls (the audit log's tokenId filter). */
export const isKnownGrant = (id: string) => GRANTS.some((grant) => grant.id === id);
