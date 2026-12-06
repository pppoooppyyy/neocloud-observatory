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
