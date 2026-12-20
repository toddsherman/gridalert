import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applyChecks } from './blackouts.ts';
import { outcomeOf, RECENT_ALERT_MS, spanOf, summarizeBlackouts, trackRecord } from './record.ts';
import { watched } from './registry.ts';
import { outageDetail } from './simultaneous.ts';
import type { Blackout, Evidence, SimultaneousOutage } from './types.ts';

const LEVEL = 50_000;
const START = '2026-11-08T04:45:00.000Z';
const after = (minutes: number) => new Date(Date.parse(START) + minutes * 60_000).toISOString();

const gust: Evidence = { id: 'gust', kind: 'wind-gust', strong: true, label: 'Measured gust of 47 mph at KSEA during a Wind Advisory', source: 'AWC', at: after(29) };

function blackout(over: Partial<Blackout> = {}): Blackout {
  return { id: `metro:42660:${over.startedAt ?? START}`, key: 'metro:42660', scope: 'metro', label: 'Seattle-Tacoma-Bellevue, WA', link: '/metros/42660', states: ['WA'], startedAt: START, openedAt: after(5), resolvedAt: after(600), people: 0, peakPeople: 25_000, peakCustomers: 10_000, utilities: [], counties: [], cause: 'unknown', evidence: [], checked: [], utilityCauses: [], ...over };
}

describe('spanOf', () => {
  it('reads as minutes, then hours', () => {
    assert.equal(spanOf(35 * 60_000), '35 minutes');
    assert.equal(spanOf(60_000), '1 minute');
    assert.equal(spanOf(0), '1 minute');
    assert.equal(spanOf(3 * 3_600_000), '3 hours');
  });
});

describe('outcomeOf', () => {
  it('says a large outage was explained, how fast, and that nothing was sent', () => {
    const b = blackout({ peakCustomers: 73_164, jumpCustomers: 58_089, cause: 'explained', evidence: [gust], explainedAt: after(35) });
    assert.equal(outcomeOf(b, LEVEL), 'Reached the alert level: 58,089 customers went out within 30 minutes. Explained 35 minutes in: Measured gust of 47 mph at KSEA during a Wind Advisory. No alert was sent.');
  });

  it('falls back to the last check for records from before the time was stored', () => {
    const b = blackout({ jumpCustomers: 58_089, cause: 'explained', evidence: [gust], checkedAt: after(35) });
    assert.match(outcomeOf(b, LEVEL), /Explained 35 minutes in/);
  });

  it('says a smaller one was under the level', () => {
    assert.equal(outcomeOf(blackout({ peakCustomers: 41_291, jumpCustomers: 41_142 }), LEVEL), 'Under the alert level. No cause was found. No alert was sent.');
  });

  it('counts a slow outage of three times the level', () => {
    assert.match(outcomeOf(blackout({ peakCustomers: 160_000, jumpCustomers: 20_000 }), LEVEL), /^Reached the alert level: over 150,000 customers out\./);
  });

  it('reports an alert that still stands', () => {
    const b = blackout({ jumpCustomers: 60_000, peakCustomers: 60_000, unexplainedNoticeAt: after(15) });
    assert.match(outcomeOf(b, LEVEL), /An alert went out 15 minutes in\. No cause was found\.$/);
  });

  it('reports an alert that was stood down', () => {
    const b = blackout({ jumpCustomers: 60_000, peakCustomers: 60_000, cause: 'explained', evidence: [gust], unexplainedNoticeAt: after(15), explainedNoticeAt: after(40), explainedAt: after(40) });
    assert.match(outcomeOf(b, LEVEL), /An alert went out 15 minutes in\. It was stood down 25 minutes later: Measured gust/);
  });

  it('measures from a new jump when an explained outage reopened', () => {
    const b = blackout({ jumpCustomers: 60_000, checkFrom: after(120), unexplainedNoticeAt: after(135) });
    assert.match(outcomeOf(b, LEVEL), /An alert went out 15 minutes in/);
  });

  it('says so when a report of a deliberate cause sent the alert', () => {
    assert.match(outcomeOf(blackout({ deliberateNoticeAt: after(90) }), LEVEL), /^Under the alert level\. No cause was found\. An alert went out because it was reported as deliberate, unconfirmed\.$/);
  });
});

describe('trackRecord', () => {
  const seattle = blackout({ peakCustomers: 73_164, jumpCustomers: 58_089, cause: 'explained', evidence: [gust], explainedAt: after(35) });
  const sacramento = blackout({ id: 'metro:40900:x', key: 'metro:40900', label: 'Sacramento-Roseville-Folsom, CA', link: '/metros/40900', startedAt: '2026-11-03T21:00:00.000Z', peakCustomers: 41_291, jumpCustomers: 41_142 });
  const small = blackout({ id: 'small', startedAt: '2026-11-01T00:05:00.000Z', peakCustomers: 6_000 });

  it('counts everything, and lists only what came near the level', () => {
    const r = trackRecord([seattle, sacramento, small], [], { unexplainedCustomers: LEVEL });
    assert.deepEqual({ since: r.since, tracked: r.tracked, reached: r.reached, explained: r.explained, alerts: r.alerts }, { since: '2026-11-01T00:05:00.000Z', tracked: 3, reached: 1, explained: 1, alerts: 0 });
    assert.deepEqual(r.rows.map((x) => [x.label, x.customers, x.alerted]), [['Seattle-Tacoma-Bellevue, WA', 73_164, false], ['Sacramento-Roseville-Folsom, CA', 41_291, false]]);
  });

  it('counts alerts of every kind, and always lists an outage that sent one', () => {
    const sent = blackout({ id: 'sent', peakCustomers: 8_000, deliberateNoticeAt: after(90) });
    const r = trackRecord([sent, seattle], [{ id: 's', startedAt: START, members: [], noticeAt: after(20) } satisfies SimultaneousOutage], { unexplainedCustomers: LEVEL });
    assert.equal(r.alerts, 2);
    assert.deepEqual(r.rows.map((x) => [x.id, x.alerted]), [['sent', true], [seattle.id, false]]);
  });

  it('follows the level the owner has set', () => {
    assert.equal(trackRecord([sacramento], [], { unexplainedCustomers: 40_000 }).reached, 1);
  });

  it('still lists large outages when alerts are turned off', () => {
    const r = trackRecord([seattle, small], [], { unexplainedCustomers: 0 });
    assert.equal(r.reached, 0);
    assert.equal(r.rows.length, 1);
  });

  it('is empty with nothing stored', () => {
    assert.deepEqual(trackRecord([], [], { unexplainedCustomers: LEVEL }), { since: undefined, tracked: 0, reached: 0, explained: 0, alerts: 0, rows: [] });
  });
});

describe('when a cause is found', () => {
  const QUIET = { weather: [], reports: [], gusts: [], fires: [], quakes: [], kp: [] };

  it('is stored once, and cleared if the cause no longer stands', () => {
    const first = applyChecks(blackout({ evidence: [gust], resolvedAt: undefined }), QUIET, [], new Date(after(35)));
    assert.equal(first.cause, 'explained');
    assert.equal(first.explainedAt, after(35));
    assert.equal(applyChecks(first, QUIET, [], new Date(after(40))).explainedAt, after(35));
    assert.equal(applyChecks(blackout({ resolvedAt: undefined }), QUIET, [], new Date(after(35))).explainedAt, undefined);
  });
});

describe('summarizeBlackouts', () => {
  const HOUR = 3_600_000;
  const NOW = Date.parse(START) + 100 * HOUR;
  const iso = (ms: number) => new Date(ms).toISOString();

  it('produces byte-for-byte equivalent recentAlerts, trackRecord, SimultaneousBanner props, and openUnknownCount', () => {
    const openUnknown = blackout({ id: 'open-unknown', startedAt: iso(NOW - 2 * HOUR), resolvedAt: undefined, cause: 'unknown', peakCustomers: 60_000, jumpCustomers: 60_000, unexplainedNoticeAt: iso(NOW - HOUR) });
    const openExplained = blackout({ id: 'open-explained', startedAt: iso(NOW - 3 * HOUR), resolvedAt: undefined, cause: 'explained', evidence: [gust], peakCustomers: 70_000, jumpCustomers: 55_000, explainedAt: iso(NOW - 2 * HOUR) });
    const recentClosedAlert = blackout({ id: 'recent-alert', startedAt: iso(NOW - 30 * HOUR), resolvedAt: iso(NOW - 10 * HOUR), cause: 'unknown', peakCustomers: 65_000, unexplainedNoticeAt: iso(NOW - 29 * HOUR) });
    const oldClosedAlert = blackout({ id: 'old-alert', startedAt: iso(NOW - 90 * HOUR), resolvedAt: iso(NOW - 60 * HOUR), cause: 'unknown', peakCustomers: 65_000, unexplainedNoticeAt: iso(NOW - 89 * HOUR) });
    const oldClosedArchive = blackout({ id: 'old-archive', startedAt: iso(NOW - 80 * HOUR), resolvedAt: iso(NOW - 70 * HOUR), cause: 'explained', peakCustomers: 10_000 });
    const simClosedMember = blackout({ id: 'sim-closed-member', startedAt: iso(NOW - 5 * HOUR), resolvedAt: iso(NOW - HOUR), cause: 'unknown', peakCustomers: 25_000 });
    const simRecentClosedMember = blackout({ id: 'sim-recent-member', startedAt: iso(NOW - 30 * HOUR), resolvedAt: iso(NOW - 20 * HOUR), cause: 'unknown', peakCustomers: 25_000 });
    const simOldStoodDownMember = blackout({ id: 'sim-old-member', startedAt: iso(NOW - 90 * HOUR), resolvedAt: iso(NOW - 85 * HOUR), cause: 'explained', peakCustomers: 25_000 });
    const unwatchedOpen = blackout({ id: 'unwatched-open', key: 'metro:41980', label: 'San Juan, PR', startedAt: iso(NOW - HOUR), resolvedAt: undefined, cause: 'unknown', peakCustomers: 80_000, unexplainedNoticeAt: iso(NOW - 30 * 60_000) });

    const allBlackouts = [
      openUnknown,
      openExplained,
      recentClosedAlert,
      oldClosedAlert,
      oldClosedArchive,
      simClosedMember,
      simRecentClosedMember,
      simOldStoodDownMember,
      unwatchedOpen,
    ];

    const outages: SimultaneousOutage[] = [
      { id: 'sim-active', startedAt: iso(NOW - 5 * HOUR), members: ['open-unknown', 'sim-closed-member'], noticeAt: iso(NOW - 4 * HOUR) },
      { id: 'sim-recent', startedAt: iso(NOW - 30 * HOUR), members: ['sim-recent-member'], noticeAt: iso(NOW - 29 * HOUR), restoredAt: iso(NOW - 20 * HOUR), closedAt: iso(NOW - 10 * HOUR) },
      { id: 'sim-old-stood-down', startedAt: iso(NOW - 90 * HOUR), members: ['sim-old-member'], noticeAt: iso(NOW - 89 * HOUR), standDownAt: iso(NOW - 80 * HOUR) },
    ];

    const settings = { unexplainedCustomers: LEVEL };
    const summary = summarizeBlackouts(allBlackouts, outages, settings, NOW);
    const fullVisible = allBlackouts.filter((b) => watched(b.key));

    // Verify excluded archive / old / unwatched records are omitted from summary.active
    const activeIds = new Set(summary.active.map((b) => b.id));
    assert.equal(activeIds.has('old-alert'), false);
    assert.equal(activeIds.has('old-archive'), false);
    assert.equal(activeIds.has('sim-old-member'), false);
    assert.equal(activeIds.has('unwatched-open'), false);
    assert.equal(activeIds.has('open-unknown'), true);
    assert.equal(activeIds.has('open-explained'), true);
    assert.equal(activeIds.has('recent-alert'), true);
    assert.equal(activeIds.has('sim-closed-member'), true);
    assert.equal(activeIds.has('sim-recent-member'), true);

    // 1. trackRecord equivalence
    assert.deepEqual(summary.trackRecord, trackRecord(fullVisible, outages, settings));
    assert.equal(summary.unexplainedCustomers, LEVEL);

    // 2. openUnknownCount equivalence
    assert.equal(summary.openUnknownCount, fullVisible.filter((b) => b.cause === 'unknown' && !b.resolvedAt).length);

    // 3. SimultaneousBanner active & outageDetail equivalence
    const bannerProps = (list: Blackout[]) =>
      outages
        .filter((o) => !o.standDownAt && list.some((b) => o.members.includes(b.id) && !b.resolvedAt))
        .map((o) => outageDetail(o, list));
    assert.deepEqual(bannerProps(summary.active), bannerProps(fullVisible));

    // 4. recentAlerts inputs equivalence (matching app/page.tsx:95-109)
    const latest = (...times: Array<string | undefined>) => times.filter((t): t is string => Boolean(t)).sort().at(-1) ?? '';
    const recent = (...times: Array<string | undefined>) => NOW - Date.parse(latest(...times)) <= RECENT_ALERT_MS;
    const recentIdsAndMembers = (list: Blackout[]) => {
      const out: Array<{ id: string; sentAt: string; memberIds: string[] }> = [];
      for (const b of list) {
        const sentAt = b.unexplainedNoticeAt ?? b.deliberateNoticeAt;
        if (!sentAt) continue;
        if (!b.resolvedAt || recent(sentAt, b.deliberateNoticeAt, b.explainedNoticeAt, b.resolvedAt)) {
          out.push({ id: b.id, sentAt, memberIds: [b.id] });
        }
      }
      for (const o of outages) {
        const members = o.members.flatMap((id) => list.find((b) => b.id === id) ?? []);
        if (!members.length) continue;
        if ((!o.standDownAt && !o.restoredAt) || recent(o.noticeAt, o.standDownAt, o.restoredAt)) {
          out.push({ id: o.id, sentAt: o.noticeAt, memberIds: members.map((m) => m.id) });
        }
      }
      return out.sort((a, b) => b.sentAt.localeCompare(a.sentAt));
    };
    assert.deepEqual(recentIdsAndMembers(summary.active), recentIdsAndMembers(fullVisible));
  });
});
