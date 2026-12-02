'use strict';
/**
 * 账号生命周期回归：
 * - 用户/商家退出必须吊销服务端会话，旧 token 立即 401；
 * - 用户注销预检进行中订单/资金/提现，完成后删除或匿名化个人信息；
 * - 注销后同一微信 openid 再登录会创建新账号，不会复活旧账号。
 */
const test = require('node:test');
const assert = require('node:assert');

process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.ADMIN_PASSWORD = 'SmokeTest2026x';
process.env.NODE_ENV = 'development';

const { app, db } = require('../src/server');
const userAccount = require('../src/domain/userAccount');
const merchantDomain = require('../src/domain/merchant');
const auth = require('../src/domain/auth');

async function withServer(fn) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body, token) => {
    const r = await fetch(base + path, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: 'Bearer ' + token } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json().catch(() => ({})) };
  };
  try { await fn({ call }); } finally { await new Promise((resolve) => server.close(resolve)); }
}

test('用户退出：服务端吊销当前会话，旧 token 访问资料返回 401', async () => {
  await withServer(async ({ call }) => {
    const login = await call('POST', '/api/user/login', { deviceId: 'logout-user-device' });
    assert.strictEqual(login.status, 200, JSON.stringify(login.data));
    const token = login.data.token;
    const out = await call('POST', '/api/user/logout', {}, token);
    assert.strictEqual(out.status, 200, JSON.stringify(out.data));
    const profile = await call('GET', '/api/user/profile', null, token);
    assert.strictEqual(profile.status, 401);
    assert.strictEqual(userAccount.userByToken(db, token), null);
  });
});

test('商家退出：服务端轮换 token，旧 token 立即失效且可重新登录', async () => {
  const created = merchantDomain.adminCreateMerchant(db, {
    name: '退出登录测试商家', username: 'logout_merchant', operator: 'test',
  });
  await withServer(async ({ call }) => {
    const login = await call('POST', '/api/merchant/login', {
      username: created.merchant.username, password: created.initialPassword,
    });
    assert.strictEqual(login.status, 200, JSON.stringify(login.data));
    const oldToken = login.data.token;
    const out = await call('POST', '/api/merchant/logout', {}, oldToken);
    assert.strictEqual(out.status, 200, JSON.stringify(out.data));
    const profile = await call('GET', '/api/merchant/profile', null, oldToken);
    assert.strictEqual(profile.status, 401);

    const again = await call('POST', '/api/merchant/login', {
      username: created.merchant.username, password: created.initialPassword,
    });
    assert.strictEqual(again.status, 200, JSON.stringify(again.data));
    assert.notStrictEqual(again.data.token, oldToken);
    const ok = await call('GET', '/api/merchant/profile', null, again.data.token);
    assert.strictEqual(ok.status, 200, JSON.stringify(ok.data));
  });
});

test('用户注销：删除会话/地址/消息，匿名化资料并清除收款标识与广告 IP', async () => {
  await withServer(async ({ call }) => {
    const login = await call('POST', '/api/user/login', { deviceId: 'cancel-user-device' });
    const uid = login.data.userId;
    const token = login.data.token;
    userAccount.saveAddress(db, {
      userId: uid, name: '张三', phone: '13800001111', region: '广东省广州市',
      address: '测试路 1 号', isDefault: true,
    });
    db.messages.insert({ userId: uid, type: 'test', title: 't', body: 'b', read: false });
    db.earnings.insert({
      id: uid, userId: uid, balanceFen: 0, frozenFen: 0, dividendBalanceFen: 0,
      receiverOpenid: 'openid-should-be-cleared', receiverName: '张三',
    });
    db.adRewardRecords.insert({ userId: uid, ip: '1.2.3.4', phase: 'rewarded' });
    db.users.update(uid, {
      openid: 'wx-openid-cancel', nickname: '待注销用户', avatarUrl: '/uploads/a.png',
      realnameHash: 'hash', realnameName: '张三', realnameMasked: '430***********1234',
    });
    db.contentReviews.insert({ kind: 'text', targetType: 'user', targetId: uid, content: '待注销用户', status: 'pass' });
    db.contentReviews.insert({ kind: 'image', targetType: 'user_upload', targetId: uid, mediaUrl: '/uploads/a.png', status: 'pass' });
    const keepReview = db.contentReviews.insert({ kind: 'image', targetType: 'product', targetId: 'p_other', mediaUrl: '/uploads/p.png', status: 'pass' });

    const check = await call('GET', '/api/user/account/cancellation-check', null, token);
    assert.strictEqual(check.status, 200, JSON.stringify(check.data));
    assert.strictEqual(check.data.canCancel, true, JSON.stringify(check.data));

    const done = await call('POST', '/api/user/account/cancel', { confirm: true, reasonCode: 'privacy' }, token);
    assert.strictEqual(done.status, 200, JSON.stringify(done.data));
    assert.strictEqual(done.data.ok, true);

    const old = await call('GET', '/api/user/profile', null, token);
    assert.strictEqual(old.status, 401);
    assert.strictEqual(userAccount.userByToken(db, token), null);

    const u = db.users.get(uid);
    assert.strictEqual(u.status, 'deleted');
    assert.strictEqual(u.openid, null);
    assert.strictEqual(u.nickname, '已注销用户');
    assert.strictEqual(u.avatarUrl, '');
    assert.strictEqual(u.realnameHash, null);
    assert.strictEqual(db.addressBook.where((a) => a.userId === uid).length, 0);
    assert.strictEqual(db.messages.where((m) => m.userId === uid).length, 0);
    const acc = db.earnings.get(uid);
    assert.strictEqual(acc.receiverOpenid, null);
    assert.strictEqual(acc.receiverName, null);
    assert.strictEqual(db.adRewardRecords.where((r) => r.userId === uid)[0].ip, '');
    assert.strictEqual(db.userCancellations.where((c) => c.userId === uid).length, 1);
    assert.strictEqual(db.contentReviews.where((r) => r.targetType === 'user' && r.targetId === uid).length, 0);
    assert.strictEqual(db.contentReviews.where((r) => r.targetType === 'user_upload' && r.targetId === uid).length, 0);
    assert.ok(db.contentReviews.get(keepReview.id), '非用户个人资料的内容安全留痕不应被误删');

    // 同一微信身份再次登录是“新账号”，不能复活已匿名化的旧账号。
    const relogin = await auth.loginWithCode(db, {
      code: 'dev-code', appid: '', secret: '', devSeed: 'cancel-user-device',
    });
    assert.notStrictEqual(relogin.userId, uid);
    assert.strictEqual(db.users.get(relogin.userId).status, undefined);
  });
});

test('用户注销：进行中订单和未结资金会阻塞，且不会吊销会话', async () => {
  await withServer(async ({ call }) => {
    const login = await call('POST', '/api/user/login', { deviceId: 'cancel-blocked-device' });
    const uid = login.data.userId;
    const token = login.data.token;
    db.orders.insert({ userId: uid, status: 'paid', priceFen: 100, paidFen: 100 });
    db.earnings.insert({ id: uid, userId: uid, balanceFen: 123, frozenFen: 0 });

    const check = await call('GET', '/api/user/account/cancellation-check', null, token);
    assert.strictEqual(check.status, 200);
    assert.strictEqual(check.data.canCancel, false);
    const codes = check.data.blockers.map((b) => b.code);
    assert.ok(codes.includes('ACTIVE_ORDERS'));
    assert.ok(codes.includes('UNSETTLED_FUNDS'));

    const blocked = await call('POST', '/api/user/account/cancel', { confirm: true }, token);
    assert.strictEqual(blocked.status, 409);
    assert.strictEqual(blocked.data.code, 'CANCELLATION_BLOCKED');
    assert.strictEqual(db.users.get(uid).status, undefined);
    assert.ok(userAccount.userByToken(db, token));
  });
});
