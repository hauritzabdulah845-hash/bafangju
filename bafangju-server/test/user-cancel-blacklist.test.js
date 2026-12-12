'use strict';
/**
 * 黑名单账号注销豁免回归（第二轮待做项）：
 * logout 已豁免；/api/user/account/cancel 与 cancellation-check 同样是不可剥夺的账户事务，
 * 黑名单账号仍可访问（注销/预检不属于「使用平台」行为），其余路由仍 403。
 */
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.WX_APPID = ''; process.env.WX_SECRET = '';
process.env.ADMIN_USER = 'admin'; process.env.ADMIN_PASSWORD = 'CancelBlacklistTestPw2026';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { app, db } = require('../src/server');
const risk = require('../src/domain/risk');

test('黑名单账号可访问注销路由，其余路由仍 403', async () => {
  const server = app.listen(0); await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // 建账号 + 登录
    const login = await fetch(base + '/api/user/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'cancel-blacklist-device' }),
    });
    assert.equal(login.status, 200);
    const { userId, token } = await login.json();
    const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

    // 黑名单
    risk.setBlacklist(db, { userId, blocked: true, reason: 'test' });

    // 其余路由 403（如个人资料）
    const profile = await fetch(base + '/api/user/profile', { headers: auth });
    assert.equal(profile.status, 403);

    // 注销预检仍放行（blacklisted 可见阻塞原因，而非被 403 挡在门外）
    const check = await fetch(base + '/api/user/account/cancellation-check', { headers: auth });
    assert.equal(check.status, 200);
    const checkBody = await check.json();
    assert.equal(checkBody.canCancel, false);
    assert.ok(checkBody.blockers.some((b) => b.code === 'RISK_REVIEW'), '黑名单阻塞原因必须如实展示');

    // 注销本身抵达端点并得到正当的业务拒绝（非 403 的越权拒绝）
    const cancel = await fetch(base + '/api/user/account/cancel', {
      method: 'POST', headers: auth, body: JSON.stringify({ confirm: true, reasonCode: 'privacy' }),
    });
    assert.equal(cancel.status, 409);
    const cancelBody = await cancel.json();
    assert.equal(cancelBody.code, 'CANCELLATION_BLOCKED');
    assert.ok(cancelBody.blockers.some((b) => b.code === 'RISK_REVIEW'));
    // 黑名单账号未变坏：账号未被删除
    assert.notEqual(db.users.get(userId).status, 'deleted');

    // 退出登录仍豁免：黑名单账号可吊销会话（logout 与 cancel 同样是账户事务）
    const logout = await fetch(base + '/api/user/logout', { method: 'POST', headers: auth });
    assert.equal(logout.status, 200);
    const again = await fetch(base + '/api/user/profile', { headers: auth });
    assert.equal(again.status, 401);
  } finally {
    await new Promise(r => server.close(r));
  }
});
