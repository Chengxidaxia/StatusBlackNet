// Worker 单测：假 Upstash + 真实探测（不影响线上，会真的发几次外网请求）
// 重点验证：since 推断（老项 0 / 新项 = 本次上线时刻）、days.cnt 每项独立计数、同槽重跑不重复
//   node tools/test-probe.mjs
import http from 'node:http';

const store = new Map();
const srv = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => { b += c; });
  req.on('end', () => {
    let out = null;
    try {
      const args = JSON.parse(b || '[]');
      const cmd = String(args[0] || '').toLowerCase();
      if (cmd === 'get') out = store.has(args[1]) ? store.get(args[1]) : null;
      else if (cmd === 'set') { store.set(args[1], args[2]); out = 'OK'; }
      else out = { error: 'unsupported ' + cmd };
    } catch (e) {
      out = { error: String(e.message || e) };
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ result: out }));
  });
});
await new Promise((r) => srv.listen(8792, '127.0.0.1', r));

// 预置线上形态的旧数据：12 项、无 since / 无 cnt、hist 位串 12 位
const oldSlot = Math.floor(Date.now() / 120000) - 1;
const OLD = {
  v: 1, updated: Date.now() - 120000, seq: 7, intervalSec: 120,
  services: new Array(12).fill(0).map((_, i) => ({ id: 'old' + i, name: '旧' + i, url: 'https://x/' + i, ok: true, ms: 100, code: 200, err: '', at: 0 })),
  hist: [[oldSlot, '1'.repeat(12)], [oldSlot - 1, '1'.repeat(12)]],
  days: { '2026-11-07': { n: 100, ok: new Array(12).fill(99) } },
};
store.set('bn:status:v1', JSON.stringify(OLD));

const mod = await import('../worker/status-probe.js');
const env = { UPSTASH_REDIS_REST_URL: 'http://127.0.0.1:8792', UPSTASH_REDIS_REST_TOKEN: 'test' };
const ctx = { waitUntil() {} };

const t0 = Date.now();
let j;
for (let i = 1; i <= 2; i++) {
  const res = await mod.default.fetch(new Request('https://w.dev/run'), env, ctx);
  j = await res.json();
  if (!j.ok) { console.log('run', i, '失败：', j.error); continue; }
  const d = j.doc;
  console.log(`run ${i} → 服务 ${d.services.length} | hist ${d.hist.length} | seq ${d.seq} | 耗时 ${Date.now() - t0}ms`);
  console.log('   状态', d.services.map((s) => (s.ok ? '✓' : '✗')).join(''));
}

const doc = JSON.parse(store.get('bn:status:v1'));
console.log('\n--- since ---');
console.log('长度', doc.since.length, '| 前 12 项全 0:', doc.since.slice(0, 12).every((x) => x === 0));
console.log('后 13 项:', doc.since.slice(12).map((x) => (x ? new Date(x).toISOString() : 0)).join('\n            '));
console.log('后 13 项都晚于 1 分钟前:', doc.since.slice(12).every((x) => x > Date.now() - 60000));

console.log('\n--- 今日 days ---');
const dk = Object.keys(doc.days).sort().pop();
const d = doc.days[dk];
console.log('key', dk, '| n', d.n, '| ok 长度', d.ok.length, '| cnt 长度', d.cnt.length || '(无)');
console.log('cnt 前 12:', JSON.stringify((d.cnt || []).slice(0, 12)), '  后 13:', JSON.stringify((d.cnt || []).slice(12)));
console.log('ok  前 12:', JSON.stringify(d.ok.slice(0, 12)));
console.log('位串长度:', doc.hist[0][1].length, '（应为 25）');
console.log('\n键大小：', (store.get('bn:status:v1') || '').length, '字节');

srv.close();
