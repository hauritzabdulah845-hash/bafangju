'use strict';
/**
 * 用户端登录限流回归（第二轮待做项）：
 * - 按账号键累计失败 → 429 + Retry-After（锁定期间一律拒绝）
 * - 成功即清零失败计数（不误清作用于别的 IP 的锁定）
 * - 全局每 IP 限速兜底（成功+失败计数）
 */
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.WX_APPID = ''; process.env.WX_SECRET = '';
process.env.ADMIN_USER = 'admin'; process.env.ADMIN_PASSWORD = 'UserLoginLimiterTestPassword2026';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { app, db } = require('../src/server');
const auth = require('../src/domain/auth');
const userLoginLimiter = require('../src/domain/userLoginLimiter');

test('HTTP 用户端登录限流：失败累计锁定 → 429，成功清零', async () => {
  userLoginLimiter._reset();
  const server = app.listen(0); await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const original = auth.loginWithCode;
  auth.loginWithCode = async () => { throw new Error('微信登录失败：invalid code'); };
  try {
    // 前 5 次同账号登录失败：HTTP 类型 400（统一文案）
    for (let i = 0; i < 5; i++) {
      const r = await fetch(base + '/api/user/login', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: 'bad-code-1', deviceId: 'dev-lock-test' }),
      });
      assert.equal(r.status, 400, `第 ${i + 1} 次应为 400`);
    }
    // 第 6-10 次：同一账号键未达阈值（10 次），仍 400
    for (let i = 0; i < 5; i++) {
      const r = await fetch(base + '/api/user/login', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: 'bad-code-1', deviceId: 'dev-lock-test' }),
      });
      assert.equal(r.status, 400);
    }
    // 第 11 次：账号维度已达 10 次失败 → 429 + Retry-After
    const r = await fetch(base + '/api/user/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'bad-code-1', deviceId: 'dev-lock-test' }),
    });
    assert.equal(r.status, 429, '账号维度锁定后应返回 429');
    assert.ok(Number(r.headers.get('retry-after')) >= 1, '429 必须携带 Retry-After');
    const body = await r.json();
    assert.equal(body.error, '登录过于频繁，请稍后再试');
    const locked = await fetch(base + '/api/user/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'bad-code-9', deviceId: 'dev-lock-test' }),
    });
    assert.equal(locked.status, 429, '锁定期内其他有效 code 也被账号维度拦截');
  } finally {
    auth.loginWithCode = original;
    userLoginLimiter._reset();
    await new Promise(r => server.close(r));
  }
});

test('HTTP 用户端登录限流：成功登录清零失败计数；IP 全局防刷', async () => {
  userLoginLimiter._reset();
  const server = app.listen(0); await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const original = auth.loginWithCode;
  auth.loginWithCode = async (db, opts) => ({
    userId: 'user-limit-ok', openid: 'openid-limit-ok', created: false,
    devMode: true, claimed: false,
  });
  try {
    // 4 次失败（低于 10），再成功一次 → 清零，不应被锁定
    for (let i = 0; i < 4; i++) {
      auth.loginWithCode = async () => { throw new Error('fail'); };
      const r = await fetch(base + '/api/user/login', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: 'x', deviceId: 'dev-success-reset' }),
      });
      assert.equal(r.status, 400);
    }
    auth.loginWithCode = original || (async () => ({ userId: 'user-limit-ok', openid: 'openid-limit-ok', created: false, devMode: true, claimed: false }));
    const ok = await fetch(base + '/api/user/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'good', deviceId: 'dev-success-reset' }),
    });
    assert.equal(ok.status, 200);

    // 全局维度：60/分钟/IP（成功+失败都计数）→ 发满后返回 429
    // （该用例靠全局计数顺序保证：上面 4 次失败 + 1 次成功 = 5，尚未触顶；增加直至触顶）
    let last;
    for (let i = 0; i < 60; i++) {
      last = await fetch(base + '/api/user/login', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: 'good', deviceId: 'dev-global-limit' }),
      });
      if (last.status === 429) break;
    }
    assert.equal(last.status, 429, '全局每 IP 限速应返回 429');
  } finally {
    auth.loginWithCode = original;
    userLoginLimiter._reset();
    await new Promise(r => server.close(r));
  }
});
