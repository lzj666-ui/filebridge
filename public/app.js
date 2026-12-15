'use strict';

const $ = (sel) => document.querySelector(sel);
const MB = 1024 * 1024;
// 云部署网关限制单请求体 ≤8MB（超过返回 413），客户端据此限定分块上限
const CLIENT_MAX_CHUNK_MB = 8;

const state = {
  config: { defaultChunk: 16 * MB, maxChunk: 64 * MB, maxFile: 100 * 1024 * MB },
  token: sessionStorage.getItem('fb_token') || '',
  files: [],
  items: [],
  search: '',
  online: false,
};

/* ------------------------------ 工具 ------------------------------------ */
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), u.length - 1);
  const v = n / Math.pow(1024, i);
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
}
function fmtSpeed(n) { return n > 0 ? `${fmtBytes(n)}/s` : '—'; }
function fmtEta(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '—';
  if (sec < 60) return `${Math.ceil(sec)} 秒`;
  if (sec < 3600) return `${Math.floor(sec / 60)} 分 ${Math.ceil(sec % 60)} 秒`;
  return `${Math.floor(sec / 3600)} 小时 ${Math.floor((sec % 3600) / 60)} 分`;
}
function fmtDate(ts) {
  const d = new Date(ts);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function extOf(name) { const m = /\.([^.]+)$/.exec(name || ''); return m ? m[1].slice(0, 4) : 'FILE'; }

let toastTimer;
function toast(msg, kind = '') {
  const el = $('#toast');
  el.textContent = msg;
  el.className = `toast show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast'; }, 2600);
}

function authHeaders(extra = {}) {
  return state.token ? { ...extra, 'X-Auth-Token': state.token } : extra;
}
async function api(url, opts = {}) {
  const headers = authHeaders(opts.headers || {});
  let body = opts.body;
  if (body && typeof body !== 'string') {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const res = await fetch(url, { ...opts, headers, body });
  const ct = res.headers.get('content-type') || '';
  let data;
  try { data = ct.includes('json') ? await res.json() : await res.text(); } catch { data = null; }
  if (!res.ok) {
    if (res.status === 402) {
      const err = new Error('站点今日流量已达上限（每日 0 点重置），暂时无法使用');
      err.status = 402;
      throw err;
    }
    const err = new Error((data && data.error) || `请求失败 (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}
function tokenQuery() { return state.token ? `?token=${encodeURIComponent(state.token)}` : ''; }

/* ------------------------------ 启动 ------------------------------------ */
function applySavedSettings() {
  // 云部署网关限制单请求体 ≤8MB，客户端强制 clamp，避免历史保存的大分块导致 413
  const savedChunk = Number(localStorage.getItem('fb_chunk') || 0);
  const savedConc = Number(localStorage.getItem('fb_conc') || 0);
  const chunkSel = $('#chunkSize');
  const concSel = $('#concurrency');
  const allowed = [2, 4, 8];
  if (allowed.includes(savedChunk)) chunkSel.value = String(savedChunk);
  if (savedChunk > CLIENT_MAX_CHUNK_MB) chunkSel.value = String(CLIENT_MAX_CHUNK_MB);
  if ([1, 2, 3, 4].includes(savedConc)) concSel.value = String(savedConc);
  chunkSel.addEventListener('change', () => localStorage.setItem('fb_chunk', chunkSel.value));
  concSel.addEventListener('change', () => localStorage.setItem('fb_conc', concSel.value));
}
function bindUI() {
  $('#pickFiles').addEventListener('click', () => $('#fileInput').click());
  // 显式补设属性，避免部分浏览器解析或沙箱环境下属性丢失
  const dirInput = $('#dirInput');
  dirInput.setAttribute('webkitdirectory', '');
  dirInput.setAttribute('directory', '');
  const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
  if (isMobile || !('webkitdirectory' in dirInput)) {
    // 移动端浏览器不支持网页选择文件夹，隐藏按钮避免误导
    $('#pickDir').hidden = true;
  }
  $('#pickDir').addEventListener('click', () => dirInput.click());
  $('#fileInput').addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });
  dirInput.addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });

  const dz = $('#dropzone');
  ['dragenter', 'dragover'].forEach((t) => dz.addEventListener(t, (e) => { e.preventDefault(); dz.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach((t) => dz.addEventListener(t, (e) => { e.preventDefault(); dz.classList.remove('drag'); }));
  dz.addEventListener('drop', (e) => addFiles(e.dataTransfer.files));
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());
  dz.addEventListener('click', (e) => { if (e.target.closest('button')) return; $('#fileInput').click(); });

  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
      document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === `panel-${tab.dataset.tab}`));
      if (tab.dataset.tab === 'receive') loadFiles();
    });
  });

  $('#pauseAll').addEventListener('click', () => {
    state.items.forEach((it) => { if (it.status !== 'done' && !it.paused) togglePause(it); });
  });
  $('#resumeAll').addEventListener('click', () => {
    state.items.forEach((it) => { if (it.status !== 'done' && it.paused) togglePause(it); });
  });
  $('#clearDone').addEventListener('click', () => {
    state.items = state.items.filter((it) => { if (it.status === 'done') { it.el?.remove(); return false; } return true; });
    renderQueueEmpty();
  });
  $('#refreshFiles').addEventListener('click', () => loadFiles(true));
  $('#search').addEventListener('input', (e) => { state.search = e.target.value.trim().toLowerCase(); renderFiles(); });
  $('#authSubmit').addEventListener('click', submitAuth);
  $('#authInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') submitAuth(); });

  // 点对点快传
  $('#p2pPick').addEventListener('click', () => $('#p2pFile').click());
  $('#p2pFile').addEventListener('change', (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (f) p2pSendStart(f);
  });
  $('#p2pCopyLink').addEventListener('click', () => copyText($('#p2pLink').value));
  $('#p2pSendRelay').addEventListener('click', () => { if (p2p.active && p2p.role === 'sender' && !p2p.relayMode) p2pRelayFallback(); });
  $('#p2pSendCancel').addEventListener('click', () => p2pCancel(true));
  $('#p2pRecvBtn').addEventListener('click', p2pRecvStart);
  $('#p2pRecvCancel').addEventListener('click', () => p2pCancel(false));
  $('#p2pCodeInput').addEventListener('input', (e) => { e.target.value = e.target.value.trim().toLowerCase(); });
  $('#p2pCodeInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') p2pRecvStart(); });
}

async function ping() {
  try {
    const r = await fetch('/__health');
    state.online = r.ok;
    $('#statusDot').className = `status-dot ${r.ok ? 'on' : 'off'}`;
    $('#statusText').textContent = r.ok ? '服务在线' : '服务离线';
  } catch {
    state.online = false;
    $('#statusDot').className = 'status-dot off';
    $('#statusText').textContent = '服务离线';
  }
}

function showAuth() { $('#authGate').classList.add('show'); $('#authInput').focus(); }
async function submitAuth() {
  const val = $('#authInput').value.trim();
  if (!val) return;
  $('#authError').textContent = '检查中…';
  try {
    const r = await fetch('/api/config', { headers: { 'X-Auth-Token': val } });
    const cfg = await r.json();
    const test = await fetch('/api/files', { headers: { 'X-Auth-Token': val } });
    if (!test.ok) throw new Error('口令不正确');
    state.token = val;
    sessionStorage.setItem('fb_token', val);
    state.config = cfg;
    $('#authGate').classList.remove('show');
    $('#authError').textContent = '';
    $('#footerMode').textContent = '口令保护已启用';
    loadFiles();
  } catch (e) {
    $('#authError').textContent = e.message || '口令不正确，请重试';
  }
}

async function boot() {
  bindUI();
  ping();
  setInterval(ping, 15000);
  p2pHandleRoomLink();
  try { state.config = await api('/api/config'); } catch (e) {
    if (e && e.status === 402) {
      $('#statusText').textContent = '流量已耗尽';
      $('#diskInfo').textContent = '站点今日流量已达上限，每日 0 点重置';
      toast('站点今日流量已达上限（每日 0 点重置），暂时无法使用', 'err');
    }
    /* 其他错误用默认值 */
  }
  p2pApplyIce(state.config && state.config.iceServers);
  applySavedSettings();
  if (state.config.authRequired) {
    if (!state.token) return showAuth();
    try { await loadFiles(); } catch { return showAuth(); }
  } else {
    await loadFiles().catch(() => {});
  }
  $('#footerMode').textContent = state.config.authRequired ? '口令保护已启用' : '局域网模式';
  renderQueueEmpty();
}

/* ------------------------------ 上传 ------------------------------------ */
function chunkSizeOf(item, idx) {
  return Math.min(item.chunkSize, item.size - idx * item.chunkSize);
}
function sumUploaded(item, indices) {
  return indices.reduce((s, i) => s + Math.max(0, chunkSizeOf(item, i)), 0);
}

async function addFiles(fileList) {
  const list = Array.from(fileList || []);
  if (!list.length) return;
  // 文件夹选择时保留相对路径，避免不同子目录同名文件互相覆盖
  const hasFolder = list.some((f) => f.webkitRelativePath);
  if (hasFolder) toast(`已添加文件夹中的 ${list.length} 个文件`);
  for (const file of list) {
    const name = file.webkitRelativePath || file.name;
    const key = `${name}|${file.size}|${file.lastModified}`;
    if (state.items.some((x) => x.key === key && x.status !== 'cancel')) continue;
    const item = {
      key, file, name, size: file.size,
      uploadId: '', chunkSize: Number($('#chunkSize').value) * MB,
      totalChunks: 0, uploaded: new Set(), uploadedBytes: 0,
      status: 'preparing', error: '', speed: 0, paused: false, cancelled: false,
      running: false, controllers: new Set(), lastTick: 0, lastTickBytes: 0,
      el: null, fileInfo: null,
    };
    state.items.unshift(item);
    createItemEl(item);
    item.lastTick = performance.now();
    try {
      if (file.size > state.config.maxFile) throw new Error('文件超过服务端大小限制');
      let init = await api('/api/upload/init', {
        method: 'POST',
        body: { name, size: file.size, chunkSize: item.chunkSize, clientKey: key },
      });
      // 旧任务分块超过网关限制时无法续传，作废后重新初始化
      if (init.resumed && init.chunkSize > CLIENT_MAX_CHUNK_MB) {
        await api(`/api/upload/${init.uploadId}`, { method: 'DELETE' }).catch(() => {});
        localStorage.removeItem(`fbup::${key}`);
        init = await api('/api/upload/init', {
          method: 'POST',
          body: { name, size: file.size, chunkSize: item.chunkSize, clientKey: key },
        });
      }
      item.uploadId = init.uploadId;
      item.chunkSize = init.chunkSize;
      item.totalChunks = init.totalChunks;
      item.uploaded = new Set(init.uploadedChunks || []);
      item.uploadedBytes = sumUploaded(item, init.uploadedChunks || []);
      if (init.resumed) toast(`已续传：${item.name}`, 'ok');
      localStorage.setItem(`fbup::${key}`, init.uploadId);
      await startUpload(item);
    } catch (e) {
      item.status = 'error';
      item.error = e.message || '初始化失败';
      renderItem(item);
    }
  }
}

function createItemEl(item) {
  const div = document.createElement('div');
  div.className = 'qitem';
  $('#queue').querySelector('.queue-empty')?.remove();
  $('#queue').prepend(div);
  item.el = div;
  renderItem(item);
}

async function startUpload(item) {
  if (item.running || item.cancelled) return;
  item.running = true;
  item.paused = false;
  item.error = '';
  item.lastTick = performance.now();
  item.lastTickBytes = item.uploadedBytes;
  try {
    // 以服务端状态为准，跳过已收到的分块
    const st = await api(`/api/upload/${item.uploadId}/status`);
    item.chunkSize = st.chunkSize;
    item.totalChunks = st.totalChunks;
    item.uploaded = new Set(st.uploadedChunks || []);
    item.uploadedBytes = sumUploaded(item, st.uploadedChunks || []);
    item.status = 'uploading';
    renderItem(item);

    let cursor = 0;
    const n = Math.max(1, Math.min(Number($('#concurrency').value) || 2, 4));
    const worker = async () => {
      while (!item.cancelled && !item.paused) {
        const idx = cursor++;
        if (idx >= item.totalChunks) return;
        if (item.uploaded.has(idx)) continue;
        try {
          await putChunk(item, idx);
          item.uploaded.add(idx);
          item.uploadedBytes += chunkSizeOf(item, idx);
          const now = performance.now();
          const dt = (now - item.lastTick) / 1000;
          if (dt >= 0.25) {
            const inst = (item.uploadedBytes - item.lastTickBytes) / dt;
            item.speed = item.speed ? item.speed * 0.65 + inst * 0.35 : inst;
            item.lastTick = now;
            item.lastTickBytes = item.uploadedBytes;
          }
          renderItem(item);
        } catch (e) {
          if (item.cancelled || item.paused) return;
          item.error = e.message || '分块上传失败';
          item.status = 'error';
          item.paused = true;
          renderItem(item);
          throw e;
        }
      }
    };
    try {
      await Promise.all(Array.from({ length: n }, worker));
    } catch { return; }
    if (item.cancelled || item.paused) return;

    item.status = 'verifying';
    renderItem(item);
    const result = await api(`/api/upload/${item.uploadId}/complete`, { method: 'POST' });
    item.status = 'done';
    item.fileInfo = result.file;
    item.uploadedBytes = item.size;
    item.speed = 0;
    localStorage.removeItem(`fbup::${item.key}`);
    renderItem(item);
    toast(`上传完成：${item.name}`, 'ok');
    loadFiles();
  } catch (e) {
    item.status = 'error';
    item.error = e.message || '上传失败';
    renderItem(item);
  } finally {
    item.running = false;
    item.controllers.clear();
  }
}

async function putChunk(item, idx) {
  const start = idx * item.chunkSize;
  const end = Math.min(start + item.chunkSize, item.size);
  const blob = item.file.slice(start, end);
  const controller = new AbortController();
  item.controllers.add(controller);
  try {
    const res = await fetch(`/api/upload/${item.uploadId}/chunk/${idx}`, {
      method: 'PUT',
      headers: authHeaders({ 'Content-Type': 'application/octet-stream' }),
      body: blob,
      signal: controller.signal,
    });
    if (!res.ok) {
      let msg = `分块 ${idx} 上传失败 (${res.status})`;
      try { const d = await res.json(); if (d.error) msg = d.error; } catch {}
      throw new Error(msg);
    }
  } finally {
    item.controllers.delete(controller);
  }
}

function togglePause(item) {
  if (item.status === 'done') return;
  if (item.paused) {
    item.paused = false;
    startUpload(item);
  } else {
    item.paused = true;
    item.status = 'paused';
    item.controllers.forEach((c) => c.abort());
    renderItem(item);
  }
}

function cancelItem(item) {
  item.cancelled = true;
  item.paused = true;
  item.controllers.forEach((c) => c.abort());
  if (item.uploadId) api(`/api/upload/${item.uploadId}`, { method: 'DELETE' }).catch(() => {});
  localStorage.removeItem(`fbup::${item.key}`);
  state.items = state.items.filter((x) => x !== item);
  item.el?.remove();
  renderQueueEmpty();
}

function itemHTML(item) {
  const pct = item.size ? Math.min(100, item.uploadedBytes / item.size * 100) : 100;
  const eta = item.speed > 0 ? fmtEta((item.size - item.uploadedBytes) / item.speed) : '—';
  const label = { preparing: '准备中', uploading: '上传中', paused: '已暂停', verifying: '校验中', done: '已完成', error: '失败' }[item.status] || item.status;
  const shareUrl = item.fileInfo ? `${location.origin}/d/${item.fileInfo.id}${tokenQuery()}` : '';
  let actions = '';
  if (item.status === 'done') {
    actions = `<button class="btn ghost sm" data-act="copy" data-k="${esc(item.key)}">复制链接</button>`;
  } else if (item.status === 'error') {
    actions = `<button class="btn ghost sm" data-act="retry" data-k="${esc(item.key)}">重试</button>
               <button class="btn ghost sm" data-act="cancel" data-k="${esc(item.key)}">移除</button>`;
  } else {
    actions = `<button class="btn ghost sm" data-act="pause" data-k="${esc(item.key)}">${item.paused ? '继续' : '暂停'}</button>
               <button class="btn ghost sm" data-act="cancel" data-k="${esc(item.key)}">移除</button>`;
  }
  return `
    <div class="qtop">
      <div class="qfile-icon ${item.status === 'done' ? 'done' : item.status === 'error' ? 'error' : ''}">${esc(extOf(item.name))}</div>
      <div class="qmeta">
        <div class="qname" title="${esc(item.name)}">${esc(item.name)}</div>
        <div class="qsub"><span>${fmtBytes(item.uploadedBytes)} / ${fmtBytes(item.size)}</span><span>${pct.toFixed(1)}%</span></div>
      </div>
      <div class="qstatus ${item.status}">${label}</div>
    </div>
    <div class="qbar ${item.status === 'done' ? 'done' : item.status === 'error' ? 'error' : ''}"><i style="width:${pct}%"></i></div>
    <div class="qbottom">
      <span>${item.status === 'uploading' ? `${fmtSpeed(item.speed)} · 剩余 ${eta}` : item.status === 'done' ? '已保存到服务端' : item.status === 'error' ? '' : item.status === 'paused' ? '已暂停，可随时继续' : '正在准备…'}</span>
      <span class="qactions">${actions}</span>
    </div>
    ${item.error ? `<div class="qerr">${esc(item.error)}</div>` : ''}
    ${shareUrl ? `<div class="share-line"><input readonly value="${esc(shareUrl)}"><button class="btn ghost sm" data-act="copy" data-k="${esc(item.key)}">复制</button></div>` : ''}`;
}

function renderItem(item) {
  if (!item.el) return;
  item.el.innerHTML = itemHTML(item);
  item.el.querySelectorAll('[data-act]').forEach((b) => {
    b.addEventListener('click', () => {
      const found = state.items.find((x) => x.key === b.dataset.k);
      if (!found) return;
      const act = b.dataset.act;
      if (act === 'pause') togglePause(found);
      else if (act === 'retry') startUpload(found);
      else if (act === 'cancel') cancelItem(found);
      else if (act === 'copy') copyLink(found.fileInfo.id);
    });
  });
}

function renderQueueEmpty() {
  if (!state.items.length) $('#queue').innerHTML = '<div class="queue-empty">还没有传输任务，选择文件开始上传</div>';
}

async function copyLink(id) {
  await copyText(`${location.origin}/d/${id}${tokenQuery()}`);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制', 'ok');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    document.execCommand('copy'); ta.remove();
    toast('已复制', 'ok');
  }
}

/* ------------------------------ 点对点快传 ------------------------------- */
// 文件数据走 WebRTC DataChannel 浏览器直连，服务器只做信令撮合，不落盘
const RTC_ICE = {
  iceCandidatePoolSize: 4,
  iceServers: [
    // STUN：探测本端公网映射地址（仅对锥形 NAT 有效，对称 NAT / CGNAT 无法打洞）
    { urls: 'stun:stun.qq.com:3478' },
    { urls: 'stun:stun.miwifi.com:3478' },
    { urls: 'stun:stun.chat.bilibili.com:3478' },
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:stun.l.google.com:19302' },
  ],
};

// 服务端可通过 TURN_URLS 环境变量注入自有 TURN，直连失败时可走中继
function p2pApplyIce(extra) {
  if (!Array.isArray(extra) || !extra.length) return;
  RTC_ICE.iceServers = RTC_ICE.iceServers.concat(extra);
}
const DC_CHUNK = 256 * 1024;        // 单条 DataChannel 消息 256KB
const DC_HIGH_WATER = 8 * MB;       // 发送缓冲上限，超过则等待排空
const DC_LOW_WATER = 1 * MB;        // 缓冲排空到该值后继续发送
const P2P_MAX_RETRY = 2;            // 直连重试次数（失败后尽快转云端中转，避免长时间卡住）
const STALL_TIMEOUT = 20000;        // 发送缓冲停滞（连接假死）判定
const IDLE_TIMEOUT = 120000;        // 接收端长时间无数据判定

const p2p = {
  active: false, role: '', room: '', file: null,
  pc: null, dc: null, pollTimer: null, idleTimer: null,
  gotAnswer: false, seenRemote: 0, pendingRemote: [],
  sentBytes: 0, recvBytes: 0, recvMeta: null, recvDone: false, recvName: '',
  recvWriter: null, opfsHandle: null, recvChunks: [], saveHandle: null,
  offerRev: 0, answeredRev: 0, retryCount: 0, resuming: false, relayMode: false, relayHandled: false,
  connKind: '', writeChain: null, connectTimer: null, idleWarned: false,
  lastActivity: 0, lastTick: 0, lastTickBytes: 0, speed: 0, startAt: 0,
  ackResolve: null, resumeResolve: null,
};

function p2pLog(ev, detail) {
  try {
    (window.__p2pLog = window.__p2pLog || []).push(`[${(Date.now() % 1000000)}] ${p2p.role || '-'} ${ev}${detail ? ' :: ' + detail : ''}`);
  } catch { /* 忽略 */ }
}

// 查询实际选中的 ICE 通道类型：host/srflx 为直连，relay 表示经 TURN 中继
async function p2pProbeConnKind(pc) {
  try {
    const stats = await pc.getStats();
    let pair = null;
    const cands = new Map();
    stats.forEach((r) => {
      if (r.type === 'candidate-pair' && (r.state === 'succeeded' || r.nominated)) pair = r;
      if (r.type === 'local-candidate' || r.type === 'remote-candidate') cands.set(r.id, r);
    });
    if (!pair) return '';
    const local = cands.get(pair.localCandidateId);
    const remote = cands.get(pair.remoteCandidateId);
    const kind = (local && local.candidateType) || '';
    p2pLog('ice pair', `${kind}/${(remote && remote.candidateType) || '?'} proto=${(local && local.protocol) || '?'}`);
    return kind;
  } catch { return ''; }
}

function p2pConnLabel() {
  if (p2p.connKind === 'relay') return '（经 TURN 中继，速度受限）';
  if (p2p.connKind === 'host' || p2p.connKind === 'srflx' || p2p.connKind === 'prflx') return '（点对点直连）';
  return '';
}

function p2pHandleRoomLink() {
  const roomParam = (new URLSearchParams(location.search).get('r') || '').trim().toLowerCase();
  if (!/^[a-z0-9]{8}$/.test(roomParam)) return;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === 'p2p'));
  document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === 'panel-p2p'));
  $('#p2pCodeInput').value = roomParam;
  api(`/api/rtc/rooms/${roomParam}`).then((st) => {
    if (st.meta) $('#p2pRecvInfo').textContent = `对方要发送：${st.meta.name}（${fmtBytes(st.meta.size)}）`;
    if (!st.offer) $('#p2pRecvStatus').textContent = '发送端尚未就绪，点击「接收」后自动等待';
  }).catch(() => {
    $('#p2pRecvStatus').textContent = '传输码无效或已过期';
  });
  history.replaceState(null, '', location.pathname);
}

function p2pResetUi() {
  $('#p2pSendIdle').hidden = false;
  $('#p2pSendWait').hidden = true;
  $('#p2pRecvIdle').hidden = false;
  $('#p2pRecvWait').hidden = true;
  $('#p2pRecvInfo').textContent = '';
  $('#p2pRecvStatus').textContent = '打开发送端分享的链接会自动填入传输码';
  $('#p2pCodeInput').value = '';
  $('#p2pRecvBtn').disabled = false;
  $('#p2pDlLink').style.display = 'none';
  $('#p2pDlLink').removeAttribute('href');
}

function p2pStartPolling() {
  clearInterval(p2p.pollTimer);
  p2p.pollTimer = setInterval(async () => {
    if (!p2p.active || !p2p.room) { clearInterval(p2p.pollTimer); return; }
    try {
      const st = await api(`/api/rtc/rooms/${p2p.room}`);
      const from = p2p.role === 'sender' ? 'receiver' : 'sender';
      const list = (st.candidates || []).filter((c) => c.from === from);
      while (p2p.seenRemote < list.length) {
        const cand = list[p2p.seenRemote++].candidate;
        if (!cand) continue;
        if (p2p.pc.remoteDescription && p2p.pc.remoteDescription.type) {
          try { await p2p.pc.addIceCandidate(cand); } catch { /* 无效候选忽略 */ }
        } else {
          p2p.pendingRemote.push(cand);
        }
      }
      if (p2p.role === 'sender' && st.answer && st.answerRev > p2p.answeredRev) {
        p2p.answeredRev = st.answerRev;
        p2p.resuming = false;
        p2pLog('sender got answer rev', String(st.answerRev));
        await p2p.pc.setRemoteDescription(st.answer);
        for (const c of p2p.pendingRemote.splice(0)) {
          try { await p2p.pc.addIceCandidate(c); } catch { /* 忽略 */ }
        }
        $('#p2pSendStatus').textContent = '对方已接收，正在建立连接（直连或 TURN 中继）…';
        p2pStartConnectWatchdog();
      }
      if (p2p.role === 'receiver' && st.offer && st.offerRev > p2p.answeredRev) {
        // 初次协商或发送端断线重连
        await p2pAnswerOffer(st);
      }
      if (p2p.role === 'receiver' && st.relay) {
        const relay = typeof st.relay === 'string' ? { state: 'ready', fileId: st.relay } : st.relay;
        if (relay.state === 'ready' && relay.fileId && !p2p.relayHandled) {
          // 发送端直连失败已降级云端中转：自动开始下载
          p2p.relayHandled = true;
          clearInterval(p2p.pollTimer);
          clearInterval(p2p.idleTimer);
          try { if (p2p.dc) p2p.dc.close(); } catch { /* 忽略 */ }
          try { if (p2p.pc) p2p.pc.close(); } catch { /* 忽略 */ }
          p2p.pc = null; p2p.dc = null;
          const url = `/d/${relay.fileId}${tokenQuery()}`;
          const dl = $('#p2pDlLink');
          dl.href = url;
          dl.style.display = 'inline-flex';
          $('#p2pRecvStatus2').textContent = '已改用云端中转，正在下载…（如未自动开始，请点击下方按钮）';
          toast('点对点直连失败，已改用云端中转下载', 'ok');
          // 保留可见的下载按钮：部分浏览器会拦截非用户手势的自动下载
          setTimeout(() => { try { dl.click(); } catch { /* 忽略 */ } }, 100);
          setTimeout(() => p2pCleanup(false), 800);
        } else if (!p2p.relayHandled) {
          $('#p2pRecvStatus2').textContent = '点对点直连被网络阻断，发送端正在经云端中转上传，完成后自动下载…';
        }
      }
    } catch { /* 信令暂时不可用，下次轮询重试 */ }
  }, 1500);
}

async function p2pAnswerOffer(st) {
  if (!p2p.active) { p2pLog('answerOffer skipped inactive'); return; }
  p2pLog('receiver answering offer rev', String(st.offerRev));
  p2p.answeredRev = st.offerRev;
  p2p.seenRemote = 0;
  p2p.pendingRemote = [];
  try { if (p2p.pc) p2p.pc.close(); } catch { /* 忽略 */ }
  p2p.pc = new RTCPeerConnection(RTC_ICE);
  const pc = p2p.pc;
  pc.onicecandidate = (e) => {
    if (e.candidate) {
      api(`/api/rtc/rooms/${p2p.room}/candidates`, { method: 'POST', body: { from: 'receiver', candidate: e.candidate.toJSON() } }).catch(() => {});
    }
  };
  pc.onconnectionstatechange = () => { if (p2p.pc === pc) p2pRecvConnState(); };
  pc.ondatachannel = (e) => { if (p2p.pc === pc) p2pSetupChannel(e.channel); };
  await pc.setRemoteDescription(st.offer);
  for (const c of p2p.pendingRemote.splice(0)) {
    try { await pc.addIceCandidate(c); } catch { /* 忽略 */ }
  }
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  await api(`/api/rtc/rooms/${p2p.room}/answer`, { method: 'POST', body: { answer: pc.localDescription, rev: st.offerRev } });
  $('#p2pRecvStatus2').textContent = p2p.recvBytes > 0
    ? '发送端已重连，等待从断点继续…'
    : '已答复发送端，正在建立点对点连接…';
}

async function p2pSendStart(file) {
  if (p2p.active) { toast('已有传输在进行，请先取消', 'err'); return; }
  p2p.active = true; p2p.role = 'sender'; p2p.file = file;
  p2p.sentBytes = 0; p2p.speed = 0;
  p2p.offerRev = 0; p2p.answeredRev = 0; p2p.retryCount = 0; p2p.resuming = false; p2p.relayMode = false; p2p.connKind = '';
  $('#p2pSendName').textContent = file.name;
  $('#p2pSendSize').textContent = fmtBytes(file.size);
  try {
    const r = await api('/api/rtc/rooms', {
      method: 'POST',
      body: { name: file.name, size: file.size },
    });
    p2p.room = r.roomId;
    $('#p2pCode').textContent = r.roomId;
    $('#p2pLink').value = `${location.origin}/?r=${r.roomId}`;
    $('#p2pSendIdle').hidden = true;
    $('#p2pSendWait').hidden = false;
    $('#p2pSendProg').hidden = true;
    $('#p2pSendStatus').textContent = '等待对方点击「接收」…';
    await p2pSenderConnect();
  } catch (e) {
    p2pCleanup(true);
    p2pResetUi();
    toast(e.message || '创建传输失败', 'err');
  }
}

async function p2pSenderConnect() {
  if (!p2p.active || p2p.role !== 'sender' || !p2p.room) return;
  p2pLog('senderConnect rev', String(p2p.offerRev + 1));
  try {
    if (p2p.pc) { try { p2p.pc.close(); } catch { /* 忽略 */ } }
    p2p.offerRev++;
    p2p.answeredRev = 0;
    p2p.gotAnswer = false;
    p2p.seenRemote = 0;
    p2p.pendingRemote = [];
    p2p.resuming = false;
    p2p.pc = new RTCPeerConnection(RTC_ICE);
    const pc = p2p.pc;
    pc.onicecandidate = (e) => {
      if (e.candidate) {
        api(`/api/rtc/rooms/${p2p.room}/candidates`, { method: 'POST', body: { from: 'sender', candidate: e.candidate.toJSON() } }).catch(() => {});
      }
    };
    pc.onconnectionstatechange = () => { if (p2p.pc === pc) p2pSendConnState(); };
    p2p.dc = pc.createDataChannel('file', { ordered: true });
    const dc = p2p.dc;
    dc.binaryType = 'arraybuffer';
    dc.onopen = () => {
      p2pLog('sender dc open');
      if (p2p.dc !== dc) return;
      clearTimeout(p2p.connectTimer);
      p2pProbeConnKind(pc).then((k) => {
        if (!k) return;
        p2p.connKind = k;
        const st = $('#p2pSendStatus').textContent || '';
        if (st.indexOf('正在传输') >= 0) $('#p2pSendStatus').textContent = '点对点通道已建立，正在传输' + p2pConnLabel();
      });
      p2pSendHandshake(dc);
    };
    dc.onclose = () => { p2pLog('sender dc close'); if (p2p.dc === dc && p2p.active && p2p.file && p2p.sentBytes < p2p.file.size) p2pScheduleResume('连接断开'); };
    dc.onerror = (e) => { p2pLog('sender dc error', String((e && e.error && e.error.message) || e)); if (p2p.dc === dc && p2p.active && p2p.file && p2p.sentBytes < p2p.file.size) p2pScheduleResume('通道异常'); };
    dc.onmessage = (e) => {
      if (p2p.dc !== dc) return;
      try {
        const m = JSON.parse(e.data);
        if (m.type === 'ack' && p2p.ackResolve) { p2p.ackResolve(); p2p.ackResolve = null; }
        if (m.type === 'resume' && p2p.resumeResolve) { p2p.resumeResolve(m.offset || 0); p2p.resumeResolve = null; }
      } catch { /* 忽略非 JSON 消息 */ }
    };
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await api(`/api/rtc/rooms/${p2p.room}/offer`, { method: 'POST', body: { offer: pc.localDescription, rev: p2p.offerRev } });
    p2pStartPolling();
  } catch {
    p2pScheduleResume('信令异常');
  }
}

async function p2pSendHandshake(dc) {
  if (p2p.retryCount > 0) {
    $('#p2pSendStatus').textContent = '已重连，正在同步断点…';
  } else {
    p2p.startAt = performance.now();
    p2p.lastTick = p2p.startAt;
    $('#p2pSendProg').hidden = false;
    $('#p2pSendStatus').textContent = '点对点通道已建立，正在传输' + p2pConnLabel();
  }
  try {
    p2pLog('sender send meta');
    dc.send(JSON.stringify({ type: 'meta', name: p2p.file.name, size: p2p.file.size, mime: p2p.file.type || 'application/octet-stream', resume: p2p.retryCount > 0 }));
    const offset = await Promise.race([
      new Promise((resolve) => { p2p.resumeResolve = resolve; }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('sync-timeout')), 20000)),
    ]);
    p2pLog('sender got resume offset', String(offset));
    if (!p2p.active || p2p.dc !== dc) return;
    p2p.sentBytes = Math.min(offset, p2p.file.size);
    p2p.lastTickBytes = p2p.sentBytes;
    p2p.lastTick = performance.now();
    await p2pSendFile(dc, p2p.sentBytes);
  } catch (e) {
    p2pLog('sender handshake fail', String(e && e.message || e));
    p2pScheduleResume('同步断点超时');
  }
}

function p2pStartConnectWatchdog() {
  // 对方已接收但 25 秒内通道仍未建立：可能是 ICE 卡在 checking，主动重试
  clearTimeout(p2p.connectTimer);
  p2p.connectTimer = setTimeout(() => {
    if (!p2p.active || p2p.role !== 'sender') return;
    if (p2p.dc && p2p.dc.readyState === 'open') return;
    p2pLog('sender connect watchdog', 'no dc within 25s');
    p2pScheduleResume('连接超时');
  }, 25000);
}

function p2pScheduleResume(reason) {
  p2pLog('scheduleResume', `${reason} retry=${p2p.retryCount}`);
  if (!p2p.active || p2p.role !== 'sender' || p2p.file == null) return;
  if (p2p.sentBytes >= p2p.file.size) return;
  if (p2p.relayMode || p2p.resuming) return;
  if (p2p.retryCount >= P2P_MAX_RETRY) {
    p2pRelayFallback();
    return;
  }
  p2p.resuming = true;
  p2p.retryCount++;
  const delay = Math.min(8000, 2000 * p2p.retryCount);
  $('#p2pSendStatus').textContent = `${reason}，${Math.round(delay / 1000)} 秒后自动重连（第 ${p2p.retryCount}/${P2P_MAX_RETRY} 次），已传 ${fmtBytes(p2p.sentBytes)} 将从断点继续`;
  p2pProgress('send');
  setTimeout(() => { if (p2p.active && p2p.resuming) p2pSenderConnect(); }, delay);
}

function p2pSendConnState() {
  const s = p2p.pc && p2p.pc.connectionState;
  p2pLog('sender connState', String(s));
  // 仅 failed 触发重连；disconnected 常为瞬断，SCTP 会自行恢复，立即拆链反而破坏正常传输
  if (s === 'failed') p2pScheduleResume('连接失败');
}

async function p2pSendFile(dc, startOffset) {
  const { file } = p2p;
  try {
    for (let offset = startOffset; offset < file.size; offset += DC_CHUNK) {
      if (!p2p.active || p2p.dc !== dc) return;
      if (dc.readyState !== 'open') throw new Error('连接断开');
      while (dc.bufferedAmount > DC_HIGH_WATER) await p2pWaitDrain(dc);
      const buf = await file.slice(offset, offset + DC_CHUNK).arrayBuffer();
      dc.send(buf);
      p2p.sentBytes = Math.min(offset + DC_CHUNK, file.size);
      if (p2p.retryCount > 0) p2p.retryCount = 0; // 重连后成功写入数据，重置重试计数
      p2pProgress('send');
    }
    dc.send(JSON.stringify({ type: 'done' }));
    // 等待接收端确认保存完成（回执），避免提前关闭通道丢尾包
    await Promise.race([
      new Promise((resolve) => { p2p.ackResolve = resolve; }),
      new Promise((resolve) => setTimeout(resolve, 15000)),
    ]);
    p2pProgress('send', true);
    $('#p2pSendStatus').textContent = '传输完成 ✓';
    toast('发送完成', 'ok');
    p2pCleanup(true);
  } catch {
    if (p2p.active) p2pScheduleResume('传输中断');
  }
}

async function p2pRelayFallback() {
  // 点对点直连失败：自动降级为云端中转（网关分块上传），接收端轮询到后自动下载
  if (!p2p.active || p2p.role !== 'sender' || !p2p.file) return;
  const file = p2p.file;
  p2p.relayMode = true;
  p2p.resuming = false;
  clearInterval(p2p.pollTimer);
  try { if (p2p.dc) p2p.dc.close(); } catch { /* 忽略 */ }
  try { if (p2p.pc) p2p.pc.close(); } catch { /* 忽略 */ }
  p2p.pc = null; p2p.dc = null;
  $('#p2pSendProg').hidden = false;
  $('#p2pSendStatus').textContent = '无法点对点直连，自动改用云端中转传输…';
  try {
    const key = `relay|${file.name}|${file.size}|${file.lastModified}`;
    const chunkSize = 8 * MB;
    const init = await api('/api/upload/init', {
      method: 'POST',
      body: { name: file.name, size: file.size, chunkSize, clientKey: key },
    });
    // 先通知接收端进入中转等待状态，长文件上传期间对方不会误以为连接失败
    api(`/api/rtc/rooms/${p2p.room}/relay`, { method: 'POST', body: { state: 'uploading' } }).catch(() => {});
    let uploadedBytes = (init.uploadedChunks || []).length
      ? init.uploadedChunks.reduce((s, i) => s + Math.min(init.chunkSize, file.size - i * init.chunkSize), 0)
      : 0;
    p2p.sentBytes = uploadedBytes;
    p2pProgress('send');
    const doneSet = new Set(init.uploadedChunks || []);
    const pending = [];
    for (let i = 0; i < init.totalChunks; i++) if (!doneSet.has(i)) pending.push(i);
    let cursor = 0;
    const putChunk = async (idx) => {
      const blob = file.slice(idx * init.chunkSize, Math.min((idx + 1) * init.chunkSize, file.size));
      let lastErr = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (!p2p.active) return;
        try {
          const res = await fetch(`/api/upload/${init.uploadId}/chunk/${idx}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: blob,
          });
          if (res.ok) {
            uploadedBytes += blob.size;
            p2p.sentBytes = uploadedBytes;
            p2pProgress('send');
            return;
          }
          let msg = `分块上传失败 (${res.status})`;
          try { const d = await res.json(); if (d.error) msg = d.error; } catch { /* 忽略 */ }
          lastErr = new Error(msg);
          if (res.status >= 400 && res.status < 500 && res.status !== 429) break; // 4xx 不重试
        } catch (err) { lastErr = err; }
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
      }
      throw lastErr || new Error('分块上传失败');
    };
    // 3 路并行上传：显著提升中转吞吐，减少大文件等待时间
    const workers = Array.from({ length: Math.min(3, pending.length || 1) }, async () => {
      while (p2p.active) {
        const k = cursor++;
        if (k >= pending.length) return;
        await putChunk(pending[k]);
      }
    });
    await Promise.all(workers);
    const done = await api(`/api/upload/${init.uploadId}/complete`, { method: 'POST' });
    await api(`/api/rtc/rooms/${p2p.room}/relay`, { method: 'POST', body: { state: 'ready', fileId: done.file.id } });
    p2p.sentBytes = file.size;
    p2pProgress('send', true);
    $('#p2pSendStatus').textContent = '已通过云端中转送达 ✓（接收端自动下载）';
    toast('已通过云端中转送达', 'ok');
    p2pCleanup(false); // 保留房间供接收端拉取文件 ID，TTL 到期自动清理
  } catch (e) {
    if (p2p.active) {
      $('#p2pSendStatus').textContent = `云端中转失败：${e.message || ''}`;
      toast(e.message || '传输失败', 'err');
      p2pCleanup(true);
    }
  }
}

function p2pWaitDrain(dc) {
  return new Promise((resolve, reject) => {
    let last = -1;
    let changedAt = Date.now();
    dc.bufferedAmountLowThreshold = DC_LOW_WATER;
    const h = () => { clearInterval(iv); dc.removeEventListener('bufferedamountlow', h); resolve(); };
    dc.addEventListener('bufferedamountlow', h);
    // 缓冲区持续不排空且大小不再变化 = 连接假死
    const iv = setInterval(() => {
      const cur = dc.bufferedAmount;
      if (cur !== last) { last = cur; changedAt = Date.now(); return; }
      if (dc.readyState !== 'open' || Date.now() - changedAt > STALL_TIMEOUT) {
        clearInterval(iv);
        dc.removeEventListener('bufferedamountlow', h);
        reject(new Error('连接无响应'));
      }
    }, 2000);
  });
}

async function p2pRecvStart() {
  const code = $('#p2pCodeInput').value.trim().toLowerCase();
  if (!/^[a-z0-9]{8}$/.test(code)) { toast('请输入 8 位传输码', 'err'); return; }
  if (p2p.active) { toast('已有传输在进行，请先取消', 'err'); return; }
  $('#p2pRecvBtn').disabled = true;
  p2p.active = true; p2p.role = 'receiver'; p2p.room = code;
  p2p.seenRemote = 0; p2p.pendingRemote = [];
  p2p.recvBytes = 0; p2p.recvChunks = []; p2p.recvWriter = null; p2p.recvMeta = null;
  p2p.recvDone = false; p2p.opfsHandle = null; p2p.saveHandle = null; p2p.recvName = '';
  p2p.answeredRev = 0; p2p.relayHandled = false; p2p.connKind = '';
  p2p.writeChain = null; p2p.writerOpenTask = null; p2p.writeFailed = false;
  p2p.speed = 0; p2p.startAt = 0; p2p.lastActivity = Date.now(); p2p.idleWarned = false;

  // 在用户手势内优先选择保存位置；不支持的浏览器退回 OPFS 流式写盘
  if (window.showSaveFilePicker) {
    try {
      const st0 = await api(`/api/rtc/rooms/${code}`);
      p2p.saveHandle = await window.showSaveFilePicker({ suggestedName: (st0.meta && st0.meta.name) || 'file' });
      p2p.recvWriter = await p2p.saveHandle.createWritable();
    } catch (e) {
      if (e && (e.name === 'AbortError' || e.name === 'NotAllowedError')) {
        p2p.active = false;
        $('#p2pRecvBtn').disabled = false;
        return;
      }
      // 其他异常退回 OPFS / 内存模式
    }
  }

  $('#p2pRecvIdle').hidden = true;
  $('#p2pRecvWait').hidden = false;
  $('#p2pDlLink').style.display = 'none';
  try {
    p2pStartPolling();
    p2pStartIdleWatch();
    let st = null;
    for (let i = 0; i < 90; i++) {
      if (!p2p.active) return;
      st = await api(`/api/rtc/rooms/${code}`);
      if (st.offer) break;
      $('#p2pRecvStatus2').textContent = '等待发送端就绪…';
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!p2p.active) return;
    if (!st || !st.offer) throw new Error('发送端未就绪或传输码已过期');
    if (st.meta) {
      p2p.recvName = st.meta.name;
      $('#p2pRecvName').textContent = st.meta.name;
      $('#p2pRecvSize').textContent = fmtBytes(st.meta.size);
    }
    if (p2p.answeredRev < st.offerRev) await p2pAnswerOffer(st);
  } catch (e) {
    p2pFail(e.message || '接收失败');
  }
}

function p2pStartIdleWatch() {
  clearInterval(p2p.idleTimer);
  p2p.idleTimer = setInterval(() => {
    if (!p2p.active || p2p.recvDone) { clearInterval(p2p.idleTimer); return; }
    if (!p2p.recvMeta) return;
    const idle = Date.now() - p2p.lastActivity;
    if (idle > 10 * 60 * 1000) {
      p2pFail('长时间无数据传输，已中止接收');
      return;
    }
    // 大文件中转上传期间可能长时间无 P2P 数据，只提示不中止，继续轮询等待中转
    if (idle > IDLE_TIMEOUT && !p2p.idleWarned) {
      p2p.idleWarned = true;
      $('#p2pRecvStatus2').textContent = '连接中断，正在等待发送端重连或改用云端中转…';
    }
  }, 15000);
}

function p2pRecvConnState() {
  const s = p2p.pc && p2p.pc.connectionState;
  p2pLog('receiver connState', String(s));
  if (!p2p.active || p2p.recvDone) return;
  if (s === 'disconnected' || s === 'failed') {
    $('#p2pRecvStatus2').textContent = '连接中断，等待发送端自动重连…';
  } else if (s === 'connected' && p2p.recvBytes > 0) {
    $('#p2pRecvStatus2').textContent = '已重连，等待数据继续…';
  }
}

function p2pSetupChannel(dc) {
  p2p.dc = dc;
  p2pLog('receiver dc setup');
  dc.binaryType = 'arraybuffer';
  dc.onopen = () => {
    p2pLog('receiver dc open');
    if (p2p.dc !== dc) return;
    $('#p2pRecvStatus2').textContent = '点对点通道已建立，等待文件数据…' + p2pConnLabel();
    p2pProbeConnKind(p2p.pc).then((k) => {
      if (!k) return;
      p2p.connKind = k;
      if (p2p.active && p2p.connKind === 'relay' && !p2p.recvMeta) {
        $('#p2pRecvStatus2').textContent = '已建立连接（经 TURN 中继，速度受限），等待文件数据…';
      }
    });
  };
  dc.onmessage = (e) => {
    if (p2p.dc !== dc) { p2pLog('receiver msg skipped (stale dc)'); return; }
    p2p.lastActivity = Date.now();
    p2p.idleWarned = false;
    if (typeof e.data === 'string') p2pLog('receiver got msg', e.data.slice(0, 60));
    p2pOnMessage(e.data).catch((err) => { p2pLog('receiver onmessage fail', String(err && err.message || err)); if (!p2p.recvDone) p2pFail('写入数据失败'); });
  };
  dc.onclose = () => { p2pLog('receiver dc close'); if (p2p.dc === dc && p2p.active && !p2p.recvDone) $('#p2pRecvStatus2').textContent = '连接中断，等待发送端自动重连…'; };
  dc.onerror = (e) => { p2pLog('receiver dc error', String((e && e.error && e.error.message) || e)); if (p2p.dc === dc && !p2p.recvDone) $('#p2pRecvStatus2').textContent = '通道异常，等待发送端自动重连…'; };
}

function p2pEnqueueWrite(data) {
  // 所有写入经同一队列串行执行，保证 OPFS 打开前后的字节顺序一致
  if (!p2p.writeChain) p2p.writeChain = Promise.resolve();
  p2p.writeChain = p2p.writeChain.then(() => {
    if (p2p.writeFailed) return null;
    if (p2p.recvWriter) return p2p.recvWriter.write(data);
    p2p.recvChunks.push(data);
    return null;
  }).catch(() => { p2p.writeFailed = true; });
  return p2p.writeChain;
}

async function p2pOpenWriter(name) {
  const safe = String(name || 'file').replace(/[\\/:*?"<>|]/g, '_').slice(0, 120) || 'file';
  // OPFS 流式写磁盘：不占内存，5GB+ 文件也不受限；下载时由浏览器从磁盘流式读取
  // 每步 5 秒超时：环境不支持或挂起时退回内存模式，绝不能卡住接收流程
  const withTimeout = (p) => Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error('opfs-timeout')), 5000)),
  ]);
  if (navigator.storage && navigator.storage.getDirectory) {
    try {
      const root = await withTimeout(navigator.storage.getDirectory());
      const handle = await withTimeout(root.getFileHandle(`fb-${p2p.room}-${safe}`, { create: true }));
      const writer = await withTimeout(handle.createWritable());
      p2p.opfsHandle = handle;
      return writer;
    } catch { /* 退回内存模式 */ }
  }
  return null;
}

async function p2pOnMessage(data) {
  if (typeof data === 'string') {
    const msg = JSON.parse(data);
    if (msg.type === 'meta' || (msg.name && msg.size != null && msg.type !== 'done' && msg.type !== 'ack' && msg.type !== 'resume')) {
      p2p.recvMeta = msg;
      $('#p2pRecvName').textContent = msg.name;
      $('#p2pRecvSize').textContent = fmtBytes(msg.size);
      if (!p2p.startAt) {
        p2p.startAt = performance.now();
        p2p.lastTick = p2p.startAt;
      }
      $('#p2pRecvStatus2').textContent = msg.resume ? '发送端已重连，从断点继续接收…' : '正在接收文件…';
      // 立即上报已收字节数（断点续传），绝不等待写盘打开
      if (p2p.dc && p2p.dc.readyState === 'open') {
        p2p.dc.send(JSON.stringify({ type: 'resume', offset: p2p.recvBytes }));
      }
      // 写盘后台异步打开；就绪前数据先入内存队列，打开后按序刷入
      if (!p2p.writerOpenTask) {
        p2p.writerOpenTask = p2pOpenWriter(msg.name).then((w) => {
          if (!p2p.writeChain) p2p.writeChain = Promise.resolve();
          p2p.writeChain = p2p.writeChain.then(async () => {
            p2p.recvWriter = w;
            if (w) {
              while (p2p.recvChunks.length && !p2p.recvDone) await w.write(p2p.recvChunks.shift());
            }
            if (!w) $('#p2pRecvStatus2').textContent = '浏览器不支持流式写盘，已改用内存缓存';
          }).catch(() => { p2p.writeFailed = true; });
        }).catch(() => { /* 退回内存模式 */ });
      }
    } else if (msg.type === 'done') {
      await p2pRecvFinish();
    }
    return;
  }
  await p2pEnqueueWrite(data);
  p2p.recvBytes += data.byteLength;
  p2pProgress('recv');
}

async function p2pRecvFinish() {
  try {
    if (p2p.writeChain) await p2p.writeChain; // 等待写入队列排空，确保 done 之前的字节全部落盘
    if (p2p.writeFailed) throw new Error('写入数据失败');
    if (p2p.recvWriter) {
      await p2p.recvWriter.close();
      p2p.recvWriter = null;
    }
    if (p2p.opfsHandle) {
      const fh = p2p.opfsHandle;
      const f = await fh.getFile();
      const url = URL.createObjectURL(f);
      const a = document.createElement('a');
      a.href = url;
      a.download = (p2p.recvMeta && p2p.recvMeta.name) || p2p.recvName || 'file';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => {
        URL.revokeObjectURL(url);
        fh.remove().catch(() => {});
      }, 60000);
      p2p.opfsHandle = null;
    } else if (p2p.recvChunks.length) {
      const blob = new Blob(p2p.recvChunks, { type: (p2p.recvMeta && (p2p.recvMeta.mime || p2p.recvMeta.type)) || 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = (p2p.recvMeta && p2p.recvMeta.name) || 'file';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      p2p.recvChunks = [];
    }
    p2p.recvDone = true;
    $('#p2pRecvStatus2').textContent = '接收完成 ✓';
    p2pProgress('recv', true);
    toast(`接收完成：${(p2p.recvMeta && p2p.recvMeta.name) || ''}`, 'ok');
    // 回执发送端后再关闭，保证发送端收到确认
    try { if (p2p.dc && p2p.dc.readyState === 'open') p2p.dc.send(JSON.stringify({ type: 'ack' })); } catch { /* 忽略 */ }
    setTimeout(() => p2pCleanup(false), 500);
  } catch (e) {
    p2pFail(e.message || '保存文件失败');
  }
}

function p2pProgress(side, done = false) {
  const total = side === 'send' ? p2p.file.size : ((p2p.recvMeta && p2p.recvMeta.size) || p2p.recvBytes || 0);
  const bytes = side === 'send' ? p2p.sentBytes : p2p.recvBytes;
  const now = performance.now();
  const dt = (now - p2p.lastTick) / 1000;
  if (dt >= 0.3) {
    const inst = (bytes - p2p.lastTickBytes) / dt;
    p2p.speed = p2p.speed ? p2p.speed * 0.6 + inst * 0.4 : inst;
    p2p.lastTick = now;
    p2p.lastTickBytes = bytes;
  }
  const pct = total ? Math.min(100, (bytes / total) * 100) : 0;
  const elapsed = p2p.startAt ? `${Math.max(1, Math.round((now - p2p.startAt) / 1000))} 秒` : '';
  const stat = done
    ? `${fmtBytes(bytes)} · 用时 ${elapsed}`
    : `${fmtBytes(bytes)} / ${fmtBytes(total)} · ${fmtSpeed(p2p.speed)}`;
  if (side === 'send') {
    $('#p2pSendBar').style.width = `${pct}%`;
    $('#p2pSendPct').textContent = `${pct.toFixed(1)}%`;
    $('#p2pSendStat').textContent = stat;
  } else {
    $('#p2pRecvBar').style.width = `${pct}%`;
    $('#p2pRecvPct').textContent = `${pct.toFixed(1)}%`;
    $('#p2pRecvStat').textContent = stat;
  }
}

function p2pFail(msg) {
  p2pLog('p2pFail', msg);
  if (!p2p.active || p2p.recvDone) return;
  toast(msg, 'err');
  if (p2p.role === 'sender') $('#p2pSendStatus').textContent = msg;
  else $('#p2pRecvStatus2').textContent = msg;
  p2pCleanup(p2p.role === 'sender');
}

function p2pCancel(deleteRoom) {
  p2pCleanup(deleteRoom);
  p2pResetUi();
}

function p2pCleanup(deleteRoom) {
  p2p.active = false;
  clearInterval(p2p.pollTimer);
  clearInterval(p2p.idleTimer);
  clearTimeout(p2p.connectTimer);
  try { if (p2p.dc) p2p.dc.close(); } catch { /* 忽略 */ }
  try { if (p2p.pc) p2p.pc.close(); } catch { /* 忽略 */ }
  if (p2p.recvWriter) { p2p.recvWriter.close().catch(() => {}); p2p.recvWriter = null; }
  if (p2p.opfsHandle) {
    // 未完成的接收：清理 OPFS 中的临时文件，避免残留垃圾
    if (!p2p.recvDone) p2p.opfsHandle.remove().catch(() => {});
    p2p.opfsHandle = null;
  }
  if (deleteRoom && p2p.room) api(`/api/rtc/rooms/${p2p.room}`, { method: 'DELETE' }).catch(() => {});
  p2p.writeChain = null; p2p.writerOpenTask = null; p2p.writeFailed = false;
  p2p.pc = null; p2p.dc = null; p2p.file = null;
}

window.addEventListener('beforeunload', (e) => {
  if (p2p.active && p2p.dc && p2p.dc.readyState === 'open') {
    e.preventDefault();
    e.returnValue = '';
  }
});

/* ------------------------------ 文件列表 -------------------------------- */
async function loadFiles(manual = false) {
  try {
    const r = await api('/api/files');
    state.files = r.files || [];
    $('#fileCount').textContent = String(state.files.length);
    if (r.freeBytes >= 0) {
      $('#diskInfo').textContent = `已用 ${fmtBytes(r.usedBytes)} · 剩余 ${fmtBytes(r.freeBytes)}`;
    } else {
      $('#diskInfo').textContent = `已用 ${fmtBytes(r.usedBytes)}`;
    }
    renderFiles();
    if (manual) toast('列表已刷新');
  } catch (e) {
    if (e.status === 401) { showAuth(); throw e; }
    $('#fileTable').innerHTML = '<div class="list-empty">文件列表加载失败，请刷新页面重试</div>';
  }
}

function renderFiles() {
  const list = state.files.filter((f) => !state.search || f.name.toLowerCase().includes(state.search));
  if (!list.length) {
    $('#fileTable').innerHTML = `<div class="list-empty">${state.search ? '没有匹配的文件' : '还没有人上传文件'}</div>`;
    return;
  }
  $('#fileTable').innerHTML = `
    <div class="ft-head"><span>文件名</span><span>大小</span><span>上传时间</span><span style="text-align:right">操作</span></div>
    ${list.map((f) => `
      <div class="ft-row">
        <div class="ft-name"><div class="qfile-icon done">${esc(extOf(f.name))}</div><span title="${esc(f.name)}">${esc(f.name)}</span></div>
        <div class="ft-size ft-dim">${fmtBytes(f.size)}</div>
        <div class="ft-date ft-dim">${fmtDate(f.uploadedAt)}</div>
        <div class="ft-actions">
          <a class="btn primary sm" href="/api/files/${f.id}/download${tokenQuery()}" download="${esc(f.name)}">下载</a>
          <button class="btn ghost sm" data-copy="${f.id}">复制链接</button>
          <button class="btn ghost sm danger" data-del="${f.id}">删除</button>
        </div>
      </div>`).join('')}`;
  $('#fileTable').querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', () => copyLink(b.dataset.copy)));
  $('#fileTable').querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
    const f = state.files.find((x) => x.id === b.dataset.del);
    if (!f || !confirm(`确定删除「${f.name}」吗？此操作不可恢复。`)) return;
    try {
      await api(`/api/files/${f.id}`, { method: 'DELETE' });
      toast('已删除', 'ok');
      loadFiles();
    } catch (e) { toast(e.message, 'err'); }
  }));
}

boot();
