# Neocloud Observatory

[公开观察台](https://pppoooppyyy.github.io/neocloud-observatory/) 可直接切换 GPU、[CDS 与融资成本](https://pppoooppyyy.github.io/neocloud-observatory/#credit) 和 [融资事件](https://pppoooppyyy.github.io/neocloud-observatory/#funding)。GPU 页比较 Ornn、Mercatus、Silicon Data 和 SemiAnalysis 最新单卡小时价及历史。信用页提供发行人各自的报价日、五年期 CDS 走势、债券及美债基准。融资页区分公告日和报道日，可查看逐笔披露与周度样本。

## 每日更新

| 来源 | 更新方式 |
| --- | --- |
| Ornn | Portal 的 Cloudflare 定时任务每日台北 16:00 起检查官方日结算，合并来源修订，失败后重试。 |
| Mercatus | 本仓库的 Neocloud daily collection 每日台北 16:00 计划启动，GitHub 队列可能延后。采集器校验后增量保存至 Portal。 |
| Silicon Data、SemiAnalysis | 每日台北 10:30 直接检查 [Silicon Data](https://www.silicondata.com/products/silicon-index) 和 [SemiAnalysis](https://semianalysis.com/gpu-pricing-index/) 的日线，按实际观测日与中金历史合并。遇到抓取失败或报价落后于前一日，当天按小时重试。 |
| FUNDA CDS | 每日台北 16:00 由已登录 FUNDA 的本机 Chrome 读取。新版本经两次独立读取一致后自动更新公开页。 |
| 融资披露 | 每日任务检查 Crunchbase News 与 PR Newswire。事件保留实际公告或报道日期，周度汇总另列。 |

公开页面按栏目读取 `/api/market-data/gpu` 或 `/api/market-data/credit-funding` 的已发布数据。采集和写入使用独立的认证接口。

## 维护

在 Portal 源码项目执行 `node node_modules/vite/bin/vite.js build --config public-site/vite.config.mjs`，将 `dist/neocloud-public/` 中的 HTML、assets 和 images 发布到本仓库根目录。行情更新无需重新发布 HTML。

GitHub Actions 通过固定的机器网关使用 `NEOCLOUD_SYNC_TOKEN` 读写该观察台。密钥为仓库 Secret。增量写入按 revision 校验，有并发修订时重试。独立维护任务每 20 天检查仓库活动。采集器测试可用 `node --experimental-strip-types --test collector/*.test.mjs` 运行。

### AI 风投分布

[分布页](https://pppoooppyyy.github.io/neocloud-observatory/#funding-distribution) 的数据由本仓库的 [data/ai-venture-funding.json](data/ai-venture-funding.json) 维护。每日工作流复核最近完整月份，按月补充截至上月的 Agenccy 报告。阶段图、月度标题总数与明细交叉核对。来源只列前 1,000 笔时，以有日期的日报补齐截断部分并消除边界日重叠；总笔数仍有差异的月份留待复核，后续完整月份照常更新。来源修订时保留 2026 年 11 月原图版，更新对应月份的来源版。GitHub 提交按当前文件 SHA 写入，并请求刷新 Pages。发布 UI 只同步 HTML、assets 与 images。请保留仓库的 data/ 目录，避免覆盖采集器已核实的新月份和来源修订。

季度结束后，每日任务检查 CB Insights 官方报告目录，再核对新报告的标题和期次，发布报告链接。本机 Codex 的「AI 风投季度报告核对」任务每日台北 17:30 检查新季报，对照全球和 AI 原报表，逐项补充最新季度总额及 YTD 单笔均值、中位数。原始百分位和剔除两家实验室的数列只在同口径明细可核实时更新。更新前保留各表上一期的数值与日期。复核时从 main 最新数据文件开始，保留所有月度版本，为各项填写实际报告期和出处后提交。

美国 AI 早期融资周样本来自 Agenccy 日报，按周六至周五汇总来源明确标为美国的 Seed、Series A 和 Series B。披露融资轮次、未披露金额的交易计入笔数。已披露金额仅累计来源显示的美元值。月报逐日记录与日报交叉核对，遇到截断或修订差异时以各日原文的完整明细为准。未取得七天原始报告的周显示缺口。每日重查最近三个完整周，并补查历史缺口。
