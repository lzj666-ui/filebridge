#!/usr/bin/env node
'use strict';

/**
 * FileBridge - 大文件网页传输服务
 * 零第三方依赖，仅使用 Node.js 内置模块。
 *
 * 特性：
 *  - 分块流式上传（默认 16MB/块），浏览器直接传 10GB+ 文件不爆内存
 *  - 断点续传：刷新页面 / 断网后重传已完成的分块自动跳过
 *  - 每块与整文件 SHA-256 校验
 *  - 支持 HTTP Range 断点下载
 *  - 可选 AUTH_TOKEN 访问口令
 */

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { Transform } = require('stream');
const { pipeline, finished } = require('stream/promises');

// ----------------------------- 配置 ---------------------------------------
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(process.env.TMPDIR || '/tmp', 'filebridge'));
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const FILES_DIR = path.join(DATA_DIR, 'files');
const PORT = Number(process.env.PORT || 8000);
const HOST = process.env.HOST || '0.0.0.0';
const AUTH_TOKEN = process.env.AUTH_TOKEN || '';
const MAX_CHUNK = Number(process.env.MAX_CHUNK || 64 * 1024 * 1024); // 单块上限 64MB
const MAX_FILE = Number(process.env.MAX_FILE || 100 * 1024 * 1024 * 1024); // 单文件上限 100GB
const DEBUG = process.env.DEBUG === '1';

const MIME = {
  '.txt': 'text/plain; charset=utf-8', '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.xml': 'application/xml; charset=utf-8',
  '.pdf': 'application/pdf', '.zip': 'application/zip', '.gz': 'application/gzip',
  '.tar': 'application/x-tar', '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
  '.flac': 'audio/flac', '.exe': 'application/octet-stream',
  '.csv': 'text/csv; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
};

// ----------------------------- 工具 ---------------------------------------
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function randId(bytes = 16) { return crypto.randomBytes(bytes).toString('hex'); }

function safeName(name) {
  return String(name || 'file').replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 200) || 'file';
}

function contentDisposition(name) {
  const ascii = safeName(name).replace(/[^\x20-\x7E]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function mimeOf(name) { return MIME[path.extname(name).toLowerCase()] || 'application/octet-stream'; }

// 可选 TURN 注入：设置 TURN_URLS / TURN_USERNAME / TURN_CREDENTIAL 环境变量即可让跨网直连走中继
function turnIceServers() {
  const urls = String(process.env.TURN_URLS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!urls.length) return [];
  const username = process.env.TURN_USERNAME || '';
  const credential = process.env.TURN_CREDENTIAL || '';
  return urls.map((u) => (username ? { urls: u, username, credential } : { urls: u }));
}

async function writeJsonAtomic(file, obj) {
  const tmp = `${file}.${randId(4)}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(obj, null, 2));
  await fsp.rename(tmp, file);
}

// 每个上传任务一把锁，串行化 meta.json 更新，避免并发表写坏
const locks = new Map();
function withLock(id, fn) {
  const prev = locks.get(id) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  locks.set(id, run);
  const cleanup = () => { if (locks.get(id) === run) locks.delete(id); };
  // 同时处理成功与失败，避免产生未捕获的 Promise rejection 导致进程退出
  run.then(cleanup, cleanup);
  return run;
}

function authOk(req, url) {
  if (!AUTH_TOKEN) return true;
  return req.headers['x-auth-token'] === AUTH_TOKEN || url.searchParams.get('token') === AUTH_TOKEN;
}

function freeBytes() {
  try {
    const s = fs.statfsSync(DATA_DIR);
    return Number(s.bavail) * Number(s.bsize);
  } catch { return -1; }
}

function chunkPath(uploadId, index) {
  return path.join(UPLOADS_DIR, uploadId, 'chunks', `${String(index).padStart(8, '0')}.part`);
}
function metaPath(uploadId) { return path.join(UPLOADS_DIR, uploadId, 'meta.json'); }
function fileMetaPath(id) { return path.join(FILES_DIR, `${id}.json`); }
function filePath(id) { return path.join(FILES_DIR, `${id}.bin`); }

async function readMeta(uploadId) {
  try { return JSON.parse(await fsp.readFile(metaPath(uploadId), 'utf8')); }
  catch { throw new HttpError(404, '上传任务不存在或已过期'); }
}

async function readFileMeta(id) {
  if (!/^[a-f0-9]{16,64}$/.test(id)) throw new HttpError(404, '文件不存在');
  try { return JSON.parse(await fsp.readFile(fileMetaPath(id), 'utf8')); }
  catch { throw new HttpError(404, '文件不存在'); }
}

async function listFiles() {
  const entries = await fsp.readdir(FILES_DIR);
  const files = [];
  for (const e of entries) {
    if (!e.endsWith('.json')) continue;
    try {
      const m = JSON.parse(await fsp.readFile(path.join(FILES_DIR, e), 'utf8'));
      const st = await fsp.stat(filePath(m.id));
      files.push({
        id: m.id, name: m.name, size: m.size, sha256: m.sha256,
        uploadedAt: m.uploadedAt, mime: m.mime,
        downloaded: m.downloaded || 0, available: true, diskSize: st.size,
      });
    } catch { /* 元数据存在但文件缺失，忽略 */ }
  }
  files.sort((a, b) => b.uploadedAt - a.uploadedAt);
  return files;
}

// ----------------------------- 上传 ---------------------------------------
async function apiUploadInit(req, res, url, body) {
  const name = safeName(body.name || 'file');
  const size = Number(body.size);
  const clientKey = String(body.clientKey || '').slice(0, 300);
  const chunkSize = Math.min(MAX_CHUNK, Math.max(1024 * 1024, Number(body.chunkSize) || 16 * 1024 * 1024));
  if (!Number.isFinite(size) || size < 0) throw new HttpError(400, '文件大小无效');
  if (size > MAX_FILE) throw new HttpError(413, '文件超过服务端限制');
  const avail = freeBytes();
  if (avail > 0 && avail < size) throw new HttpError(507, `磁盘空间不足，需要 ${size} 字节，可用 ${avail} 字节`);

  // 同浏览器刷新后按 clientKey 找回原任务，实现续传
  if (clientKey) {
    const dirs = await fsp.readdir(UPLOADS_DIR);
    for (const d of dirs) {
      let m;
      try { m = JSON.parse(await fsp.readFile(metaPath(d), 'utf8')); } catch { continue; }
      if (m.clientKey === clientKey && m.name === name && m.size === size && m.status === 'uploading') {
        return json(res, 200, {
          uploadId: d, chunkSize: m.chunkSize, totalChunks: m.totalChunks,
          uploadedChunks: Object.keys(m.chunks || {}).map(Number).sort((a, b) => a - b),
          resumed: true,
        });
      }
    }
  }

  const uploadId = randId();
  const dir = path.join(UPLOADS_DIR, uploadId);
  await fsp.mkdir(path.join(dir, 'chunks'), { recursive: true });
  const meta = {
    uploadId, clientKey, name, size, chunkSize,
    totalChunks: size === 0 ? 0 : Math.ceil(size / chunkSize),
    status: 'uploading', createdAt: Date.now(), chunks: {},
  };
  await writeJsonAtomic(metaPath(uploadId), meta);
  json(res, 200, {
    uploadId, chunkSize: meta.chunkSize, totalChunks: meta.totalChunks,
    uploadedChunks: [], resumed: false,
  });
}

async function apiUploadStatus(req, res, url) {
  const id = url.pathname.split('/')[3];
  const m = await readMeta(id);
  json(res, 200, {
    uploadId: m.uploadId, name: m.name, size: m.size, chunkSize: m.chunkSize,
    totalChunks: m.totalChunks, status: m.status,
    uploadedChunks: Object.keys(m.chunks || {}).map(Number).sort((a, b) => a - b),
  });
}

async function apiUploadChunk(req, res, url) {
  const parts = url.pathname.split('/');
  const id = parts[3];
  const index = Number(parts[5]);
  const m = await readMeta(id);
  if (m.status !== 'uploading') throw new HttpError(409, '该上传任务已结束');
  if (!Number.isInteger(index) || index < 0 || index >= m.totalChunks) throw new HttpError(400, '分块序号无效');
  const declared = Number(req.headers['content-length'] || 0);
  if (declared > MAX_CHUNK + 1024) throw new HttpError(413, '分块过大');

  const expected = index === m.totalChunks - 1
    ? m.size - index * m.chunkSize
    : m.chunkSize;
  const finalPath = chunkPath(id, index);
  const tmpPath = `${finalPath}.${randId(4)}.tmp`;
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  const counter = new Transform({
    transform(c, _enc, cb) {
      bytes += c.length;
      if (bytes > MAX_CHUNK) return cb(new HttpError(413, '分块过大'));
      hash.update(c);
      cb(null, c);
    },
  });

  try {
    await pipeline(req, counter, fs.createWriteStream(tmpPath, { flags: 'wx' }));
    if (bytes !== expected) throw new HttpError(400, `分块大小不符：期望 ${expected}，收到 ${bytes}`);
    await fsp.rename(tmpPath, finalPath);
  } catch (e) {
    await fsp.unlink(tmpPath).catch(() => {});
    throw e;
  }

  const digest = hash.digest('hex');
  const uploadedCount = await withLock(id, async () => {
    const fresh = await readMeta(id);
    fresh.chunks[index] = { size: bytes, sha256: digest, at: Date.now() };
    await writeJsonAtomic(metaPath(id), fresh);
    return Object.keys(fresh.chunks).length;
  });
  json(res, 200, { ok: true, index, uploadedCount, totalChunks: m.totalChunks });
}

/** 顺序读取所有分块，边拼装边校验每块与整体哈希 */
async function assemble(id, m) {
  const ids = Object.keys(m.chunks).map(Number).sort((a, b) => a - b);
  if (ids.length !== m.totalChunks) throw new HttpError(409, '还有分块未上传完成');
  for (let i = 0; i < m.totalChunks; i++) {
    if (!m.chunks[i]) throw new HttpError(409, `缺少第 ${i} 个分块`);
  }

  const tmpOut = path.join(FILES_DIR, `${id}.${randId(4)}.tmp`);
  const out = fs.createWriteStream(tmpOut, { flags: 'wx' });
  const fileHash = crypto.createHash('sha256');
  let written = 0;

  try {
    for (let i = 0; i < m.totalChunks; i++) {
      const chunkHash = crypto.createHash('sha256');
      const rs = fs.createReadStream(chunkPath(id, i), { highWaterMark: 4 * 1024 * 1024 });
      await new Promise((resolve, reject) => {
        const onError = (e) => { cleanup(); reject(e); };
        const cleanup = () => {
          rs.removeListener('error', onError);
          rs.removeListener('end', onEnd);
          out.removeListener('error', onError);
        };
        const onEnd = () => { cleanup(); resolve(); };
        rs.on('error', onError);
        out.on('error', onError);
        rs.on('end', onEnd);
        rs.on('data', (c) => {
          fileHash.update(c);
          chunkHash.update(c);
          written += c.length;
          if (!out.write(c)) {
            rs.pause();
            out.once('drain', () => rs.resume());
          }
        });
      });
      if (chunkHash.digest('hex') !== m.chunks[i].sha256) {
        throw new HttpError(500, `第 ${i} 个分块校验失败，请重新上传该文件`);
      }
    }
    out.end();
    await finished(out);
    if (written !== m.size) throw new HttpError(500, `文件大小不符：期望 ${m.size}，实得 ${written}`);
  } catch (e) {
    out.destroy();
    await fsp.unlink(tmpOut).catch(() => {});
    throw e;
  }

  const finalPath = filePath(id);
  const meta = {
    id, name: m.name, size: m.size, sha256: fileHash.digest('hex'),
    mime: mimeOf(m.name), uploadedAt: Date.now(), downloaded: 0,
  };
  await fsp.rename(tmpOut, finalPath);
  await writeJsonAtomic(fileMetaPath(id), meta);
  // 清理临时分块属于收尾工作：即使失败也不应让一次已完成的上传报错
  try {
    await fsp.rm(path.join(UPLOADS_DIR, id), { recursive: true, force: true });
  } catch (e) {
    console.warn('[警告] 临时分块清理失败，文件本身已保存:', e.message);
  }
  return meta;
}

async function apiUploadComplete(req, res, url) {
  const id = url.pathname.split('/')[3];
  const meta = await withLock(id, async () => {
    const m = await readMeta(id);
    if (m.status === 'done') throw new HttpError(409, '该任务已完成');
    const result = await assemble(id, m);
    return result;
  });
  if (DEBUG) console.log('[完成]', meta.name, meta.size);
  json(res, 200, { file: meta });
}

async function apiUploadCancel(req, res, url) {
  const id = url.pathname.split('/')[3];
  await withLock(id, async () => {
    await fsp.rm(path.join(UPLOADS_DIR, id), { recursive: true, force: true });
  });
  json(res, 200, { ok: true });
}

// ----------------------------- 下载 ---------------------------------------
async function serveDownload(req, res, url, id) {
  const m = await readFileMeta(id);
  const fp = filePath(id);
  let st;
  try { st = await fsp.stat(fp); } catch { throw new HttpError(404, '文件已不存在'); }

  const baseHeaders = {
    'Content-Type': m.mime || 'application/octet-stream',
    'Content-Disposition': contentDisposition(m.name),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!match) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
      return res.end();
    }
    let start, end;
    if (match[1] === '' && match[2] !== '') {
      const suffix = Number(match[2]);
      start = Math.max(0, st.size - suffix);
      end = st.size - 1;
    } else {
      start = Number(match[1]);
      end = match[2] === '' ? st.size - 1 : Number(match[2]);
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= st.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
      return res.end();
    }
    end = Math.min(end, st.size - 1);
    res.writeHead(206, {
      ...baseHeaders,
      'Content-Range': `bytes ${start}-${end}/${st.size}`,
      'Content-Length': end - start + 1,
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(fp, { start, end }).on('error', () => res.destroy()).pipe(res);
  } else {
    res.writeHead(200, { ...baseHeaders, 'Content-Length': st.size });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(fp).on('error', () => res.destroy()).pipe(res);
  }
  // 记录一次下载（不阻塞响应）
  fsp.readFile(fileMetaPath(id), 'utf8').then((raw) => {
    const f = JSON.parse(raw); f.downloaded = (f.downloaded || 0) + 1;
    return writeJsonAtomic(fileMetaPath(id), f);
  }).catch(() => {});
}

// ----------------------------- RTC 信令 -----------------------------------
// 点对点快传的信令撮合：房间只存 SDP/ICE 元数据（几 KB），文件数据走浏览器直连，服务器不落盘
const RTC_ROOM_TTL = 10 * 60 * 1000;
const rtcRooms = new Map();

function rtcRoomOf(id) {
  if (!/^[a-z0-9]{8}$/.test(id)) throw new HttpError(404, '传输码无效');
  const room = rtcRooms.get(id);
  if (!room) throw new HttpError(404, '传输码无效或已过期');
  room.updatedAt = Date.now();
  return room;
}

async function apiRtcRoomCreate(req, res) {
  const now = Date.now();
  for (const [id, room] of rtcRooms) {
    if (now - room.updatedAt > RTC_ROOM_TTL) rtcRooms.delete(id);
  }
  const body = await readBody(req);
  const meta = {
    name: safeName(body.name || 'file'),
    size: Number(body.size) || 0,
    mime: mimeOf(body.name || ''),
  };
  const id = randId(4);
  rtcRooms.set(id, { id, meta, offer: null, answer: null, candidates: [], offerRev: 0, answerRev: 0, relay: null, updatedAt: now });
  json(res, 200, { roomId: id });
}

async function apiRtcRoomDispatch(req, res, url, id, action) {
  const room = rtcRoomOf(id);
  if (req.method === 'GET' && !action) {
    return json(res, 200, {
      meta: room.meta, offer: room.offer, answer: room.answer, candidates: room.candidates,
      offerRev: room.offerRev, answerRev: room.answerRev, relay: room.relay || null,
    });
  }
  if (req.method === 'DELETE' && !action) {
    rtcRooms.delete(id);
    return json(res, 200, { ok: true });
  }
  const body = await readBody(req);
  if (req.method === 'POST' && action === 'offer') {
    room.offer = body.offer || null;
    room.offerRev = Math.max(1, Number(body.rev) || room.offerRev + 1);
    room.answer = null;
    room.answerRev = 0;
    room.candidates = [];
    return json(res, 200, { ok: true });
  }
  if (req.method === 'POST' && action === 'answer') {
    room.answer = body.answer || null;
    room.answerRev = Math.max(1, Number(body.rev) || room.answerRev + 1);
    return json(res, 200, { ok: true });
  }
  if (req.method === 'POST' && action === 'relay') {
    // 直连失败降级：先标记 uploading 让接收端知道进度，完成后标记 ready 并附文件 ID
    room.relay = {
      state: body.state === 'ready' ? 'ready' : 'uploading',
      fileId: String(body.fileId || ''),
    };
    return json(res, 200, { ok: true });
  }
  if (req.method === 'POST' && action === 'candidates') {
    room.candidates.push({
      from: body.from === 'receiver' ? 'receiver' : 'sender',
      candidate: body.candidate || null,
    });
    return json(res, 200, { ok: true });
  }
  throw new HttpError(404, '接口不存在');
}

// ----------------------------- 静态文件 -----------------------------------
async function serveStatic(res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  if (rel.includes('..')) throw new HttpError(400, '非法路径');
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR)) throw new HttpError(403, '禁止访问');
  let data;
  try { data = await fsp.readFile(file); }
  catch { throw new HttpError(404, '页面不存在'); }
  const ext = path.extname(file).toLowerCase();
  const types = {
    '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8', '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon', '.png': 'image/png',
  };
  res.writeHead(200, {
    'Content-Type': types[ext] || 'application/octet-stream',
    'Content-Length': data.length,
    'Cache-Control': 'no-cache',
  });
  res.end(data);
}

// ----------------------------- 路由 ---------------------------------------
async function readBody(req, limit = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, '请求体过大');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new HttpError(400, 'JSON 格式错误'); }
}

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;

  if (p === '/__health') return json(res, 200, { ok: true, service: 'FileBridge' });
  if (p === '/api/config') {
    return json(res, 200, {
      authRequired: !!AUTH_TOKEN, maxChunk: MAX_CHUNK, maxFile: MAX_FILE,
      defaultChunk: Math.min(16 * 1024 * 1024, MAX_CHUNK),
      iceServers: turnIceServers(),
    });
  }
  if ((p.startsWith('/api/') || p.startsWith('/d/')) && !authOk(req, url)) {
    if (p.startsWith('/d/')) {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('需要访问口令');
    }
    return json(res, 401, { error: '访问口令不正确' });
  }

  if (p === '/api/upload/init' && req.method === 'POST') {
    return apiUploadInit(req, res, url, await readBody(req));
  }
  if (/^\/api\/upload\/[^/]+\/status$/.test(p) && req.method === 'GET') {
    return apiUploadStatus(req, res, url);
  }
  if (/^\/api\/upload\/[^/]+\/chunk\/\d+$/.test(p) && req.method === 'PUT') {
    return apiUploadChunk(req, res, url);
  }
  if (/^\/api\/upload\/[^/]+\/complete$/.test(p) && req.method === 'POST') {
    return apiUploadComplete(req, res, url);
  }
  if (/^\/api\/upload\/[^/]+$/.test(p) && req.method === 'DELETE') {
    return apiUploadCancel(req, res, url);
  }
  if (p === '/api/files' && req.method === 'GET') {
    const files = await listFiles();
    return json(res, 200, { files, usedBytes: files.reduce((s, f) => s + f.size, 0), freeBytes: freeBytes() });
  }
  if (/^\/api\/files\/[^/]+$/.test(p) && req.method === 'DELETE') {
    const id = p.split('/')[3];
    await readFileMeta(id);
    await fsp.rm(filePath(id), { force: true });
    await fsp.rm(fileMetaPath(id), { force: true });
    return json(res, 200, { ok: true });
  }
  if (/^\/api\/files\/[^/]+\/download$/.test(p) && (req.method === 'GET' || req.method === 'HEAD')) {
    return serveDownload(req, res, url, p.split('/')[3]);
  }
  if (/^\/d\/[a-f0-9]+$/.test(p) && (req.method === 'GET' || req.method === 'HEAD')) {
    return serveDownload(req, res, url, p.split('/')[2]);
  }

  if (p === '/api/rtc/rooms' && req.method === 'POST') {
    return apiRtcRoomCreate(req, res);
  }
  const rtcMatch = /^\/api\/rtc\/rooms\/([a-z0-9]{8})(?:\/(offer|answer|candidates|relay))?$/.exec(p);
  if (rtcMatch) {
    return apiRtcRoomDispatch(req, res, url, rtcMatch[1], rtcMatch[2]);
  }

  if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(res, url);
  throw new HttpError(404, '接口不存在');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    if (res.headersSent) { res.destroy(); return; }
    const status = e instanceof HttpError ? e.status : 500;
    if (status >= 500) console.error('[错误]', e);
    json(res, status, { error: e.message || '服务器内部错误' });
  });
});

// 大文件上传：禁用 Node 默认的 5 分钟请求超时与 body 解析
server.requestTimeout = 0;
server.headersTimeout = 120000;
server.keepAliveTimeout = 130000;
server.maxRequestsPerSocket = 0;

async function main() {
  await fsp.mkdir(UPLOADS_DIR, { recursive: true });
  await fsp.mkdir(FILES_DIR, { recursive: true });
  server.listen(PORT, HOST, () => {
    const nets = os.networkInterfaces();
    const ips = [];
    for (const list of Object.values(nets)) {
      for (const n of list || []) {
        if (n.family === 'IPv4' && !n.internal) ips.push(n.address);
      }
    }
    console.log('\n  FileBridge 文件快传 已启动');
    console.log(`  本机访问:   http://localhost:${PORT}`);
    ips.forEach((ip) => console.log(`  局域网访问: http://${ip}:${PORT}`));
    console.log(`  数据目录:   ${DATA_DIR}`);
    console.log(`  访问口令:   ${AUTH_TOKEN ? '已启用' : '未启用（仅内网使用）'}`);
    console.log('  按 Ctrl+C 停止\n');
  });
}

main().catch((e) => { console.error(e); process.exit(1); });
