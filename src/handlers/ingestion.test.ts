import { describe, expect, it } from 'vitest';

import { PROJECT_ID } from '../world';
import { ingestionStatus, refusalDetail } from './ingestion';

describe('demo v1.2.7: who sent the refused records', () => {
  // Mid-morning UTC, after the nightly export's run.
  const now = Date.parse('2026-12-04T09:00:00Z');

  it('names the source of blank lines and keeps samples of them', () => {
    const refused = ingestionStatus(PROJECT_ID, now).refused ?? [];
    const blank = refused.find((r) => r.reason === 'MESSAGE_EMPTY')!;
    expect(blank.sources?.map((s) => s.name)).toEqual(['nightly-export']);
    const detail = refusalDetail(PROJECT_ID, 'logs', 'MESSAGE_EMPTY', now);
    expect(detail).toMatchObject({ count: blank.count, attributed: blank.count });
    expect(detail.sources[0].id).toBe(blank.sources![0].id);
    expect(detail.sources[0].samples).toHaveLength(5);
    for (const sample of detail.sources[0].samples) expect(sample.blank).toBeTruthy();
  });

  it('keeps no source for requests refused whole', () => {
    const detail = refusalDetail(PROJECT_ID, 'traces', 'BATCH_TOO_LARGE', now);
    expect(detail.count).toBeGreaterThan(0);
    expect(detail).toMatchObject({ attributed: 0, sources: [] });
  });
});
