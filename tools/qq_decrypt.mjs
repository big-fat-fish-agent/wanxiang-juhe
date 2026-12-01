// 解密 qq_cookie.py 导出的密文，拼成 Cookie 头，并写入本站设置
// 用法: node tools/qq_decrypt.mjs <dump.json> <ua> [serverUrl]

import crypto from 'node:crypto';
import fs from 'node:fs';

const [dumpPath, ua, server = 'http://127.0.0.1:8787'] = process.argv.slice(2);
if (!dumpPath) {
  console.error('用法: node tools/qq_decrypt.mjs <dump.json> <ua>');
  process.exit(1);
}
const dump = JSON.parse(fs.readFileSync(dumpPath, 'utf8'));
const key = Buffer.from(dump.master, 'hex');

function decrypt(blobHex) {
  const blob = Buffer.from(blobHex, 'hex');
  const prefix = blob.slice(0, 3).toString();
  if (prefix !== 'v10' && prefix !== 'v11') throw new Error('不支持的密文前缀 ' + prefix);
  const nonce = blob.slice(3, 15);
  const ct = blob.slice(15);
  const d = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  d.setAuthTag(ct.slice(-16));
  const out = Buffer.concat([d.update(ct.slice(0, -16)), d.final()]);
  // QQ 浏览器在明文前多写 32 字节校验串
  return (out.length > 32 ? out.slice(32) : out).toString('utf8');
}

const cookies = {};
for (const row of dump.rows) {
  try {
    cookies[row.name] = decrypt(row.value_hex);
  } catch (e) {
    console.warn('跳过', row.name, e.message);
  }
}
if (!cookies.cf_clearance) {
  console.error('没有拿到 cf_clearance：请确认 QQ 浏览器里 D 站页面是正常打开的');
  process.exit(2);
}

const header = Object.entries(cookies)
  .map(([k, v]) => `${k}=${v}`)
  .join('; ');

const res = await fetch(server + '/api/settings', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    danbooru: { cookie: header, userAgent: ua, reader: true },
  }),
});
if (!res.ok) {
  console.error('写入设置失败', res.status, await res.text());
  process.exit(3);
}
console.log(`已写入 Cookie（${header.length} 字符）与 UA`);

const check = await fetch(server + '/api/status').then((r) => r.json()).catch(() => null);
if (check) console.log('D站状态:', check.sources.danbooru.ok ? '✓ 可用' : '✗ ' + check.sources.danbooru.note);
