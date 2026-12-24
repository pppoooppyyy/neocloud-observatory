import type {IndexSeries, Point, Snapshot} from "./types";

type CollectionResult = {source:string;status:string;detail:string;latestDate?:string};
type ObjectValue = Record<string, unknown>;
const TIMEOUT_MS = 12_000;
const MAX_CONCURRENCY = 4;
const ORNN_MODELS = new Set(["H100 SXM", "H200", "B200", "A100 SXM4", "RTX 5090"]);

function object(value:unknown, context:string):ObjectValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${context}格式不符`);
  return value as ObjectValue;
}

function successBody(value:unknown):ObjectValue {
  const body = object(value, "接口响应");
  if (body.success !== true) throw new Error("接口未返回success=true");
  if (!Array.isArray(body.data) || body.data.length === 0) throw new Error("接口无有效数据，保留旧记录");
  return body;
}

function positiveNumber(value:unknown):number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new Error("价格必须为正有限数值");
  return value;
}

function utcTimestamp(value:unknown):number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|\+00:00)$/.test(value)) {
    throw new Error("日期必须为完整UTC时间戳");
  }
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value.slice(0, 10)) {
    throw new Error("日期无效");
  }
  if (time > Date.now()) throw new Error("接口包含未来观测日期");
  return time;
}

function sortedPoints(points:Point[]):Point[] {
  const dates = new Set<string>();
  for (const point of points) {
    if (dates.has(point.date)) throw new Error("同一日存在重复观测，保留旧记录");
    dates.add(point.date);
  }
  return points.sort((a, b) => a.date.localeCompare(b.date));
}

function parseOrnn(value:unknown, model:string):Point[] {
  const body = successBody(value);
  if (body.gpu_type !== model) throw new Error("Ornn返回型号与请求不符");
  // Ornn does not return currency/unit metadata. Reject a conflict if it adds them.
  if (body.currency !== undefined && body.currency !== "USD") throw new Error("Ornn币种改变");
  if (body.priceUnit !== undefined && body.priceUnit !== "per_gpu_hour") throw new Error("Ornn价格单位改变");
  const points = (body.data as unknown[]).map(value => {
    const row = object(value, "Ornn数据行");
    const time = utcTimestamp(row.timestamp);
    // The endpoint supplies one settlement per day. The UTC clock can change
    // with the settlement convention and US daylight saving time.
    return {date:new Date(time + 8 * 3_600_000).toISOString().slice(0, 10),value:positiveNumber(row.index_value)};
  });
  return sortedPoints(points);
}

function limitedFetcher() {
  let active = 0;
  const queue:Array<() => void> = [];
  async function acquire() {
    if (active < MAX_CONCURRENCY) { active++; return; }
    await new Promise<void>(resolve => queue.push(resolve));
  }
  function release() {
    const next = queue.shift();
    if (next) next();
    else active--;
  }
  return async (url:string):Promise<unknown> => {
    await acquire();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await fetch(url, {headers:{Accept:"application/json"},signal:controller.signal,cache:"no-store"});
      if (!response.ok) throw new Error(`接口HTTP ${response.status}`);
      return await response.json();
    } catch (error) {
      if (controller.signal.aborted) throw new Error("接口超过12秒未完成，保留旧记录");
      throw error;
    } finally {
      clearTimeout(timer);
      release();
    }
  };
}

function failure(source:string, error:unknown):CollectionResult {
  return {source,status:"error",detail:error instanceof Error ? error.message : "接口读取失败，保留旧记录"};
}

export async function collectIndices(old:Snapshot):Promise<{series:IndexSeries[];results:CollectionResult[];updatedCount:number}> {
  const request = limitedFetcher();
  const series:IndexSeries[] = [];
  const results:CollectionResult[] = [];
  let updatedCount = 0;

  async function collect(config:IndexSeries) {
    const model = config.apiModel || config.model;
    if (!ORNN_MODELS.has(model) || config.model !== model) {
      results.push(failure(config.label, new Error("Ornn已配置型号不在免费采集范围，保留旧记录")));
      return;
    }
    const url = `https://api.ornnai.com/api/gpu/${encodeURIComponent(model)}/index-history`;
    try {
      if (config.unit !== "usd_per_gpu_hour") throw new Error("已配置序列的价格单位不符");
      const points = parseOrnn(await request(url), model);
      const prior = new Map(config.points.map(point => [point.date, point.value]));
      const changed = points.filter(point => prior.get(point.date) !== point.value).length;
      const latestDate = points.at(-1)!.date;
      const priorLatest = config.points.reduce((last, point) => point.date > last ? point.date : last, "");
      const observedAt = new Date().toISOString();
      series.push({
        ...config,points,observedAt,apiModel:model,apiUrl:url,asOf:latestDate,fetchedPointCount:points.length,fetchError:null,
        sourceUpdatedAt:latestDate,
        note:"Ornn OCPI 日结算价，按来源时间戳换算为台北日期；近三个月按来源修订，较早历史沿用原归档。",
      });
      updatedCount += changed;
      results.push({
        source:config.label,
        status:latestDate < priorLatest ? "warning" : changed ? "success" : "unchanged",
        detail:latestDate < priorLatest
          ? `接口最新日期退回${latestDate}；仅合并有效返回点，旧历史仍保留`
          : `读取${points.length}个有效日点，新增或修订${changed}个；最新源日期${latestDate}`,
        latestDate,
      });
    } catch (error) {
      results.push(failure(config.label, error));
    }
  }

  await Promise.all(old.series.filter(item => item.sourceId === "ornn").map(collect));
  series.sort((a, b) => a.id.localeCompare(b.id));
  results.sort((a, b) => a.source.localeCompare(b.source));
  return {series,results,updatedCount};
}
