# Neocloud 每日采集

GitHub Actions 每日计划在台北 16:00 运行，也支持手动启动。GPU 与 TPU 供应商报价、美债、信用披露及融资采集通过认证网关读写 Portal，按来源日期合并。Ornn、Silicon Data 和 SemiAnalysis 的 GPU 指数由 Portal 定时任务单独更新。FUNDA 浏览器采集直接写入登录区。

脚本通过 `NEOCLOUD_SYNC_TOKEN` 访问两个固定的机器接口。GET 读取有版本号的基线，POST 提交增量。HTTP 409 时基于新版本重算，保留并发修改。失败的来源保留上一次实际报价日期。

运行 `node --experimental-strip-types --test collector/*.test.mjs` 验证采集器、同步行为及定时任务维护。公开网站从独立的 GPU 行情接口读取这三家的报价。
