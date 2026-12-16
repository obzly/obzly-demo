// The sample AWS WAF traffic answers every log panel of the app's AWS WAF preset.
import { describe, expect, it } from 'vitest';

import type { Panel } from '../../entity/dashboards';
import { awsWafTabs } from '../../features/dashboards/lib/awsWafTemplate';
import { aggregateLogPanel } from '../handlers/logs';
import { PROJECT_ID, STAGING_PROJECT_ID } from '../world';
import { type GenLog, walkLogs } from './logs';

const HOUR = 3_600_000;

const wafLogs = (projectId: string) => {
  const logs: GenLog[] = [];
  const now = Date.now();
  walkLogs(projectId, now - 6 * HOUR, now, 'asc', (log) => {
    if (log.fields.service_name === 'aws-waf') logs.push(log);
    return true;
  });
  return logs;
};

const run = (panel: Panel) =>
  aggregateLogPanel(PROJECT_ID, panel, {
    from: new Date(Date.now() - 24 * HOUR).toISOString(),
    to: new Date().toISOString(),
  });

describe('AWS WAF sample traffic', () => {
  it('fills every log panel of the preset', () => {
    const empty = awsWafTabs()
      .flatMap((tab) => tab.panels)
      .filter((panel) => panel.source === 'logs' && !run(panel).length)
      .map((panel) => panel.title);
    expect(empty).toEqual([]);
  });

  it('is mostly allowed, in production only, with fields that match the record', () => {
    const logs = wafLogs(PROJECT_ID);
    const stopped = logs.filter((log) => log.fields.action !== 'ALLOW');
    expect(stopped.length / logs.length).toBeGreaterThan(0.04);
    expect(stopped.length / logs.length).toBeLessThan(0.14);
    for (const log of logs.slice(0, 500)) {
      const record = JSON.parse(log.message);
      expect(log.fields.action).toBe(record.action);
      expect(log.fields.httpRequest_clientIp).toBe(record.httpRequest.clientIp);
      expect(log.level).toBe(record.action === 'ALLOW' ? 'info' : 'warn');
    }
    expect(wafLogs(STAGING_PROJECT_ID)).toEqual([]);
  });
});
