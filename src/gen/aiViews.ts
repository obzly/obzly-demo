// Sample data for the v1.3.4 AI Observability views: agent runs and evaluation
// scores (from the support assistant's model calls), Codex CLI and Gemini CLI
// sessions, and the prompts and responses a project keeps.
import type {
  CodingAgentBreakdown,
  CodingAgentName,
  CodingAgentRow,
  CodingAgentsResponse,
  LlmAgentRun,
  LlmAgentsResponse,
  LlmEvaluationsResponse,
} from '../../entity/aiUsage';
import { hashString, hex, int, mix, pick, rng, weighted } from '../lib/rng';
import { CLAUDE_CODE_USERS, DAY, HOUR } from '../seed/people';
import { PROJECT_ID, dataStart } from '../world';
import { type LlmSpan, llmSpansBetween, quantile } from './aiUsage';

/** Runs that called one tool this many times or more count as loops. */
export const LOOP_REPEATS = 10;

const TOOLS = [
  ['lookup_order_status', 45, 60, 420],
  ['search_knowledge_base', 34, 40, 700],
  ['create_return', 9, 120, 900],
  ['issue_refund', 7, 200, 1600],
  ['escalate_to_human', 5, 20, 90],
] as const;

/** Cost of a call, or null when its model has no price. */
export type CallCost = (call: LlmSpan) => number | null;

interface Run extends LlmAgentRun {
  tools: { name: string; error: boolean; ms: number }[];
}

/** The agent run around one of the support assistant's chat calls. */
function runOf(call: LlmSpan, cost: CallCost): Run {
  const r = rng(mix(hashString(call.spanId), 71));
  const usesTools = call.finishReasons.some((f) => f === 'tool_use' || f === 'tool_calls');
  const loop = !call.isError && r() < 0.012;
  const count = call.isError ? 0 : loop ? int(r, 10, 16) : usesTools ? int(r, 1, 4) : int(r, 0, 1);
  const looping = 'search_knowledge_base';
  const tools = Array.from({ length: count }, () => {
    const spec = loop
      ? TOOLS[1]
      : weighted(
          r,
          TOOLS.map((t) => [t, t[1]] as const),
        );
    return {
      name: loop ? looping : spec[0],
      error: r() < (spec[0] === 'issue_refund' ? 0.07 : 0.015),
      ms: int(r, spec[2], spec[3]),
    };
  });
  const repeats = new Map<string, number>();
  for (const tool of tools) repeats.set(tool.name, (repeats.get(tool.name) ?? 0) + 1);
  const llmCalls = call.isError ? 1 : 1 + Math.min(count, 4);
  const oneCost = cost(call);
  return {
    traceId: call.traceId,
    agent: call.agentName || 'support-agent',
    service: call.service,
    started: call.timestamp,
    durationMs: call.durationMs * llmCalls + tools.reduce((sum, t) => sum + t.ms, 0),
    failed: call.isError || r() < 0.006,
    llmCalls,
    toolCalls: tools.length,
    toolErrors: tools.filter((t) => t.error).length,
    mostToolRepeats: Math.max(0, ...repeats.values()),
    loop: Math.max(0, ...repeats.values()) >= LOOP_REPEATS,
    conversationId: call.conversationId ?? '',
    inputTokens: call.inputTokens * llmCalls,
    outputTokens: call.outputTokens * llmCalls,
    costUsd: oneCost === null ? null : oneCost * llmCalls,
    unpricedTokens: oneCost === null && call.inputTokens + call.outputTokens > 0,
    tools,
  };
}

const chatCalls = (projectId: string, from: number, to: number) =>
  llmSpansBetween(projectId, from, to).filter((c) => c.agentName);

export function agentsOverview(
  projectId: string,
  from: number,
  to: number,
  cost: CallCost,
): LlmAgentsResponse {
  const runs = chatCalls(projectId, from, to).map((c) => runOf(c, cost));
  const sum = (list: Run[], value: (run: Run) => number) =>
    list.reduce((total, run) => total + value(run), 0);
  const costOf = (list: Run[]) =>
    list.some((r) => r.costUsd !== null) ? sum(list, (r) => r.costUsd ?? 0) : null;
  const group = (key: (run: Run) => string) => {
    const groups = new Map<string, Run[]>();
    for (const run of runs) {
      const k = key(run);
      if (!k) continue;
      const list = groups.get(k);
      if (list) list.push(run);
      else groups.set(k, [run]);
    }
    return [...groups];
  };
  const tools = new Map<
    string,
    { calls: number; errors: number; ms: number[]; runs: Set<string> }
  >();
  for (const run of runs) {
    for (const tool of run.tools) {
      const row = tools.get(tool.name) ?? { calls: 0, errors: 0, ms: [], runs: new Set<string>() };
      row.calls++;
      if (tool.error) row.errors++;
      row.ms.push(tool.ms);
      row.runs.add(run.traceId);
      tools.set(tool.name, row);
    }
  }
  const strip = (run: Run): LlmAgentRun => {
    const row: Partial<Run> = { ...run };
    delete row.tools;
    return row as LlmAgentRun;
  };
  const failed = runs.filter((r) => r.failed || r.loop).sort((a, b) => b.started - a.started);
  const slowest = runs
    .filter((r) => !r.failed && !r.loop)
    .sort((a, b) => b.durationMs - a.durationMs);
  return {
    agents: group((r) => r.agent)
      .map(([name, list]) => ({
        name,
        runs: list.length,
        failed: list.filter((r) => r.failed).length,
        p50Ms: quantile(
          list.map((r) => r.durationMs),
          0.5,
        ),
        p95Ms: quantile(
          list.map((r) => r.durationMs),
          0.95,
        ),
        llmCalls: sum(list, (r) => r.llmCalls),
        toolCalls: sum(list, (r) => r.toolCalls),
        toolErrors: sum(list, (r) => r.toolErrors),
        loops: list.filter((r) => r.loop).length,
        lastRun: Math.max(...list.map((r) => r.started)),
        inputTokens: sum(list, (r) => r.inputTokens),
        outputTokens: sum(list, (r) => r.outputTokens),
        costUsd: costOf(list),
        unpriced: list.some((r) => r.unpricedTokens),
      }))
      .sort((a, b) => b.runs - a.runs),
    tools: [...tools]
      .map(([name, t]) => ({
        name,
        calls: t.calls,
        errors: t.errors,
        p95Ms: quantile(t.ms, 0.95),
        runs: t.runs.size,
      }))
      .sort((a, b) => b.calls - a.calls),
    runs: [...failed.slice(0, 25), ...slowest.slice(0, 25)].map(strip),
    conversations: group((r) => r.conversationId)
      .map(([id, list]) => ({
        id,
        runs: list.length,
        inputTokens: sum(list, (r) => r.inputTokens),
        outputTokens: sum(list, (r) => r.outputTokens),
        costUsd: costOf(list),
        unpriced: list.some((r) => r.unpricedTokens),
      }))
      .sort((a, b) => (b.costUsd ?? 0) - (a.costUsd ?? 0))
      .slice(0, 20),
    loopRepeats: LOOP_REPEATS,
  };
}

const EVALUATIONS = [
  { name: 'answer_relevance', every: 1, mean: 0.87, spread: 0.18, labels: ['relevant', 'partial'] },
  { name: 'groundedness', every: 3, mean: 0.91, spread: 0.14, labels: ['grounded', 'unsupported'] },
  { name: 'policy_compliance', every: 5, mean: 0.98, spread: 0.05, labels: ['pass', 'review'] },
];

export function evaluations(projectId: string, from: number, to: number): LlmEvaluationsResponse {
  const calls = chatCalls(projectId, from, to).filter((c) => !c.isError);
  return {
    evaluations: EVALUATIONS.map((e) => {
      const scores: number[] = [];
      let good = 0;
      let last = 0;
      for (const call of calls) {
        const r = rng(mix(hashString(call.spanId), hashString(e.name)));
        if (r() >= 1 / e.every) continue;
        const score = Math.max(0, Math.min(1, e.mean + (r() - 0.55) * e.spread * 2));
        scores.push(score);
        if (score >= 0.75) good++;
        last = Math.max(last, call.timestamp);
      }
      const n = scores.length;
      return {
        name: e.name,
        results: n,
        scored: n,
        average: n ? scores.reduce((a, b) => a + b, 0) / n : 0,
        min: n ? Math.min(...scores) : 0,
        max: n ? Math.max(...scores) : 0,
        errors: 0,
        labels: [
          { label: e.labels[0], count: good },
          { label: e.labels[1], count: n - good },
        ].filter((l) => l.count > 0),
        last,
      };
    }).filter((e) => e.results > 0),
  };
}

// --- Codex CLI and Gemini CLI ------------------------------------------------

const CODERS: { agent: CodingAgentName; user: number; perDay: number; models: string[] }[] = [
  { agent: 'codex', user: 1, perDay: 3, models: ['gpt-6.1-sol', 'gpt-6.1-sol', 'gpt-6-luna'] },
  { agent: 'codex', user: 3, perDay: 2, models: ['gpt-6.1-sol'] },
  { agent: 'gemini_cli', user: 2, perDay: 2, models: ['gemini-2.5-pro', 'gemini-2.5-flash'] },
  { agent: 'gemini_cli', user: 4, perDay: 1, models: ['gemini-2.5-flash'] },
];

const CODER_TOOLS: Record<CodingAgentName, string[]> = {
  codex: ['shell', 'shell', 'apply_patch', 'update_plan'],
  gemini_cli: ['read_file', 'read_file', 'run_shell_command', 'replace'],
};

interface CoderSession {
  agent: CodingAgentName;
  user: string;
  model: string;
  at: number;
  requests: {
    ms: number;
    input: number;
    output: number;
    cached: number;
    reasoning: number;
    failed: boolean;
  }[];
  tools: { name: string; failed: boolean }[];
  prompts: number;
}

function coderSessions(projectId: string, from: number, to: number, now = Date.now()) {
  const out: CoderSession[] = [];
  if (projectId !== PROJECT_ID) return out;
  const lo = Math.max(from, dataStart(now));
  const hi = Math.min(to, now);
  for (let day = Math.floor(lo / DAY); day <= Math.floor(hi / DAY); day++) {
    const weekend = [0, 6].includes(new Date(day * DAY).getUTCDay());
    for (const coder of CODERS) {
      const r = rng(mix(day, hashString(`${coder.agent}:${coder.user}`), 81));
      const count = weekend ? 0 : int(r, coder.perDay - 1, coder.perDay + 1);
      for (let s = 0; s < count; s++) {
        const at = Math.floor(day * DAY + (7.5 + r() * 9) * HOUR);
        const session: CoderSession = {
          agent: coder.agent,
          user: CLAUDE_CODE_USERS[coder.user % CLAUDE_CODE_USERS.length].email,
          model: pick(r, coder.models),
          at,
          requests: Array.from({ length: int(r, 4, 22) }, () => {
            const input = int(r, 4_000, 60_000);
            return {
              ms: int(r, 900, 14_000),
              input,
              output: int(r, 150, 2_800),
              cached: Math.floor(input * r() * 0.8),
              reasoning: int(r, 0, 900),
              failed: r() < 0.012,
            };
          }),
          tools: Array.from({ length: int(r, 3, 30) }, () => ({
            name: pick(r, CODER_TOOLS[coder.agent]),
            failed: r() < 0.06,
          })),
          prompts: int(r, 2, 9),
        };
        if (at >= lo && at <= hi) out.push(session);
      }
    }
  }
  return out;
}

export function codingAgents(
  projectId: string,
  from: number,
  to: number,
  priceOf: (model: string, input: number, output: number, cached: number) => number | null,
): CodingAgentsResponse {
  const sessions = coderSessions(projectId, from, to);
  // Codex reports its own estimate; Gemini's is priced from the project's prices.
  const cost = (s: CoderSession, req: CoderSession['requests'][number]) =>
    s.agent === 'codex'
      ? ((req.input - req.cached) * 2 + req.cached * 0.1 + req.output * 10) / 1e6
      : priceOf(s.model, req.input, req.output, req.cached);
  const rows = (key: (s: CoderSession) => string): CodingAgentBreakdown[] => {
    const groups = new Map<string, CodingAgentBreakdown>();
    for (const s of sessions) {
      const id = `${s.agent}|${key(s)}`;
      const row = groups.get(id) ?? {
        agent: s.agent,
        key: key(s),
        requests: 0,
        tokens: 0,
        failures: 0,
        costUsd: null,
      };
      for (const req of s.requests) {
        row.requests++;
        row.tokens += req.input + req.output;
        if (req.failed) row.failures++;
        const value = cost(s, req);
        if (value !== null) row.costUsd = (row.costUsd ?? 0) + value;
      }
      groups.set(id, row);
    }
    return [...groups.values()].sort((a, b) => b.tokens - a.tokens);
  };
  const tools = new Map<string, CodingAgentBreakdown>();
  for (const s of sessions) {
    for (const tool of s.tools) {
      const id = `${s.agent}|${tool.name}`;
      const row = tools.get(id) ?? {
        agent: s.agent,
        key: tool.name,
        requests: 0,
        tokens: 0,
        failures: 0,
        costUsd: null,
      };
      row.requests++;
      if (tool.failed) row.failures++;
      tools.set(id, row);
    }
  }
  const agents: CodingAgentRow[] = (['codex', 'gemini_cli'] as const).flatMap((agent) => {
    const list = sessions.filter((s) => s.agent === agent);
    if (!list.length) return [];
    const requests = list.flatMap((s) => s.requests.map((req) => ({ s, req })));
    const total = (value: (r: CoderSession['requests'][number]) => number) =>
      requests.reduce((sum, { req }) => sum + value(req), 0);
    const costs = requests.map(({ s, req }) => cost(s, req));
    return [
      {
        agent,
        sessions: list.length,
        users: new Set(list.map((s) => s.user)).size,
        requests: requests.length,
        errors: requests.filter(({ req }) => req.failed).length,
        inputTokens: total((r) => r.input),
        outputTokens: total((r) => r.output),
        cachedTokens: total((r) => r.cached),
        reasoningTokens: total((r) => r.reasoning),
        p95Ms: quantile(
          requests.map(({ req }) => req.ms),
          0.95,
        ),
        toolCalls: list.reduce((sum, s) => sum + s.tools.length, 0),
        toolFailures: list.reduce((sum, s) => sum + s.tools.filter((t) => t.failed).length, 0),
        prompts: list.reduce((sum, s) => sum + s.prompts, 0),
        lastSeen: Math.max(...list.map((s) => s.at)),
        costUsd: costs.every((c) => c === null)
          ? null
          : costs.reduce<number>((sum, c) => sum + (c ?? 0), 0),
        costSource: agent === 'codex' ? ('reported' as const) : ('prices' as const),
        unpricedModels: [
          ...new Set(requests.filter((_, i) => costs[i] === null).map(({ s }) => s.model)),
        ],
      },
    ];
  });
  return {
    agents,
    users: rows((s) => s.user),
    models: rows((s) => s.model),
    tools: [...tools.values()].sort((a, b) => b.requests - a.requests),
  };
}

// --- Kept prompts and responses ------------------------------------------------

const QUESTIONS = [
  [
    'Where is my order ORD-{n}?',
    'Order ORD-{n} left our AMS-2 warehouse yesterday and arrives tomorrow.',
  ],
  [
    'I want to return the trail running shoes from order ORD-{n}.',
    'I have started a return for ORD-{n}. The label is on its way to [redacted email].',
  ],
  [
    'Is the rain jacket waterproof enough for hiking?',
    'Yes: it has taped seams and a 20,000 mm rating, suited to long walks in heavy rain.',
  ],
  [
    'I was charged twice for order ORD-{n}. My card is [redacted card].',
    'I can see one authorization and one capture for ORD-{n}; the pending one drops off in 3 days.',
  ],
] as const;

/** What a project that keeps content has for one call. */
export function keptContent(call: LlmSpan) {
  const r = rng(mix(hashString(call.spanId), 91));
  const catalog = call.service === 'catalog';
  const [question, answer] = catalog
    ? ([
        'Write a two-sentence description for product {n}: trail running shoe, waterproof, 280 g.',
        'A waterproof trail shoe that stays light at 280 g. Product {n} grips well on wet paths.',
      ] as const)
    : pick(r, QUESTIONS);
  const order = String(int(r, 100000, 999999));
  const message = (role: string, text: string) =>
    JSON.stringify([{ role, parts: [{ type: 'text', content: text.replace('{n}', order) }] }]);
  return {
    timestamp: call.timestamp,
    traceId: call.traceId,
    spanId: call.spanId,
    source: 'span' as const,
    eventName: '',
    service: call.service,
    operation: call.operation,
    model: call.model,
    agent: call.agentName ?? '',
    redacted: true,
    fields: {
      content_system: catalog
        ? 'You write product descriptions for the Harborline shop.'
        : 'You are the Harborline support assistant. Answer from the order system and the knowledge base only.',
      content_input: message('user', question),
      // A failed call has no response.
      ...(call.isError ? {} : { content_output: message('assistant', answer) }),
      ...(call.finishReasons.some((f) => f === 'tool_use' || f === 'tool_calls')
        ? {
            content_tool_arguments: JSON.stringify({ order_id: `ORD-${order}` }),
            content_tool_result: JSON.stringify({ status: 'shipped', id: hex(mix(r() * 1e9), 8) }),
          }
        : {}),
    },
  };
}
