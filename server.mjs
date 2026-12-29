import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'loom-state.json');

const HOST = process.env.LOOM_HOST || '127.0.0.1';
const PORT = Number(process.env.LOOM_PORT || 4288);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readRequestBody(req, maxBytes = 8 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error('Request payload too large');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function ensureDataDir() {
  await fs.mkdir(DATA_DIR, { recursive: true });
}

async function handleApiStateGet(res) {
  try {
    const raw = await fs.readFile(STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    sendJson(res, 200, { ok: true, exists: true, state: parsed });
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      sendJson(res, 200, { ok: true, exists: false, state: null });
      return;
    }
    sendJson(res, 500, { ok: false, error: err?.message || 'Failed to read state' });
  }
}

async function handleApiStatePost(req, res) {
  try {
    const raw = await readRequestBody(req);
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      sendJson(res, 400, { ok: false, error: 'Invalid state object' });
      return;
    }
    await ensureDataDir();
    const tmpFile = `${STATE_FILE}.tmp`;
    await fs.writeFile(tmpFile, JSON.stringify(parsed, null, 2), 'utf8');
    await fs.rename(tmpFile, STATE_FILE);
    sendJson(res, 200, { ok: true, savedAt: new Date().toISOString() });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err?.message || 'Failed to save state' });
  }
}

async function handleApiStateReset(res) {
  try {
    await fs.rm(STATE_FILE, { force: true });
    sendJson(res, 200, { ok: true });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err?.message || 'Failed to reset state' });
  }
}

async function handleLlmProxy(req, res) {
  try {
    const raw = await readRequestBody(req);
    const { endpoint, apiKey, model, messages, temperature = 0.35, max_tokens = 2400 } = JSON.parse(raw);

    if (!endpoint || !model || !Array.isArray(messages)) {
      sendJson(res, 400, { ok: false, error: 'Missing endpoint, model, or messages' });
      return;
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(endpoint);
    } catch {
      sendJson(res, 400, { ok: false, error: 'Invalid endpoint URL' });
      return;
    }
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
      sendJson(res, 400, { ok: false, error: 'Only http/https endpoints are allowed' });
      return;
    }

    const cleanBase = endpoint.replace(/\/+$/, '');
    const targetUrl = cleanBase.endsWith('/chat/completions')
      ? cleanBase
      : `${cleanBase}/chat/completions`;

    const headers = {
      'Content-Type': 'application/json',
    };
    if (apiKey && apiKey.trim()) {
      headers.Authorization = `Bearer ${apiKey.trim()}`;
    }

    const upstream = await fetch(targetUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        messages,
        temperature,
        max_tokens,
        stream: false,
      }),
    });

    const text = await upstream.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // keep raw text
    }

    if (!upstream.ok) {
      sendJson(res, upstream.status, {
        ok: false,
        error: json?.error?.message || text.slice(0, 400) || `Upstream HTTP ${upstream.status}`,
      });
      return;
    }

    const content = json?.choices?.[0]?.message?.content ?? '';
    sendJson(res, 200, {
      ok: true,
      content,
      usage: json?.usage || null,
      model: json?.model || model,
    });
  } catch (err) {
    sendJson(res, 502, { ok: false, error: err?.message || 'Proxy request failed' });
  }
}

async function serveStatic(req, res, pathname) {
  const safePath = pathname === '/' ? '/index.html' : pathname;
  const resolved = path.resolve(PUBLIC_DIR, `.${safePath}`);
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  try {
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    const data = await fs.readFile(resolved);
    res.writeHead(200, {
      'Content-Type': mime,
      'Cache-Control': 'no-cache',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'credentialless',
    });
    res.end(data);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Internal server error');
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || `${HOST}:${PORT}`}`);
  const { pathname } = url;

  if (pathname === '/api/health' && req.method === 'GET') {
    sendJson(res, 200, {
      ok: true,
      app: 'Loom 2028',
      node: process.version,
      time: new Date().toISOString(),
    });
    return;
  }

  if (pathname === '/api/state' && req.method === 'GET') {
    await handleApiStateGet(res);
    return;
  }

  if (pathname === '/api/state' && req.method === 'POST') {
    await handleApiStatePost(req, res);
    return;
  }

  if (pathname === '/api/state/reset' && req.method === 'POST') {
    await handleApiStateReset(res);
    return;
  }

  if (pathname === '/api/llm-proxy' && req.method === 'POST') {
    await handleLlmProxy(req, res);
    return;
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    await serveStatic(req, res, decodeURIComponent(pathname));
    return;
  }

  res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Method Not Allowed');
});

server.listen(PORT, HOST, () => {
  console.log(`[Loom 2028] Running at http://${HOST}:${PORT}`);
  console.log(`[Loom 2028] State file: ${STATE_FILE}`);
});
