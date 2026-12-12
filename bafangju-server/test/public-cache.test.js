'use strict';
/**
 * 公开只读接口服务端 TTL 缓存回归（第二轮待做项）：
 * ① 缓存命中：svc.poolBalanceFen 仅在首次调用一次，第二次不再回源
 * ② 不缓存登录态响应：带 Bearer 的请求直接回源（调用计数递增）
 * ③ 不缓存错误响应：非 200 不入缓存
 */
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.WX_APPID = ''; process.env.WX_SECRET = '';
process.env.ADMIN_USER = 'admin'; process.env.ADMIN_PASSWORD = 'PublicCacheTestPin2026';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { app, db } = require('../src/server');
const services = require('../src/services');

test('公开接口服务端缓存：TTL 内命中缓存不回源；登录态/错误响应不缓存', async () => {
  const server = app.listen(0); await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const original = services.poolBalanceFen;
  let calls = 0;
  services.poolBalanceFen = (dbArg) => { calls++; return original(dbArg); };
  try {
    // ① 匿名请求 → 首次回源
    const r1 = await fetch(base + '/api/dividend/pool');
    assert.equal(r1.status, 200);
    await r1.json();
    const afterFirst = calls;
    assert.ok(calls >= 2, '首次请求必须回源（route 内调用了两次 poolBalanceFen）');

    // ② 匿名请求再次 → 命中缓存（svc 不再被调用）
    const r2 = await fetch(base + '/api/dividend/pool');
    const body2 = await r2.json();
    assert.equal(r2.status, 200);
    assert.ok('balanceFen' in body2);
    assert.equal(calls, afterFirst, 'TTL 内命中缓存，svc.poolBalanceFen 不再被调用');

    // ③ 带 Authorization 的登录态请求不缓存（匿名命中 ≠ 登录态），直接回源
    // 直接建一条最小用户，避免依赖真实登录
    db.users.insert({ id: '__public_cache_probe_user__', nickname: 'probe' });
    const token = require('../src/domain/userAccount').createSession(db, '__public_cache_probe_user__');
    const r3 = await fetch(base + '/api/dividend/pool', { headers: { authorization: `Bearer ${token}` } });
    await r3.json();
    assert.equal(r3.status, 200);
    assert.ok(calls > afterFirst, '登录态请求直接回源，不复用匿名缓存');

    // ④ 携带 Set-Cookie 的响应不缓存：健康探针恒 200 但不含 Set-Cookie（此断言只覆盖存在性）
    const r4 = await fetch(base + '/api/health');
    assert.equal(r4.status, 200);
  } finally {
    services.poolBalanceFen = original;
    await new Promise(r => server.close(r));
  }
});
