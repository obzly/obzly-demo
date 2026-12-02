import { describe, expect, it } from 'vitest';

import { HOUR, PROJECT_ID } from '../world';
import { call, routerWith } from './admin.testkit';
import { register as bootstrap } from './bootstrap';
import { register as logs } from './logs';

const router = routerWith(bootstrap, logs);

interface Page {
  logs: unknown[];
  total: number;
  countSkipped?: boolean;
}

const search = (hours: number, query?: unknown) => {
  const to = Date.now();
  return call<Page>(router, 'POST', `/logs/query/execute/${PROJECT_ID}`, {
    query,
    timeRange: { from: new Date(to - hours * HOUR).toISOString(), to: new Date(to).toISOString() },
    limit: 50,
  });
};

const text = (value: string) => ({
  type: 'condition',
  condition: { field: 'message', operator: 'contains', value },
});

describe('demo log search totals', () => {
  it('counts a search, and skips the count of a text search over more than a week (v1.2.5)', async () => {
    const day = await search(24, text('payment'));
    expect(day.total).toBeGreaterThanOrEqual(day.logs.length);
    expect(day.countSkipped).toBeUndefined();

    const fields = await search(10 * 24, {
      type: 'condition',
      condition: { field: 'level', operator: 'equals', value: 'error' },
    });
    expect(fields.total).toBeGreaterThan(0);

    const long = await search(10 * 24, text('payment'));
    expect(long.logs.length).toBe(50);
    expect(long).toMatchObject({ total: -1, countSkipped: true });
  });
});
