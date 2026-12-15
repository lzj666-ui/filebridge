'use strict';
// 端到端自测：node test-e2e.js  （需先启动服务：PORT=18080 node server.js）
const crypto = require('crypto');
const assert = require('assert');
const BASE = process.env.BASE || 'http://127.0.0.1:18080';

async function req(path, opts = {}) {
  const res = await fetch(BASE + path, opts);
  const ct = res.headers.get('content-type') || '';
  const body = ct.includes('json') ? await res.json() : await res.arrayBuffer();
  return { res, body };
}
function sha(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

(async () => {
  // 基础健康
  let r = await req('/__health');
  assert.strictEqual(r.res.status, 200);
  r = await req('/');
  assert.strictEqual(r.res.status, 200);
  assert.match(Buffer.from(r.body).toString(), /FileBridge/);
  r = await req('/api/config');
  assert.strictEqual(r.body.authRequired, false);
  console.log('✓ 服务健康 / 首页 / 配置');

  // 造一个 5MB+ 的测试文件
  const size = 5 * 1024 * 1024 + 12345;
  const buf = crypto.randomBytes(size);
  const name = '测试大文件.bin';
  const chunkSize = 1024 * 1024;
  const total = Math.ceil(size / chunkSize);
  const payload = { name, size, chunkSize, clientKey: 'e2e-key-001' };

  r = await req('/api/upload/init', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  assert.strictEqual(r.res.status, 200);
  const id = r.body.uploadId;
  assert.strictEqual(r.body.totalChunks, total);
  assert.strictEqual(r.body.uploadedChunks.length, 0);

  // 先传两块，再重新 init 验证断点续传识别
  for (let i = 0; i < 2; i++) {
    const part = buf.subarray(i * chunkSize, (i + 1) * chunkSize);
    const x = await req(`/api/upload/${id}/chunk/${i}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: part });
    assert.strictEqual(x.res.status, 200, JSON.stringify(x.body));
  }
  r = await req('/api/upload/init', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  assert.strictEqual(r.body.resumed, true);
  assert.strictEqual(r.body.uploadId, id);
  assert.deepStrictEqual(r.body.uploadedChunks, [0, 1]);
  console.log('✓ 分块上传 + 断点续传识别');

  // 上传剩余分块
  for (let i = 2; i < total; i++) {
    const start = i * chunkSize;
    const part = buf.subarray(start, Math.min(start + chunkSize, size));
    const x = await req(`/api/upload/${id}/chunk/${i}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: part });
    assert.strictEqual(x.res.status, 200, JSON.stringify(x.body));
  }
  r = await req(`/api/upload/${id}/status`);
  assert.strictEqual(r.body.uploadedChunks.length, total);

  // 完成拼装并校验整文件哈希
  r = await req(`/api/upload/${id}/complete`, { method: 'POST' });
  assert.strictEqual(r.res.status, 200, JSON.stringify(r.body));
  const file = r.body.file;
  assert.strictEqual(file.sha256, sha(buf), '整文件 SHA-256 不一致');
  assert.strictEqual(file.size, size);
  console.log('✓ 分块拼装 + SHA-256 校验');

  // 文件列表
  r = await req('/api/files');
  assert.strictEqual(r.body.files.length, 1);
  assert.strictEqual(r.body.files[0].name, name);
  assert.strictEqual(r.body.usedBytes, size);

  // 完整下载
  r = await req(`/api/files/${file.id}/download`);
  assert.strictEqual(r.res.status, 200);
  assert.strictEqual(sha(Buffer.from(r.body)), sha(buf));
  assert.match(r.res.headers.get('content-disposition') || '', /filename\*=UTF-8/);

  // Range 下载
  r = await req(`/api/files/${file.id}/download`, { headers: { Range: 'bytes=100-199' } });
  assert.strictEqual(r.res.status, 206);
  assert.strictEqual(r.res.headers.get('content-range'), `bytes 100-199/${size}`);
  assert.deepStrictEqual(Buffer.from(r.body), buf.subarray(100, 200));

  // 后缀 Range
  r = await req(`/api/files/${file.id}/download`, { headers: { Range: 'bytes=-50' } });
  assert.strictEqual(r.res.status, 206);
  assert.deepStrictEqual(Buffer.from(r.body), buf.subarray(size - 50));
  console.log('✓ 文件列表 / 完整下载 / Range 断点下载 / 中文文件名');

  // 取消未完成任务
  const init2 = await req('/api/upload/init', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'cancel-me.bin', size: 2048, chunkSize: 1024, clientKey: 'e2e-key-002' }),
  });
  const id2 = init2.body.uploadId;
  r = await req(`/api/upload/${id2}`, { method: 'DELETE' });
  assert.strictEqual(r.res.status, 200);
  r = await req(`/api/upload/${id2}/status`);
  assert.strictEqual(r.res.status, 404);
  console.log('✓ 取消上传任务');

  // 删除文件
  r = await req(`/api/files/${file.id}`, { method: 'DELETE' });
  assert.strictEqual(r.res.status, 200);
  r = await req('/api/files');
  assert.strictEqual(r.body.files.length, 0);
  console.log('✓ 删除文件');

  console.log('\n全部端到端测试通过 ✅');
})().catch((e) => { console.error('测试失败 ❌', e); process.exit(1); });
