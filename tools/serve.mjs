// 本地预览：静态文件 + 把 /api/bnet/status 转发到线上真实接口
//
//   node tools/serve.mjs                 # http://127.0.0.1:8140/bnet
//   PORT=8188 node tools/serve.mjs       # 换端口（8144 被 Windows 保留时用这个）
//   BASE=http://127.0.0.1:9000/api/bnet/status node tools/serve.mjs   # 指向别的数据源
//
// 想看不依赖网络、可控的合成数据，用 tools/mock-status-synth.mjs。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 8140);
const BASE = process.env.BASE || 'https://status.blacknet.cc.cd/api/bnet/status';
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');

  if (url.pathname === '/api/bnet/status') {
    try {
      const r = await fetch(BASE + '?t=' + Date.now());
      const t = await r.text();
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(t);
    } catch (e) {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: false, reason: 'read-failed', error: String(e.message || e) }));
    }
  }

  let p = url.pathname;
  if (p === '/') p = '/index.html';
  else if (p === '/bnet' || p === '/bnet/') p = '/bnet/index.html';

  const file = path.join(ROOT, p);
  if (!file.startsWith(ROOT + path.sep)) { res.writeHead(403); return res.end(); }

  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('404'); }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(buf);
  });
}).listen(PORT, '127.0.0.1', () => {
  console.log('serve  http://127.0.0.1:' + PORT + '/          （hub）');
  console.log('       http://127.0.0.1:' + PORT + '/bnet      （状态页，数据来自 ' + BASE + '）');
});
