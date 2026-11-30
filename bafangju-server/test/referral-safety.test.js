'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createStore } = require('../src/store');
const promotion = require('../src/domain/promotion');
const commission = require('../src/domain/commission');

test('禁止多层成环、异常历史环和断链；同一邀请重复请求幂等', () => {
  const db = createStore();
  ['a','b','c','d'].forEach((id) => db.users.insert({ id }));
  promotion.bindReferral(db, { userId: 'b', inviterUserId: 'a' });
  promotion.bindReferral(db, { userId: 'c', inviterUserId: 'b' });
  const flows = db.contributionFlows.all().length;
  assert.equal(promotion.bindReferral(db, { userId: 'b', inviterUserId: 'a' }).replay, true);
  assert.equal(db.contributionFlows.all().length, flows);
  assert.throws(() => promotion.bindReferral(db, { userId: 'a', inviterUserId: 'c' }), /成环/);
  db.users.update('a', { directUserId: 'c' });
  assert.throws(() => promotion.bindReferral(db, { userId: 'd', inviterUserId: 'a' }), /成环/);
  assert.throws(() => promotion.assertReferralChain(db, 'b'), /异常/);
  db.users.update('a', { directUserId: 'missing' });
  assert.throws(() => promotion.bindReferral(db, { userId: 'd', inviterUserId: 'b' }), /异常/);
});

test('推广概要按佣金状态而不是冻结流水统计，结算和回滚后正确变化', () => {
  const db = createStore(); db.users.insert({ id: 'a' });
  commission.bookCommission(db, { orderId: 'o', baseFen: 1000, plan: { direct: .7, indirect: .2, leader: .08, platform: .02 }, directUserId: 'a', indirectEnabled: false });
  assert.equal(promotion.referralProfile(db, 'a').frozenYuan, '7.00');
  commission.settleOrder(db, 'o');
  assert.equal(promotion.referralProfile(db, 'a').earnedYuan, '7.00');
  assert.equal(promotion.referralProfile(db, 'a').frozenYuan, '0.00');
  commission.rollbackOrder(db, 'o');
  assert.equal(promotion.referralProfile(db, 'a').earnedYuan, '0.00');
});

test('HTTP 下单不能伪造直推、间推或团队长归属', async () => {
  process.env.BAFANGJU_DB_DRIVER = 'memory';
  process.env.NODE_ENV = 'development';
  const { app, db } = require('../src/server');
  const svc = require('../src/services');
  const userAccount = require('../src/domain/userAccount');
  const buyer = db.users.insert({ id: 'test-buyer', directUserId: 'test-inviter' });
  db.users.insert({ id: 'test-inviter' });
  db.users.insert({ id: 'test-attacker' });
  svc.confirmRules(db, { userId: buyer.id });
  db.products.insert({ id: 'test-ref-product', categoryId: 'cat_grain', name: 'test', status: 'on_sale', deliveryType: 'store', priceFen: 1000, costFen: 300 });
  const token = userAccount.createSession(db, buyer.id);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const resp = await fetch(`http://127.0.0.1:${server.address().port}/api/orders`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ productId: 'test-ref-product', idempotencyKey: 'ref-security-1', directUserId: buyer.id, indirectUserId: 'test-attacker', leaderUserId: 'test-attacker' }),
    });
    const body = await resp.json();
    assert.equal(resp.status, 200, JSON.stringify(body));
    const order = db.orders.get(body.order.id);
    assert.equal(order.directUserId, 'test-inviter'); assert.equal(order.indirectUserId, null); assert.equal(order.leaderUserId, null);
    svc.onPaid(db, { orderId: order.id });
    const rec = db.commissionRecords.where((c) => c.orderId === order.id)[0];
    assert.equal(rec.directUserId, 'test-inviter');
    assert.equal(db.earnings.get(buyer.id), null);
    db.users.update('test-inviter', { directUserId: buyer.id });
    const bad = await fetch(`http://127.0.0.1:${server.address().port}/api/orders`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ productId: 'test-ref-product', idempotencyKey: 'ref-security-2' }),
    });
    assert.equal(bad.status, 400); assert.match((await bad.json()).error, /邀请关系链异常/);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test('扫码 scene、热启动分享与绑定失败重试不丢失邀请人', async () => {
  const fs = require('node:fs'); const vm = require('node:vm'); const path = require('node:path');
  const root = path.join(__dirname, '../../bafangju-miniprogram-user');
  let app;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'app.js'), 'utf8'), {
    require: () => ({}), App: (v) => { app = v; }, wx: {}, console,
  });
  app.captureInvitation({ path: 'pages/index/index', query: { scene: 'user-1' } });
  assert.equal(app.globalData.pendingInviter, 'user-1');
  app.captureInvitation({ path: 'pages/index/index', query: { inviter: 'user-2' } });
  assert.equal(app.globalData.pendingInviter, 'user-2');
  app.globalData.userId = 'buyer'; app.globalData.token = 'token';
  let fail = true; let page;
  const api = { post: async () => { if (fail) throw new Error('network'); return { ok: true }; } };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'pages/index/index.js'), 'utf8'), {
    require: (name) => name === '../../utils/api' ? api : name === '../../utils/env' ? { isDev: () => false } : {},
    getApp: () => app, Page: (v) => { page = v; },
    wx: { showToast: () => {} }, setTimeout, console,
  });
  page.setData = (v) => Object.assign(page.data, v);
  page.onLoad({ scene: 'user-3' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(app.globalData.pendingInviter, 'user-3'); assert.equal(page.data.inviteRetry, true);
  fail = false; page.retryInvitation();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(app.globalData.pendingInviter, ''); assert.equal(page.data.inviteRetry, false);
});
