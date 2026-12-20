import { unstable_cache } from 'next/cache.js';
import type { HealthDoc } from './health.ts';
import { type BlackoutsSummary, emptyBlackoutsSummary, summarizeBlackouts } from './record.ts';
import { watched } from './registry.ts';
import { type History, readSettings } from './run.ts';
import { PATHS, readDoc } from './store.ts';
import { type AlertEvent, type Blackout, DEFAULT_SETTINGS, type EngineState, type OpenAlert, type Settings, type SimultaneousOutage, type Snapshot } from './types.ts';

// The collector expires this tag after every poll (see the cron route), which
// is what keeps a page from showing old data to the first visitor after a quiet
// spell. REVALIDATE is only the fallback if that ever fails.
export const STATE_TAG = 'state';
const REVALIDATE = 60;

async function read<T>(path: string): Promise<T | null> {
  return (await readDoc<T>(path, { fresh: true }))?.value ?? null;
}

async function safe<T>(path: string, load: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await load();
  } catch (err) {
    console.error(`read ${path} failed:`, err);
    return fallback;
  }
}

const loadSnapshot = unstable_cache(() => read<Snapshot>(PATHS.latest), ['snapshot'], { revalidate: REVALIDATE, tags: [STATE_TAG] });

const loadHistory = unstable_cache(() => read<History>(PATHS.history), ['history'], { revalidate: REVALIDATE * 5, tags: [STATE_TAG] });

// Records for an area no longer watched stay stored but aren't shown.
const loadAlertLog = unstable_cache(async () => ((await read<AlertEvent[]>(PATHS.alerts)) ?? []).filter((e) => watched(e.key)), ['alerts'], { revalidate: REVALIDATE, tags: [STATE_TAG] });

const loadBlackouts = unstable_cache(async () => ((await read<Blackout[]>(PATHS.blackouts)) ?? []).filter((b) => watched(b.key)), ['blackouts'], { revalidate: REVALIDATE, tags: [STATE_TAG] });

const loadBlackoutsSummary = unstable_cache(
  async (): Promise<BlackoutsSummary> => {
    const summary = await read<BlackoutsSummary>(PATHS.blackoutsSummary);
    if (summary) return { ...summary, active: summary.active.filter((b) => watched(b.key)) };
    const [blackouts, outages, settings] = await Promise.all([
      read<Blackout[]>(PATHS.blackouts),
      read<SimultaneousOutage[]>(PATHS.simultaneous),
      readSettings().catch(() => ({ ...DEFAULT_SETTINGS })),
    ]);
    return summarizeBlackouts(blackouts ?? [], outages ?? [], settings, Date.now());
  },
  ['blackouts-summary'],
  { revalidate: REVALIDATE, tags: [STATE_TAG] },
);

const loadSimultaneous = unstable_cache(async () => (await read<SimultaneousOutage[]>(PATHS.simultaneous)) ?? [], ['simultaneous'], { revalidate: REVALIDATE, tags: [STATE_TAG] });

const loadHealth = unstable_cache(() => read<HealthDoc>(PATHS.health), ['health'], { revalidate: REVALIDATE * 5, tags: [STATE_TAG] });

const loadOpenAlerts = unstable_cache(
  async (): Promise<OpenAlert[]> => {
    const state = await read<{ engine: EngineState }>(PATHS.engine);
    return Object.values(state?.engine.open ?? {})
      .filter((a) => watched(a.key))
      .sort((a, b) => b.people - a.people);
  },
  ['open-alerts'],
  { revalidate: REVALIDATE, tags: [STATE_TAG] },
);

const loadSettings = unstable_cache(() => readSettings(), ['settings'], { revalidate: REVALIDATE, tags: ['settings'] });

export const getSnapshot = (): Promise<Snapshot | null> => safe(PATHS.latest, loadSnapshot, null);
export const getHistory = (): Promise<History | null> => safe(PATHS.history, loadHistory, null);
export const getAlertLog = (): Promise<AlertEvent[]> => safe(PATHS.alerts, loadAlertLog, []);
export const getBlackouts = (): Promise<Blackout[]> => safe(PATHS.blackouts, loadBlackouts, []);
export const getBlackoutsSummary = (): Promise<BlackoutsSummary> => safe(PATHS.blackoutsSummary, loadBlackoutsSummary, emptyBlackoutsSummary());
export const getSimultaneous = (): Promise<SimultaneousOutage[]> => safe(PATHS.simultaneous, loadSimultaneous, []);
export const getHealth = (): Promise<HealthDoc | null> => safe(PATHS.health, loadHealth, null);
export const getOpenAlerts = (): Promise<OpenAlert[]> => safe(PATHS.engine, loadOpenAlerts, []);
export const getCachedSettings = (): Promise<Settings> => safe(PATHS.settings, loadSettings, { ...DEFAULT_SETTINGS });
