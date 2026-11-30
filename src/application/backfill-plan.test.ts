import { describe, expect, it } from 'vitest';

import { parsePlainDate } from '../domain/date.js';
import { planBackfillChunks } from './backfill-plan.js';

describe('backfill planning', () => {
  it('keeps both endpoints of a maximum 14-day transfer route in one chunk', () => {
    const plan = planBackfillChunks(parsePlainDate('2026-07-01'), parsePlainDate('2026-07-16'), 14);

    expect(plan.windowDays).toBe(15);
    expect(plan.overlapDays).toBe(14);
    expect(plan.chunks.map((chunk) => [chunk.from.toString(), chunk.to.toString()])).toEqual([
      ['2026-07-01', '2026-07-15'],
      ['2026-07-02', '2026-07-16'],
    ]);
  });

  it('retains the normal 14-date recovery window for shorter transfer routes', () => {
    const plan = planBackfillChunks(parsePlainDate('2026-06-01'), parsePlainDate('2026-07-01'), 3);

    expect(plan).toMatchObject({ windowDays: 14, overlapDays: 3 });
  });

  it('rejects a transfer horizon outside the validated configuration range', () => {
    expect(() =>
      planBackfillChunks(parsePlainDate('2026-07-01'), parsePlainDate('2026-07-02'), 15),
    ).toThrow('maximumPostingDays');
  });
});
