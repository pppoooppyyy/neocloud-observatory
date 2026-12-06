import { test } from 'node:test';
import { collectFunding } from './funding-collectors.ts';
import { validatePatch as validateFundingPatch } from './metrics.ts';
import assert from 'node:assert/strict';
import { runDaily, SNAPSHOT_URL, UPDATE_URL } from '../scripts/collect-daily.mjs';

const NOW = '2026-10-15T02:00:00Z';
const TOKEN = 'test-only-monitor-token';
function seed() {
  return { version: 1, revision: 7, updatedAt: '2026-10-14T02:00:00Z',
    schedule: { time: '10:00', timezone: 'Asia/Taipei', enabled: true },
    sources: [{ id: 'official', name: 'Public source', url: 'https://example.com/pricing', kind: 'official' }],
    series: [{ id: 'gpu', label: 'GPU', provider: 'Example', model: 'H100', unit: 'usd_per_gpu_hour', region: 'global', market: 'index', aggregation: 'mean', sourceId: 'official', points: [{ date: '2026-10-14', value: 2 }] }],
    quotes: [], deals: [], bonds: [], events: [], history: [], runs: [],
  };
}
function observations() {
  return { patch: { series: [{ ...seed().series[0], points: [{ date: '2026-10-14', value: 3 }, { date: '2026-10-15', value: 4 }] }] }, results: [{ source: 'Example', dataset: 'gpu', status: 'success', latestDate: '2026-10-15', detail: 'Observed current value' }] };
}
function response(status = 'success', revision = 8) {
  return Response.json({ status, revision, summary: 'Saved public observations' });
}
const baseOptions = { token: TOKEN, now: () => new Date(NOW), collector: async () => observations() };

test('submits expected revision and dates, sends token only to the fixed machine endpoints', async () => {
  const calls = [];
  const report = await runDaily({ ...baseOptions, fetcher: async (url, options) => {
    calls.push({ url, options });
    return url === SNAPSHOT_URL ? Response.json(seed()) : response();
  } });
  assert.equal(report.status, 'success');
  assert.equal(report.revision, 8);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[1].url, UPDATE_URL);
  assert.equal(calls[1].options.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[1].options.redirect, 'error');
  const body = JSON.parse(calls[1].options.body);
  assert.deepEqual(Object.keys(body), ['expectedRevision', 'patch', 'results', 'startedAt']);
  assert.equal(body.expectedRevision, 7);
  assert.equal(body.startedAt, new Date(NOW).toISOString());
  assert.equal(JSON.stringify(report).includes(TOKEN), false);
});

test('409 rebases against the latest snapshot and protects concurrent analyst corrections', async () => {
  const revised = seed(); revised.revision = 8; revised.series[0].points[0].value = 99;
  const posts = []; let reads = 0, collects = 0;
  const report = await runDaily({ ...baseOptions, collector: async () => { collects++; return observations(); }, fetcher: async (url, options) => {
    if (url === SNAPSHOT_URL) return Response.json(++reads === 1 ? seed() : revised);
    posts.push(JSON.parse(options.body));
    return posts.length === 1 ? Response.json({ error: 'conflict' }, { status: 409 }) : response('success', 9);
  } });
  assert.equal(collects, 1);
  assert.equal(reads, 2);
  assert.equal(report.retries, 1);
  assert.equal(posts[1].expectedRevision, 8);
  assert.deepEqual(posts[1].patch.series[0].points, [{ date: '2026-10-15', value: 4 }]);
});

test('three conflict retries are bounded and never recollect', async () => {
  let posts = 0, reads = 0, collects = 0;
  await assert.rejects(runDaily({ ...baseOptions, collector: async () => { collects++; return observations(); }, fetcher: async url => {
    if (url === SNAPSHOT_URL) { const data = seed(); data.revision += reads++; return Response.json(data); }
    posts++; return Response.json({}, { status: 409 });
  } }), /3 次重试/);
  assert.equal(posts, 4);
  assert.equal(reads, 4);
  assert.equal(collects, 1);
});

test('HTTP 200 partial status is accepted and preserves per-source failures', async () => {
  const collected = observations(); collected.results.push({ source: 'Unavailable', status: 'error', detail: 'HTTP 403; prior date retained' });
  const report = await runDaily({ ...baseOptions, collector: async () => collected, fetcher: async url => url === SNAPSHOT_URL ? Response.json(seed()) : response('partial') });
  assert.equal(report.status, 'partial');
  assert.equal(report.results[1].status, 'error');
});

test('missing secret stops before any network or collection work', async () => {
  let calls = 0;
  await assert.rejects(runDaily({ ...baseOptions, token: '', fetcher: async () => { calls++; } }), /NEOCLOUD_SYNC_TOKEN/);
  assert.equal(calls, 0);
});

test('non-409 failure does not retry or expose the server response body', async () => {
  let posts = 0;
  await assert.rejects(runDaily({ ...baseOptions, fetcher: async url => {
    if (url === SNAPSHOT_URL) return Response.json(seed());
    posts++; return Response.json({ error: `do not print ${TOKEN}` }, { status: 401 });
  } }), error => error.message.includes('HTTP 401') && !error.message.includes(TOKEN));
  assert.equal(posts, 1);
});

test('invalid snapshot and invalid collected fields are rejected before writing', async () => {
  let posts = 0;
  const fetcher = async url => { if (url === SNAPSHOT_URL) return Response.json(seed()); posts++; return response(); };
  await assert.rejects(runDaily({ ...baseOptions, collector: async () => ({ patch: { schedule: { enabled: false } }, results: [] }), fetcher }), /不允许/);
  assert.equal(posts, 0);
  await assert.rejects(runDaily({ ...baseOptions, fetcher: async () => Response.json({ revision: 7, sources: [] }) }), /必要数据数组/);
});

test('unconfirmed HTTP 200 response cannot be reported as a saved revision', async () => {
  await assert.rejects(runDaily({ ...baseOptions, fetcher: async url => url === SNAPSHOT_URL ? Response.json(seed()) : response('success', 7) }), /未确认新的快照修订/);
});


test('US rankings without source dates retain reported deals, tied ranks and qualified amounts without creating a weekly total', async () => {
  const articleUrl = 'https://news.crunchbase.com/venture/weekly-sample/';
  const published = '2026-12-04';
  const ranks = ['1 (tied).','1 (tied).','3.','4.','5.','6. (tied)','6. (tied)','8 (tied).','8 (tied).','10.'];
  const names = ranks.map((_,i) => `Example ${i+1}`);
  const html = '<p>This is a weekly feature that runs down the week’s Top 10 announced funding rounds in the U.S. </p>' +
    ranks.map((rank,i)=>`<p><strong>${rank} <a>${names[i]}</a>, $10M, AI infrastructure:</strong> ${names[i]} raised ${i===1?'over ':''}$10 million in ${i===8?'equity and debt financing':'Series G funding'}.</p>`).join('');
  const post = {link:articleUrl,date_gmt:published+'T18:00:00',title:{rendered:'The Week’s 10 Biggest Funding Rounds: Sample'},content:{rendered:html}};
  const fakeFetch = async url => url.includes('wp-json') ? Response.json([post]) : new Response('<rss><channel></channel></rss>');
  const previous = {id:'official-existing',company:names[0],amountUsdM:10,sourceId:'known',announcementDate:'2026-12-02',primaryAmountVerified:true,transactionType:'primary_equity'};
  const oldRound = {...previous,id:'earlier-round',company:names[1],announcementDate:'2026-09-01'};
  const state = {sources:[{id:'known',url:'https://example.com/release'}],deals:[previous,oldRound],events:[],history:[]};
  const options = {fetch:fakeFetch,now:'2026-12-06T12:00:00Z'};
  const {patch,results} = await collectFunding(state,options);
  assert.equal(validateFundingPatch(patch),null);
  assert.equal(patch.deals.length,9);
  assert.equal(patch.history,undefined);
  assert.deepEqual(patch.deals.map(r=>r.sampleRank),[1,3,4,5,6,6,8,8,10]);
  assert.equal(patch.deals[0].amountQualifier,'greater_than');
  const mixed = patch.deals.find(row=>row.company===names[8]);
  assert.equal(mixed.transactionType,'mixed');
  assert.ok(patch.deals.every(r=>r.reportDate===published && r.dateBasis==='report_date' && r.announcementDate===null && r.sourceWindowStart===null && r.sourceWindowEnd===null && !r.includeInNewEquity && !r.primaryAmountVerified));
  assert.ok(results.some(r=>r.latestDate===published && r.detail.includes('10 条融资披露')));
  const next = {...state,sources:[...state.sources,...patch.sources],deals:[...state.deals,...patch.deals]};
  assert.equal((await collectFunding(next,options)).patch.deals,undefined);
  mixed.transactionType = 'debt';
  const updated = (await collectFunding(next,options)).patch.deals;
  assert.equal(updated.length,1);
  assert.equal(updated[0].id,mixed.id);
  assert.equal(updated[0].transactionType,'mixed');
  const foreign = {...post,content:{rendered:html.replace('in the U.S.', 'across Europe.')}};
  const other = await collectFunding(state,{...options,fetch:async url=>url.includes('wp-json')?Response.json([foreign]):new Response('<rss><channel></channel></rss>')});
  assert.equal(other.patch.deals,undefined);
});
