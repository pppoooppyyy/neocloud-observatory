import test from 'node:test';
import assert from 'node:assert/strict';
import {parseMonthly,refreshMonthly} from '../scripts/refresh-ai-venture.mjs';

function monthly(name='November 2026',period='2026-11',amount='350M',median='The median seed round was $250K.') {
  const count={'Pre-seed':1,Seed:2,'Series D+':1,Growth:1,Grant:1};
  const chart=Object.entries(count).map(([s,n])=>'<g><title>'+s+': '+n+'</title></g>').join('');
  const rows=Object.entries(count).flatMap(([s,n])=>Array(n).fill('<tr><td>'+period+'-03</td><td>Name</td><td>'+s+'</td><td>Undisclosed</td></tr>')).join('');
  return '<h1>AI Funding — '+name+': $'+amount+' across 6 rounds</h1><p>'+median+'</p>'+
    '<h2>By stage</h2><svg>'+chart+'</svg><h2>All '+name+' rounds</h2><table><tbody>'+rows+'</tbody></table>';
}
test('only disclosed amounts enter the dataset, Series C+ uses three classified stages',()=>{
  const result=parseMonthly(monthly(),'2026-11','2026-12-06');
  assert.equal(result.headlineUsdBillion,.35);
  assert.equal(result.ventureRounds,5);
  assert.deepEqual(result.rows.map(s=>s.rounds),[1,2,0,0,2]);
  assert.deepEqual(result.rows.map(s=>s.medianUsdMillion),[null,.25,null,null,null]);
  assert.equal(result.rows[4].sharePct,40);
  assert.equal(parseMonthly(monthly(undefined,undefined,undefined,''),'2026-11','2026-12-06').rows[1].medianUsdMillion,null);
});
test('rejects source layout changes, partial tables, unknown stages, wrong period, and incomplete totals',()=>{
  const html=monthly();
  for(const incorrect of [html.replaceAll('By stage','By sector'),html.replace('<td>Seed</td>','<td>Growth</td>'),
    html.replace('Growth: 1','Pre-IPO: 1'),html.replace('November 2026','October 2026'),html.replace('across 6','across 7')])
    assert.throws(()=>parseMonthly(incorrect,'2026-11','2026-12-06'));
});
test('preserves the supplied chart, previous months and check dates on unchanged observations; stops at unpublished months',async()=>{
  const first=parseMonthly(monthly(),'2026-11','2026-12-06');
  const initial={schemaVersion:1,monthlyStages:[{...first,sourceKind:'provided-chart'},first]};
  const urls=[];
  const checked=await refreshMonthly(initial,'2027-02-05',async(url)=>{
    urls.push(url);
    if(url.includes('2026-11'))return new Response(monthly());
    if(url.includes('2026-12'))return new Response(monthly('December 2026','2026-12','1.2B'));
    return new Response(null,{status:404});
  });
  assert.equal(checked.monthlyStages.length,3);
  assert.equal(checked.monthlyStages[0].sourceKind,'provided-chart');
  assert.equal(checked.monthlyStages[1].snapshotDate,'2026-12-06');
  assert.equal(checked.monthlyStages[2].period,'2026-12');
  assert.equal(checked.monthlyStages[2].headlineUsdBillion,1.2);
  assert.equal(urls.length,3);
  const revised=await refreshMonthly(checked,'2027-01-20',async()=>new Response(monthly('December 2026','2026-12','1.3B')));
  assert.equal(revised.monthlyStages.length,3);
  assert.equal(revised.monthlyStages[2].snapshotDate,'2027-01-20');
});

import {checkQuarterly} from '../scripts/refresh-ai-venture.mjs';
test('Q4 full-year reports are identified by official link and edition; unpublished quarterly values do not advance',async()=>{
  const data={globalVc:[{period:'2026-Q3',totalUsdBillion:187.2}],sources:[]};
  const archive='<h1>State Of</h1><a href="/research/report/venture-trends-2026/">Report</a><a href="https://example.org/research/report/venture-trends-2026/">Copy</a>';
  const calls=[];
  const get=async url=>{calls.push(url);return new Response(url.includes('/state-of/')?archive:'<h1>State of Venture 2026</h1>')};
  assert.deepEqual(await checkQuarterly(data,'2026-12-06',get),[]);
  assert.equal(calls.length,0);
  const notices=await checkQuarterly(data,'2027-01-06',get);
  assert.equal(calls.length,2);
  assert.equal(data.sources.length,1);
  assert.equal(data.sources[0].url,'https://www.cbinsights.com/research/report/venture-trends-2026/');
  assert.match(notices[0],/2026-Q4 released/);
  assert.deepEqual(data.globalVc,[{period:'2026-Q3',totalUsdBillion:187.2}]);
  await checkQuarterly(data,'2027-01-07',get);
  assert.equal(data.sources.length,1);
});
test('a publisher redirect to general research never passes for a quarterly release',async()=>{
  const data={globalVc:[{period:'2026-Q2'}],sources:[]};
  const index='<h1>State Of</h1><a href="/research/report/state-of-venture-q326/">Report</a>';
  await checkQuarterly(data,'2026-11-01',async url=>new Response(url.includes('/state-of/')?index:'<h1>Research</h1>'));
  assert.deepEqual(data.sources,[]);
});

import {completeMonthlyLedger,dailyRows,refreshWeekly} from '../scripts/agenccy-weekly.mjs';
const columns=['Date','Company','Stage','Amount','Lead investors','Country','Sector','Src'];
function ledger(rows) {
  return '<table><thead><tr>'+columns.map(c=>'<th>'+c+'</th>').join('')+'</tr></thead><tbody>'+
    rows.map(c=>'<tr>'+[c.date,c.company,c.stage,c.amount,'',c.country,'AI','Source'].map(v=>'<td>'+v+'</td>').join('')+'</tr>').join('')+'</tbody></table>';
}
function dated(date,rows,declared=rows.length) {
  const name=new Date(date+'T00:00Z').toLocaleString('en-US',{timeZone:'UTC',month:'long',day:'numeric',year:'numeric'});
  return '<h1>AI Funding News, '+name+': '+declared+' AI funding rounds, $0 disclosed</h1><h2>Every round announced on this day</h2>'+ledger(rows);
}
function round(date,stage,country,amount,company='issuer') {return {date,stage,country,amount,company};}
test('a complete seven-day sample includes US-language aliases and undisclosed deals, excludes pre-seed/unknown country and counts zero days',async()=>{
  const day='2026-10-16';
  const rows=[round(day,'Seed','美國','$150K'),round(day,'Series A','United States','Undisclosed'),
    round(day,'Pre-seed','United States','$4M'),round(day,'Series B','','$1M'),round(day,'Series B','United States','$2M')];
  const read=async url=>{
    const m=url.match(/(\d{4}-\d{2})\/(\d{2})\/$/);
    if(!m)return new Response(null,{status:404});
    const d=m[1]+'-'+m[2];
    return new Response(dated(d,d===day?rows:[]));
  };
  const {series,warnings}=await refreshWeekly(null,'2026-10-17',read);
  assert.deepEqual(warnings,[]);
  assert.deepEqual(series.points[0].stageCounts,{Seed:1,'Series A':1,'Series B':1});
  assert.deepEqual([series.points[0].days.length,series.points[0].value,series.points[0].disclosedAmountRounds,series.points[0].disclosedUsdM],[7,3,2,2.15]);
  assert.equal(series.points[0].days[0].sourceUrl,'https://agenccy.ai/ai-funding/2026-10/10/');
  assert.equal((await refreshWeekly(null,'2026-10-16',read)).series.points.length,0);
});
test('incomplete days are not zeros, past gaps retry, and previous validated points survive an outage',async()=>{
  const read=async url=>{
    const m=url.match(/(\d{4}-\d{2})\/(\d{2})\/$/);
    if(!m)return new Response(null,{status:404});
    return new Response(dated(m[1]+'-'+m[2],[]));
  };
  const failOne=async url=>url.endsWith('/15/')?new Response(null,{status:404}):read(url);
  const first=await refreshWeekly(null,'2026-10-17',failOne);
  assert.deepEqual(first.series.gaps[0].missingDays,['2026-10-15']);
  assert.deepEqual(first.series.points,[]);
  const retry=await refreshWeekly(first.series,'2026-10-17',read);
  assert.deepEqual(retry.series.gaps,[]);
  assert.equal(retry.series.points[0].disclosedUsdM,null);
  assert.deepEqual((await refreshWeekly(retry.series,'2026-10-17',failOne)).series,retry.series);
  assert.throws(()=>dailyRows(dated('2026-10-15',[],2),'2026-10-15'));
});
test('daily report verifies a separately published monthly ledger and fills a truncated day without extrapolation',async()=>{
  const date='2026-10-01', rec=i=>round(date,'Seed','United States','$1M','Company '+i);
  const rows=Array.from({length:1002},(_,i)=>rec(i));
  const html='<h1>AI Funding — October 2026: $1B across 1002 rounds</h1><p>In October 2026, we tracked 1002 AI funding rounds totalling $1B in disclosed capital.</p>'+
    '<h2>By stage</h2><svg><title>Seed: 1000</title></svg><h2>All October 2026 rounds</h2>'+ledger(rows.slice(0,1000));
  const complete=await completeMonthlyLedger(html,'2026-10',1002,async()=>new Response(dated(date,rows)));
  assert.equal(parseMonthly(html,'2026-10','2026-12-06',complete).ventureRounds,1002);
  await assert.rejects(completeMonthlyLedger(html,'2026-10',1002,async()=>new Response(dated(date,rows.slice(0,1001)))),/headline 1002; verified ledger 1001/);
  const bad=[{...rows[0],company:'different'},...rows.slice(1)];
  await assert.rejects(completeMonthlyLedger(html,'2026-10',1002,async()=>new Response(dated(date,bad))),/boundary/);
});
test('an unreleased or irreconcilable month does not block the following complete report and retries next time',async()=>{
  const first=parseMonthly(monthly(),'2026-11','2026-12-06');
  const data={schemaVersion:1,monthlyStages:[first]};
  const get=async url=>url.includes('2026-11')?new Response(monthly()):
    url.includes('2026-12')?new Response(null,{status:404}):new Response(monthly('January 2027','2027-01'));
  const updated=await refreshMonthly(data,'2027-02-04',get);
  assert.deepEqual(updated.monthlyStages.map(m=>m.period),['2026-11','2027-01']);
  assert.equal(updated.monthlyGaps[0].period,'2026-12');
  const retry=await refreshMonthly(updated,'2027-02-05',async url=>url.includes('2026-12')?new Response(monthly('December 2026','2026-12')):get(url));
  assert.deepEqual(retry.monthlyStages.map(m=>m.period),['2026-11','2026-12','2027-01']);
  assert.deepEqual(retry.monthlyGaps,[]);
});
