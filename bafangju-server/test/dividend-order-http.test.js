'use strict';
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.WX_APPID = ''; process.env.WX_SECRET = '';
process.env.ADMIN_USER = 'admin'; process.env.ADMIN_PASSWORD = 'DividendOrderTestPassword2026';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { app, db } = require('../src/server');
const users = require('../src/domain/userAccount');
const pay = require('../src/domain/pay');

test('HTTP 微信预下单与退款只传微信实付，回调幂等且余额原路退回（模拟微信）', async () => {
  const server = app.listen(0); await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  let event, sent, refunded;
  const original = { getPayProvider: pay.getPayProvider, resolvePayMode: pay.resolvePayMode, checkLiveReadiness: pay.checkLiveReadiness };
  pay.resolvePayMode = () => 'live'; pay.checkLiveReadiness = () => ({ ok: true });
  pay.getPayProvider = () => ({ name: 'wxpay', createPrepay: async p => { sent = p; return { provider: 'wxpay', prepayId: 'id', payParams: {} }; }, verifyNotify: async () => event, refund: async p => { refunded = p; return { status: 'PROCESSING', refundId: 'r', amountFen: p.amountFen }; }, verifyRefundNotify: async () => event });
  const post = async (path, body, token) => {
    const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body || {}) });
    return { status: r.status, data: await r.json() };
  };
  try {
    db.users.insert({ id: 'wallet-http', openid: 'openid-test' });
    const token = users.createSession(db, 'wallet-http');
    db.categories.insert({ id: 'wallet-cat', r: 0.5 });
    db.products.insert({ id: 'wallet-p', categoryId: 'wallet-cat', name: '商品', status: 'on_sale', deliveryType: 'store', priceFen: 1000, costFen: 200 });
    db.earnings.insert({ id: 'wallet-http', balanceFen: 0, dividendBalanceFen: 1000 });
    const version = (await fetch(base + '/api/rules/version').then(r => r.json())).version;
    assert.equal((await post('/api/user/rules/confirm', { version }, token)).data.code, 'CLIENT_UPDATE_REQUIRED');
    assert.equal((await post('/api/user/rules/confirm', { version, clientRevision: 'product-wallet-1' }, token)).status, 200);
    assert.equal((await post('/api/orders', { productId: 'wallet-p', idempotencyKey: 'old-client' }, token)).data.code, 'CLIENT_UPDATE_REQUIRED');
    const create = await post('/api/orders', { productId: 'wallet-p', idempotencyKey: 'http-wallet', clientRevision: 'product-wallet-1', dividendUseFen: 100, userId: 'attacker' }, token);
    assert.equal(create.status, 200); assert.equal(create.data.order.paidFen, 900);
    const order = db.orders.get(create.data.order.id);
    assert.equal((await post('/api/payment/prepay', { orderId: order.id }, token)).status, 200);
    assert.equal(sent.amountFen, 900);
    event = { orderId: order.wxTradeNo, transactionId: 'wx-success', paidFen: 900 };
    assert.equal((await post('/api/payment/notify-wx')).status, 200);
    assert.equal((await post('/api/payment/notify-wx')).status, 200);
    assert.equal(db.earnings.get('wallet-http').dividendBalanceFen, 900);
    const admin = await post('/api/admin/login', { username: 'admin', password: 'DividendOrderTestPassword2026' });
    assert.equal((await post('/api/admin/orders/refund', { orderId: order.id }, admin.data.token)).status, 200);
    assert.equal(refunded.amountFen, 900); assert.equal(refunded.totalFen, 900);
    event = { orderId: order.wxTradeNo, refundNo: order.refundNo, refundId: 'refund-id', status: 'SUCCESS', amountFen: 900 };
    assert.equal((await post('/api/payment/refund-notify')).status, 200);
    assert.equal((await post('/api/payment/refund-notify')).status, 200);
    assert.equal(db.earnings.get('wallet-http').dividendBalanceFen, 1000);
    assert.equal(db.earningFlows.where(f => f.ref === `order:${order.id}` && f.status === 'dividend_order_refund').length, 1);
  } finally {
    Object.assign(pay, original); await new Promise(resolve => server.close(resolve));
  }
});
