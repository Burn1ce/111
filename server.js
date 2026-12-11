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
 * 本地运行：
 *   AI_API_KEY=sk-xxx node server.js
 *   然后访问 http://127.0.0.1:3000/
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

/* 把两个检索来源合并进同一组 messages，只调用一次外接模型。 */
function buildMessages(payload) {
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
    if (!AI_API_KEY) return unavailable(res);

    const stream = payload.stream !== false;
    const temperature = payload.task === 'identify' ? 0
      : (payload.task === 'quick-cards' ? 0.9 : 0.2);
    const body = JSON.stringify({
      model: AI_MODEL,
      messages: buildMessages(payload),
      stream: stream,
      temperature: temperature
    });

    let target;
    try { target = new URL(AI_BASE_URL + '/chat/completions'); }
    catch (e) { return unavailable(res); }

    const transport = target.protocol === 'http:' ? http : https;
    const upstream = transport.request({
      hostname: target.hostname,
      port: target.port || (target.protocol === 'http:' ? 80 : 443),
      path: target.pathname + target.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + AI_API_KEY,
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
const BLOCKED_FILES = new Set(['server.js', 'deepseek-proxy.js']);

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
