import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'mobile');
const PORT = process.env.PORT || 8080;

const MAX_BODY_BYTES = 32768;
const MAX_ROOMS = Number(process.env.MAX_ROOMS || 1000);
const ROOM_TTL_MS = 3600_000;
const ALLOWED_ORIGINS = new Set(
  String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
);

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; media-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
};

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.wav': 'audio/wav',
  '.svg': 'image/svg+xml'
};

// 內存級輕量對局室狀態表（支援雙人透過四字雅號房間口令同步盤面）
const rooms = new Map();

function cleanExpiredRooms() {
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    if (now - room.updatedAt > ROOM_TTL_MS) rooms.delete(code);
  }
}
setInterval(cleanExpiredRooms, 300_000).unref();

function evictOldestRoom() {
  let oldestKey = null;
  let oldestTime = Infinity;
  for (const [code, room] of rooms.entries()) {
    if (room.updatedAt < oldestTime) {
      oldestTime = room.updatedAt;
      oldestKey = code;
    }
  }
  if (oldestKey !== null) rooms.delete(oldestKey);
}

function applySecurityHeaders(res) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(k, v);
  }
}

function applyCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (!origin) return;
  if (ALLOWED_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
}

function isSafeChildPath(baseDir, targetPath) {
  const rel = path.relative(baseDir, targetPath);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

const server = http.createServer((req, res) => {
  applySecurityHeaders(res);
  applyCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  // 1. Galaxy Cloud 容器健康檢查與狀態接口
  if (url.pathname === '/api/health') {
    sendJson(res, 200, { status: 'ok', activeRooms: rooms.size, uptime: process.uptime() });
    return;
  }

  // 2. 服務端加密級公平擲骰與雙人房間狀態同步接口
  if (url.pathname === '/api/room' && req.method === 'POST') {
    const chunks = [];
    let totalBytes = 0;
    let aborted = false;

    req.on('data', chunk => {
      if (aborted) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        aborted = true;
        sendJson(res, 413, { error: 'Payload Too Large' });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (aborted) return;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        const data = JSON.parse(raw || '{}');
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          sendJson(res, 400, { error: 'Invalid payload' });
          return;
        }
        const code = String(data.roomCode || '東山御物').trim().slice(0, 12);
        if (!code) {
          sendJson(res, 400, { error: 'Invalid roomCode' });
          return;
        }
        let room = rooms.get(code);
        if (!room) {
          if (rooms.size >= MAX_ROOMS) {
            cleanExpiredRooms();
            if (rooms.size >= MAX_ROOMS) {
              evictOldestRoom();
            }
          }
          if (rooms.size >= MAX_ROOMS) {
            sendJson(res, 503, { error: 'Room capacity reached' });
            return;
          }
          room = { code, eraIdx: data.eraIdx ?? 2, state: null, seq: 0, updatedAt: Date.now() };
          rooms.set(code, room);
        }
        if (data.action === 'roll') {
          const d1 = crypto.randomInt(1, 7);
          const d2 = crypto.randomInt(1, 7);
          room.lastDice = [d1, d2];
          room.seq++;
          room.updatedAt = Date.now();
        } else if (data.action === 'sync' && data.state && typeof data.state === 'object') {
          room.state = data.state;
          room.seq++;
          room.updatedAt = Date.now();
        }
        sendJson(res, 200, room);
      } catch {
        sendJson(res, 400, { error: 'Invalid payload' });
      }
    });
    return;
  }

  // 3. 靜態資源服務（直接將根路徑映射至 mobile/ 目錄）
  let reqPath;
  try {
    reqPath = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  if (reqPath === '/' || reqPath === '/mobile' || reqPath === '/mobile/') {
    reqPath = '/index.html';
  } else if (reqPath.startsWith('/mobile/')) {
    reqPath = reqPath.slice('/mobile'.length);
  }

  const safePath = path.normalize(reqPath).replace(/^(\.\.[\/\\])+/, '');
  const filePath = path.join(PUBLIC_DIR, safePath);

  if (!isSafeChildPath(PUBLIC_DIR, filePath)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    let cacheHeader;
    if (ext === '.html' || ext === '.js' || ext === '.mjs') {
      cacheHeader = 'no-cache, no-store, must-revalidate';
    } else if (ext === '.woff2' || ext === '.png' || ext === '.wav') {
      cacheHeader = 'public, max-age=31536000, immutable';
    } else {
      cacheHeader = 'public, max-age=60';
    }
    res.writeHead(200, {
      'Content-Type': mime,
      'Cache-Control': cacheHeader
    });
    fs.createReadStream(filePath).pipe(res);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Ban-Sugoroku server listening on http://0.0.0.0:${PORT}`);
});
