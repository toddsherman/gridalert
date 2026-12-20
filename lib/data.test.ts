import assert from 'node:assert/strict';
import { beforeEach, describe, it, mock } from 'node:test';
import { summarizeBlackouts } from './record.ts';
import { type Blackout, DEFAULT_SETTINGS, type SimultaneousOutage } from './types.ts';

const blobs = new Map<string, unknown>();
let reads: string[] = [];

const mockModule = (specifier: string, exports: Record<string, unknown>) =>
  mock.module(specifier, { namedExports: exports } as Parameters<typeof mock.module>[1]);

mockModule('next/cache.js', {
  unstable_cache: <T extends (...args: unknown[]) => unknown>(fn: T) => fn,
});

mockModule('./store.ts', {
  PATHS: {
    latest: 'state/latest.json',
    engine: 'state/engine.json',
    history: 'state/history.json',
    alerts: 'state/alerts.json',
    blackouts: 'state/blackouts.json',
    blackoutsSummary: 'state/blackouts-summary.json',
    simultaneous: 'state/simultaneous.json',
    news: 'state/news.json',
    health: 'state/health.json',
    settings: 'state/settings.json',
    push: 'state/push-subscriptions.json',
    reports: 'state/reports.json',
    sample: (at: Date) => `archive/${at.toISOString()}`,
  },
  readDoc: async (path: string) => {
    reads.push(path);
    if (!blobs.has(path)) return null;
    return { value: structuredClone(blobs.get(path)), etag: '1' };
  },
  writeDoc: async () => {},
  swapDoc: async () => '1',
});

const { getBlackoutsSummary } = await import('./data.ts');

const START = '2026-11-08T04:45:00.000Z';

function blackout(over: Partial<Blackout> = {}): Blackout {
  return {
    id: `metro:42660:${over.startedAt ?? START}`,
    key: 'metro:42660',
    scope: 'metro',
    label: 'Seattle-Tacoma-Bellevue, WA',
    link: '/metros/42660',
    states: ['WA'],
    startedAt: START,
    openedAt: START,
    people: 120_000,
    peakPeople: 120_000,
    peakCustomers: 60_000,
    utilities: [],
    counties: [],
    cause: 'unknown',
    evidence: [],
    checked: [],
    utilityCauses: [],
    ...over,
  };
}

describe('getBlackoutsSummary', () => {
  beforeEach(() => {
    blobs.clear();
    reads = [];
  });

  it('serves state/blackouts-summary.json directly without reading state/blackouts.json', async () => {
    const open = blackout({ id: 'open-1', resolvedAt: undefined, unexplainedNoticeAt: START });
    const unwatched = blackout({ id: 'unwatched-1', key: 'metro:41980', resolvedAt: undefined });
    const precomputed = summarizeBlackouts([open], [], DEFAULT_SETTINGS, Date.parse(START) + 60_000);
    blobs.set('state/blackouts-summary.json', { ...precomputed, active: [...precomputed.active, unwatched] });

    const result = await getBlackoutsSummary();
    assert.deepEqual(reads, ['state/blackouts-summary.json']);
    assert.equal(result.active.length, 1);
    assert.equal(result.active[0].id, 'open-1');
    assert.equal(result.openUnknownCount, 1);
    assert.equal(result.trackRecord.tracked, 1);
  });

  it('falls back to computing from state/blackouts.json when state/blackouts-summary.json does not yet exist', async () => {
    const openUnknown = blackout({ id: 'open-1', resolvedAt: undefined, cause: 'unknown' });
    const closedArchive = blackout({ id: 'closed-1', resolvedAt: START, cause: 'explained', peakCustomers: 8_000 });
    const simultaneous: SimultaneousOutage[] = [{ id: 'sim-1', startedAt: START, members: ['open-1'], noticeAt: START }];
    blobs.set('state/blackouts.json', [openUnknown, closedArchive]);
    blobs.set('state/simultaneous.json', simultaneous);
    blobs.set('state/settings.json', { unexplainedCustomers: 45_000 });

    const result = await getBlackoutsSummary();
    assert.ok(reads.includes('state/blackouts-summary.json'));
    assert.ok(reads.includes('state/blackouts.json'));
    assert.equal(result.active.length, 1);
    assert.equal(result.active[0].id, 'open-1');
    assert.equal(result.openUnknownCount, 1);
    assert.equal(result.unexplainedCustomers, 45_000);
    assert.equal(result.trackRecord.tracked, 2);
    assert.equal(result.trackRecord.alerts, 1);
  });
});
