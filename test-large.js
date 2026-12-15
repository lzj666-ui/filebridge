'use strict';
// 10GB 大文件端到端验证（流式，不把整个文件读进内存）
const crypto = require('crypto');
const assert = require('assert');
const { Readable } = require('stream');
const BASE = process.env.BASE || 'http://127.0.0.1:18080';
const TOTAL = 10 * 1024 * 1024 * 1024;
const CHUNK = 64 * 1024 * 1024;
const COUNT = TOTAL / CHUNK;

async function json(path, opts) {
  const r = await fetch(BASE + path, opts);
  const d = await r.json();
  if (!r.ok) throw new Error(path + ' -> ' + JSON.stringify(d));
  return d;
}

(async () => {
  const init = await json('/api/upload/init', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'ten-gb-test.bin', size: TOTAL, chunkSize: CHUNK, clientKey: 'large-10g-e2e' }),
  });
  assert.strictEqual(init.totalChunks, COUNT);
  console.log(`开始上传 ${TOTAL / 1024**3} GB / ${COUNT} 块`);

  const expectedHash = crypto.createHash('sha256');
  const t0 = Date.now();
  for (let i = 0; i < COUNT; i++) {
    const block = Buffer.alloc(CHUNK, i % 251);
    expectedHash.update(block);
    const r = await fetch(`${BASE}/api/upload/${init.uploadId}/chunk/${i}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: block,
    });
    if (!r.ok) throw new Error(`chunk ${i} failed: ${await r.text()}`);
    if ((i + 1) % 20 === 0) {
      const sec = (Date.now() - t0) / 1000;
      console.log(`  已传 ${i + 1}/${COUNT} 块，平均 ${((i + 1) * CHUNK / 1024**2 / sec).toFixed(0)} MB/s`);
    }
  }
  const expected = expectedHash.digest('hex');
  const done = await json(`/api/upload/${init.uploadId}/complete`, { method: 'POST' });
  assert.strictEqual(done.file.size, TOTAL);
  assert.strictEqual(done.file.sha256, expected, '服务端拼装哈希不一致');
  const upSec = (Date.now() - t0) / 1000;
  console.log(`✓ 10GB 上传 + 拼装完成，服务端 SHA-256 一致，用时 ${upSec.toFixed(1)}s`);

  // 流式下载并校验，不缓存整个文件
  const dl = await fetch(`${BASE}/api/files/${done.file.id}/download`);
  assert.strictEqual(dl.status, 200);
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  for await (const c of Readable.fromWeb(dl.body)) { hash.update(c); bytes += c.length; }
  assert.strictEqual(bytes, TOTAL);
  assert.strictEqual(hash.digest('hex'), expected, '下载内容哈希不一致');
  console.log('✓ 10GB 下载流式校验一致');

  await json(`/api/files/${done.file.id}`, { method: 'DELETE' });
  console.log('✓ 清理完成');
  console.log('\n10GB 端到端验证通过 ✅');
})().catch((e) => { console.error('大文件测试失败 ❌', e); process.exit(1); });
