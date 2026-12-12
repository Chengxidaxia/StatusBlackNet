// ============================================================
// Worker: 服务状态探活（纯后端，Cron 触发，不对外提供页面）
// ------------------------------------------------------------
// 角色：每 2 分钟从 Cloudflare 边缘探测一组端点，把结果写进
//       Upstash Redis 的单个键 bn:status:v1；
//       页面在 Vercel 的 /bnet，数据接口是 /api/bnet/status（status.blacknet.cc.cd）。
//
// 为什么不做页面：状态页要跟主站同一套设计系统，交给 Vercel 更合适；
// CF 这边只当一个"永远在线的定时器 + 探针"。
//
// 环境变量（用 secret 存，别写进 toml）：
//   UPSTASH_REDIS_REST_URL    例 https://xxx.upstash.io
//   UPSTASH_REDIS_REST_TOKEN  读写令牌
//
// 手动触发一次（调试用，无需自定义域，直接用 workers.dev）：
//   https://<worker>.<account>.workers.dev/run
//
// 数据结构（bn:status:v1，单个 JSON，读写各一次命令）：
//   {
//     v: 1,
//     updated: 1762300000000,          // 最后一次探测的毫秒时间戳
//     seq: 123,                        // 探测轮次，前端可用来判断是否刷新
//     intervalSec: 120,
//     services: [{ id, name, short, group, url, ok, level, ms, code, err, at }],
//                                            // level = up | slow | timeout | dns | tls
//                                            //         | connect | http4 | http5 | error
//                                            //         比 ok 布尔更细，页面据此显示具体故障类型
//     since: [0, 0, 1762300000000, ...],     // 每项「开始被监控」的毫秒时间戳，位序同 TARGETS；
//                                            // 0 = 早于历史记录（一直存在）
//     hist: [[slot, "1111111111111111111111111"], ...],  // 最近 720 个 2 分钟槽（=24h），新在前；
//                                            // 位串长度 = TARGETS.length，位序同 TARGETS
//                                            // 每位的含义：1=正常 2=偏慢（成功但超阈值） 0=异常
//                                            // 老数据只有 0/1，读的时候把 2 当成功即可
//     days: { "2026-11-07": { n: 300, ok: [...], cnt: [...] } }  // 最近 90 天
//                                            // n   = 当天总探测轮次（所有项共享的分母上限）
//                                            // ok  = 每项当天成功次数
//                                            // cnt = 每项当天实际被探测到的次数
//                                            //       中途上线的项 cnt < n，可用率分母要用 cnt
//   }
//
// 关于 since / cnt（为什么需要它们）：
//   监控项是陆续加进来的。若某天第 10 项 12:00 才上线，当天 n=720 而它只有 360 次样本，
//   直接拿 n 当分母会把它的可用率砍掉一半。cnt 记录每项真实样本数，
//   since 记录上线时刻，前端对没有 cnt 的老数据按时间比例估分母。
// ============================================================

const KEY = 'bn:status:v1';
const SLOT_MS = 120000;      // 2 分钟一个槽
const HIST_MAX = 720;        // 24 小时
const DAYS_MAX = 90;

// 探测目标。顺序即 hist 位串的位序，改动顺序会让历史位串错位，只能在末尾追加。
// 前 6 项是 2026-11-07 上线时的原始顺序，别动；7–12 是同日补的；13 以后继续往末尾加。
// group 只影响页面分组显示，不影响位序。
const TARGETS = [
  // ---- 最早 6 项（位序 0–5，绝不能动）----
  { id: 'grp',         name: '群档案 · 主站',        short: '主站',     group: 'site', url: 'https://grp.blacknet.cc.cd/' },
  { id: 'grp-api',     name: '主站接口 · Discussions', short: '主站接口', group: 'api',  url: 'https://grp.blacknet.cc.cd/api/discussions?first=1' },
  { id: 'grp-feed',    name: 'RSS 订阅源',           short: 'RSS',      group: 'api',  url: 'https://grp.blacknet.cc.cd/feed.xml' },
  { id: 'grp-fn',      name: '主站函数 · 自检',       short: '主站函数', group: 'api',  url: 'https://grp.blacknet.cc.cd/api/status' },
  { id: 'book',        name: '群书阁 · 书库',        short: '书阁',     group: 'book', url: 'https://book.blacknet.cc.cd/' },
  { id: 'book-api',    name: '书阁接口 · 自检',       short: '书阁接口', group: 'api',  url: 'https://book.blacknet.cc.cd/api/status' },
  // ---- 位序 6–11（2026-11-07 下午补）----
  { id: 'grp-archive', name: '主站 · 归档页',        short: '归档',     group: 'site', url: 'https://grp.blacknet.cc.cd/archive' },
  { id: 'grp-edit',    name: '主站 · 写稿台',        short: '写稿',     group: 'site', url: 'https://grp.blacknet.cc.cd/edit' },
  { id: 'book-books',  name: '书阁 · 全部书籍',      short: '书库页',   group: 'book', url: 'https://book.blacknet.cc.cd/books' },
  { id: 'book-shelf',  name: '书阁 · 我的书架',      short: '书架',     group: 'book', url: 'https://book.blacknet.cc.cd/shelf' },
  { id: 'book-works',  name: '书阁 · 作品管理',      short: '作品',     group: 'book', url: 'https://book.blacknet.cc.cd/works' },
  { id: 'book-cdn',    name: '书库数据 · jsDelivr',  short: '书目源',   group: 'ext',  url: 'https://cdn.jsdelivr.net/gh/Chengxidaxia/BookBlackNet@main/docs/books/index.json' },
  // ---- 位序 12+（2026-11-07 傍晚扩到 25 项）----
  { id: 'grp-about',     name: '主站 · 关于页',      short: '关于',     group: 'site', url: 'https://grp.blacknet.cc.cd/about' },
  { id: 'grp-contact',   name: '主站 · 联系页',      short: '联系',     group: 'site', url: 'https://grp.blacknet.cc.cd/contact' },
  { id: 'grp-sponsor',   name: '主站 · 赞助页',      short: '赞助',     group: 'site', url: 'https://grp.blacknet.cc.cd/sponsor' },
  { id: 'grp-subscribe', name: '主站 · 订阅页',      short: '订阅',     group: 'site', url: 'https://grp.blacknet.cc.cd/subscribe' },
  { id: 'grp-css',       name: '主站 · 样式资源',    short: '样式',     group: 'api',  url: 'https://grp.blacknet.cc.cd/assets/site.css' },
  { id: 'grp-content',   name: '主站接口 · 分类公告', short: '内容接口', group: 'api',  url: 'https://grp.blacknet.cc.cd/api/content' },
  { id: 'book-read',     name: '书阁 · 阅读器',      short: '阅读',     group: 'book', url: 'https://book.blacknet.cc.cd/read' },
  { id: 'book-write',    name: '书阁 · 写作台',      short: '写作',     group: 'book', url: 'https://book.blacknet.cc.cd/write' },
  { id: 'book-editor',   name: '书阁 · 写作编辑器',  short: '编辑器',   group: 'book', url: 'https://book.blacknet.cc.cd/editor' },
  { id: 'book-collect',  name: '书阁 · 作品集',      short: '作品集',   group: 'book', url: 'https://book.blacknet.cc.cd/collections' },
  { id: 'book-index',    name: '书阁数据 · 书目清单', short: '书目',     group: 'api',  url: 'https://book.blacknet.cc.cd/docs/books/index.json' },
  { id: 'gh-raw',        name: '数据源 · GitHub Raw', short: 'GH Raw',  group: 'ext',  url: 'https://raw.githubusercontent.com/Chengxidaxia/GroupBlackNet/main/config.js' },
  { id: 'gh-api',        name: '数据源 · GitHub API', short: 'GH API',  group: 'ext',  url: 'https://api.github.com/repos/Chengxidaxia/GroupBlackNet' },
];

const TIMEOUT_MS = 10000;
// 成功但慢于这个阈值 → level='slow'（位串记 2）。可用率仍算成功，只做「偏慢」提示。
// 单项可用 slowMs 覆盖，例如外部依赖常年 800ms 就别按 1.5s 卡。
const SLOW_MS = 1500;

/* ---------------- 把探测结果归类 ---------------- */
// 比 ok 布尔细一档：页面据此显示「超时 / 解析失败 / 连接失败 / 证书 / 4xx / 5xx」，
// 而不是笼统的「异常」。顺序很重要：先认 AbortError（超时），再认 DNS / TLS / 连接。
function levelOf(r, slowMs) {
  if (r.ok) return r.ms >= (slowMs || SLOW_MS) ? 'slow' : 'up';
  const e = String(r.err || '');
  if (/abort|timeout|timed out|ETIMEDOUT/i.test(e)) return 'timeout';
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo|dns/i.test(e)) return 'dns';
  if (/certificate|CERT_|SSL|TLS|handshake|self.signed/i.test(e)) return 'tls';
  if (/ECONNREFUSED|ECONNRESET|ECONNABORTED|connect|network|fetch failed/i.test(e)) return 'connect';
  const c = r.code || 0;
  if (c >= 500) return 'http5';
  if (c >= 400) return 'http4';
  return 'error';
}
// 位串字符：1=正常 2=偏慢 0=异常
function bitOf(level) {
  return level === 'up' ? '1' : (level === 'slow' ? '2' : '0');
}

/* ---------------- Upstash REST（POST body，值不进 URL） ---------------- */
async function kv(env, ...args) {
  const base = env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL || '';
  const token = env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN || '';
  if (!base || !token) throw new Error('缺少 UPSTASH_REDIS_REST_URL / _TOKEN');
  const r = await fetch(base, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  const j = await r.json().catch(() => ({}));
  if (j && j.error) throw new Error(j.error);
  return j ? j.result : null;
}

/* ---------------- 单个端点探测 ---------------- */
async function probe(t) {
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(t.url, {
      method: 'GET',
      redirect: 'follow',
      signal: ctrl.signal,
      headers: {
        'User-Agent': 'BlackNetStatus/1.0 (+https://status.blacknet.cc.cd)',
        'Cache-Control': 'no-cache',
        Pragma: 'no-cache',
      },
      cf: { cacheTtl: 0, cacheEverything: false },
    });
    const ms = Date.now() - started;
    // 只要状态码，正文丢掉，省流量也省 CPU
    try { if (res.body) await res.body.cancel(); } catch (e) { /* 忽略 */ }
    return { ok: res.status >= 200 && res.status < 400, ms, code: res.status, err: '' };
  } catch (e) {
    const msg = String((e && e.message) || e);
    return { ok: false, ms: Date.now() - started, code: 0, err: msg.slice(0, 120) };
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- 日期（固定 UTC+8，不依赖 Intl） ---------------- */
function dayKey(ms) {
  return new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/* ---------------- cnt 的升级基线 ----------------
   老数据（本次升级前写入的 days）只有 n 和 ok，没有 cnt。
   第一次补 cnt 时不能从 0 起算，否则当天可用率会变成 ok/1 = 几千 %。
   按「该项在这一天的在场时间比例」估一个基线，与前端 sampleCount 同一套算法。
-------------------------------------------------- */
function baselineCount(prevN, dk, sinceTs) {
  const n = prevN || 0;
  if (!n) return 0;
  if (!sinceTs) return n;
  const start = Date.parse(dk + 'T00:00:00Z') - 8 * 3600 * 1000;
  const end = start + 86400000;
  if (sinceTs >= end) return 0;
  if (sinceTs <= start) return n;
  return Math.round(n * (end - sinceTs) / 86400000);
}

/* ---------------- 每项的上线时刻 ----------------
   监控项是陆续加进来的，可用率分母不能一律用「当天总轮次」。
   prev.since 已经存过就用它；没存过（老数据）就按 hist 推断：
     最老那条位串里有这一位 → 0（早于历史，视为一直存在）
     否则找最早包含这一位的记录 → 该槽时间
     整个 hist 都没有这一位 → 本轮才加进来，记为 now
---------------------------------------------------- */
function resolveSince(prev, now) {
  const n = TARGETS.length;
  const old = Array.isArray(prev.since) ? prev.since : null;
  const out = new Array(n).fill(0);
  const hist = Array.isArray(prev.hist) ? prev.hist.filter((h) => Array.isArray(h)) : [];
  const oldestFirst = hist.slice().sort((a, b) => a[0] - b[0]);
  const bitLen = (h) => String((h && h[1]) || '').length;
  const oldestLen = oldestFirst.length ? bitLen(oldestFirst[0]) : 0;

  for (let i = 0; i < n; i++) {
    // 之前记过的直接沿用（数组比 TARGETS 短时，多出来的位置走下面的推断）
    if (old && i < old.length && typeof old[i] === 'number') { out[i] = old[i]; continue; }
    if (i < oldestLen) { out[i] = 0; continue; }
    const hit = oldestFirst.find((h) => bitLen(h) > i);
    out[i] = hit ? hit[0] * SLOT_MS : now;
  }
  return out;
}

/* ---------------- 主流程 ---------------- */
async function runProbe(env) {
  const now = Date.now();
  const slot = Math.floor(now / SLOT_MS);

  const results = await Promise.all(TARGETS.map(probe));

  let doc = null;
  try {
    const raw = await kv(env, 'get', KEY);
    if (raw) doc = JSON.parse(raw);
  } catch (e) {
    // 读失败不致命：这次就当没有历史，但要让上游看得见
    doc = null;
  }
  if (!doc || doc.v !== 1) doc = { v: 1, updated: 0, seq: 0, intervalSec: 120, services: [], hist: [], days: {} };

  const since = resolveSince(doc, now);

  const services = TARGETS.map((t, i) => ({
    id: t.id,
    name: t.name,
    short: t.short,
    group: t.group || 'site',
    url: t.url,
    ok: !!results[i].ok,
    level: levelOf(results[i], t.slowMs),
    ms: results[i].ms,
    code: results[i].code,
    err: results[i].err || '',
    at: now,
  }));

  // 位串：1=正常 2=偏慢 0=异常（2 是本次新增，老位串里没有）
  const bits = services.map((s) => bitOf(s.level)).join('');

  // 同一槽（cron 抖动导致 2 分钟内跑两次）只算一次：先判断是不是新槽
  const prevHist = Array.isArray(doc.hist) ? doc.hist.filter((h) => Array.isArray(h)) : [];
  const isNewSlot = !prevHist.some((h) => h[0] === slot);

  const hist = prevHist.filter((h) => h[0] !== slot);
  hist.unshift([slot, bits]);
  const trimmed = hist.slice(0, HIST_MAX);

  // 日聚合：只有新槽才累加，重跑不重复计数
  const days = (doc.days && typeof doc.days === 'object') ? doc.days : {};
  const dk = dayKey(now);
  const day = days[dk] && typeof days[dk] === 'object' ? days[dk] : { n: 0, ok: [], cnt: [] };
  if (isNewSlot) {
    day.n = (day.n || 0) + 1;
    day.ok = TARGETS.map((_, i) => ((day.ok && day.ok[i]) || 0) + (services[i].ok ? 1 : 0));
    // 老数据没有 cnt：先按当天已有轮次补基线（本次 +1 之前的值），再给在场项 +1
    if (!Array.isArray(day.cnt)) {
      const prevN = day.n - 1;
      day.cnt = TARGETS.map((_, i) => {
        // 本轮才加进来的目标：今天一条历史样本都没有，基线就是 0
        if (since[i] && since[i] >= now - 60000) return 0;
        return baselineCount(prevN, dk, since[i]);
      });
    }
    // cnt：该项当天真正被探测到的次数。中途上线的项 < n，可用率分母得用它
    day.cnt = TARGETS.map((_, i) => {
      const had = day.cnt[i] || 0;
      const live = !since[i] || now >= since[i];
      return had + (live ? 1 : 0);
    });
  }
  days[dk] = day;

  const keys = Object.keys(days).sort().slice(-DAYS_MAX);
  const keptDays = {};
  for (const k of keys) keptDays[k] = days[k];

  const next = {
    v: 1,
    updated: now,
    seq: (doc.seq || 0) + 1,
    intervalSec: Math.round(SLOT_MS / 1000),
    services,
    since,
    hist: trimmed,
    days: keptDays,
  };

  try {
    await kv(env, 'set', KEY, JSON.stringify(next));
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), doc: next };
  }
  return { ok: true, doc: next };
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runProbe(env));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/run') {
      const out = await runProbe(env);
      return new Response(JSON.stringify(out, null, 2), {
        status: out.ok ? 200 : 500,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }
    return new Response(JSON.stringify({
      ok: true,
      worker: 'status-probe',
      note: '这是 CF 侧的探活后端，状态页在 https://status.blacknet.cc.cd',
      endpoints: TARGETS.map((t) => t.id),
      hint: 'GET /run 可手动触发一次探测',
    }, null, 2), {
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  },
};
