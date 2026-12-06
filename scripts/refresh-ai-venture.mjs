import {appendFile,readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

const repository = 'pppoooppyyy/neocloud-observatory';
const publicUrl = 'https://pppoooppyyy.github.io/neocloud-observatory/data/ai-venture-funding.json';
const monthUrl = (period) => 'https://agenccy.ai/ai-funding/' + period + '/';
const stages = ['Pre-seed','Seed','Series A','Series B','Series C','Series D+','Growth','Debt','Grant','Other'];
const plain = (html) => html.replace(/<!--[^]*?-->/g,'').replace(/<[^>]*>/g,'').trim();
const usdMillion = (n,unit) => Number(n.replaceAll(',','')) * ({B:1e3,M:1,K:1e-3}[unit]);
const assert = (condition,message) => { if (!condition) throw new Error(message); };

export function parseMonthly(html,period,day) {
  assert(/^\d{4}-(?:0[1-9]|1[0-2])$/.test(period),'Invalid funding month');
  const monthName = new Date(period+'-01T12:00:00Z').toLocaleString('en-US',{month:'long',year:'numeric',timeZone:'UTC'});
  const heading = plain(html.match(/<h1\b[^>]*>([^]*?)<\/h1>/i)?.[1] || '');
  const match = heading.match(/^AI Funding [–—-] ([A-Za-z]+ \d{4}): \$([\d,.]+)([BMK]) across ([\d,]+) rounds$/i);
  assert(match && match[1]===monthName,'Missing or mismatched complete monthly headline for '+period);
  const headlineRounds = Number(match[4].replaceAll(',',''));
  const chart = html.match(/<h2\b[^>]*>By stage<\/h2>[^]*?<svg\b[^>]*>([^]*?)<\/svg>/i)?.[1];
  const counts = new Map();
  for(const [,label,value] of (chart || '').matchAll(/<title>([^:<]+):\s*([\d,]+)<\/title>/g)) {
    assert(stages.includes(label) && !counts.has(label),'Unexpected or repeated funding stage');
    counts.set(label,Number(value.replaceAll(',','')));
  }
  assert(counts.size && [...counts.values()].reduce((a,b)=>a+b,0)===headlineRounds,'Stage totals do not match headline');
  const allHeading = '<h2';
  const sections = html.split(allHeading).slice(1);
  const details = sections.find(s=>plain(s.split('</h2>')[0].replace(/^[^>]*>/,''))==='All '+monthName+' rounds');
  const table = details?.match(/<tbody\b[^>]*>([^]*?)<\/tbody>/i)?.[1];
  const tally = new Map();
  for (const [,row] of (table || '').matchAll(/<tr\b[^>]*>([^]*?)<\/tr>/gi)) {
    const cells = Array.from(row.matchAll(/<td\b[^>]*>([^]*?)<\/td>/gi), x=>plain(x[1]));
    assert(cells[0]?.startsWith(period+'-') && counts.has(cells[2]),'Unrecognized date or stage in monthly detail');
    tally.set(cells[2],(tally.get(cells[2]) || 0)+1);
  }
  assert([...counts].every(([stage,count])=>(tally.get(stage)||0)===count),'Detailed monthly rounds disagree with published stage chart');
  const intro = html.match(/<\/h1>\s*<p\b[^>]*>([^]*?)<\/p>/i)?.[1] || '';
  const median = plain(intro).match(/\bmedian seed round was \$([\d,.]+)([BMK])\b/i);
  const breakdown = (labels) => labels.map(stage=>({stage,rounds:counts.get(stage) || 0}));
  const breakdownCPlus = breakdown(['Series C','Series D+','Growth']);
  const rows = [...breakdown(stages.slice(0,4)),{stage:'Series C+',rounds:breakdownCPlus.reduce((sum,s)=>sum+s.rounds,0)}];
  const ventureRounds = rows.reduce((sum,s)=>sum+s.rounds,0);
  assert(ventureRounds>0,'No classified venture rounds');
  return {period,snapshotDate:day,versionLabel:'来源页 · '+day.slice(5).replace('-','/'),sourceKind:'publisher',
    headlineRounds,headlineUsdBillion:usdMillion(match[2],match[3])/1000,ventureRounds,
    rows:rows.map(row=>({...row,sharePct:Math.round(row.rounds*1000/ventureRounds)/10,
      medianUsdMillion:row.stage==='Seed' && median?usdMillion(median[1],median[2]):null})),
    excluded:breakdown(['Other','Debt','Grant']),breakdownCPlus,sourceUrl:monthUrl(period)};
}

function nextMonth(period) {
  const date=new Date(period+'-01T00:00:00Z');
  date.setUTCMonth(date.getUTCMonth()+1);
  return date.toISOString().slice(0,7);
}

function sameContent(a,b) {
  const {snapshotDate:dateA,versionLabel:versionA,...valuesA}=a;
  const {snapshotDate:dateB,versionLabel:versionB,...valuesB}=b;
  return JSON.stringify(valuesA)===JSON.stringify(valuesB);
}

const sourceGet=(url) => fetch(url,{headers:{'User-Agent':'NeocloudObservatory/1.0 (+https://pppoooppyyy.github.io/neocloud-observatory/)'},signal:AbortSignal.timeout(30000)});

export async function refreshMonthly(data,day,fetcher=sourceGet) {
  const months=data.monthlyStages;
  assert(data.schemaVersion===1 && months?.length,'Missing distribution baseline');
  const latest=months.at(-1).period;
  // Check the last complete period for revisions, and catch up every missed complete period in order.
  for(let period=latest;period<day.slice(0,7);period=nextMonth(period)) {
    const response=await fetcher(monthUrl(period));
    if(response.status===404 && period>latest) break;
    assert(response.ok,'Monthly funding source HTTP '+response.status+' ('+period+')');
    const observation=parseMonthly(await response.text(),period,day);
    const previous=months.findLastIndex(row=>row.period===period && row.sourceKind==='publisher');
    if(previous===-1) months.push(observation);
    else if(!sameContent(months[previous],observation)) months[previous]=observation;
  }
  return data;
}

// The publisher's report index changes slug conventions across editions. Confirm both
// the listed link and its visible report heading. Landing pages do not publish a
// comparable, complete data table for the four historical metrics.
const reportIndex='https://www.cbinsights.com/research/state-of/';
export async function checkQuarterly(data,day,fetcher=sourceGet) {
  const current=new Date(day+'T00:00:00Z');
  current.setUTCMonth(Math.floor(current.getUTCMonth()/3)*3,0);
  const lastQuarter=current.getUTCFullYear()+'-Q'+(Math.floor(current.getUTCMonth()/3)+1);
  const lastReviewed=data.globalVc.at(-1)?.period;
  assert(/^\d{4}-Q[1-4]$/.test(lastReviewed),'Missing reviewed quarterly baseline');
  if(lastReviewed>=lastQuarter) return [];
  const index=await fetcher(reportIndex);
  assert(index.ok,'Cannot check CB Insights release index (HTTP '+index.status+')');
  const indexHtml=await index.text();
  assert(/<h1\b[^>]*>State Of<\/h1>/i.test(indexHtml),'CB Insights returned an unexpected report index');
  const listed=new Set();
  for(const [,href] of indexHtml.matchAll(/href=["']([^"']+\/report\/[^"']+)["']/g)) {
    const url=new URL(href,reportIndex);
    if(url.origin!=='https://www.cbinsights.com' || url.search || url.hash)continue;
    const match=url.pathname.match(/^\/research\/report\/(?:venture-trends|state-of-venture)-(?:q([1-4])-?(\d{2}|\d{4})|(20\d{2}))\/$/i);
    if(!match)continue;
    const year=match[3] || (match[2].length===2?'20'+match[2]:match[2]);
    const period=year+'-Q'+(match[1] || '4');
    if(period>lastReviewed && period<=lastQuarter)listed.add(period+' '+url.href);
  }
  const notices=[];
  for(const edition of [...listed].sort()) {
    const [period,url]=edition.split(' ');
    const id='cb-release-'+period;
    if(!data.sources.some(s=>s.id===id)) {
      const release=await fetcher(url);
      assert(release.ok,'Cannot verify CB Insights release '+period);
      const title=plain((await release.text()).match(/<h1\b[^>]*>([^]*?)<\/h1>/i)?.[1] || '').replace(/&#8217;|&rsquo;|’/g,"'");
      const expected="State of Venture Q"+period.at(-1)+"'"+period.slice(2,4);
      if(title!==expected && !(period.endsWith('Q4') && title==='State of Venture '+period.slice(0,4)))continue;
      data.sources.push({id,label:'CB Insights · '+period+' 季报已发布，分项数据待复核',url});
    }
    notices.push(period+' released. Review the published global quarterly total and YTD mean/median for AI and all venture: '+url+'. Preserve unreported concentration and ex-lab amounts.');
  }
  if(!notices.length)notices.push('No new verified CB Insights report was found through '+lastQuarter+'. Last reviewed global quarter: '+lastReviewed+'.');
  return notices;
}

const githubApi='https://api.github.com/repos/'+repository;
const fileApi=githubApi+'/contents/data/ai-venture-funding.json';
async function publish() {
  assert(process.env.GITHUB_REPOSITORY===repository && process.env.GITHUB_REF==='refs/heads/main','Unexpected repository or branch');
  const token=process.env.GITHUB_TOKEN;
  assert(token && !/[\r\n]/.test(token),'Missing GitHub write token');
  const api=(url,options={})=>fetch(url,{...options,redirect:'error',signal:AbortSignal.timeout(25000),
    headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','Content-Type':'application/json','X-GitHub-Api-Version':'2022-11-28'}});
  const response=await api(fileApi+'?ref=main');
  assert(response.ok,'Cannot read current dataset at main');
  const file=await response.json();
  assert(file.type==='file' && file.encoding==='base64' && /^[a-f0-9]{40}$/.test(file.sha),'Unexpected GitHub blob');
  const original=Buffer.from(file.content,'base64').toString('utf8');
  let data=JSON.parse(original);
  const day=new Date().toISOString().slice(0,10);
  const errors=[];
  try { data=await refreshMonthly(structuredClone(data),day); }
  catch(error) { errors.push(error.message); }
  try {
    const quarterly=structuredClone(data);
    const notices=await checkQuarterly(quarterly,day);
    for(const notice of notices) console.log('::notice::'+notice);
    if(process.env.GITHUB_STEP_SUMMARY && notices.length) {
      await appendFile(process.env.GITHUB_STEP_SUMMARY,'## CB Insights quarterly report check\n\n'+notices.join('\n\n')+'\n');
    }
    data=quarterly;
  } catch(error) { errors.push(error.message); }
  const output=JSON.stringify(data,null,2)+'\n';
  if(original!==output) {
    const updated=await api(fileApi,{method:'PUT',body:JSON.stringify({message:'Update published AI venture funding distribution',
      branch:'main',sha:file.sha,content:Buffer.from(output).toString('base64')})});
    assert(updated.ok,'Dataset commit rejected (HTTP '+updated.status+'); no force write');
  }
  // Built-in Actions token commits do not automatically rebuild a branch-published Pages site.
  // A fresh comparison also repairs a prior transient failure to trigger deployment.
  const page=await fetch(publicUrl+'?verify='+Date.now(),{signal:AbortSignal.timeout(20000)});
  if(!page.ok || await page.text()!==output) {
    const build=await api(githubApi+'/pages/builds',{method:'POST'});
    assert(build.ok,'Cannot request GitHub Pages rebuild (HTTP '+build.status+')');
  }
  console.log('Latest published month: '+data.monthlyStages.at(-1).period+'. '+(original===output?'Dataset unchanged.':'Published data revision.'));
  if(errors.length) throw new Error(errors.join(' | '));
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  if(process.argv.includes('--publish')) await publish();
  else {
    const file=process.argv[2];
    assert(file,'Pass a dataset path or --publish');
    const data=await refreshMonthly(JSON.parse(await readFile(file,'utf8')),new Date().toISOString().slice(0,10));
    await writeFile(file,JSON.stringify(data,null,2)+'\n');
  }
}
