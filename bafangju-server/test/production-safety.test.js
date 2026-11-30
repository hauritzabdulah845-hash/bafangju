'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const express = require('express');
const { createStore, audit } = require('../src/store');

async function withServer(app, fn) {
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try { return await fn(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

test('生产环境启动不创建演示商品、商家或券', () => {
  const child = spawnSync(process.execPath, ['-e', `
    const {db} = require('./src/server');
    console.log(JSON.stringify({ products: db.products.all().length, merchants: db.merchants.all().length, coupons: db.coupons.all().length }));
  `], { cwd: require('node:path').join(__dirname, '..'), encoding: 'utf8', env: {
    ...process.env, NODE_ENV: 'production', BAFANGJU_DB_DRIVER: 'memory', ADMIN_PASSWORD: 'StrongTestPassword123',
    PAY_MODE: 'live', WX_APPID: 'test', WX_MCHID: 'test', WX_MERCHANT_SERIAL: 'test', WX_PRIVATE_KEY: '-----BEGIN PRIVATE KEY----- test',
  } });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout.trim()), { products: 0, merchants: 0, coupons: 0 });
});

test('生产未配置微信登录时拒绝 code 和设备号降级', async () => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  const db = createStore();
  const app = express(); app.use(express.json());
  require('../src/routes/user')(app, { db, requireUser: (req, res, next) => next(), wxmp: { getConfig: () => ({ appid: 'wx', secret: '' }) } });
  try {
    await withServer(app, async (base) => {
      for (const body of [{ code: 'arbitrary', deviceId: 'known-device' }, { deviceId: 'known-device' }, { nickname: 'test' }]) {
        const res = await fetch(base + '/api/user/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        assert.equal(res.status, 503);
        assert.equal(db.users.all().length, 0);
      }
    });
  } finally { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; }
});

test('取消订单的支付回调持久化待核对记录，重复通知不重新入账', async () => {
  const db = createStore();
  const order = db.orders.insert({ id: 'o1', status: 'cancelled', paidFen: 1000 });
  let paidCalls = 0;
  let amount = 1000;
  const ctx = { db, audit, svc: { onPaid: () => { paidCalls++; } }, requireUser: (req, res, next) => next(), pay: {
    resolvePayMode: () => 'live', getPayProvider: () => ({ verifyNotify: async () => ({ orderId: 'o1', transactionId: 'wx123', paidFen: amount }) }),
  } };
  const app = express(); app.use(express.json()); require('../src/routes/payment')(app, ctx);
  await withServer(app, async (base) => {
    const notify = () => fetch(base + '/api/payment/notify-wx', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    amount = undefined;
    assert.equal((await notify()).status, 400);
    assert.equal(order.latePayment, undefined);
    amount = 1000;
    assert.equal((await notify()).status, 200);
    const first = { ...order.latePayment };
    assert.equal((await notify()).status, 200);
    assert.deepEqual(order.latePayment, first);
    assert.equal(first.status, 'needs_review'); assert.equal(first.transactionId, 'wx123');
    assert.equal(order.status, 'cancelled'); assert.equal(paidCalls, 0);
  });
});
