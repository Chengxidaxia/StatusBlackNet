// ============================================================
// api/bnet/status.js — 服务状态数据（只读）
// ------------------------------------------------------------
// 路由：GET /api/bnet/status（Vercel Node Function，api/ 下按目录嵌套路由）
//
// 数据来源：Cloudflare Worker `status-probe`（见 worker/）
//           每 2 分钟探测一轮，写进 Upstash Redis 的单个键 bn:status:v1。
//           本函数只负责读出来给页面用，**绝不写**。
//
// 取数路径：
//   1) 配了 UPSTASH_REDIS_REST_URL/_TOKEN（或 Vercel KV 的 KV_REST_API_*）
//      → 直连 Upstash（正常路径）
//   2) 直连读失败，且额外配了 STATUS_UPSTREAM（另一个已部署的同类接口）
//      → 回退到它（可选，不配就不回退）
//   3) 两者都没有 / 都失败 → 返回 ok:false 并说明缺哪个环境变量
//
// 响应：
//   { ok:true, source:'upstash'|'upstream', updated, seq, intervalSec,
//     services[], hist[], days{}, since[] }
//   { ok:false, reason:'no-data' | 'read-failed' | 'no-upstash', ... }
//
// 缓存 30 秒：探测本身 2 分钟一次，压住 Upstash 的读取次数。
// ============================================================

const KEY = 'bn:status:v1';
const TIMEOUT_MS = 8000;

function makeKV(env) {
  const base = env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL || env.KV_URL || '';
  const token = env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN
    || env.KV_REST_API_READ_ONLY_TOKEN || '';
  if (!base || !token) return null;
  const get = async (k) => {
    const r = await fetch(base, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(['get', k]),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const j = await r.json().catch(() => ({}));
    if (j && j.error) throw new Error(j.error);
    return j ? j.result : null;
  };
  let host = '';
  try { host = new URL(base).host; } catch (e) { host = ''; }
  return { get, host };
}

function send(res, status, obj, cache) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', cache || 'no-store');
  res.end(JSON.stringify(obj));
}

// 可选回退：另一个已部署的同类接口。结构与直连 Upstash 一致，只把来源标清楚。
async function fromUpstream(upstream) {
  const r = await fetch(upstream + (upstream.includes('?') ? '&' : '?') + 't=' + Date.now(), {
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!r.ok) throw new Error('upstream HTTP ' + r.status);
  const doc = await r.json();
  if (!doc || doc.ok !== true) return doc || { ok: false, reason: 'no-data' };
  return Object.assign(doc, { servedBy: 'upstream' });
}

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    return res.end();
  }
  if (req.method !== 'GET') return send(res, 405, { ok: false, reason: 'method-not-allowed' });

  const kv = makeKV(process.env);
  const upstream = process.env.STATUS_UPSTREAM || '';

  // ---- 路径 1：直连 Upstash ----
  if (kv) {
    try {
      const raw = await kv.get(KEY);
      if (!raw) {
        return send(res, 200, {
          ok: false,
          reason: 'no-data',
          hint: '键 ' + KEY + ' 还没有内容：确认 status-probe Worker 已部署、cron 已触发，'
            + '且 Worker 与本项目读的是同一个 Upstash 库',
          kvHost: kv.host,
          time: new Date().toISOString(),
        }, 's-maxage=10, stale-while-revalidate=30');
      }
      const doc = JSON.parse(raw);
      return send(res, 200, Object.assign({ ok: true, source: 'upstash', kvHost: kv.host }, doc),
        'public, s-maxage=30, stale-while-revalidate=120');
    } catch (e) {
      // 直连失败时，若配了回退上游就试一次
      if (upstream) {
        try {
          const doc = await fromUpstream(upstream);
          return send(res, 200, doc, 'public, s-maxage=30, stale-while-revalidate=120');
        } catch (e2) { /* 落到下面的错误返回 */ }
      }
      return send(res, 200, {
        ok: false,
        reason: 'read-failed',
        error: String((e && e.message) || e).slice(0, 200),
        kvHost: kv.host,
        time: new Date().toISOString(),
      }, 'no-store');
    }
  }

  // ---- 路径 2：没配 Upstash，配了回退上游 ----
  if (upstream) {
    try {
      const doc = await fromUpstream(upstream);
      const cache = doc.ok === true
        ? 'public, s-maxage=30, stale-while-revalidate=120'
        : 's-maxage=10, stale-while-revalidate=30';
      return send(res, 200, doc, cache);
    } catch (e) {
      return send(res, 200, {
        ok: false,
        reason: 'read-failed',
        error: String((e && e.message) || e).slice(0, 200),
        hint: '没配 Upstash，回退上游 ' + upstream + ' 也不可达',
        time: new Date().toISOString(),
      }, 'no-store');
    }
  }

  // ---- 路径 3：什么都没配 ----
  return send(res, 200, {
    ok: false,
    reason: 'no-upstash',
    hint: '本项目缺环境变量 UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN（Vercel 项目设置 → Environment Variables），'
      + '补上后重新部署即可；也可改用 Vercel KV 的 KV_REST_API_URL / KV_REST_API_TOKEN。',
    time: new Date().toISOString(),
  }, 'no-store');
}
