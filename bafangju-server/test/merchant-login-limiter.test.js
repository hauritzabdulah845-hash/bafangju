'use strict';
/**
 * 高-2 回归：商家登录无限流，可在线爆破（商家账号即商家名可枚举）。
 * 修复口径：复用 loginLimiter 双维度（IP + 账号），账号键加 merchant: 前缀与管理员隔离。
 */
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.WX_APPID = '';
process.env.WX_SECRET = '';
process.env.ADMIN_USER = 'admin';
process.env.ADMIN_PASSWORD = 'MerchantLimiterAdminPwd2026';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const loginLimiter = require('../src/domain/loginLimiter');
const { app, db } = require('../src/server');

let server;
let base;
let merchantName;

before(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
  const admin = await api('/api/admin/login', { method: 'POST', body: { username: process.env.ADMIN_USER, password: process.env.ADMIN_PASSWORD } });
  assert.strictEqual(admin.status, 200);
  merchantName = '限流测试商户';
  const created = await api('/api/admin/merchants/create', {
    method: 'POST', token: admin.data.token,
    body: { name: merchantName, contact: '13800002222', password: 'pass123456' },
  });
  assert.strictEqual(created.status, 200);
});

beforeEach(() => loginLimiter._reset());

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

async function api(path, { method = 'GET', token, body, ip } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(ip ? { 'x-forwarded-for': ip } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data, retryAfter: res.headers.get('retry-after') };
}

test('高-2：商家账号 5 次错密后第 6 次 → 429；锁定期间正确口令也 429', async () => {
  for (let i = 0; i < 5; i++) {
    const r = await api('/api/merchant/login', { method: 'POST', ip: '10.1.0.1', body: { username: merchantName, password: 'wrong-pass' } });
    assert.strictEqual(r.status, 400, `第 ${i + 1} 次错密应 400`);
  }
  const sixth = await api('/api/merchant/login', { method: 'POST', ip: '10.1.0.1', body: { username: merchantName, password: 'wrong-pass' } });
  assert.strictEqual(sixth.status, 429);
  assert.ok(sixth.retryAfter, '429 应带 Retry-After');
  const correctWhileLocked = await api('/api/merchant/login', { method: 'POST', ip: '10.1.0.1', body: { username: merchantName, password: 'pass123456' } });
  assert.strictEqual(correctWhileLocked.status, 429);
});

test('高-2：商家登录锁定不牵连管理员账号（账号键隔离）', async () => {
  for (let i = 0; i < 6; i++) {
    await api('/api/merchant/login', { method: 'POST', ip: '10.2.0.1', body: { username: merchantName, password: 'wrong-pass' } });
  }
  // 换 IP 后管理员仍可正常登录（账号维度未被商家失败污染）
  const admin = await api('/api/admin/login', { method: 'POST', ip: '10.2.0.2', body: { username: process.env.ADMIN_USER, password: process.env.ADMIN_PASSWORD } });
  assert.strictEqual(admin.status, 200);
});
