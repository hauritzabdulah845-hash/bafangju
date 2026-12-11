'use strict';
/**
 * 商家货款结算回归用例（提审根因修复 2026-12-07）：
 * 订单完成时商家应得货款记入商家收益账户余额；退款扣回；幂等。
 */
const test = require('node:test');
const assert = require('node:assert');
const { createStore } = require('../src/store');
const svc = require('../src/services');
const catalog = require('../src/domain/catalog');
const fulfillment = require('../src/domain/fulfillment');
const commission = require('../src/domain/commission');
const ua = require('../src/domain/userAccount');

function setup() {
  const db = createStore();
  db.merchants.insert({ id: 'm1', name: '测试商家', status: 'active' });
  db.categories.insert({ id: 'c1', name: '粮油食品', r: 0.2 });
  const express = catalog.createProduct(db, {
    categoryId: 'c1', name: '大米 5kg', priceFen: 1000, costFen: 300, deliveryType: 'express', merchantId: 'm1',
  });
  const store = catalog.createProduct(db, {
    categoryId: 'c1', name: '到店套餐', priceFen: 1000, costFen: 300, deliveryType: 'store', merchantId: 'm1',
  });
  db.users.insert({ id: 'u1', nickname: '买家', createdAt: new Date().toISOString() });
  const addr = ua.saveAddress(db, {
    userId: 'u1', name: '张三', phone: '13800000000', region: '广东省广州市天河区', address: '体育西路 1 号',
  });
  return { db, express, store, addr };
}

function paidExpressOrder(db, express, addr, key) {
  const { order } = svc.createOrder(db, { userId: 'u1', productId: express.id, addressId: addr.id, idempotencyKey: key });
  svc.onPaid(db, { orderId: order.id });
  return db.orders.get(order.id);
}

function expectedShare(db, order) {
  const rec = db.commissionRecords.where((r) => r.orderId === order.id)[0];
  assert.ok(rec, '应有分佣记录');
  const s = rec.splitFen;
  const distributed = (s.platform || 0) + (s.direct || 0) + (s.indirect || 0) + (s.leader || 0) + (s.indirectToPool || 0);
  return order.paidFen - distributed;
}

test('商家应得口径：22 号单实付 286 分，分佣 50 分，商家应得 236 分', () => {
  const db = createStore();
  db.merchants.insert({ id: '1', name: '商家' });
  db.orders.insert({ id: '22', merchantId: '1', payType: 'WX_PAY', paidFen: 286, status: 'done' });
  db.commissionRecords.insert({
    orderId: '22', baseFen: 50, status: 'frozen',
    splitFen: { platform: 5, direct: 35, indirect: 0, leader: 0, indirectToPool: 10 },
    unattributedFen: 0,
  });
  const order = db.orders.get('22');
  assert.strictEqual(commission.merchantShareOf(db, order), 236);
  const r = commission.settleMerchantOrder(db, '22');
  assert.strictEqual(r.fen, 236);
  assert.strictEqual(db.earnings.get('merchant:1').balanceFen, 236);
  assert.strictEqual(db.orders.get('22').merchantSettledFen, 236);
});

test('快递单：确认收货时结算商家货款，资金守恒（商家 + 已分 = 实付）', () => {
  const { db, express, addr } = setup();
  const order = paidExpressOrder(db, express, addr, 'k-settle-1');
  fulfillment.shipOrder(db, { orderId: order.id, company: '顺丰速运', trackingNo: 'SF123456789', merchantId: 'm1' });
  fulfillment.confirmReceipt(db, { orderId: order.id, userId: 'u1' });
  const done = db.orders.get(order.id);
  assert.strictEqual(done.status, 'done');
  const share = expectedShare(db, done);
  assert.ok(share > 0);
  assert.strictEqual(db.earnings.get('merchant:m1').balanceFen, share);
  assert.strictEqual(done.merchantSettledFen, share);
  const flow = db.earningFlows.where((f) => f.userId === 'merchant:m1' && f.status === 'merchant_settle')[0];
  assert.ok(flow);
  assert.strictEqual(flow.fen, share);
  // 资金守恒：商家应得 + 分佣记录已分 + 入池/留存 = 实付（以分佣记录为准）
  const rec = db.commissionRecords.where((r) => r.orderId === order.id)[0];
  const s = rec.splitFen;
  const distributed = (s.platform || 0) + (s.direct || 0) + (s.indirect || 0) + (s.leader || 0) + (s.indirectToPool || 0);
  assert.strictEqual(share + distributed, order.paidFen);
  assert.ok(rec.unattributedFen > 0, '验证无归属部分被包含且没有重复扣除');
});

test('重复结算幂等：第二次返回 replay，余额不变', () => {
  const { db, express, addr } = setup();
  const order = paidExpressOrder(db, express, addr, 'k-settle-2');
  fulfillment.shipOrder(db, { orderId: order.id, company: '顺丰速运', trackingNo: 'SF123456789', merchantId: 'm1' });
  fulfillment.confirmReceipt(db, { orderId: order.id, userId: 'u1' });
  const before = db.earnings.get('merchant:m1').balanceFen;
  const r = commission.settleMerchantOrder(db, order.id);
  assert.strictEqual(r.replay, true);
  assert.strictEqual(db.earnings.get('merchant:m1').balanceFen, before);
});

test('到店核销完成时同样结算商家货款', () => {
  const { db, store } = setup();
  const { order } = svc.createOrder(db, { userId: 'u1', productId: store.id, idempotencyKey: 'k-settle-3' });
  svc.onPaid(db, { orderId: order.id });
  const code = db.orders.get(order.id).verifyCode;
  fulfillment.verifyStoreOrder(db, { orderId: order.id, verifyCode: code, merchantId: 'm1' });
  const done = db.orders.get(order.id);
  assert.strictEqual(done.status, 'done');
  assert.strictEqual(db.earnings.get('merchant:m1').balanceFen, expectedShare(db, done));
});

test('退款扣回：余额扣回为 0；已提现的不足部分挂账并限制提现', () => {
  const { db, express, addr } = setup();
  const order = paidExpressOrder(db, express, addr, 'k-settle-4');
  fulfillment.shipOrder(db, { orderId: order.id, company: '顺丰速运', trackingNo: 'SF123456789', merchantId: 'm1' });
  fulfillment.confirmReceipt(db, { orderId: order.id, userId: 'u1' });
  const share = db.orders.get(order.id).merchantSettledFen;
  assert.ok(share > 0);
  svc.refundOrder(db, { orderId: order.id });
  const acc = db.earnings.get('merchant:m1');
  assert.strictEqual(acc.balanceFen, 0);
  assert.strictEqual(db.orders.get(order.id).merchantSettledAt, null);
  const flow = db.earningFlows.where((f) => f.userId === 'merchant:m1' && f.status === 'merchant_rollback')[0];
  assert.ok(flow);
  assert.strictEqual(flow.fen, share);

  // 已提现后退款：余额不足部分挂账
  const order2 = paidExpressOrder(db, express, addr, 'k-settle-5');
  fulfillment.shipOrder(db, { orderId: order2.id, company: '顺丰速运', trackingNo: 'SF123456790', merchantId: 'm1' });
  fulfillment.confirmReceipt(db, { orderId: order2.id, userId: 'u1' });
  const share2 = db.orders.get(order2.id).merchantSettledFen;
  db.earnings.get('merchant:m1').balanceFen = 0; // 模拟已提现
  svc.refundOrder(db, { orderId: order2.id });
  const acc2 = db.earnings.get('merchant:m1');
  assert.strictEqual(acc2.debtFen, share2);
  assert.strictEqual(acc2.withdrawBlocked, true);
});

test('免单/零支付订单不结算；未完成订单结算被拒', () => {
  const db = createStore();
  db.orders.insert({ id: 'free1', merchantId: 'm1', payType: 'FREE', paidFen: 0, status: 'done' });
  assert.strictEqual(commission.merchantShareOf(db, db.orders.get('free1')), 0);
  const r = commission.settleMerchantOrder(db, 'free1');
  assert.strictEqual(r.fen, 0);
  db.orders.insert({ id: 'p1', merchantId: 'm1', payType: 'WX_PAY', paidFen: 1000, status: 'paid' });
  assert.throws(() => commission.settleMerchantOrder(db, 'p1'), /仅已完成订单/);
});
