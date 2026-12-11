'use strict';
/**
 * K01「单一外部模型」后端 —— Node.js 原生实现，无第三方依赖。
 *
 * 架构约束
 *   1. 页面所有 AI 生成只调用 POST /api/chat；后端只有这一个模型接口。
 *   2. 外接模型的密钥 / 地址 / 模型名全部来自服务端环境变量：
 *        AI_API_KEY      必填，外接 API 密钥（绝不下发到前端）
 *        AI_BASE_URL     可选，默认 https://api.deepseek.com/v1（OpenAI 兼容）
 *        AI_MODEL        可选，默认 deepseek-chat
 *        PAPER_CORPUS_FILE 可选，论文库 JSON 语料（相对本文件），用于论文 RAG 检索
 *        PORT            可选，默认 3000（部署平台注入）
 *   3. 保留两个 RAG 检索来源：标准库结果由前端检索后传入，论文库结果由后端
 *      从 PAPER_CORPUS_FILE 检索；两者合并进同一次模型调用，不产生第二次生成。
 *   4. 上游失败 / 未配置密钥 / 请求异常，一律返回「AI 服务暂不可用」，
 *      绝不回退到任何平台内置模型。
 *
 * 本地运行（推荐）：
 *   1. 双击 start.cmd
 *   2. 浏览器访问 http://127.0.0.1:3000/
 *   3. 在「设置 → 后端设置」里填写外接 API，保存即可使用
 *
 * 配置读取顺序（同名变量以先到者优先）：
 *   /api/chat 请求体 config（网页设置） > 平台环境变量 > api-config.txt > .env
 *   当前阶段网页可提交密钥，密钥随请求体到达服务端后只用于上游 Authorization 头；
 *   不写入页面代码、不出现在 URL。后续关闭请求体 config 即可改回纯后端托管。
 *   两个本地配置文件静态托管一律 404，且已加入 .gitignore。
 *
 * 部署到线上时：由平台注入 AI_API_KEY / AI_BASE_URL / AI_MODEL 环境变量，
 *   不要上传 api-config.txt 或 .env。
 *
 * 论文库语料格式（可选，JSON 数组）：
 *   [{ "title": "...", "abstract": "...", "keywords": "...", "source": "...", "year": "2024" }]
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;

/* 本地配置入口：优先 api-config.txt（记事本可直接编辑），其次兼容 .env。
   平台注入的环境变量优先级最高；本地配置文件绝不下发到前端。
   兼容记事本保存时可能产生的 UTF-8 BOM 与 CRLF 换行。 */
(function loadLocalConfig() {
  ['api-config.txt', '.env'].forEach(function (name) {
    try {
      const file = path.join(ROOT, name);
      if (!fs.existsSync(file)) return;
      const lines = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
      let used = 0;
      lines.forEach(function (line) {
        const s = line.trim();
        if (!s || s.charAt(0) === '#') return;
        const m = s.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
        if (!m) return;
        if (process.env[m[1]] !== undefined) return;
        let v = m[2].trim();
        if ((v.charAt(0) === '"' && v.slice(-1) === '"') ||
            (v.charAt(0) === "'" && v.slice(-1) === "'")) v = v.slice(1, -1);
        if (!v) return;
        process.env[m[1]] = v;
        used += 1;
      });
      if (used) console.log('[K01] 已从 ' + name + ' 读取 ' + used + ' 项配置');
    } catch (e) {
      console.warn('[K01] ' + name + ' 读取失败：' + e.message);
    }
  });
})();

const AI_API_KEY = process.env.AI_API_KEY || '';
const AI_BASE_URL = String(process.env.AI_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
const AI_MODEL = process.env.AI_MODEL || 'deepseek-chat';
const PAPER_CORPUS_FILE = process.env.PAPER_CORPUS_FILE || '';
const UNAVAILABLE = 'AI 服务暂不可用';
const MAX_BODY = 1024 * 1024;

/* ------------------------------------------------------------------ *
 * 论文库 RAG 来源（可选语料文件；没有文件时不编造数据，返回空命中）      *
 * ------------------------------------------------------------------ */
let paperCorpus = [];
if (PAPER_CORPUS_FILE) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.resolve(ROOT, PAPER_CORPUS_FILE), 'utf8'));
    paperCorpus = Array.isArray(parsed) ? parsed : (parsed.items || []);
    console.log('[K01] 论文库已加载 ' + paperCorpus.length + ' 条');
  } catch (e) {
    console.warn('[K01] 论文库语料未加载：' + e.message);
  }
}

function searchPapers(question) {
  if (!paperCorpus.length) return [];
  const q = String(question || '');
  const terms = q.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, ' ').split(/\s+/).filter(Boolean);
  (q.match(/[\u4e00-\u9fa5]{2,}/g) || []).forEach(function (word) {
    for (let i = 0; i + 2 <= word.length; i++) terms.push(word.slice(i, i + 2));
  });
  if (!terms.length) return [];
  return paperCorpus.map(function (p) {
    const text = [p.title, p.abstract, p.keywords, p.source, p.year].filter(Boolean).join(' ');
    let score = 0;
    terms.forEach(function (t) { if (t && text.indexOf(t) >= 0) score += 1; });
    return { item: p, score: score };
  }).filter(function (x) { return x.score > 0; })
    .sort(function (a, b) { return b.score - a.score; })
    .slice(0, 5)
    .map(function (x, i) {
      return {
        seq: i + 1,
        title: x.item.title || '',
        abstract: x.item.abstract || '',
        keywords: x.item.keywords || '',
        source: x.item.source || '',
        year: x.item.year || ''
      };
    });
}

/* 把两个检索来源合并进同一组 messages，只调用一次外接模型。
   ping 仅供「测试连接」，不注入检索材料，避免无谓消耗。 */
function buildMessages(payload) {
  if (payload.task === 'ping') return [{ role: 'user', content: 'ping' }];
  const question = String(payload.question || '');
  const standard = payload.sources && Array.isArray(payload.sources.standard)
    ? payload.sources.standard : [];
  const suppliedPaper = payload.sources && Array.isArray(payload.sources.paper)
    ? payload.sources.paper : [];
  const paper = suppliedPaper.length ? suppliedPaper : searchPapers(question);

  const context =
    '【检索材料 · 标准库（可核验条款，优先采信）】\n' +
    (standard.length ? JSON.stringify(standard) : '（本次无命中）') +
    '\n\n【检索材料 · 论文库（文献摘要，仅供参考）】\n' +
    (paper.length ? JSON.stringify(paper) : '（本次无命中）');

  let messages = (Array.isArray(payload.messages) && payload.messages.length)
    ? payload.messages.map(function (m) {
        return {
          role: m.role === 'system' || m.role === 'assistant' ? m.role : 'user',
          content: String(m.content == null ? '' : m.content)
        };
      })
    : [{ role: 'user', content: question }];

  if (!messages.some(function (m) { return m.role === 'system'; })) {
    messages.unshift({
      role: 'system',
      content: '你是纺织术语与标准检索助手。只依据给定检索材料回答，不得编造标准号、条款号、页码或文献。'
    });
  }
  const firstUser = messages.findIndex(function (m) { return m.role === 'user'; });
  if (firstUser < 0) messages.push({ role: 'user', content: question });
  else messages.splice(firstUser, 0, { role: 'system', content: context });
  return messages;
}

function unavailable(res) {
  if (res.headersSent) { try { res.end(); } catch (e) {} return; }
  res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ error: { message: UNAVAILABLE } }));
}

/* ------------------------------------------------------------------ *
 * 唯一模型接口：POST /api/chat                                         *
 * ------------------------------------------------------------------ */
function handleChat(req, res) {
  let raw = '';
  req.on('data', function (chunk) {
    raw += chunk;
    if (raw.length > MAX_BODY) req.destroy();
  });
  req.on('end', function () {
    let payload;
    try { payload = JSON.parse(raw || '{}'); } catch (e) { return unavailable(res); }
    /* 当前阶段允许网页「设置 → 后端设置」提交配置；未提交时回落到服务端配置。
       密钥只在服务端用于上游 Authorization 头，绝不回显或写入响应。 */
    const supplied = (payload.config && typeof payload.config === 'object') ? payload.config : {};
    const useFrontend = !!String(supplied.apiKey || '').trim();
    const apiKey = useFrontend ? String(supplied.apiKey).trim() : AI_API_KEY;
    const baseUrl = String(useFrontend ? (supplied.baseUrl || AI_BASE_URL) : AI_BASE_URL).replace(/\/+$/, '');
    const model = String(useFrontend ? (supplied.model || AI_MODEL) : AI_MODEL);
    if (!apiKey) return unavailable(res);
    if (!/^https?:\/\//i.test(baseUrl)) return unavailable(res);

    const isPing = payload.task === 'ping';
    const stream = isPing ? false : (payload.stream !== false);
    const temperature = payload.task === 'identify' ? 0
      : (payload.task === 'quick-cards' ? 0.9 : 0.2);
    const requestBody = {
      model: model,
      messages: buildMessages(payload),
      stream: stream,
      temperature: temperature
    };
    if (isPing) requestBody.max_tokens = 1;
    const body = JSON.stringify(requestBody);

    let target;
    try { target = new URL(baseUrl + '/chat/completions'); }
    catch (e) { return unavailable(res); }

    const transport = target.protocol === 'http:' ? http : https;
    const upstream = transport.request({
      hostname: target.hostname,
      port: target.port || (target.protocol === 'http:' ? 80 : 443),
      path: target.pathname + target.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + apiKey,
        'Content-Length': Buffer.byteLength(body)
      }
    }, function (up) {
      if (up.statusCode < 200 || up.statusCode >= 300) {
        up.resume();
        return unavailable(res);
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      if (stream) {
        up.pipe(res);
        up.on('error', function () { try { res.end(); } catch (e) {} });
      } else {
        let buf = '';
        up.on('data', function (c) { buf += c; });
        up.on('error', function () { try { res.end(); } catch (e) {} });
        up.on('end', function () {
          let content = '';
          try {
            const j = JSON.parse(buf);
            const c = j.choices && j.choices[0];
            content = (c && c.message && c.message.content) || '';
          } catch (e) { content = ''; }
          res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: content } }] }) + '\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
        });
      }
    });
    upstream.on('error', function () { unavailable(res); });
    upstream.setTimeout(60000, function () { upstream.destroy(); });
    upstream.write(body);
    upstream.end();
  });
}

/* ------------------------------------------------------------------ *
 * 静态页面托管（不含任何密钥；禁止访问隐藏文件与服务端源码）           *
 * ------------------------------------------------------------------ */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon'
};
const BLOCKED_FILES = new Set([
  'server.js', 'deepseek-proxy.js', '.env', '.env.example',
  'api-config.txt', 'api-config.example.txt', 'start.cmd'
]);

function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname || '/'); } catch (e) { res.writeHead(400); res.end(); return; }
  if (rel === '/' || rel === '') rel = '/index.html';
  const abs = path.resolve(ROOT, '.' + rel);
  if (abs !== ROOT && abs.indexOf(ROOT + path.sep) !== 0) { res.writeHead(403); res.end(); return; }
  const base = path.basename(abs);
  if (base.charAt(0) === '.' || BLOCKED_FILES.has(base)) { res.writeHead(404); res.end(); return; }
  fs.readFile(abs, function (err, data) {
    if (err) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    if (req.method === 'HEAD') { res.end(); return; }
    res.end(data);
  });
}

const server = http.createServer(function (req, res) {
  let pathname;
  try { pathname = new URL(req.url, 'http://localhost').pathname; }
  catch (e) { res.writeHead(400); res.end(); return; }
  if (req.method === 'POST' && pathname === '/api/chat') return handleChat(req, res);
  if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, pathname);
  res.writeHead(405, { 'Allow': 'GET, HEAD, POST' });
  res.end();
});

server.listen(PORT, '0.0.0.0', function () {
  console.log('[K01] 服务已启动: http://0.0.0.0:' + PORT);
  console.log('[K01] 唯一模型接口: POST /api/chat');
  console.log('[K01] 外接模型: ' + AI_MODEL + ' @ ' + AI_BASE_URL);
  console.log('[K01] API Key: ' + (AI_API_KEY ? '已从环境变量读取' : '未配置（调用将返回「' + UNAVAILABLE + '」）'));
});
