# Neocloud Observatory

[公开 GPU 价格比较](https://pppoooppyyy.github.io/neocloud-observatory/) 和 [Research Portal 内页](https://research.castoramoney.com/trackers/gpu) 共用四家来源的行情。按 GPU 和市场口径展示 Ornn、Mercatus、Silicon Data、SemiAnalysis 的最新单卡小时价、来源日期和历史。H100 一年期合约单独显示原报告期的价格区间。CDS 在 [登录后的信用页](https://research.castoramoney.com/themes/ai_compute#credit) 查看。

## 每日更新

| 来源 | 更新方式 |
| --- | --- |
| Ornn | Portal 的 Cloudflare 定时任务每日台北 16:00 起检查官方日结算，合并来源修订，失败后重试。 |
| Mercatus | 本仓库的 Neocloud daily collection 每日台北 16:00 计划启动，GitHub 队列可能延后。采集器校验后增量保存至 Portal。 |
| Silicon Data、SemiAnalysis | Portal 每日台北 10:30 起检查已授权的中金数据版本，按真实观测日更新价格。 |
| FUNDA CDS | 已登录的本机浏览器采集后直传 Portal，二次核验通过后发布至登录区。 |

公开页面只请求四家 GPU 数据专用的 `/api/market-data/gpu`。公开仓库的前端文件不包含报价快照或账号。私有快照和写入接口均要求身份验证。

## 维护

公开页面由 Portal 源码 `cloud/private-gpu-page.mjs` 生成。于 Portal 项目执行 `node node_modules/vite/bin/vite.js build --config public-site/vite.config.mjs`，将输出的单个 `index.html` 发布到本仓库根目录。行情更新无需重新发布 HTML。

GitHub Actions 通过固定的机器网关使用 `NEOCLOUD_SYNC_TOKEN` 读写该观察台。密钥为仓库 Secret。增量写入按 revision 校验，有并发修订时重试。独立维护任务每 20 天检查仓库活动。采集器测试可用 `node --experimental-strip-types --test collector/*.test.mjs` 运行。
