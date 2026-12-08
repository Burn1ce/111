// DeepSeek 本地转发代理
// 用途：WorkBuddy 预览面板的 CSP 禁止页面直连 api.deepseek.com，但允许 127.0.0.1:*。
// 页面把带 API Key 的请求发到本机 8787 端口，本服务原样转发到 DeepSeek，并把响应（含 SSE 流）回传。
// 不保存任何 API Key 或对话内容。

const http = require('http');
const https = require('https');

const PORT = 8787;
const TARGET_HOST = 'api.deepseek.com';

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const headers = Object.assign({}, req.headers);
    delete headers.host;
    delete headers['content-length'];
    headers.host = TARGET_HOST;

    const upstream = https.request({
      hostname: TARGET_HOST,
      port: 443,
      method: req.method,
      path: req.url,
      headers
    }, (upRes) => {
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
    });

    upstream.on('error', (e) => {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: 'upstream error: ' + e.message } }));
    });

    if (body.length) upstream.write(body);
    upstream.end();
  });
});

server.on('error', (e) => {
  console.error('proxy error:', e.message);
  process.exitCode = 1;
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('DeepSeek local proxy listening on http://127.0.0.1:' + PORT);
});
