# StatusBlackNet

BlackNet 各站点的可用性监控：一个定时探针 + 一个只读取数接口 + 一个状态页。

- 线上：**https://status.blacknet.cc.cd/bnet**（数据接口 `/api/bnet/status`）
- 根路径 `/` 是一个入口页（hub），目前只指向 `/bnet`，可按需替换 `index.html`

## 架构

```
Cloudflare Worker (status-probe, cron */2 * * * *)
        │  每 2 分钟探测 25 个端点
        │  结果写 Upstash Redis 单键 bn:status:v1
        ▼
Upstash Redis ── 读 ──▶ Vercel Function /api/bnet/status ──▶ 页面 /bnet
```

三条链路各自独立部署：Worker 在 Cloudflare，函数与页面在 Vercel，数据在 Upstash。
任何一条断掉，页面只会显示「读取失败」，不会影响主站与书阁本身。

## 目录

| 路径 | 说明 |
|---|---|
| `index.html` | 根路径 hub 页（自包含，内联样式） |
| `bnet/index.html` | 状态页骨架：标题 → 总状态横幅 → 工具条 → 图例 → 服务卡片 → 7 天可用率 → 24h 故障记录 |
| `bnet/app.js` | 前端全部逻辑：拉 `/api/bnet/status`，按分组渲染卡片、细条、7 天表、故障记录 |
| `bnet/style.css` | 设计令牌 + `.st-*` 全套样式（唯一来源，不依赖站点其它样式） |
| `api/bnet/status.js` | 只读取数接口（Vercel Node Function，`api/` 下按目录嵌套路由 → `/api/bnet/status`） |
| `worker/status-probe.js` | Cloudflare Worker：定时探测 + 写 Upstash，不托管页面 |
| `worker/wrangler.toml` | Worker 配置（cron、不绑自定义域） |
| `vercel.json` | `/bnet` 路由、缓存与安全头 |
| `package.json` | `"type": "module"`，**不能删**（见「部署坑」） |
| `favicon.ico` / `robots.txt` | 站点级资源，根路径共用 |
| `tools/serve.mjs` | 本地预览：静态 + 转发线上真实数据 |
| `tools/mock-status-synth.mjs` | 本地预览：静态 + 合成 25 项数据（离线、可控） |
| `tools/test-probe.mjs` | Worker 单测：假 Upstash + 真实探测 |

## 部署

### Vercel（页面 + 接口）

- 项目 **Root Directory = 仓库根**（不是子目录），Framework 选 Other / 无。
- 环境变量（缺了接口会返回 `ok:false, reason:'no-upstash'`）：

  | 变量 | 必需 | 说明 |
  |---|---|---|
  | `UPSTASH_REDIS_REST_URL` | 是 | 与 Worker 用同一个库 |
  | `UPSTASH_REDIS_REST_TOKEN` | 是 | 读写令牌（只读令牌放这里也能读，但 Worker 侧必须可写） |
  | `STATUS_UPSTREAM` | 否 | 另一个同类接口地址；直连 Upstash 失败时回退用它，不配就不回退 |

- 也兼容 Vercel KV 的 `KV_REST_API_URL` / `KV_REST_API_TOKEN`。
  当前线上用的是这条：Vercel 的 Upstash 集成把 `KV_REST_API_*` 注入到项目（与主站共用一个库），
  所以那个项目里看不到手填的 `UPSTASH_*`，也不需要手动加。
- Git 集成自动构建，`git push` 即部署。Root Directory 是根时 `vercel deploy` 也能用。
- 自定义域：`status.blacknet.cc.cd`，DNS 走 Cloudflare 灰云（仅 DNS），CNAME 指向 Vercel 给的项目专用域名。

### Cloudflare Worker（探针）

```bash
npx wrangler secret put UPSTASH_REDIS_REST_URL   -c worker/wrangler.toml
npx wrangler secret put UPSTASH_REDIS_REST_TOKEN -c worker/wrangler.toml
npx wrangler deploy -c worker/wrangler.toml
```

- `main` 相对 `wrangler.toml` 解析，所以在仓库根执行即可。
- **不绑自定义域**：探针只走 Cron，不对外路由，避免与 `status.blacknet.cc.cd` 的 Vercel CNAME 冲突。
- 调试：访问 `https://status-probe.<account>.workers.dev/run` 手动跑一轮，返回本轮 doc。
- 免费版 cron 最小粒度 1 分钟，这里用 2 分钟是为了省 Upstash 命令数（约 720 次/天）。

## 本地预览

```bash
node tools/serve.mjs                 # http://127.0.0.1:8140/bnet ，数据转发线上
PORT=8188 node tools/serve.mjs       # 换端口（8144 常被 Windows 保留端口占用）
node tools/mock-status-synth.mjs     # 合成数据，8144；?real=1 转发线上，NOLV=1 去 level 字段
node tools/test-probe.mjs            # Worker 单测（会真的发几次外网探测）
```

`serve.mjs` 的 `BASE` 环境变量可以把接口指到别的数据源，便于对着本地改动调试。

## 数据格式

Upstash 单键 `bn:status:v1`，整个 JSON 一次读写：

```js
{
  v: 1,
  updated: 1762300000000,          // 最后一次探测的毫秒时间戳
  seq: 123,                        // 探测轮次
  intervalSec: 120,
  services: [{ id, name, short, group, url, ok, level, ms, code, err, at }],
  since: [0, 0, 1762300000000],    // 每项「开始被监控」的时刻，0 = 早于历史；位序同 TARGETS
  hist: [[slot, "1211..."]],       // 最近 720 个 2 分钟槽（24h），新在前；位序同 TARGETS
  days: { "2026-11-07": { n: 300, ok: [...], cnt: [...] } }   // 最近 90 天
}
```

- `hist` 位串每位：`1` 正常 / `2` 偏慢（成功但超阈值）/ `0` 异常。老数据只有 `0`/`1`，读时把 `2` 当成功。
- **`hist` 位串顺序 = `services` 顺序 = `TARGETS` 顺序。新增监控项只能在 `worker/status-probe.js` 的 `TARGETS` 末尾追加**，插在中间会让历史位串错位。`group` 只影响显示，不影响位序。
- `days[k].n` 是当天总轮次；`ok[i]` / `cnt[i]` 是每项成功次数与实际样本数。可用率 = `ok[i] / cnt[i]`，中途上线的项不会被当成全天样本。

## 状态口径

| level | 页面显示 | 判定 |
|---|---|---|
| `up` | 正常 | 2xx/3xx，耗时 < 1.5 秒 |
| `slow` | 偏慢 | 2xx/3xx，但耗时 ≥ 1.5 秒（**可用率仍算成功**，单独标黄） |
| `timeout` | 超时 | 10 秒内无响应 |
| `dns` | 解析失败 | `ENOTFOUND` / `EAI_AGAIN` / `getaddrinfo` |
| `tls` | 证书错误 | 证书 / TLS 握手失败 |
| `connect` | 连接失败 | `ECONNREFUSED/RESET` / fetch failed |
| `http4` | 客户端错误 | 4xx |
| `http5` | 服务端错误 | 5xx |
| `error` | 未知错误 | 其他失败 |

- 偏慢阈值在 Worker 里是 `SLOW_MS = 1500`，单项可用 `slowMs` 覆盖；超时 10 秒。
- 缺少 `level` 的老数据，前端按同一套规则现算，不会退化成笼统的「异常」。

### 7 天表格

| 格子 | 判定 |
|---|---|
| 绿 | 失败 0 次（100%） |
| **黄（性能下降）** | 有失败，但可用率 ≥ 99.5% |
| 橙（波动） | ≥ 95% 且 < 99.5% |
| 红（异常） | < 95% |
| 灰（无数据） | 样本 < 5 或当天还没上线 |

有失败就不给绿：720 次里掉 1 次是 99.86%，按老规则会被四舍五入成正常。

### 24 小时细条

固定 `WINDOW_SLOTS = 720`，一格 = 一个探测点 = 2 分钟，条宽 3px（≤760px 用 2px），整条约 3.6k px，放在横向滚动容器里默认滚到最右。25 张条的滚动位置共享，拖任意一张全部同步。

| 条色 | 判定 |
|---|---|
| 绿 | 整段一次没失败 |
| 琥珀 | 成功但有槽偏慢 |
| 黄（性能下降） | 有失败，但失败槽不超过一半（`MINOR_RATIO = 0.5`） |
| 红（异常） | 失败过半 |

### 故障记录合并

同一项短时间反复失败并成一段：相邻两段空档 ≤ `MERGE_GAP_MS`（10 分钟 = 5 个探测点）合并，写「起 ~ 止」+ 整段时长 +「N 次失败」。

- 判定是否仍在故障必须用 `sg.to === 末段.to`，**不能**用 `st.since === sg.from`（合并后起点前移会误判）。
- 位串不带故障类型，做不到按类型分组；同一时刻多项同挂仍各占一行。
- 时间区间统一半角 `~`，同一天省略后半段日期。

## 分组

分组由 `bnet/app.js` 的 `ID_GROUP` 按 id 静态映射，**不依赖 Worker 的 `group` 字段**，改分组只改前端、不用等下一轮探测。当前 5 组：

| 组 | 内容 |
|---|---|
| 主站页面 | 主站、归档、写稿台、关于、联系、赞助、订阅 |
| 书阁页面 | 书库、全部书籍、我的书架、作品管理、阅读器、写作台、写作编辑器、作品集 |
| 接口与自检 | 主站接口（Discussions / RSS / 函数自检 / 分类公告）、书阁接口自检 |
| 资源与书目 | 主站样式、书阁书目清单、jsDelivr 书目源、GitHub Raw |
| 外部依赖 | GitHub API |

未登记 `ID_GROUP` 的新项按 `group` 或 id 前缀兜底。组标题右侧显示「N 项 · M 项不达标」。

## 接手须知

1. **仓库外的东西**（不在本库里，换人时要单独交接）：
   - Upstash 数据库（键 `bn:status:v1`，REST URL / TOKEN）
   - Vercel 项目与环境变量、`status.blacknet.cc.cd` 域名
   - Cloudflare Worker `status-probe` 及其两个 secret
   - Cloudflare DNS 里那条灰云 CNAME
2. **本库无任何密钥**。`.env*`、`.vercel/` 已 gitignore，不要把令牌写进代码或提交。
3. 探测目标（`TARGETS`）指向主站、书阁与 GitHub API 等外部地址。目标是业务现状，改地址时注意同步 `bnet/app.js` 的 `ID_GROUP`。

## 部署坑（踩过）

1. **`package.json` 的 `"type": "module"` 不能删**：Vercel 默认把 `api/*.js` 编译成 CJS，删掉会 `exports is not defined`。
2. **`/bnet` 依赖 `vercel.json` 的 rewrite**：`trailingSlash: false` + 目录 index 的解析在某些情况下会 404，显式 rewrite 到 `/bnet/index.html` 更稳。
3. **按 URL 看是否部署成功要看带随机参数**：`X-Vercel-Cache: HIT` 且 `Age` 很大时是旧缓存，加 `?cb=xxx` 才是 MISS。
4. **改样式只改 `bnet/style.css`**：这套 `.st-*` 已独立演进，不与站点其它样式同步。
5. **Cron 最小粒度**：Cloudflare 免费版 1 分钟，别写 `* * * * *` 以外的秒级表达式。
