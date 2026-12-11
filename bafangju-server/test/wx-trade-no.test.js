'use strict';
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.WX_APPID = '';
process.env.WX_SECRET = '';
process.env.ADMIN_USER = 'admin';
process.env.ADMIN_PASSWORD = 'TestAdminPwd2026';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { app, db } = require('../src/server');
const trade = require('../src/domain/wxTradeNo');
const pay = require('../src/domain/pay');
const svc = require('../src/services');
const users = require('../src/domain/userAccount');
const { createStore } = require('../src/store');
let server, base, userToken, adminToken, original, fake, captured = [], callback;
async function api(path, { body, token } = {}) {
  const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: JSON.stringify(body || {}) });
  return { status: r.status, data: await r.json() };
}
before(async () => {
  server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`;
  adminToken = (await api('/api/admin/login', { body: { username: 'admin', password: 'TestAdminPwd2026' } })).data.token;
  db.users.insert({ id: 'wx-trade-user', openid: 'test-openid' }); userToken = users.createSession(db, 'wx-trade-user');
  db.categories.insert({ id: 'wx-trade-cat', name: '类目', r: 0.2 });
  db.products.insert({ id: 'wx-trade-product', categoryId: 'wx-trade-cat', name: '商品', priceFen: 1000, costFen: 200, deliveryType: 'store', status: 'on_sale' });
  fake = { name: 'wxpay', async createPrepay(args) { captured.push(args.orderId); if (captured.length === 1) throw new Error('模拟请求超时'); return { provider: 'wxpay', prepayId: 'prepay-id', payParams: {} }; }, async verifyNotify() { return callback; }, async refund(args) { fake.refundArgs = args; return { status: 'PROCESSING', refundId: 'wx-refund', amountFen: args.amountFen }; }, async verifyRefundNotify() { return callback; } };
  original = { resolvePayMode: pay.resolvePayMode, checkLiveReadiness: pay.checkLiveReadiness, getPayProvider: pay.getPayProvider };
  pay.resolvePayMode = () => 'live'; pay.checkLiveReadiness = () => ({ ok: true }); pay.getPayProvider = () => fake;
});
after(async () => { Object.assign(pay, original); if (server) await new Promise((r) => server.close(r)); });

test('生成独立订单号并稳定复用，微信回调和退款映射回内部订单', async () => {
  const { order } = svc.createOrder(db, { userId: 'wx-trade-user', productId: 'wx-trade-product', idempotencyKey: 'wx-trade-key' });
  const tradeNo = order.wxTradeNo;
  assert.match(tradeNo, /^B[0-9a-f]{30}$/);
  assert.notEqual(tradeNo, order.id);
  const prepay = () => api('/api/payment/prepay', { token: userToken, body: { orderId: order.id } });
  assert.equal((await prepay()).status, 400);
  assert.equal(db.orders.get(order.id).wxTradeNo, tradeNo);
  assert.equal((await prepay()).status, 200);
  assert.deepEqual(captured, [tradeNo, tradeNo]);
  assert.equal((await prepay()).data.replay, true);
  callback = { orderId: tradeNo, transactionId: 'wx-tx', paidFen: 999 };
  assert.equal((await api('/api/payment/notify-wx')).status, 400);
  assert.equal(order.status, 'pending_pay');
  callback.paidFen = order.paidFen;
  assert.equal((await api('/api/payment/notify-wx')).status, 200);
  assert.equal(order.status, 'paid');
  assert.equal((await api('/api/payment/notify-wx')).status, 200);
  assert.equal(db.progress.get(svc.productProgressKey('wx-trade-user', 'wx-trade-product')).done, 1);
  const refund = await api('/api/admin/orders/refund', { token: adminToken, body: { orderId: order.id } });
  assert.equal(refund.status, 200); assert.equal(refund.data.pending, true);
  assert.equal(fake.refundArgs.orderId, tradeNo);
  callback = { orderId: tradeNo, refundNo: order.refundNo, refundId: 'refund-id', status: 'SUCCESS', amountFen: order.paidFen };
  assert.equal((await api('/api/payment/refund-notify')).status, 200);
  assert.equal(order.status, 'refunded');
  assert.equal((await api('/api/payment/refund-notify')).status, 200);
});

test('历史订单兼容：合法旧号保留，短号无支付记录才换新号，冲突拒绝', () => {
  const store = createStore();
  const legacy = store.orders.insert({ id: 'legacy123', status: 'pending_pay' });
  assert.equal(trade.ensure(store, legacy), 'legacy123');
  assert.equal(trade.find(store, 'legacy123').id, legacy.id);
  const short = store.orders.insert({ id: '1', status: 'pending_pay' });
  const no = trade.ensure(store, short);
  assert.match(no, /^B[0-9a-f]{30}$/); assert.equal(trade.ensure(store, short), no);
  assert.equal(trade.find(store, no).id, short.id);
  assert.equal(trade.find(store, '1'), null);
  const risky = store.orders.insert({ id: '2', status: 'pending_pay', payProvider: 'wxpay' });
  assert.throws(() => trade.ensure(store, risky), /人工核对/);
  store.orders.insert({ id: '3', status: 'pending_pay', wxTradeNo: no });
  assert.throws(() => trade.find(store, no), /映射冲突/);
  assert.throws(() => trade.ensure(store, short), /映射冲突/);
});

test('SQLite 持久化的商户单号在重启后稳定不变', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bfj-wx-trade-'));
  const sqlitePath = path.join(dir, 'test.db');
  let first, second;
  try {
    first = createStore({ sqlitePath });
    const order = first.orders.insert({ id: '1', status: 'pending_pay' });
    const no = trade.ensure(first, order);
    first.orders.db.close(); first = null;
    second = createStore({ sqlitePath });
    const restored = second.orders.get('1');
    assert.equal(restored.wxTradeNo, no);
    assert.equal(trade.ensure(second, restored), no);
    assert.equal(trade.find(second, no).id, '1');
  } finally {
    if (first) first.orders.db.close();
    if (second) second.orders.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('真实支付适配器模拟微信响应：下单签名及加密回调与新单号贯通', async () => {
  const crypto = require('node:crypto');
  const merchant = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const platform = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const key = '0123456789abcdef0123456789abcdef';
  const cfg = {
    mchid: '1900000001', appid: 'wx-test', serial: 'SERIAL',
    privateKey: merchant.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
    platformCert: platform.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    apiV3Key: key, notifyUrl: 'https://example.com/api/payment/notify-wx',
  };
  let outbound;
  const realAdapter = pay.wxpayProvider(cfg, async (url, options) => {
    outbound = { url, options };
    return { json: async () => ({ prepay_id: 'test-prepay' }) };
  });
  pay.getPayProvider = () => realAdapter;
  try {
    const { order } = svc.createOrder(db, { userId: 'wx-trade-user', productId: 'wx-trade-product', idempotencyKey: 'wx-real-adapter' });
    const r = await api('/api/payment/prepay', { token: userToken, body: { orderId: order.id } });
    assert.equal(r.status, 200);
    const sent = JSON.parse(outbound.options.body);
    assert.equal(sent.out_trade_no, order.wxTradeNo);
    assert.match(sent.out_trade_no, /^B[0-9a-f]{30}$/);
    assert.equal(sent.amount.total, order.paidFen);
    const auth = outbound.options.headers.Authorization;
    const parts = auth.match(/nonce_str="([^"]+)",signature="([^"]+)",timestamp="(\d+)"/);
    assert.ok(parts);
    const signed = `POST\n/v3/pay/transactions/jsapi\n${parts[3]}\n${parts[1]}\n${outbound.options.body}\n`;
    assert.equal(crypto.verify('RSA-SHA256', Buffer.from(signed), merchant.publicKey, Buffer.from(parts[2], 'base64')), true);
    const nonce = 'nonce1234567', aad = 'transaction';
    const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(key), nonce); cipher.setAAD(Buffer.from(aad));
    const payload = JSON.stringify({ out_trade_no: order.wxTradeNo, transaction_id: 'test-wx-tx', amount: { total: order.paidFen } });
    const ciphertext = Buffer.concat([cipher.update(payload), cipher.final(), cipher.getAuthTag()]).toString('base64');
    const raw = JSON.stringify({ event_type: 'TRANSACTION.SUCCESS', resource: { ciphertext, nonce, associated_data: aad } });
    const timestamp = String(Math.floor(Date.now() / 1000)), headerNonce = 'notify-nonce';
    const sig = crypto.sign('RSA-SHA256', Buffer.from(`${timestamp}\n${headerNonce}\n${raw}\n`), platform.privateKey).toString('base64');
    const res = await fetch(base + '/api/payment/notify-wx', { method: 'POST', headers: { 'content-type': 'application/json', 'wechatpay-timestamp': timestamp, 'wechatpay-nonce': headerNonce, 'wechatpay-signature': sig, 'wechatpay-serial': 'PLATFORM' }, body: raw });
    assert.equal(res.status, 200);
    assert.equal(db.orders.get(order.id).status, 'paid');
    assert.equal(db.orders.get(order.id).wxTransactionId, 'test-wx-tx');
  } finally { pay.getPayProvider = () => fake; }
});

test('历史已取消订单收到有效支付成功回调，恢复入账且不重复记账', async () => {
  const { order } = svc.createOrder(db, { userId: 'wx-trade-user', productId: 'wx-trade-product', idempotencyKey: 'wx-late-notify' });
  order.status = 'cancelled';
  const progress = db.progress.get(svc.productProgressKey('wx-trade-user', 'wx-trade-product'));
  const beforeDone = progress ? progress.done : 0;
  callback = { orderId: order.wxTradeNo, transactionId: 'late-tx', paidFen: order.paidFen };
  assert.equal((await api('/api/payment/notify-wx')).status, 200);
  assert.equal(order.status, 'paid');
  assert.equal(db.progress.get(svc.productProgressKey('wx-trade-user', 'wx-trade-product')).done, beforeDone + 1);
  assert.equal((await api('/api/payment/notify-wx')).status, 200);
  assert.equal(db.progress.get(svc.productProgressKey('wx-trade-user', 'wx-trade-product')).done, beforeDone + 1);
  assert.ok(db.auditLogs.items.some((entry) => entry.action === 'payment.cancelled_order_paid'));
});

test('预下单请求进行中禁止本地超时取消，且超时订单不可继续发起支付', async () => {
  const { order } = svc.createOrder(db, { userId: 'wx-trade-user', productId: 'wx-trade-product', idempotencyKey: 'wx-in-flight' });
  let finish; const originalPrepay = fake.createPrepay;
  fake.createPrepay = () => new Promise((resolve) => { finish = resolve; });
  try {
    const request = api('/api/payment/prepay', { token: userToken, body: { orderId: order.id } });
    // 让 HTTP 请求进入模拟预下单后，再模拟超时扫描。
    while (!finish) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(order.wxPaymentAttempted, true);
    order.expireAt = Date.now() - 1000;
    svc.releaseOrder(db, order.id);
    assert.equal(order.status, 'pending_pay');
    const expired = await api('/api/payment/prepay', { token: userToken, body: { orderId: order.id } });
    assert.equal(expired.status, 400);
    finish({ provider: 'wxpay', prepayId: 'prepay-id', payParams: {} });
    assert.equal((await request).status, 409);
    assert.equal(order.status, 'pending_pay');
  } finally { fake.createPrepay = originalPrepay; }
});
