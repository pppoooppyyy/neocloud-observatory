import { test } from 'node:test';
import { collectFunding } from './funding-collectors.ts';
import { collectIndices } from './collectors.ts';
import { mergeSnapshot, validatePatch as validateFundingPatch } from './metrics.ts';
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

test('daily updates leave all GPU indices to the Portal even with a legacy snapshot', async t => {
  const legacy = seed();
  legacy.sources.push({ ...legacy.sources[0], id: 'ornn', name: 'Ornn' });
  legacy.series.push({ ...legacy.series[0], id: 'ornn-h100', provider: 'Ornn', model: 'H100 SXM', sourceId: 'ornn' });
  const current = structuredClone(legacy);
  current.revision++;
  current.sources.shift();
  current.series.shift();
  const requests = [], posts = [];
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(String(url));
    return new Response(null, { status: 503 });
  });
  const report = await runDaily({ token: TOKEN, fetcher: async (url, options) => {
    if (url === SNAPSHOT_URL) return Response.json(posts.length ? current : legacy);
    posts.push(JSON.parse(options.body));
    return posts.length === 1 ? new Response(null, { status: 409 }) : response('partial', 9);
  } });
  assert.equal(posts.length, 2);
  for (const { patch } of posts) {
    assert.equal(Object.hasOwn(patch, 'series'), false);
    assert.ok(!patch.sources?.some(source => source.id === 'official'));
  }
  assert.deepEqual(new Set(report.results.map(r => r.dataset)), new Set(['quotes_tpu', 'nebius_spot', 'credit', 'funding']));
  assert.ok(!requests.some(url => url.includes('ornnai.com') || url.includes('/v1/gpu/')));
});

test('manual index collection requests only Ornn and ignores other sources in old snapshots', async t => {
  const legacy = seed();
  legacy.series.push({ ...legacy.series[0], id: 'ornn-h100', provider: 'Ornn', model: 'H100 SXM', sourceId: 'ornn' });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url);
    return Response.json({ success: true, gpu_type: 'H100 SXM', data: [
      { timestamp: '2026-10-14T05:00:00Z', index_value: 3 },
    ] });
  });
  const result = await collectIndices(legacy);
  assert.deepEqual(requests, ['https://api.ornnai.com/api/gpu/H100%20SXM/index-history']);
  assert.deepEqual(result.series.map(s => s.sourceId), ['ornn']);
  assert.equal(result.updatedCount, 1);
});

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


test('US rankings without explicit sample dates retain the report date, tied ranks and qualified amounts', async () => {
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
  assert.ok(results.some(r=>r.latestDate===published && r.detail.includes('10 个排名成员')));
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


test('restates reviewed automatic rows by stable ID and preserves market articles as cited news', async () => {
  const base='https://news.crunchbase.com';
  const facts=[
    ['11 Companies','11-companies','36a0243b','/venture/november-2026-global-startup-funding-anthropic-ipo-numbers/',50_000],
    ['Plural','plural','2b02469f','/venture/plural-closes-billion-euro-fund-european-ai-robotics-defense-startup-investment/',1100],
    ['Stella & Dot Founder','stella-dot-founder','411d863a','/venture/founder-raises-5m-next-act-ai-marketing-startup-marklo-herrin/',5],
    ['Nurx And Journey Clinical Co-Founders','nurx-and-journey-clinical-co-founders','f81f775a','/venture/nurx-journey-clinical-founders-raise-mental-health-startup-siggy/',6],
    ['Nubank Alum','nubank-alum','c6ea5ca6','/fintech/nubank-alum-colombia-startup-palomma-ai-rental-services/',14]];
  const deals=facts.map(([company,slug,hash,path,amountUsdM])=>({id:`auto-funding-${slug}-${hash}`,sourceId:`funding-source-${hash}`,company,amountUsdM,reportedHeadlineAmountUsdM:amountUsdM,collector:'public_funding_v1',sampleKind:'daily_disclosure'}));
  const sources=facts.map(([, ,hash,path])=>({id:`funding-source-${hash}`,name:'Crunchbase News · Public article',url:base+path}));
  const state={sources,deals,events:[],history:[]};
  const posts=[
    ['counted-overview','Five Startups Raised $20M This Month','<p>Aggregate financing across five startups.</p>'],
    ['numbered-company','500 Startups Raised $20M In New Series B Funding','<p><a href="https://www.crunchbase.com/organization/500-startups">500 Startups</a> raised $20 million in Series B funding.</p>']
  ].map(([slug,title,html])=>({link:`${base}/venture/${slug}/`,date_gmt:'2026-12-03T19:00:00',title:{rendered:title},content:{rendered:html}}));
  const options={now:'2026-12-06T12:00:00Z',fetch:async url=>url.includes('wp-json')?Response.json(posts):new Response('<rss><channel></channel></rss>')};
  const {patch,results}=await collectFunding(state,options);
  assert.match(results.at(-1).detail,/0 条待核披露、3 条市场及基金新闻/);
  assert.equal(validateFundingPatch(patch),null);
  assert.deepEqual(patch.deals.slice(0,5).map(r=>r.id),deals.map(r=>r.id));
  assert.deepEqual(patch.deals.slice(0,5).map(r=>r.company),['11 Companies','Plural','Marklo','Siggy','Palomma']);
  assert.equal(patch.deals[0].status,'not_a_transaction');assert.equal(patch.deals[1].amountBasis,'fund_size');
  assert.equal(patch.deals[4].amountUsdM,10);assert.equal(patch.deals[4].reportedHeadlineAmountUsdM,14);
  assert.equal(patch.deals[5].company,'500 Startups');
  assert.deepEqual(patch.events.map(e=>e.kind).sort(),['funding_fund_close','funding_market_overview','funding_market_overview']);
  assert.equal(patch.history,undefined);
  const again=(await collectFunding({...state,deals:patch.deals,events:patch.events,sources:[...sources,...patch.sources]},options)).patch;
  assert.equal(again.deals,undefined);assert.equal(again.events,undefined);
  const protectedRows=deals.map(r=>({...r,primaryAmountVerified:true}));
  const safe=(await collectFunding({...state,deals:protectedRows},{...options,fetch:async url=>url.includes('wp-json')?Response.json([]):new Response('<rss><channel></channel></rss>')})).patch;
  assert.equal(safe.deals,undefined);assert.equal(safe.events,undefined);
});

test('replays paged rankings, joins reviewed issuer evidence and preserves independent per-metric coverage', async () => {
  const old = seed();
  const original = {date:'2026-10-09',value:17,sourceId:old.sources[0].id};
  const makeSeries = id => ({id,label:id,sourceId:old.sources[0].id,unit:id==='ai_early_count'?'count':'usd_100m',
    metric:id,frequency:'weekly',method:'observation',points:[original]});
  old.history=['us_funding','ai_infra_funding','ai_early_count'].map(makeSeries);
  const manual={date:'2026-12-04',value:123,sourceId:old.sources[0].id};
  old.history[1].points.push(manual);
  const edition='https://news.crunchbase.com/venture/biggest-startup-rounds-cognition-baseten/';
  const makePost=(link,day,title,html)=>({link,date_gmt:day+'T17:00:00',title:{rendered:title},content:{rendered:html}});
  const ranking=makePost(edition,'2026-12-04','The Week’s Biggest Startup Rounds',
    '<p>This is a weekly feature listing the Top 10 announced funding rounds in the U.S. </p>'+
    '<p>1. TerraFirma, $290M, construction: TerraFirma raised $290 million in Series B funding for construction robots.</p>'+
    '<p>2(tied) Cloud B, $200M, AI infrastructure: Cloud B raised over $200 million in Series G funding.</p>'+
    '<p>2(tied) Cloud C, $200M, AI: Cloud C received $200 million in undisclosed financing.</p>'+
    '<p>4. Nuvacore, $200M, AI: Nuvacore secured $200 million in new funding.</p>');
  const newer=makePost('https://news.crunchbase.com/venture/test-terms/','2026-11-20','The Week’s 10 Biggest Funding Rounds',
    '<p>This is a weekly feature listing the Top 10 announced funding rounds in the U.S. </p>'+
    '<p>1. TerraFirma, $290M, construction: TerraFirma received $290 million in new financing.</p>');
  const filler=makePost('https://news.crunchbase.com/venture/other/','2026-11-01','Other news','<p>News</p>');
  const calls=[];
  const options={now:'2026-12-06T12:00:00Z',fetch:async url=>{
    calls.push(url);
    if (url.includes('search=')) return Response.json(url.includes('&page=2')?[ranking,newer]:Array(60).fill(filler));
    return url.includes('wp-json')?Response.json([]):new Response('<rss><channel></channel></rss>');
  }};
  const {patch}=await collectFunding(old,options);
  assert.ok(calls.some(url=>url.includes('page=2')&&url.includes('after=2026-10-02')));
  const merged=mergeSnapshot(old,patch);
  const point=(id,date)=>merged.history.find(s=>s.id===id).points.find(p=>p.date===date);
  const equity=point('us_funding','2026-12-04'),early=point('ai_early_count','2026-12-04');
  assert.equal(equity.value,4.9);
  assert.equal(equity.includedDealIds.length,2);
  assert.equal(equity.lowerBoundDealIds.length,1);
  assert.equal(equity.unresolvedDealIds.length,1);
  assert.equal(early.value,1);
  assert.equal(early.includedDealIds[0],equity.includedDealIds[0]);
  assert.equal(equity.periodBasis,'publication_week');
  assert.equal(equity.periodStart,undefined);
  assert.equal(equity.coverage,'identified_sample');
  assert.equal(equity.observedRankedEvents,4);
  const proposed=merged.deals.find(d=>d.company==='Nuvacore');
  assert.equal(proposed.amountBasis,'commitment');
  assert.equal(proposed.amountQualifier,'greater_than');
  assert.equal(proposed.primaryAmountVerified,false);
  assert.ok(early.excludedDealIds.includes(proposed.id));
  assert.ok(!early.unresolvedDealIds.includes(proposed.id));
  assert.deepEqual(point('ai_infra_funding','2026-12-04'),manual);
  assert.equal(point('ai_early_count','2026-11-20').value,null);
  assert.deepEqual(point('ai_early_count','2026-10-09'),original);
  const company=merged.deals.find(d=>d.id===early.includedDealIds[0]);
  assert.ok(company.primaryAmountVerified);
  assert.equal(company.announcementDate,null);
  assert.equal(company.disclosureUrls.length,3);
  assert.deepEqual(early.evidenceSourceIds.map(id=>merged.sources.find(s=>s.id===id).kind),['official','official']);
  assert.deepEqual((await collectFunding(merged,options)).patch,{});
  company.disclosureUrls=company.disclosureUrls.slice(0,2);
  early.evidenceSourceIds=early.evidenceSourceIds.slice(0,1);
  equity.unresolvedDealIds=[proposed.id];
  equity.periodBasis='source_window';
  equity.periodStart='2026-11-28';
  equity.lowerBoundDealIds=[];
  const repaired=(await collectFunding(merged,options)).patch;
  assert.deepEqual(repaired.deals.map(d=>d.id),[company.id]);
  assert.equal(repaired.deals[0].disclosureUrls.length,3);
  const restored=mergeSnapshot(merged,repaired);
  const restoredPoint=id=>restored.history.find(h=>h.id===id).points.at(-1);
  assert.equal(restoredPoint('us_funding').value,4.9);
  assert.equal(restoredPoint('us_funding').periodStart,undefined);
  assert.equal(restoredPoint('us_funding').periodBasis,'publication_week');
  assert.notDeepEqual(restoredPoint('us_funding').unresolvedDealIds,[proposed.id]);
  assert.equal(restoredPoint('us_funding').lowerBoundDealIds.length,1);
  assert.equal(restoredPoint('ai_early_count').evidenceSourceIds.length,2);
  assert.deepEqual((await collectFunding(restored,options)).patch,{});
});
