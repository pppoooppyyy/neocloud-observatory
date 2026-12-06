const base='https://agenccy.ai/ai-funding/';
const firstFriday='2026-10-16';
const earlyStages=['Seed','Series A','Series B'];
const usLabels=new Set(['United States','United States of America','US','USA','U.S.','U.S.A.','美国','美國']);
const text=html=>html.replace(/<!--[^]*?-->/g,'').replace(/<[^>]*>/g,'').replaceAll('&amp;','&').replaceAll('&nbsp;',' ').trim();
const makeDate=day=>new Date(day+'T00:00:00Z');
const plus=(day,offset)=>new Date(+makeDate(day)+86_400_000*offset).toISOString().slice(0,10);
const dayUrl=day=>base+day.slice(0,7)+'/'+day.slice(8)+'/';
const stageCounts=()=>({Seed:0,'Series A':0,'Series B':0});
const assert=(value,message)=>{if(!value)throw new Error(message)};
const unit={B:1e9,M:1e6,K:1e3,'':1};

function tableRows(html,heading) {
  for(const [,title,section] of html.matchAll(/<h2\b[^>]*>([^]*?)<\/h2>([^]*?)(?=<h2\b|<footer\b|<script\b|$)/gi)) {
    if(text(title)!==heading)continue;
    const table=section.match(/<table\b[^>]*>([^]*?)<\/table>/i)?.[1];
    assert(table,'Missing round table');
    const headers=Array.from((table.match(/<thead\b[^>]*>([^]*?)<\/thead>/i)?.[1] || '').matchAll(/<th\b[^>]*>([^]*?)<\/th>/gi),m=>text(m[1]));
    assert(headers.join('|')==='Date|Company|Stage|Amount|Lead investors|Country|Sector|Src','Unexpected round table columns');
    return Array.from((table.match(/<tbody\b[^>]*>([^]*?)<\/tbody>/i)?.[1] || '').matchAll(/<tr\b[^>]*>([^]*?)<\/tr>/gi),m=>{
      const cells=Array.from(m[1].matchAll(/<td\b[^>]*>([^]*?)<\/td>/gi),c=>text(c[1]));
      assert(cells.length===headers.length,'Incomplete round row');
      return {date:cells[0],company:cells[1],stage:cells[2],amount:cells[3],country:cells[5]};
    });
  }
  return null;
}

export function monthlyDays(html,period) {
  const month=makeDate(period+'-01').toLocaleString('en-US',{timeZone:'UTC',year:'numeric',month:'long'});
  const rows=tableRows(html,'All '+month+' rounds');
  assert(rows?.length && rows.every(r=>r.date.startsWith(period+'-')),'Missing or misdated monthly report');
  const grouped=new Map();
  for(const row of rows) {
    if(!grouped.has(row.date))grouped.set(row.date,[]);
    grouped.get(row.date).push(row);
  }
  return grouped;
}

export function dailyRows(html,day) {
  const name=makeDate(day).toLocaleString('en-US',{timeZone:'UTC',year:'numeric',month:'long',day:'numeric'});
  const title=text(html.match(/<h1\b[^>]*>([^]*?)<\/h1>/i)?.[1] || '');
  const match=title.match(/^AI Funding News, ([A-Za-z]+ \d{1,2}, \d{4}): ([\d,]+) AI funding rounds?\b/i);
  assert(match?.[1]===name,'Missing or mismatched daily headline '+day);
  const total=Number(match[2].replaceAll(',',''));
  const rows=tableRows(html,'Every round announced on this day');
  assert((rows || []).length===total && (rows || []).every(r=>r.date===day),'Incomplete or misdated daily round table '+day);
  return rows || [];
}

// A truncated monthly report is newest first. Complete its boundary day once
// and use dated reports for earlier days. Never sum two overlapping lists.
export async function completeMonthlyLedger(html,period,headlineRounds,fetcher) {
  const month=monthlyDays(html,period);
  const dates=[...month.keys()].sort();
  const boundary=dates[0];
  const visible=[...month.values()].flat();
  assert(visible.length===1000 && headlineRounds>visible.length,'Unexpected monthly ledger cap');
  const rows=visible.filter(row=>row.date>boundary);
  for(let date=period+'-01';date<=boundary;date=plus(date,1)) {
    const response=await fetcher(dayUrl(date));
    assert(response.ok,'Missing daily report '+date);
    const original=dailyRows(await response.text(),date);
    if(date===boundary) {
      const multiplicity=new Map();
      for(const row of original) {
        const key=JSON.stringify(row);
        multiplicity.set(key,(multiplicity.get(key)||0)+1);
      }
      for(const row of month.get(date)) {
        const key=JSON.stringify(row);
        assert(multiplicity.get(key)>0,'Monthly boundary no longer reconciles on '+date);
        multiplicity.set(key,multiplicity.get(key)-1);
      }
    }
    rows.push(...original);
  }
  assert(rows.length===headlineRounds,'Monthly headline '+headlineRounds+'; verified ledger '+rows.length);
  return rows;
}

function aggregateDay(day,rows) {
  const byStage=stageCounts();
  let publishedDollars=0,disclosedAmountRounds=0;
  for(const row of rows) {
    if(!usLabels.has(row.country) || !earlyStages.includes(row.stage))continue;
    byStage[row.stage]++;
    if(/^(?:undisclosed|not disclosed|—)$/i.test(row.amount))continue;
    const amount=row.amount.match(/^\$([\d,.]+)([BMK]?)$/);
    assert(amount,'Unexpected amount unit on '+day);
    publishedDollars+=Math.round(Number(amount[1].replaceAll(',',''))*unit[amount[2]]);
    disclosedAmountRounds++;
  }
  return {byStage,publishedDollars,disclosedAmountRounds};
}
function compareRows(rows) {
  // The published ledgers occasionally revise a country, phase or amount on different days.
  return rows.map(r=>[r.stage,r.amount,r.country].join('|')).sort().join('\n');
}
function aggregateWeek(end,days) {
  const byStage=stageCounts();
  let publishedDollars=0,disclosedAmountRounds=0;
  for(const entry of days) {
    for(const stage of earlyStages)byStage[stage]+=entry.summary.byStage[stage];
    publishedDollars+=entry.summary.publishedDollars;
    disclosedAmountRounds+=entry.summary.disclosedAmountRounds;
  }
  const observations=days.map(({date,totalRounds,sourceUrl})=>({date,totalRounds,sourceUrl}));
  return {periodStart:plus(end,-6),date:end,value:Object.values(byStage).reduce((a,b)=>a+b,0),
    stageCounts:byStage,disclosedAmountRounds,disclosedUsdM:disclosedAmountRounds?publishedDollars/1e6:null,days:observations};
}

export async function refreshWeekly(existing,day,fetcher) {
  // Use only US-publisher days that have ended. A Friday report can change intraday.
  const yesterday=plus(day,-1);
  const end=plus(yesterday,-((makeDate(yesterday).getUTCDay()+2)%7));
  const points=new Map((existing?.points || []).map(p=>[p.date,p]));
  const gaps=new Map((existing?.gaps || []).map(p=>[p.date,p]));
  const months=new Map();
  const warnings=[];
  async function month(period) {
    if(!months.has(period))months.set(period,(async()=>{
      const r=await fetcher(base+period+'/');
      assert(r.ok,'Monthly HTTP '+r.status);
      return monthlyDays(await r.text(),period);
    })().catch(()=>new Map())); // The original dated reports are sufficient if the monthly ledger has not published.
    return months.get(period);
  }
  async function observe(date) {
    const dateUrl=dayUrl(date);
    const [monthly,response]=await Promise.all([month(date.slice(0,7)),fetcher(dateUrl)]);
    assert(response.ok,'Daily HTTP '+response.status+' for '+date);
    const daily=dailyRows(await response.text(),date);
    const monthRows=monthly.get(date);
    const aligned=monthRows && compareRows(monthRows)===compareRows(daily);
    const rows=aligned?monthRows:daily;
    return {date,totalRounds:rows.length,sourceUrl:dateUrl,summary:aggregateDay(date,rows)};
  }
  for(let friday=firstFriday;friday<=end;friday=plus(friday,7)) {
    if(points.has(friday) && friday<plus(end,-14) && !gaps.has(friday))continue;
    const days=[],missingDays=[];
    const dates=Array.from({length:7},(_,i)=>plus(friday,i-6));
    for(let i=0;i<dates.length;i+=3) {
      await Promise.all(dates.slice(i,i+3).map(async date=>{
        try {
          days.push(await observe(date));
        } catch(error) {missingDays.push(date);warnings.push(date+': '+error.message);}
      }));
    }
    if(missingDays.length) {
      // Keep a previously validated full week through an outage. An unseen week stays a gap.
      if(!points.has(friday))gaps.set(friday,{periodStart:dates[0],date:friday,missingDays:missingDays.sort()});
      continue;
    }
    gaps.delete(friday);
    points.set(friday,aggregateWeek(friday,days.sort((a,b)=>a.date.localeCompare(b.date))));
  }
  return {series:{id:'agenccy_us_early_count',sourceUrl:base,points:[...points.values()].sort((a,b)=>a.date.localeCompare(b.date)),
    gaps:[...gaps.values()].sort((a,b)=>a.date.localeCompare(b.date))},warnings};
}
