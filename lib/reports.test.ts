import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { NewsItem } from './causes/news.ts';
import { metroByCbsa } from './registry.ts';
import { findReports, largeReports, reportedSize, type ReportsDoc } from './reports.ts';

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 10, 10, 6);
const HOUSTON = '26420';
const houston = metroByCbsa.get(HOUSTON)!;
const story = (title: string, source = 'khou.com', hoursAgo = 1, state = 'TX'): NewsItem => ({ at: NOW - hoursAgo * HOUR, source, url: `https://${source}/${encodeURIComponent(title)}`, title, places: [{ name: 'Houston', state, lat: 29.76, lon: -95.37 }] });
const BIG = 'More than 120,000 without power in Houston after sudden outage';

describe('reportedSize', () => {
  it('reads counts written as digits, with K, or in words', () => {
    assert.equal(reportedSize('More than 120,000 without power in Houston'), 120_000);
    assert.equal(reportedSize('50000 customers without power in Houston'), 50_000);
    assert.equal(reportedSize('Outage leaves 85K customers in the dark'), 85_000);
    assert.equal(reportedSize('1.2 million lose power across Harris County'), 1_200_000);
    assert.equal(reportedSize('Tens of thousands without power in Houston'), 20_000);
    assert.equal(reportedSize('Massive blackout hits downtown Houston'), 20_000);
  });

  it('ignores years, dollar amounts, bare decimals, small counts and headlines that give no size', () => {
    assert.equal(reportedSize('Houston power outage: what we know'), 0);
    assert.equal(reportedSize('Remembering the 2021 Houston blackout'), 0);
    assert.equal(reportedSize('Outage costs reach $50,000 in Houston'), 0);
    assert.equal(reportedSize('Utility fined $250,000 after Houston blackout'), 0);
    assert.equal(reportedSize('Storm causes $2 million in damages to Houston power lines'), 0);
    assert.equal(reportedSize('Repairs estimated at USD 1.5 million after blackout'), 0);
    assert.equal(reportedSize('Utility gets $500K grant for Houston grid'), 0);
    assert.equal(reportedSize('$2 million in storm damage as 35,000 lose power in Houston'), 35_000);
    assert.equal(reportedSize('Frequency reading 12345.67 recorded during outage'), 0);
    assert.equal(reportedSize('Crash knocks out power to 1,200 homes'), 1_200);
    assert.equal(reportedSize('Thousands without power in Houston'), 0);
  });
});

describe('largeReports', () => {
  const found = (...items: NewsItem[]) => largeReports(houston, items, NOW).length;

  it('keeps a recent story that names the metro and gives a large count', () => {
    assert.equal(found(story(BIG)), 1);
  });

  it('drops small outages, old stories, and stories about somewhere else', () => {
    assert.equal(found(story('Crash knocks out power to 1,200 homes in Houston')), 0);
    assert.equal(found(story(BIG, 'khou.com', 7)), 0);
    assert.equal(found(story('More than 120,000 without power in Miami after sudden outage', 'wsvn.com', 1, 'FL')), 0);
  });

  it('needs the place in the headline, not just a story placed nearby', () => {
    assert.equal(found(story('More than 120,000 without power after sudden outage')), 0);
  });
});

describe('findReports', () => {
  const blind = [{ cbsa: HOUSTON, coverage: 0.12 }];
  const quiet = async () => ({ checked: ['storm warnings', 'wildfires'] });
  const run = (doc: ReportsDoc, items: NewsItem[], at = NOW, causes: Parameters<typeof findReports>[4] = quiet) => findReports(doc, blind, { through: at, items }, new Date(at), causes);
  const two = [story(BIG), story('Houston outage: 120,000 customers lose power at once', 'click2houston.com')];

  it('counts a single outlet, since waiting for a second halved what the replay caught', async () => {
    const { events } = await run({}, [story(BIG)]);
    assert.match(events[0].detail, /^khou\.com reports a large outage here/);
  });

  it('sends one notice when nothing ordinary explains it, however many stories follow', async () => {
    const first = await run({}, two);
    assert.equal(first.events.length, 1);
    const [event] = first.events;
    assert.equal(event.kind, 'reported');
    assert.match(event.detail, /2 outlets report a large outage here, where GridAlert can read only 12% of customers/);
    assert.match(event.detail, /from the news, not measured/);
    assert.match(event.detail, /No storm warnings or wildfires found\./);
    const again = await run(first.doc, [...two, story('Houston blackout: 150,000 still out', 'chron.com', 0)], NOW + HOUR);
    assert.deepEqual(again.events, []);
  });

  it('says nothing when a storm explains it, and does not ask again', async () => {
    let asked = 0;
    const storm = async () => (++asked, { strong: 'Severe Thunderstorm Warning, Harris County, TX', checked: ['storm warnings'] });
    const first = await run({}, two, NOW, storm);
    assert.deepEqual(first.events, []);
    assert.match(first.doc[HOUSTON].explainedBy!, /Thunderstorm/);
    await run(first.doc, two, NOW + HOUR / 4, storm);
    assert.equal(asked, 1);
  });

  it('waits half an hour for storm warnings it cannot read, then sends and says so', async () => {
    const unread = async () => ({ checked: ['wildfires'] });
    const first = await run({}, two, NOW, unread);
    assert.deepEqual(first.events, []);
    const later = await run(first.doc, two, NOW + HOUR / 2, unread);
    assert.match(later.events[0].detail, /Storm warnings couldn't be read, so a storm isn't ruled out\./);
  });

  it('starts afresh a day later', async () => {
    const first = await run({}, two);
    const next = await run(first.doc, [story(BIG, 'khou.com', 0), story(BIG + ' again', 'chron.com', 0)].map((s) => ({ ...s, at: NOW + 25 * HOUR })), NOW + 25 * HOUR);
    assert.equal(next.events.length, 1);
  });

  it('leaves metros that can be seen alone', async () => {
    assert.deepEqual((await findReports({}, [], { through: NOW, items: two }, new Date(NOW), quiet)).events, []);
  });

  it('passes relevant grid operators for the metro into cause checks', async () => {
    const seen: Array<{ areaOps: string[]; argOps: string[] }> = [];
    const spy: Parameters<typeof findReports>[4] = async (area, _states, _stations, operators) => {
      seen.push({ areaOps: [...(area.operators ?? [])], argOps: operators });
      return { checked: ['storm warnings', 'grid operator notices'] };
    };
    const nolaStory: NewsItem = { at: NOW - HOUR, source: 'wwltv.com', url: 'https://wwltv.com/1', title: '100,000 without power in New Orleans', places: [{ name: 'New Orleans', state: 'LA', lat: 29.95, lon: -90.07 }] };
    const phxStory: NewsItem = { at: NOW - HOUR, source: 'azcentral.com', url: 'https://azcentral.com/1', title: '100,000 without power in Phoenix', places: [{ name: 'Phoenix', state: 'AZ', lat: 33.45, lon: -112.07 }] };
    await findReports({}, [{ cbsa: '35380', coverage: 0.1 }, { cbsa: '38060', coverage: 0.1 }], { through: NOW, items: [nolaStory, phxStory] }, new Date(NOW), spy);
    assert.deepEqual(seen, [
      { areaOps: ['MISO'], argOps: ['MISO'] },
      { areaOps: [], argOps: [] },
    ]);
  });
});
