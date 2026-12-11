'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createStore } = require('../src/store');
const { buildContext } = require('../src/app-context');
const svc = require('../src/services');
const pay = require('../src/domain/pay');

function fixture() {
  const db = createStore();
  db.users.insert({ id: 'user' });
  db.categories.insert({ id: 'cat', name: '类目', r: 0.2 });
  db.products.insert({ id: 'product', categoryId: 'cat', name: '商品', priceFen: 1000, costFen: 200, status: 'on_sale', deliveryType: 'store' });
  const { order } = svc.createOrder(db, { userId: 'user', productId: 'product', idempotencyKey: 'test' });
  order.expireAt = Date.now() - 1000;
  return { db, order, ctx: buildContext({ db, UPLOAD_DIR: 'unused', PRIVATE_UPLOAD_DIR: 'unused' }) };
}

test('仅无预下单尝试才可直接超时取消；历史单及未确定微信状态保持待支付', () => {
  const { db, order } = fixture();
  order.wxPaymentAttempted = true; svc.releaseOrder(db, order.id);
  assert.equal(order.status, 'pending_pay');
  delete order.wxPaymentAttempted; svc.releaseOrder(db, order.id);
  assert.equal(order.status, 'pending_pay');
  order.wxPaymentAttempted = false; svc.releaseOrder(db, order.id);
  assert.equal(order.status, 'cancelled');
});

test('微信未支付先关单，验证已关闭后才取消；不确定/异常绝不取消', async () => {
  const { db, order, ctx } = fixture(); order.wxPaymentAttempted = true;
  let state = 'NOTPAY', calls = 0;
  const original = pay.getPayProvider;
  pay.getPayProvider = () => ({ name: 'wxpay', async queryOrder(no) { assert.equal(no, order.wxTradeNo); if (state === 'ERROR') throw new Error('验签失败'); return { trade_state: state }; }, async closeOrder() { calls++; } });
  try {
    await ctx.reconcileExpiredWxOrder(order.id);
    assert.equal(calls, 1); assert.equal(order.status, 'pending_pay');
    state = 'USERPAYING'; await ctx.reconcileExpiredWxOrder(order.id);
    assert.equal(order.status, 'pending_pay');
    state = 'ERROR'; await ctx.reconcileExpiredWxOrder(order.id);
    assert.equal(order.status, 'pending_pay');
    assert.ok(db.auditLogs.items.some((l) => l.action === 'payment.reconcile_error'));
    state = 'CLOSED'; await ctx.reconcileExpiredWxOrder(order.id);
    assert.equal(order.status, 'cancelled'); assert.ok(order.wxClosedConfirmedAt);
  } finally { pay.getPayProvider = original; }
});

test('微信查单已付款只在金额和交易号正确时入账，重复处理幂等', async () => {
  const { db, order, ctx } = fixture(); order.wxPaymentAttempted = true;
  let amount = order.paidFen - 1;
  const original = pay.getPayProvider;
  pay.getPayProvider = () => ({ name: 'wxpay', async queryOrder() { return { trade_state: 'SUCCESS', transaction_id: 'tx', amount: { total: amount, currency: 'CNY' } }; } });
  try {
    await ctx.reconcileExpiredWxOrder(order.id);
    assert.equal(order.status, 'pending_pay');
    amount = order.paidFen;
    await ctx.reconcileExpiredWxOrder(order.id);
    assert.equal(order.status, 'paid');
    await ctx.reconcileExpiredWxOrder(order.id);
    assert.equal(db.progress.get(svc.productProgressKey('user', 'product')).done, 1);
  } finally { pay.getPayProvider = original; }
});

test('微信查单应答验签、订单归属及关单接口；签名错误不得作为关闭依据', async () => {
  const merchant = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const platform = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const cfg = { mchid: 'mch-test', appid: 'app-test', serial: 'merchant-cert', privateKey: merchant.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(), platformCert: platform.publicKey.export({ type: 'spki', format: 'pem' }).toString(), platformSerial: 'platform-cert' };
  let invalidSignature = false, mismatch = false, closeCalled = false;
  const provider = pay.wxpayProvider(cfg, async (url, opts) => {
    if (opts.method === 'POST') { closeCalled = true; assert.match(url, /\/close$/); return { ok: true, status: 204 }; }
    const raw = JSON.stringify({ out_trade_no: 'B012345678901234567890123456789', appid: mismatch ? 'other' : cfg.appid, mchid: cfg.mchid, trade_state: 'CLOSED' });
    const ts = String(Math.floor(Date.now() / 1000)), nonce = 'query-nonce';
    const sig = crypto.sign('RSA-SHA256', Buffer.from(`${ts}\n${nonce}\n${raw}\n`), platform.privateKey).toString('base64');
    const headers = { 'wechatpay-timestamp': ts, 'wechatpay-nonce': nonce, 'wechatpay-signature': invalidSignature ? 'bad' : sig, 'wechatpay-serial': cfg.platformSerial };
    return { ok: true, status: 200, headers: { get: (k) => headers[k] }, text: async () => raw };
  });
  const no = 'B012345678901234567890123456789';
  assert.equal((await provider.queryOrder(no)).trade_state, 'CLOSED');
  invalidSignature = true; await assert.rejects(provider.queryOrder(no), /验签失败/);
  invalidSignature = false; mismatch = true; await assert.rejects(provider.queryOrder(no), /不匹配/);
  await provider.closeOrder(no); assert.equal(closeCalled, true);
});

test('每分钟任务在同一天也会继续调度支付核对', async () => {
  const { db, ctx } = fixture();
  let sweeps = 0;
  ctx.sweepExpiredWxOrders = async () => { sweeps++; };
  ctx.sweepProcessingRefunds = async () => {};
  const job = require('../src/daily-jobs')(ctx);
  job.runDailyJobsOnce(); job.runDailyJobsOnce();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sweeps, 2);
  assert.equal(db.orders.all()[0].status, 'cancelled'); // 明确未发起微信请求的订单可直接释放
});
