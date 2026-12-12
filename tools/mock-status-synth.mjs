// 本地预览 bnet/：静态文件 + 合成 25 项数据（不依赖网络）
// 目的：验证「细条 / 分组 / 中途上线项的可用率分母」这三件事
//   ?real=1  转发线上真实数据
//   ?file=<绝对路径> 直接吐本地抓取的真实数据
//   NOLV=1   去掉 level 字段，模拟老数据
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 8144);
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.json': 'application/json; charset=utf-8' };

// 从 Worker 源码里抽 TARGETS（避免两份清单不同步）
const src = fs.readFileSync(path.join(ROOT, 'worker/status-probe.js'), 'utf8');
const TARGETS = [...src.matchAll(/\{ id: '([^']+)',\s*name: '([^']+)',\s*short: '([^']+)',\s*group: '([^']+)',\s*url: '([^']+)' \}/g)]
  .map((m) => ({ id: m[1], name: m[2], short: m[3], group: m[4], url: m[5] }));

const SLOT_MS = 120000;
const DAY_MS = 86400000;
const now = Date.now();
const N = TARGETS.length;

// 场景：前 12 项一直存在；13–20 项 2 天前 12:00 上线；21–25 项 1 小时前上线
const SINCE = TARGETS.map((_, i) => {
  if (i < 12) return 0;
  if (i < 20) return now - 2 * DAY_MS + 12 * 3600 * 1000;
  return now - 3600 * 1000;
});

const services = TARGETS.map((t, i) => ({
  id: t.id, name: t.name, short: t.short, group: t.group, url: t.url,
  ok: true, level: 'up', ms: 80 + ((i * 37) % 600), code: 200, err: '', at: now,
}));
// 让几项呈现不同状态，顺便看细分的配色与详情块
services[3].ok = false; services[3].level = 'http5'; services[3].code = 500; services[3].ms = 120;
services[3].err = 'HTTP 500 Internal Server Error';
services[17].ok = false; services[17].level = 'timeout'; services[17].code = 0; services[17].ms = 10000;
services[17].err = 'The operation was aborted due to timeout';
services[11].ok = false; services[11].level = 'dns'; services[11].code = 0;
services[11].err = 'getaddrinfo ENOTFOUND cdn.jsdelivr.net';
services[6].level = 'slow'; services[6].ms = 2180;

// hist：48 条（新在前），前 20 条位串只有 12 位（模拟加项前的旧记录）
function bitAt(i, k) {
  if (i === 3) return k < 5 ? '0' : '1';          // 最近 10 分钟一直在 5xx
  if (i === 17) return k === 0 ? '0' : '1';       // 刚超时
  if (i === 11) return k < 3 ? '0' : '1';         // 6 分钟内解析失败
  if (i === 6) return k % 3 === 0 ? '2' : '1';    // 间隔性偏慢
  if (i === 8) return k % 8 === 0 ? '0' : '1';    // 偶发失败：桶内失败占少数 → 性能下降
  if (i === 5) return (k === 0 || k === 3 || k === 7) ? '0' : '1';  // 间隔 6/8 分钟的三次短故障 → 应合并成一段
  if (i === 2) return (k === 0 || k === 8) ? '0' : '1';             // 间隔 16 分钟 → 应保持两段
  return services[i].ok ? (services[i].level === 'slow' ? '2' : '1') : '0';
}
const hist = [];
for (let k = 0; k < 48; k++) {
  const slot = Math.floor((now - k * SLOT_MS) / SLOT_MS);
  const len = k > 28 ? 12 : N;
  let s = '';
  for (let i = 0; i < len; i++) s += bitAt(i, k);
  hist.push([slot, s]);
}

// days：三天。11-05 / 11-06 是老格式（没有 cnt），11-07 是新格式（有 cnt）
function dayKey(ms) { return new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10); }
function dayStart(key) { return Date.parse(key + 'T00:00:00Z') - 8 * 3600 * 1000; }

const days = {};
for (let back = 4; back >= 0; back--) {
  const key = dayKey(now - back * DAY_MS);
  const n = 240;                                   // 当天总轮次（不是 720，随便取）
  const ok = TARGETS.map((_, i) => {
    const s = SINCE[i];
    const start = dayStart(key), end = start + DAY_MS;
    if (s && s >= end) return 0;                   // 那天还没上线
    // 老项全成功；下标 5 的项在 11-06 掉了一批
    if (i === 5 && back === 1) return Math.round(n * 0.93);
    // 轻度故障：一天只失败 1 次，可用率 99.58%（验证「不显示绿色」）
    if (i === 7) return n - 1;
    // 波动档：96%
    if (i === 9 && back === 2) return Math.round(n * 0.96);
    return n;
  });
  const day = { n, ok };
  if (back === 0) {
    // 今天：新格式，带 cnt。21–25 项只有 30 次样本
    day.cnt = TARGETS.map((_, i) => (i >= 20 ? 30 : n));
  }
  days[key] = day;
}

function doc() {
  // NOLV=1 模拟线上旧数据（没有 level 字段），验证前端能否自己算出细分状态
  var svc = process.env.NOLV
    ? services.map((s) => { var o = Object.assign({}, s); delete o.level; return o; })
    : services;
  return { ok: true, source: 'synth', seq: 1, intervalSec: 120, updated: now, services: svc, since: SINCE, hist, days };
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/api/bnet/status') {
    // ?file=<绝对路径> / REALFILE=... 直接吐本地抓取的真实数据，便于离线验证渲染
    const f = url.searchParams.get('file') || process.env.REALFILE || '';
    if (f) {
      try {
        const buf = fs.readFileSync(f, 'utf8');
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(buf);
      } catch (e) { /* 落到合成数据 */ }
    }
    if (url.searchParams.get('real')) {
      try {
        const r = await fetch('https://status.blacknet.cc.cd/api/bnet/status?t=' + Date.now());
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        return res.end(await r.text());
      } catch (e) { /* 落到合成数据 */ }
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(JSON.stringify(doc()));
  }
  let p = url.pathname;
  if (p === '/') p = '/index.html';
  else if (p === '/bnet' || p === '/bnet/') p = '/bnet/index.html';
  if (!path.extname(p) && p !== '/index.html') p += '.html';
  const file = path.join(ROOT, p);
  if (!file.startsWith(path.resolve(ROOT))) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('404'); }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
}).listen(PORT, '127.0.0.1', () => {
  console.log('synth mock on http://127.0.0.1:' + PORT + '/bnet  targets=' + N);
});
