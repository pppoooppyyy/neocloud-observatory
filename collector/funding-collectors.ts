import type { Row, Snapshot, Source } from './types';

// Public, bounded discovery. No credentials, Node APIs, scraped search engines,
// inferred exchange rates, or arbitrary URLs supplied by a stored snapshot.
export const FUNDING_FEEDS = {
  crunchbase: 'https://news.crunchbase.com/feed/',
  venture: 'https://www.prnewswire.com/rss/financial-services-latest-news/venture-capital-list.rss',
  financing: 'https://www.prnewswire.com/rss/financial-services-latest-news/financing-agreements-list.rss',
};
const MAX_BYTES = 2_000_000, TIMEOUT_MS = 12_000;
const HOSTS = new Set(['news.crunchbase.com', 'www.prnewswire.com']);
type Article = { title: string; url: string; publishedAt: string; html: string; issuer?: string; kind: 'crunchbase' | 'release'; fullText?: boolean };
type Result = { source: string; status: string; detail: string; sourceUrl?: string; latestDate?: string; observedAt: string };
type Options = { fetch?: typeof fetch; now?: string; lookbackDays?: number };
type Window = { start: string; end: string };

function entities(value: string): string {
  const named: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”' };
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (all, code: string) => {
    if (code[0] !== '#') return named[code.toLowerCase()] ?? all;
    const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
  });
}
function plain(html: string): string {
  return entities(html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}
function canonical(url: string): string {
  try { const u = new URL(entities(url)); u.hash = ''; u.search = ''; return u.href.replace(/\/$/, ''); } catch { return ''; }
}
function safeUrl(value: string): boolean {
  try { const u = new URL(value); return u.protocol === 'https:' && HOSTS.has(u.hostname) && !u.username && !u.password && !u.port; } catch { return false; }
}
function identity(value: string): string { return value.normalize('NFKC').toLowerCase().replace(/\b(?:incorporated|inc|ltd|llc|corp|corporation)\b/g, '').replace(/[^a-z0-9]/g, ''); }
function slug(value: string): string { return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80); }
function hash(value: string): string { let h = 2166136261; for (const c of value) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return (h >>> 0).toString(16); }
function day(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const n = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(n) && new Date(n).toISOString().slice(0, 10) === value ? value : null;
}
function stamp(value: string): string | null { const n = Date.parse(value); return Number.isFinite(n) ? new Date(n).toISOString() : null; }
function week(end: string): string {
  const d = new Date(end + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  return `${d.getUTCFullYear()}-W${String(Math.ceil(((+d - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400000 + 1) / 7)).padStart(2, '0')}`;
}
function friday(date: string): string { const d = new Date(date + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + (5 - d.getUTCDay() + 7) % 7); return d.toISOString().slice(0, 10); }
function xmlTag(xml: string, name: string): string { return entities(xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, 'i'))?.[1] || ''); }

export function parseFundingRss(xml: string, kind: Article['kind']): Article[] {
  if (!/<rss\b/i.test(xml)) throw new Error('RSS 格式改变');
  return [...xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi)].slice(0, 60).flatMap(match => {
    const item = match[1], url = xmlTag(item, 'link').trim(), publishedAt = stamp(xmlTag(item, 'pubDate'));
    if (!safeUrl(url) || !publishedAt) return [];
    return [{ url, publishedAt, title: plain(xmlTag(item, 'title')), html: xmlTag(item, 'content:encoded') || xmlTag(item, 'description'), issuer: plain(xmlTag(item, 'dc:contributor')), kind, fullText: kind === 'crunchbase' && !!xmlTag(item, 'content:encoded') }];
  });
}

function wpArticles(value: unknown): Article[] {
  if (!Array.isArray(value)) throw new Error('公开新闻接口格式改变');
  return value.slice(0, 100).flatMap(post => {
    const publishedAt = typeof post?.date_gmt === 'string' ? stamp(post.date_gmt + 'Z') : null;
    if (!publishedAt || typeof post?.title?.rendered !== 'string' || typeof post?.content?.rendered !== 'string' || !safeUrl(post.link) || new URL(post.link).hostname !== 'news.crunchbase.com') return [];
    return [{ title: plain(post.title.rendered), html: post.content.rendered, url: post.link, publishedAt, kind: 'crunchbase' as const, fullText: true }];
  });
}

function weeklyTitle(article: Article) {
  return article.kind==='crunchbase' && /(?:week.?s\s+)?(?:10\s+)?biggest (?:startup |venture )?(?:funding )?rounds/i.test(article.title);
}

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
function sampleWindow(html: string, published: string): Window | null {
  const text = plain(html);
  if (!/U\.S\.-based companies/i.test(text)) return null;
  const m = text.match(/period (?:of|from)\s+([A-Za-z]+)\.?\s+(\d{1,2})(?:,?\s+(20\d{2}))?\s*[-–—]\s*(?:([A-Za-z]+)\.?\s+)?(\d{1,2}),?\s+(20\d{2})/i);
  if (!m) return null;
  const endYear = Number(m[6]), startMonth = MONTHS[m[1].slice(0, 3).toLowerCase()], endMonth = m[4] ? MONTHS[m[4].slice(0, 3).toLowerCase()] : startMonth;
  const startYear = Number(m[3] || (startMonth > endMonth ? endYear - 1 : endYear));
  const start = day(`${startYear}-${String(startMonth).padStart(2, '0')}-${m[2].padStart(2, '0')}`), end = day(`${endYear}-${String(endMonth).padStart(2, '0')}-${m[5].padStart(2, '0')}`);
  if (!start || !end || start > end || end > published.slice(0,10) || Date.parse(end) - Date.parse(start) > 31 * 86400000) return null;
  return { start, end };
}

function money(value: string): { value: number; token: string; qualifier: string } | null {
  const m = value.match(/((?:US\s*)?\$|USD\s*)\s*([\d,]+(?:\.\d+)?)\s*(billion|million|bn|mm|[bm])\b/i);
  if (!m) return null;
  const n = Number(m[2].replaceAll(',', '')) * (/^(billion|bn|b)$/i.test(m[3]) ? 1000 : 1);
  if (!(n > 0) || !Number.isFinite(n)) return null;
  const lead = value.slice(Math.max(0, (m.index || 0) - 35), m.index);
  const qualifier = /\bup to\b/i.test(lead) ? 'up_to' : /\b(?:more than|over|at least)\b/i.test(lead) ? 'greater_than' : /\b(?:about|around|approximately|nearly)\b/i.test(lead) ? 'approximate' : 'exact_as_reported';
  return { value: n, token: m[0], qualifier };
}

function classify(title: string, text: string, sector: string): Row {
  const evidence = text.slice(0, 750), sentences = evidence.split(/(?<=[.!?])\s+(?=[A-Z])/);
  const lead = sentences.find(sentence => money(sentence)) || sentences.slice(0, 2).join(' ');
  const roundEvidence = title + ' ' + lead;
  const roundMatch = roundEvidence.match(/\bSeries\s+([A-H])(?:[ -](\d+))?(?:\s+(extension|plus))?\b/i);
  const round = roundMatch ? `Series ${roundMatch[1].toUpperCase()}${roundMatch[2] || ''}${roundMatch[3] ? ' '+(roundMatch[3].toLowerCase()==='plus'?'Plus':'extension') : ''}` : /pre[- ]seed/i.test(roundEvidence) ? 'Pre-seed' : /\bseed (?:round|funding|financing)/i.test(roundEvidence) ? 'Seed' : 'Undisclosed';
  const stage = /seed/i.test(round) ? 'seed' : /^Series [AB](?:\d)?(?: |$)/.test(round) ? 'early' : /^Series [C-H]/.test(round) ? 'growth' : 'unknown';
  const equity = /\bequity (?:funding|financing|investment|round)|\bequity\s+and\s+debt\b|\b(?:newly issued|new) (?:preferred )?shares\b/i.test(lead) || !!roundMatch || /\bseed (?:funding|round|financing)\b/i.test(lead);
  const debt = /\bdebt\b|credit facilit|\bloan\b|convertible notes?|senior notes?/i.test(lead);
  const secondary = /secondary (?:sale|transaction|shares)|purchas(?:e|ing|ed) (?:existing )?shares .{0,60}\bfrom\b|employee liquidity|tender offer/i.test(lead);
  const cumulative = /\b(?:pre[- ]seed|seed|series [a-h])\s+and\s+(?:seed|series [a-h]).{0,45}\b(?:rounds|to date)\b/i.test(lead) || /(?:raised|funding|financing).{0,40}\bto date\b|\bcumulative\b|\btotal (?:funding|financing)\b/i.test(lead) && !/\b(?:new|fresh)\b|\b(?:Series [A-H]|seed)\b/i.test(lead);
  const tranche = /\btranche\b|previously announced|final (?:instalment|installment|payment)/i.test(lead);
  const resources = /(?:cash|equity).{0,70}(?:resources|in.kind)|strategic (?:seed )?commitment/i.test(lead);
  const commitment = /\bup to\b|\bcommitment\b/i.test(title + ' ' + lead);
  const amount = money(title), bodyAmount = money(lead);
  const amountConflict = !!amount && !!bodyAmount && amount.value !== bodyAmount.value;
  const qualifier = amount?.qualifier !== 'exact_as_reported' ? amount?.qualifier : bodyAmount?.qualifier || 'exact_as_reported';
  const transactionType = tranche ? 'tranche_payment' : resources || (debt && equity) || (secondary && equity) ? 'mixed' : secondary ? 'secondary' : debt ? 'debt' : equity ? 'primary_equity' : 'unknown';
  const amountBasis = tranche ? 'tranche' : cumulative ? 'cumulative_to_date' : commitment ? 'commitment' : 'single_round';
  const basis = (sector + ' ' + lead).toLowerCase();
  let category = 'unknown', neocloudScope = 'outside';
  if (/ai infrastructure|cloud and power infrastructure|gpu cloud|gpu (?:cloud|cluster|infrastructure)|data cent(?:er|re)|compute infrastructure|cloud computing platform.{0,80}(?:train|run).{0,45}ai models|semiconductor systems.{0,110}ai and hyperscale computing/.test(basis)) { category = 'ai_infra'; neocloudScope = 'core'; }
  else if (/ai (?:evaluation|chips|semiconductors)|training data|data label|model (?:evaluation|infrastructure)|train and evaluate ai models|model training and evaluation/.test(basis)) { category = 'ai_infra'; neocloudScope = 'adjacent'; }
  else if (/foundational ai|foundation(?:al)? models?|large language model|\bai model\b/.test(basis)) category = 'ai_model';
  else if (/\bai\b|artificial intelligence/.test(basis)) category = 'ai_app';
  else if (sector && !/unknown|undisclosed|unclassified/i.test(sector)) category = 'other';
  const resolved = transactionType !== 'unknown' && !amountConflict && category !== 'unknown';
  return { round, stage, category, subsector: sector || 'not_classified', neocloudScope, transactionType, amountBasis,
    amountQualifier: qualifier || 'exact_as_reported', classificationResolved: resolved,
    reportedSingleRoundEquity: transactionType === 'primary_equity' && amountBasis === 'single_round' && qualifier === 'exact_as_reported' && !amountConflict,
    note: amountConflict ? '标题与正文融资金额不一致，待核。' : !resolved ? '公开文本尚不足以确认全部分类，不进入周度合计。' : '',
    classificationBasis: 'deterministic_explicit_text', transactionEvidence: 'reported_funding_round_not_legal_instrument_verified' };
}

export function parseFundingWeekly(article: Article): { window: Window | null; complete: boolean; rankingComplete?:boolean; rows: Row[]; issue?: string } {
  const window = sampleWindow(article.html,article.publishedAt), rows: Row[] = [];
  const usRankedFeature = /weekly feature.{0,100}top\s*10 announced funding rounds in the U\.?S\.?(?:\s|$)/i.test(plain(article.html));
  if (!weeklyTitle(article) || (!window && !usRankedFeature)) return { window, complete: false, rows, issue: '无法确认美国融资榜单或其样本范围' };
  const blocks = [...article.html.matchAll(/<(p|h[2-4])\b[^>]*>([\s\S]*?)<\/\1>/gi)];
  for (let i = 0; i < blocks.length; i++) {
    const text = plain(blocks[i][2]);
    const m = text.match(/^(\d{1,2})\s*(?:\(tied\)\s*\.?|\.\s*(?:\(tied\))?)\s*(.+?),\s*((?:US\s*)?\$[\d,.]+\s*(?:billion|million|bn|[bm]))\s*,\s*([^:]+):\s*(.*)$/i);
    if (!m) continue;
    const rank = Number(m[1]); if (rank < 1 || rank > 10) continue;
    let body = m[5];
    if (!body && blocks[i + 1] && !/^\d{1,2}\s*(?:\(tied\)\s*)?\./i.test(plain(blocks[i + 1][2]))) body = plain(blocks[i + 1][2]);
    const amount = money(m[3]); if (!amount || !body || /(?:C\$|A\$|HK\$|S\$|€|£|Canadian dollars|Australian dollars)/i.test(text)) continue;
    // A ranking sometimes combines old capital or debt with a newly disclosed
    // round. Select only a separately priced equity component supported by text.
    const sector = m[4].trim(), classified = classify(m[3],body,sector);
    let equityAmount = amount.value;
    const components = [...body.matchAll(/(?:\$|USD\s*)[\d,.]+\s*(?:billion|million|bn|[bm])\b\s+(?:in (?:a |an )?)?(?:Series [A-H]\b[^.,;]{0,28}?(?:round|financing|funding)|equity (?:funding|financing))/gi)];
    const matchesHeadline = components.find(c=>money(c[0])?.value===amount.value);
    const separateFromOld = /previously undisclosed|previously announced/i.test(body) && components.length===1 && money(components[0][0])!.value<amount.value;
    const component = matchesHeadline || (separateFromOld ? components[0]:undefined);
    if (component && !/\b(?:and|across)\b.{0,16}\b(?:debt|series|seed)\b/i.test(component[0]) &&
        (separateFromOld || classified.transactionType==='mixed' || classified.note.includes('金额不一致'))) {
      const selected = classify(component[0],component[0],sector);
      if (selected.transactionType==='primary_equity') {
        equityAmount=money(component[0])!.value;
        Object.assign(classified,{round:selected.round,stage:selected.stage,transactionType:'primary_equity',amountBasis:'single_round',amountQualifier:'exact_as_reported',reportedSingleRoundEquity:true,classificationResolved:classified.category!=='unknown',note:'仅计报道明确列出的本期股权金额。'});
      }
    }
    rows.push({company:m[2].trim(),amountUsdM:equityAmount,reportedHeadlineAmountUsdM:amount.value,currency:'USD',sampleRank:rank,...classified,disclosureExcerpt:body.slice(0,180)});
  }
  const unique = new Set(rows.map(row => identity(row.company)));
  const complete = rows.length >= 10 && rows.length <= 20 && unique.size === rows.length && rows[0]?.sampleRank === 1 && rows.every((row, i) => i === 0 || row.sampleRank === rows[i - 1].sampleRank || row.sampleRank === i + 1);
  return { window, rows, rankingComplete:complete, complete: !!window && complete, ...(!window ? { issue: '来源未列完整样本起止日期' } : !complete ? { issue: '排名未完整解析，保留周度缺口' } : {}) };
}

function releaseBody(html: string): string {
  const section = html.match(/<section\b[^>]*class=["'][^"']*release-body[^"']*["'][^>]*>([\s\S]*?)<\/section>/i)?.[1];
  if (section) return plain(section);
  return plain(html);
}
function dailyCandidate(article: Article): boolean {
  return /\$|\bUSD\b/.test(article.title) && /rais(?:e[sd]?|ing)|land[sd]?|secur(?:e[sd]?|ing)|clos(?:e[sd]?|ing)|complet(?:e[sd]?|ing)|launch(?:es|ed)?|announc(?:e[sd]?|ing)/i.test(article.title)
    && !/\bfund\s+(?:[IVX]+|\d+)\b|\b(?:venture|investment|private equity) fund\b|\bARR\b|\brevenue\b|\bassets under management\b/i.test(article.title);
}
// Source-verified corrections for previously generated row IDs. Always preserve
// the source record and never edit an analyst or independently verified row.
const reviewedArticles = [
  { path:'/venture/november-2026-global-startup-funding-anthropic-ipo-numbers', previous:'11 Companies', previousAmount:50_000, date:'2026-12-03',
    news:'funding_market_overview', fields:{sampleKind:'market_overview',status:'not_a_transaction',amountBasis:'market_aggregate',amountQualifier:'exact_as_reported',transactionType:'not_a_transaction'},
    note:'Crunchbase 汇总 11 月全球创投约 500 亿美元，其中 11 家企业获得过半资金。' },
  { path:'/venture/plural-closes-billion-euro-fund-european-ai-robotics-defense-startup-investment', previous:'Plural', previousAmount:1100, date:'2026-11-15',
    news:'funding_fund_close', fields:{sampleKind:'fund_close',status:'fund_close',amountBasis:'fund_size',amountQualifier:'greater_than',transactionType:'fund_close'},
    note:'Plural 完成 10 亿欧元基金募集，Crunchbase 报道折合略高于 11 亿美元，投向欧洲早期企业。' },
  { path:'/venture/founder-raises-5m-next-act-ai-marketing-startup-marklo-herrin', previous:'Stella & Dot Founder', previousAmount:5, date:'2026-10-14',
    fields:{company:'Marklo',amountUsdM:5,round:'Seed',stage:'seed',category:'ai_app',subsector:'AI marketing'},note:'创始人确认 Marklo 获得 500 万美元种子轮融资。' },
  { path:'/venture/nurx-journey-clinical-founders-raise-mental-health-startup-siggy', previous:'Nurx And Journey Clinical Co-Founders', previousAmount:6, date:'2026-11-05',
    fields:{company:'Siggy',amountUsdM:6,round:'Pre-seed',stage:'seed',category:'ai_app',subsector:'AI mental health'},note:'Siggy 向 Crunchbase 确认获得 600 万美元种子前轮融资。' },
  { path:'/fintech/nubank-alum-colombia-startup-palomma-ai-rental-services', previous:'Nubank Alum', previousAmount:14, date:'2026-11-11',
    fields:{company:'Palomma',amountUsdM:10,round:'Series A',stage:'early',category:'other',subsector:'fintech'},note:'Palomma 本次 A 轮融资 1,000 万美元。报道标题中的 1,400 万美元为含此前 400 万美元在内的累计融资。' },
];
const reviewedByUrl = new Map(reviewedArticles.map(row=>['https://news.crunchbase.com'+row.path,row]));
type ReviewedArticle = (typeof reviewedArticles)[number];
function reviewedFields(item: ReviewedArticle): Row {
  return {...(item.news ? {} : {transactionType:'primary_equity',amountBasis:'single_round',amountQualifier:'exact_as_reported',classificationResolved:true,reportedSingleRoundEquity:true}),
    ...item.fields,reportDate:item.date,dateBasis:'report_date',sourceWindowStart:null,sourceWindowEnd:null,announcementDate:null,
    includeInNewEquity:false,primaryAmountVerified:false,note:item.note};
}
function nonCompanyNews(article: Article): string | undefined {
  if (article.kind!=='crunchbase') return;
  const reviewed = reviewedByUrl.get(canonical(article.url));
  if (reviewed) return reviewed.news;
  const title = article.title.replace(/^Exclusive:\s*/i,'');
  const count = title.match(/^((?:these\s+)?(?:\d+|several|dozens of|hundreds of|most|many|[a-z]+teen|two|three|four|five|six|seven|eight|nine|ten)\s+(?:[a-z-]+\s+){0,2}(?:companies|startups|firms))\s+(?:raised|secured|closed|landed)\b/i);
  if (count && ![...article.html.matchAll(/<a\b[^>]*href=["']https:\/\/(?:www\.)?crunchbase\.com\/organization\/[^"']+["'][^>]*>([\s\S]*?)<\/a>/gi)].some(link=>identity(plain(link[1]))===identity(count[1]))) return 'funding_market_overview';
  if (/^(?:VC|venture capital|investment) firm\b/i.test(title) && /(?:raised|closed|raised capital for).{0,65}\bfund\b/i.test(plain(article.html).slice(0,700))) return 'funding_fund_close';
}

function dailyRow(article: Article): Row | null {
  const title = article.title.replace(/^Exclusive:\s*/i, '');
  const reviewed = reviewedByUrl.get(canonical(article.url));
  if (reviewed && !reviewed.news) return {...reviewedFields(reviewed),currency:'USD',currencyBasis:'Crunchbase_USD_reporting',reportedHeadlineAmountUsdM:reviewed.previousAmount,issuerVerified:false,neocloudScope:'outside'};
  const prefix = title.match(/^(.{2,100}?)\s+(?:Raises?|Raised|Lands?|Secures?|Closes?|Completes?|Announces?|Launches?)\b/i)?.[1]?.trim();
  // Editorial prefixes ("Can You Trust...? Company Raises...") are not names.
  // Prefer a named Crunchbase organization anchored in the article itself.
  const named = [...article.html.matchAll(/<a\b[^>]*href=["']https:\/\/(?:www\.)?crunchbase\.com\/organization\/[^"']+["'][^>]*>([\s\S]*?)<\/a>/gi)]
    .map(match => plain(match[1])).filter(name => name.length >= 3 && prefix && identity(prefix).endsWith(identity(name))).sort((a, b) => b.length - a.length);
  const cleanPrefix = prefix && prefix.split(/\s+/).length <= 7 && !/[?:,!]/.test(prefix) && !/^(?:from|how|why|can|who|what|the founder|a startup)\b/i.test(prefix);
  if (article.kind==='crunchbase' && prefix && /\b(?:co[- ]?)?founders?\b|\balum(?:nus|na|ni)?\b/i.test(prefix) && !named.length) return null;
  const company = named[0] || (cleanPrefix ? prefix : undefined);
  const amount = money(title); if (!company || !amount) return null;
  // A headline containing multiple financing amounts needs component review.
  if ([...title.matchAll(/(?:\$|USD\s*)\s*[\d,.]+\s*(?:[bm]\b|billion|million)/gi)].length !== 1) return null;
  const text = releaseBody(article.html), combined = title + ' ' + text;
  const explicitUsd = /US\s*\$|\bUSD\b|U\.S\. dollars/i.test(combined);
  const usDateline = /(?:NEW YORK|SAN FRANCISCO|PALO ALTO|AUSTIN|BOSTON|SAN JOSE|LOS ANGELES|DALLAS|CHICAGO|SAN DIEGO|SEATTLE|WASHINGTON|MIAMI|DENVER|ATLANTA)\s*(?:,\s*[A-Za-z.]+\s*)?,\s+[A-Z][a-z]+\.?\s+\d{1,2},?\s+20\d{2}\s+\/PRNewswire\//.test(text);
  const foreign = /(?:C\$|A\$|HK\$|S\$|€|£|Canadian dollars|Australian dollars|Hong Kong dollars|Singapore dollars)/i.test(combined);
  if (foreign || !(article.kind === 'crunchbase' || explicitUsd || usDateline)) return null;
  const c = classify(title, text, '');
  if (article.kind === 'release' && !article.fullText) Object.assign(c, { transactionType: 'unknown', classificationResolved: false, reportedSingleRoundEquity: false, note: '仅取得公司 RSS 披露摘要；融资条款尚未完整核实。' });
  const issuerVerified = article.kind === 'release' && !!article.issuer && identity(article.issuer) === identity(company);
  const localPublished = article.html.match(/"datePublished"\s*:\s*"(\d{4}-\d{2}-\d{2})T/i)?.[1];
  const announcementDate = localPublished && day(localPublished) && Math.abs(Date.parse(localPublished) - Date.parse(article.publishedAt.slice(0, 10))) <= 86400000 ? localPublished : article.publishedAt.slice(0, 10);
  return { company, amountUsdM: amount.value, reportedHeadlineAmountUsdM: amount.value, currency: 'USD',
    currencyBasis: explicitUsd ? 'explicit_USD' : article.kind === 'crunchbase' ? 'Crunchbase_USD_reporting' : 'US_press_release_dateline',
    ...c, issuerVerified, announcementDate: issuerVerified ? announcementDate : null,
    geography: /\bU\.S\.-based|\bUS-based|\bUnited States-based/i.test(text) ? 'US' : 'unknown',
    disclosureExcerpt: text.slice(0, 180) };
}

function resolvePrior(deal: Row, window: Window, sourceUrl: string, old: Row[], sources: Source[]): Row | undefined {
  const byId = new Map(sources.map(source => [source.id, canonical(source.url)]));
  const companyRows = old.filter(row => identity(row.company || '') === identity(deal.company));
  const ranked = companyRows.filter(row => deal.sampleRank != null && row.sampleRank === deal.sampleRank && row.sourceWindowStart === window.start && row.sourceWindowEnd === window.end);
  if (ranked.length === 1) return ranked[0];
  const matches = companyRows.filter(row => (
    (row.disclosureUrls || []).includes(canonical(sourceUrl)) || byId.get(row.sourceId) === canonical(sourceUrl) || byId.get(row.primarySourceId) === canonical(sourceUrl) ||
    (((row.announcementDate || row.reportDate) >= window.start && (row.announcementDate || row.reportDate) <= window.end || row.sourceWindowStart >= window.start && row.sourceWindowEnd <= window.end) &&
      (row.reportedHeadlineAmountUsdM ?? row.amountUsdM) === deal.amountUsdM)
  ));
  return matches.length === 1 ? matches[0] : undefined;
}

// Scope reviewed issuer evidence to this exact ranking, issuer and headline amount.
// A future round for the same company must establish its own terms and sources.
type RankedEvidence = {
  edition: string; company: string; headlineUsdM: number; fields: Row;
  sources: { name: string; url: string; description: string }[];
};
const reviewedRankedRounds: RankedEvidence[] = [
  { edition:'biggest-rounds-startups-physical-ai-predictions-robotics-rebuild', company:'Foundry Robotics', headlineUsdM:100,
    fields:{round:'Series A',stage:'early',category:'ai_app',transactionType:'primary_equity',amountBasis:'single_round',amountQualifier:'exact_as_reported',reportedSingleRoundEquity:true,classificationResolved:true},
    sources:[{name:'Foundry Robotics · Series A / AI manufacturing',url:'https://foundryrobotics.ai/',description:'发行人披露 1 亿美元 A 轮，并说明其工厂使用物理 AI 驱动的机器人。'}] },
  { edition:'biggest-startup-rounds-cognition-baseten', company:'Nuvacore', headlineUsdM:200,
    fields:{round:'Series A',stage:'early',category:'ai_infra',amountBasis:'commitment',amountQualifier:'greater_than',transactionType:'primary_equity',reportedSingleRoundEquity:false,classificationResolved:true},
    sources:[{name:'NUVACORE · Proposed Series A',url:'https://nuvacore.ai/news/nuvacore-to-raise-over-200-million-to-redefine-cpu-performance-for-the-ai-era',description:'11 月 30 日公司宣布正在敲定超过 2 亿美元的 A 轮，Arm 拟作战略投资，未披露已交割金额。'}] },
  { edition:'biggest-startup-rounds-cognition-baseten', company:'Cognition', headlineUsdM:3000,
    fields:{amountQualifier:'greater_than',transactionType:'unknown',reportedSingleRoundEquity:false,classificationResolved:false},
    sources:[{name:'Cognition · December funding',url:'https://cognition.com/blog/cognition-at-78b',description:'公司披露筹得超过 30 亿美元，估值 780 亿美元。公告未拆分证券类型、一级和二级金额。'}] },
  { edition:'biggest-startup-rounds-ai-defense-space-tech-shield-zipline', company:'Traversal', headlineUsdM:120,
    fields:{round:'Series B',stage:'early',category:'ai_app',transactionType:'primary_equity',amountBasis:'single_round',amountQualifier:'exact_as_reported',reportedSingleRoundEquity:true,classificationResolved:true},
    sources:[{name:'Traversal · Series B',url:'https://www.traversal.com/blog/traversal-series-b-120-million-ai-sre',description:'发行人披露 AI SRE 业务与 1.2 亿美元 B 轮。'}] },
  { edition:'biggest-startup-rounds-cognition-baseten', company:'TerraFirma', headlineUsdM:290,
    fields:{round:'Series B',stage:'early',category:'ai_app',transactionType:'primary_equity',amountBasis:'single_round',amountQualifier:'exact_as_reported',reportedSingleRoundEquity:true,classificationResolved:true},
    sources:[{name:'Felicis · TerraFirma Series B',url:'https://www.felicis.com/blog/breaking-ground-terrafirma-series-b-investment',description:'领投方于 12 月 1 日披露 TerraFirma 的 2.9 亿美元 B 轮融资。'},
      {name:'TerraFirma · Technology',url:'https://terrafirma.inc/',description:'发行人说明其工程软件使用人工智能，配合遥控与自主机械施工。'}] },
];
const weeklyMetrics = ['us_funding','ai_infra_funding','ai_early_count'] as const;
function changedFields(previous: Row, current: Row, keys: string[]): boolean {
  return keys.some(key => {
    const left=previous[key], right=current[key];
    if (Array.isArray(left) && Array.isArray(right))
      return left.length!==right.length || left.some((value,index)=>value!==right[index]);
    return left!==right;
  });
}
function rankedPoint(metric:typeof weeklyMetrics[number], ranked:Row[], complete:boolean, reportDate:string, window:Window|null, sourceId:string) {
  const included:Row[]=[], unresolved:Row[]=[];
  for (const d of ranked) {
    const automatic = d.collector==='public_funding_v1';
    const single = d.amountBasis==='single_round';
    const qualified = d.amountQualifier==='greater_than';
    const primary = d.transactionType==='primary_equity' && single && (automatic ? (d.reportedSingleRoundEquity || (qualified && !/金额不一致/.test(d.note || ''))) : d.includeInNewEquity);
    const ai = ['ai_app','ai_model','ai_infra'].includes(d.category);
    const unknownCategory = !d.category || d.category==='unknown';
    const relevant = metric==='us_funding' || (metric==='ai_infra_funding' ? d.category==='ai_infra' : ai);
    const early = ['seed','early'].includes(d.stage);
    if (metric==='ai_early_count') {
      // A disclosed seed/A/B round can be counted without an exact cash amount.
      if (ai && early && single && d.transactionType==='primary_equity') included.push(d);
      else if (single && (ai || unknownCategory) && (early || !d.stage || d.stage==='unknown') && !['secondary','debt','tranche_payment'].includes(d.transactionType)) unresolved.push(d);
    } else if (primary && relevant) included.push(d);
    else if (single && (relevant || unknownCategory) && (d.transactionType==='unknown' || d.transactionType==='mixed' || d.transactionType==='primary_equity' && (!primary || unknownCategory))) unresolved.push(d);
  }
  const partial = !complete || unresolved.length>0;
  const selected = new Set(included.map(d=>d.id));
  const lessThanTotal = metric==='ai_early_count'?[]:included.filter(d=>d.amountQualifier==='greater_than').map(d=>d.id);
  const value = included.length || !partial ? (metric==='ai_early_count'?included.length:included.reduce((n,d)=>n+d.amountUsdM,0)/100) : null;
  return {date:window?.end || reportDate,value,sourceId,reportDate,
    ...(window ? {periodStart:window.start,periodEnd:window.end} : {}),
    periodBasis:window?'source_window':'publication_week',windowBasis:window?'explicit_article_methodology':'publication_week',
    kind:'ranked_funding_sample_v2',coverage:partial?'identified_sample':'complete',observedRankedEvents:ranked.length,
    evidenceSourceIds:[...new Set(included.flatMap(d=>d.evidenceSourceIds || []))],
    eligiblePrimaryEquityEvents:included.length,dealIds:ranked.map(d=>d.id),includedDealIds:[...selected],
    excludedDealIds:ranked.filter(d=>!selected.has(d.id)).map(d=>d.id),unresolvedDealIds:unresolved.map(d=>d.id),lowerBoundDealIds:lessThanTotal,
    note:`${window?'来源统计期':'按榜单刊发周'}。榜单 ${ranked.length} 项，本指标计入 ${included.length} 项，待确定 ${unresolved.length} 项${!complete?'，名次覆盖不完整':''}${lessThanTotal.length?'，含金额下限':''}。`};
}

export async function collectFunding(snapshot: Snapshot, options: Options = {}): Promise<{ patch: Partial<Snapshot>; results: Result[] }> {
  const now = options.now || new Date().toISOString(), nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) throw new Error('Invalid collection timestamp');
  const lookback = Math.max(7, Math.min(90, options.lookbackDays ?? 28));
  const after = new Date(nowMs - lookback * 86400000).toISOString().slice(0, 19);
  const weeklySeries = (snapshot.history || []).filter(h=>['us_funding','ai_infra_funding','ai_early_count'].includes(h.id));
  const latestByMetric = weeklySeries.map(h=>h.points.reduce((last,p)=>p.date>last ? p.date:last,'' )).filter(Boolean);
  const lastCovered = latestByMetric.length===3 ? Math.min(...latestByMetric.map(d=>Date.parse(d))) : nowMs-90*86400000;
  const weeklyAfter = new Date(Math.min(nowMs-42*86400000,lastCovered-7*86400000)).toISOString().slice(0,19);
  const fetcher = options.fetch || fetch, results: Result[] = [], sources: Source[] = [], deals: Row[] = [], events: Row[] = [];
  const history = new Map((snapshot.history || []).map(series => [series.id, { ...series, points: [] as Row[] }]));
  const allDeals = [...snapshot.deals]; let requests = 0;
  const result = (source: string, status: string, detail: string, sourceUrl?: string, latestDate?: string) => results.push({ source, status, detail, sourceUrl, latestDate, observedAt: now });
  async function read(url: string): Promise<string> {
    if (!safeUrl(url) || ++requests > 14) throw new Error('公开来源请求预算已达上限');
    const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await fetcher(url, { headers: { Accept: 'application/json, application/rss+xml, text/html' }, signal: controller.signal, redirect: 'error' });
      if (!response.ok) throw new Error(`公开来源 HTTP ${response.status}`);
      if (Number(response.headers.get('content-length')) > MAX_BYTES) throw new Error('来源正文超出大小限制');
      const reader = response.body?.getReader(); if (!reader) throw new Error('来源无正文');
      const chunks: Uint8Array[] = []; let size = 0;
      try { while (true) { const { done, value } = await reader.read(); if (done) break; size += value.byteLength; if (size > MAX_BYTES) { await reader.cancel(); throw new Error('来源正文超出大小限制'); } chunks.push(value); } }
      finally { reader.releaseLock(); }
      const bytes = new Uint8Array(size); let offset = 0; for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } finally { clearTimeout(timeout); }
  }
  function source(article: Article, official = false): Source {
    const known = [...snapshot.sources, ...sources].find(row => canonical(row.url) === canonical(article.url));
    if (known) return known;
    const row = { id: 'funding-source-' + hash(canonical(article.url)), name: `${official ? '公司公告' : article.kind === 'release' ? 'PR Newswire 披露' : 'Crunchbase News'} · ${article.title}`,
      url: article.url, kind: official ? 'official' : 'secondary', description: `公开披露 ${article.publishedAt.slice(0, 10)}；实际采集 ${now}。${article.kind === 'crunchbase' ? '公开报道样本，非全市场全集。' : '新闻稿；金额、币种和分类须保留各条证据。'}` };
    sources.push(row); return row;
  }
  function retainNews(kind:string, title:string, url:string, date:string, sourceId:string, note?:string) {
    const id = 'funding-news-' + hash(canonical(url));
    if ([...snapshot.events,...events].some(row=>row.id===id)) return;
    events.push({id,date,title,sourceId,kind,detail:note || (kind==='funding_fund_close'?'投资基金募资披露。':'多家企业的融资市场汇总。')});
  }
  const sourceById = new Map(snapshot.sources.map(s=>[s.id,s]));
  for (const [i,row] of allDeals.entries()) {
    if (row.collector!=='public_funding_v1' || row.sampleKind!=='daily_disclosure' || row.primarySourceId || row.primaryAmountVerified || row.announcementDate || row.sampleRank!=null) continue;
    const citation = sourceById.get(row.sourceId), url = canonical(citation?.url || ''), reviewed = reviewedByUrl.get(url);
    if (!reviewed || !citation || row.company!==reviewed.previous || row.amountUsdM!==reviewed.previousAmount
      || row.id!==`auto-funding-${slug(reviewed.previous)}-${hash(url)}`) continue;
    const corrected = {...row,...reviewedFields(reviewed)};
    allDeals[i] = corrected; deals.push(corrected);
    if (reviewed.news) retainNews(reviewed.news,citation.name.replace(/^Crunchbase News · /,''),url,reviewed.date,citation.id,reviewed.note);
  }
  const fields = 'id,link,date_gmt,title,content';
  const urls = [
    `https://news.crunchbase.com/wp-json/wp/v2/posts?per_page=30&after=${after}&orderby=date&order=desc&_fields=${fields}`,
    `https://news.crunchbase.com/wp-json/wp/v2/posts?per_page=60&search=biggest%20funding%20rounds&after=${weeklyAfter}&orderby=date&order=desc&_fields=${fields}`,
    FUNDING_FEEDS.venture, FUNDING_FEEDS.financing,
  ];
  const fetched = await Promise.allSettled(urls.map(read));
  const articles: Article[] = []; let wpFailed = false, weeklyPageSize = 0;
  fetched.forEach((response, index) => {
    const label = index < 2 ? 'Crunchbase 公开融资新闻' : 'PR Newswire 融资公告';
    try {
      if (response.status === 'rejected') throw response.reason;
      const rows = index < 2 ? wpArticles(JSON.parse(response.value)) : parseFundingRss(response.value, 'release');
      if (index===1) weeklyPageSize=JSON.parse(response.value).length;
      articles.push(...rows);
      result(label, rows.length ? 'success' : 'warning', `读取 ${rows.length} 篇公开披露；仅解析明确字段。`, urls[index], rows[0]?.publishedAt.slice(0, 10));
    } catch (error) {
      if (index < 2) wpFailed = true;
      result(label, 'error', `${error instanceof Error ? error.message : '读取失败'}；保留原融资历史。`, urls[index]);
    }
  });
  for (let page=2;weeklyPageSize===60 && page<=6;page++) {
    const url=urls[1]+'&page='+page;
    try {
      const content = JSON.parse(await read(url));
      const rows=wpArticles(content); weeklyPageSize=content.length;
      articles.push(...rows);result('Crunchbase 美国周榜历史','success',`第 ${page} 页，读取 ${rows.length} 篇。`,url);
    } catch (error) { result('Crunchbase 美国周榜历史','warning',`第 ${page} 页暂未取得；保留已读取榜单。`,url); break; }
  }
  if (wpFailed) {
    try { const rows = parseFundingRss(await read(FUNDING_FEEDS.crunchbase), 'crunchbase'); articles.push(...rows); result('Crunchbase RSS 回退', 'success', `读取 ${rows.length} 篇；RSS 范围有限，未覆盖周不补值。`, FUNDING_FEEDS.crunchbase); }
    catch { result('Crunchbase RSS 回退', 'error', '公开新闻回退失败；保留原历史。', FUNDING_FEEDS.crunchbase); }
  }
  const unique = [...new Map(articles.filter(a => Date.parse(a.publishedAt) <= nowMs && Date.parse(a.publishedAt) >= (weeklyTitle(a) ? Date.parse(weeklyAfter+'Z') : nowMs - lookback * 86400000)).map(a => [canonical(a.url), a])).values()];
  const releases = unique.filter(a => a.kind === 'release' && dailyCandidate(a)).sort((a, b) => b.publishedAt.localeCompare(a.publishedAt)).slice(0, 3);
  await Promise.all(releases.map(async article => {
    try { article.html = await read(article.url); article.fullText = true; }
    catch { result('公司融资公告', 'warning', '正文无法读取，仅保留 RSS 披露，未核清字段不进入合计。', article.url); }
  }));
  // Process complete ranked samples first so daily cross-posts cannot duplicate them.
  const ordered = unique.filter(a => a.kind === 'crunchbase' || dailyCandidate(a)).sort((a, b) => Number(weeklyTitle(b)) - Number(weeklyTitle(a)) || a.publishedAt.localeCompare(b.publishedAt));
  for (const article of ordered) {
    if (weeklyTitle(article)) {
      const parsed = parseFundingWeekly(article);
      const reportDate = article.publishedAt.slice(0, 10);
      if ((!parsed.window && !parsed.rows.length) || (parsed.window && (parsed.window.end > now.slice(0, 10) || parsed.window.end > reportDate))) {
        result('美国十大融资周榜', 'warning', parsed.issue || '周窗口与发布日期不符；未追加历史。', article.url); continue;
      }
      const sourceRow = source(article), ranked: Row[] = [];
      const matchingWindow = parsed.window || {start:new Date(Date.parse(reportDate)-6*86400000).toISOString().slice(0,10), end:reportDate};
      let conflicts = false;
      for (const row of parsed.rows) {
        const prior = resolvePrior(row,matchingWindow,article.url,allDeals,[...snapshot.sources,...sources]);
        if (prior && (prior.reportedHeadlineAmountUsdM ?? prior.amountUsdM)!==row.reportedHeadlineAmountUsdM && prior.amountUsdM!==row.amountUsdM) {
          result('融资披露冲突','warning',`${row.company} 周榜金额与已有记录不同，保留已有金额。`,article.url);conflicts=true;continue;
        }
        const supplement=reviewedRankedRounds.find(r=>canonical(article.url)===`https://news.crunchbase.com/venture/${r.edition}` &&
          r.company===row.company && r.headlineUsdM===row.reportedHeadlineAmountUsdM);
        const references: Source[]=[];
        if (supplement) {
          for (const entry of supplement.sources) {
            let ref=[...snapshot.sources,...sources].find(s=>canonical(s.url)===canonical(entry.url));
            if (!ref) {
              ref={...entry,id:'funding-source-'+hash(canonical(entry.url)),kind:'official'};
              sources.push(ref);
            }
            references.push(ref);
          }
          Object.assign(row,supplement.fields,{classificationBasis:'issuer_or_investor_disclosure',evidenceSourceIds:references.map(r=>r.id),
            note:references.map(r=>r.description).join(' ')});
        }
        if (prior && (prior.collector!=='public_funding_v1' || prior.primaryAmountVerified && (!supplement || prior.primarySourceId!==references[0]?.id))) {
          // A ranking can supply a missing sector while the issuer's confirmed
          // amount, instrument and actual announcement date keep precedence.
          if (prior.collector==='public_funding_v1' && (!prior.category || prior.category==='unknown') && row.category!=='unknown') {
            const classified={...prior,category:row.category,subsector:row.subsector,neocloudScope:row.neocloudScope,rankedSourceId:sourceRow.id};
            deals.push(classified);allDeals[allDeals.indexOf(prior)]=classified;ranked.push(classified);
          } else ranked.push(prior);
          continue;
        }
        const stem = parsed.window ? `auto-cb-${parsed.window.end}` : `auto-cb-disclosure-${hash(canonical(article.url))}`;
        const merged:Row={...prior,...row,id:prior?.id || `${stem}-${slug(row.company)}`,cashDate:prior?.cashDate || null,
          announcementDate:prior?.announcementDate || null,reportDate,geography:'US',sampleRank:row.sampleRank,
          sampleKind:parsed.window?'crunchbase_top10':'daily_disclosure',...(parsed.window ? {sampleWeek:week(parsed.window.end)} : {}),
          sourceWindowStart:parsed.window?.start || null,sourceWindowEnd:parsed.window?.end || null,
          dateBasis:prior?.announcementDate?'announcement':parsed.window?'source_window':'report_date',
          sourceId:prior?.sourceId || sourceRow.id,rankedSourceId:sourceRow.id,primarySourceId:prior?.primarySourceId || references[0]?.id || null,
          primaryAmountVerified:!!supplement && !!row.reportedSingleRoundEquity,status:prior?.status || 'reported',collector:'public_funding_v1',
          includeInNewEquity:!!parsed.window && !!row.reportedSingleRoundEquity,
          disclosureUrls:[...new Set([...(prior?.disclosureUrls || []),canonical(article.url),...references.map(r=>r.url)])]};
        // Compare fields available through the collection API rather than raw
        // excerpts, which the read projection may omit on every poll.
        const fields=['company','amountUsdM','reportedHeadlineAmountUsdM','dateBasis','sourceWindowStart','sourceWindowEnd','rankedSourceId','reportDate','sampleKind','sampleRank','round','category','stage','neocloudScope','transactionType','amountBasis','amountQualifier','includeInNewEquity','reportedSingleRoundEquity','classificationResolved','primarySourceId','primaryAmountVerified','subsector','classificationBasis','transactionEvidence','note','disclosureUrls'];
        if (!prior || changedFields(prior,merged,fields)) {
          deals.push(merged);if (prior) allDeals[allDeals.indexOf(prior)]=merged;else allDeals.push(merged);
        }
        ranked.push(merged);
      }
      if (!ranked.length) { result('美国十大融资周榜','warning','未取得可识别的排名成员。',article.url,reportDate);continue; }
      for (const id of weeklyMetrics) {
        const series=history.get(id);if (!series) continue;
        const point=rankedPoint(id,ranked,!!parsed.rankingComplete && !conflicts,reportDate,parsed.window,sourceRow.id);
        const current=snapshot.history?.find(h=>h.id===id)?.points.find(p=>p.date===point.date);
        // Manual and previously verified archived aggregates retain precedence.
        if (current && (current.kind!=='ranked_funding_sample_v2' || current.sourceId!==sourceRow.id)) continue;
        // Revalidate all evidence, membership and period fields even when the
        // numerical total or the number of unresolved members is unchanged.
        if (!current || changedFields(current,point,[...Object.keys(point),'periodStart','periodEnd'])) series.points.push(point);
      }
      result('美国十大融资周榜',parsed.rankingComplete && !conflicts ? 'success' : 'warning',`${parsed.window ? `${parsed.window.start}—${parsed.window.end}` : '按榜单刊发周'}：核对 ${ranked.length} 个排名成员，按指标分别记录已识别样本。`,article.url,parsed.window?.end || reportDate);
      continue;
    }
    if (!dailyCandidate(article)) continue;
    const news = nonCompanyNews(article);
    if (news) {
      const cited = source(article), reviewed = reviewedByUrl.get(canonical(article.url));
      retainNews(news,article.title,article.url,reviewed?.date || article.publishedAt.slice(0,10),cited.id,reviewed?.note);
      continue;
    }
    const row = dailyRow(article), sourceRow = source(article, !!row?.issuerVerified), date = article.publishedAt.slice(0, 10);
    if (!row) {
      const eventId = 'funding-review-' + hash(canonical(article.url));
      if (!snapshot.events.some(event => event.id === eventId)) events.push({ id: eventId, date, title: article.title, detail: '新融资披露：公司、币种或融资金额尚未确定，仅保存来源，不进入融资金额或笔数合计。', sourceId: sourceRow.id, kind: 'funding_disclosure_review' });
      result('每日融资披露', 'warning', '发现披露，但公司/金额/币种无法确定；保存待核来源。', article.url, date); continue;
    }
    const end = friday(date), start = new Date(Date.parse(end) - 6 * 86400000).toISOString().slice(0, 10);
    const prior = resolvePrior(row, { start, end }, article.url, allDeals, [...snapshot.sources, ...sources]);
    if (prior) { result('每日融资披露', 'unchanged', `${row.company} 已有记录，稳定 id ${prior.id}；保留已有分类及金额。`, article.url, date); continue; }
    const reviewed = reviewedByUrl.get(canonical(article.url));
    const newDeal = { ...row, id: `auto-funding-${slug(reviewed?.previous || row.company)}-${hash(canonical(article.url))}`, collector: 'public_funding_v1', cashDate: null,
      sourceId: sourceRow.id, primarySourceId: row.issuerVerified ? sourceRow.id : null, primaryAmountVerified: row.issuerVerified && row.reportedSingleRoundEquity,
      sampleRank: null, sampleWeek: week(end), sampleKind: 'daily_disclosure', sourceWindowStart: date, sourceWindowEnd: date,
      dateBasis: row.announcementDate ? 'announcement' : 'source_window', reportDate: date, status: row.issuerVerified ? 'announced' : 'reported',
      ...(reviewed ? reviewedFields(reviewed) : {}), includeInNewEquity: false, disclosureUrls: [canonical(article.url)],
      note: [row.note, '每日公开披露，独立于固定美国十大周榜；未加入该周榜前不进入历史样本合计。'].filter(Boolean).join(' ') };
    deals.push(newDeal); allDeals.push(newDeal);
    result('每日融资披露', row.classificationResolved ? 'success' : 'warning', `${row.company}：${row.amountUsdM} 百万美元；${row.transactionType}。保留独立日披露，未混入周榜。`, article.url, date);
  }
  const patch: Partial<Snapshot> = {};
  if (sources.length) patch.sources = sources;
  if (deals.length) patch.deals = [...new Map(deals.map(d => [d.id, d])).values()];
  if (events.length) patch.events = events;
  const changedHistory = [...history.values()].filter(series => series.points.length);
  if (changedHistory.length) patch.history = changedHistory as Snapshot['history'];
  const reviewCount = events.filter(event=>event.kind==='funding_disclosure_review').length;
  result('融资每日检查', articles.length ? 'success' : results.some(row => row.status === 'error') ? 'error' : 'unchanged', `检查 ${requests} 个公开接口/页面；新增或补充 ${patch.deals?.length || 0} 条交易、${reviewCount} 条待核披露、${events.length-reviewCount} 条市场及基金新闻。未完整确认的周没有填零。`);
  return { patch, results };
}
