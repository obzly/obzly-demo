// Every v1.3.4 AI view has data, and so do the AI dashboard templates' panels.
import { describe, expect, it } from 'vitest';

import type {
  CodingAgentsResponse,
  LlmAgentsResponse,
  LlmEvaluationsResponse,
  LlmOverview,
  McpUsage,
} from '../../entity/aiUsage';
import {
  azureOpenAiTabs,
  bedrockTabs,
  codingAgentsTabs,
  llmAppsTabs,
} from '../../features/dashboards/lib/aiDashboardTemplates';
import { call, routerWith } from '../handlers/admin.testkit';
import { register as ai } from '../handlers/aiUsage';
import { register as bootstrap } from '../handlers/bootstrap';
import { register as metrics } from '../handlers/metrics';
import { PROJECT_ID } from '../world';
import './metrics';

const router = routerWith(bootstrap, ai, metrics);
const range = () =>
  `from=${new Date(Date.now() - 7 * 86_400_000).toISOString()}&to=${new Date().toISOString()}`;
const get = <T>(path: string) => call<T>(router, 'GET', path);

describe('AI observability sample data', () => {
  it('fills the agents, evaluations, coding agents and MCP views', async () => {
    const agents = await get<LlmAgentsResponse>(`/ai-usage/llm/agents/${PROJECT_ID}?${range()}`);
    expect(agents.agents.map((a) => a.name).sort()).toEqual(['refund-agent', 'support-agent']);
    expect(agents.agents.some((a) => a.loops > 0)).toBe(true);
    expect(agents.tools.length).toBeGreaterThan(3);
    const scores = await get<LlmEvaluationsResponse>(
      `/ai-usage/llm/evaluations/${PROJECT_ID}?${range()}`,
    );
    expect(scores.evaluations).toHaveLength(3);
    const coding = await get<CodingAgentsResponse>(
      `/ai-usage/coding-agents/${PROJECT_ID}?${range()}`,
    );
    expect(coding.agents.map((a) => a.agent)).toEqual(['codex', 'gemini_cli']);
    expect(coding.agents.every((a) => a.costUsd! > 0 && !a.unpricedModels.length)).toBe(true);
    const mcp = await get<McpUsage>(`/audit-logs/mcp-usage?${range()}&all=true`);
    expect(mcp.summary.calls).toBeGreaterThan(0);
    expect(mcp.clients.length).toBeGreaterThan(1);
  });

  it('fills the new LLM figures and groupings', async () => {
    for (const groupBy of ['agent', 'user', 'customer', 'feature']) {
      const o = await get<LlmOverview>(
        `/ai-usage/llm/overview/${PROJECT_ID}?${range()}&groupBy=${groupBy}`,
      );
      expect(o.breakdown.filter((row) => row.key).length).toBeGreaterThan(1);
      expect(o.summary.ttftP50Ms).toBeGreaterThan(0);
      expect(o.summary.cacheSavingsUsd).toBeGreaterThan(0);
      expect(o.summary.finishReasons.length).toBeGreaterThan(1);
    }
  });

  it('answers the AI dashboard templates', async () => {
    const empty: string[] = [];
    const panels = [llmAppsTabs, codingAgentsTabs, bedrockTabs, azureOpenAiTabs].flatMap((tabs) =>
      tabs().flatMap((tab) => tab.panels),
    );
    for (const panel of panels) {
      const query = panel.promQuery!.replace(/\$\{\w+\}/g, '.*');
      const end = Math.floor(Date.now() / 1000);
      const result = await call<{ series: unknown[] }>(
        router,
        'POST',
        `/metrics/query/promql/${PROJECT_ID}`,
        {
          query,
          from: new Date((end - 3600) * 1000).toISOString(),
          to: new Date(end * 1000).toISOString(),
          stepSeconds: 60,
        },
      );
      if (!result.series?.length) empty.push(panel.title);
    }
    expect(empty).toEqual([]);
  });
});
