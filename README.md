# Neocloud Observatory

[公开观察台](https://pppoooppyyy.github.io/neocloud-observatory/) 可直接切换 GPU、[CDS 与融资成本](https://pppoooppyyy.github.io/neocloud-observatory/#credit) 和 [融资事件](https://pppoooppyyy.github.io/neocloud-observatory/#funding)。GPU 页比较 Ornn、Mercatus、Silicon Data 和 SemiAnalysis 最新单卡小时价及历史。信用页提供发行人各自的报价日、五年期 CDS 走势、债券及美债基准。融资页区分公告日和报道日，可查看逐笔披露与周度样本。

## 每日更新

| 来源 | 更新方式 |
| --- | --- |
| Ornn | Portal 的 Cloudflare 定时任务每日台北 16:00 起检查官方日结算，合并来源修订，失败后重试。 |
| Mercatus | 本仓库的 Neocloud daily collection 每日台北 16:00 计划启动，GitHub 队列可能延后。采集器校验后增量保存至 Portal。 |
| Silicon Data、SemiAnalysis | Portal 每日台北 10:30 起检查已授权的中金数据版本，按真实观测日更新价格。 |
| FUNDA CDS | 每日台北 16:00 由已登录 FUNDA 的本机 Chrome 读取。新版本经两次独立读取一致后自动更新公开页。 |
| 融资披露 | 每日任务检查 Crunchbase News 与 PR Newswire。事件保留实际公告或报道日期，周度汇总另列。 |

公开页面按栏目读取 `/api/market-data/gpu` 或 `/api/market-data/credit-funding` 的已发布数据。采集和写入使用独立的认证接口。

## 维护

在 Portal 源码项目执行 `node node_modules/vite/bin/vite.js build --config public-site/vite.config.mjs`，将 `dist/neocloud-public/` 中的 HTML、assets 和 images 发布到本仓库根目录。行情更新无需重新发布 HTML。

GitHub Actions 通过固定的机器网关使用 `NEOCLOUD_SYNC_TOKEN` 读写该观察台。密钥为仓库 Secret。增量写入按 revision 校验，有并发修订时重试。独立维护任务每 20 天检查仓库活动。采集器测试可用 `node --experimental-strip-types --test collector/*.test.mjs` 运行。
