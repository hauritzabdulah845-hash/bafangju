'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createStore } = require('../src/store');
const svc = require('../src/services');
const commission = require('../src/domain/commission');
const withdraw = require('../src/domain/withdraw');
function setup() {
  const db = createStore();
  db.users.insert({ id: 'u' }); db.merchants.insert({ id: 'm' });
  db.categories.insert({ id: 'c', r: 0.5 });
  db.products.insert({ id: 'p', categoryId: 'c', merchantId: 'm', status: 'on_sale', deliveryType: 'store', priceFen: 1000, costFen: 200 });
  db.products.insert({ id: 'p2', categoryId: 'c', merchantId: 'm', status: 'on_sale', deliveryType: 'store', priceFen: 1000, costFen: 200 });
  db.earnings.insert({ id: 'u', balanceFen: 0, dividendBalanceFen: 1000, frozenFen: 0 });
  return db;
}
function create(db, key, amount = 100, productId = 'p') { return svc.createOrder(db, { userId: 'u', productId, dividendUseFen: amount, idempotencyKey: key }).order; }
test('混合支付：占用、微信成功、商家按订单全额结算、退款恢复原余额', () => {
  const db = setup();
  const o = create(db, 'a', 100);
  assert.equal(o.grossPaidFen, 1000); assert.equal(o.paidFen, 900);
  assert.equal(db.earnings.get('u').dividendBalanceFen, 900);
  assert.equal(db.earnings.get('u').dividendOrderFrozenFen, 100);
  assert.equal(create(db, 'a', 100).id, o.id);
  assert.equal(db.earnings.get('u').dividendOrderFrozenFen, 100);
  svc.onPaid(db, { orderId: o.id, wxTransactionId: 'tx' });
  assert.equal(db.earnings.get('u').dividendOrderFrozenFen, 0);
  assert.equal(o.dividendReservationStatus, 'spent');
  assert.equal(svc.currentStep(db, 'u', 'c', 'p').done, 1);
  const rec = db.commissionRecords.where(r => r.orderId === o.id)[0];
  assert.ok(rec.baseFen <= 900);
  db.orders.update(o.id, { status: 'done' });
  const result = commission.settleMerchantOrder(db, o.id);
  const split = rec.splitFen;
  assert.equal(result.fen + split.platform + split.direct + split.indirect + split.leader + split.indirectToPool, 1000);
  assert.equal(svc.returnPlans(db, 'u').savedFen, 0);
  db.orders.update(o.id, { refundStatus: 'PROCESSING' });
  assert.throws(() => svc.refundOrder(db, { orderId: o.id }), /处理中/);
  assert.equal(db.earnings.get('u').dividendBalanceFen, 900);
  db.orders.update(o.id, { refundStatus: 'SUCCESS' });
  svc.refundOrder(db, { orderId: o.id });
  assert.equal(db.earnings.get('u').dividendBalanceFen, 1000);
  assert.equal(db.orders.get(o.id).dividendReservationStatus, 'refunded');
  assert.throws(() => svc.refundOrder(db, { orderId: o.id }), /不可退款/);
  assert.equal(db.earningFlows.where(f => f.status === 'dividend_order_refund').length, 1);
});
test('占用余额需微信确认关单才释放；不能重复释放', () => {
  const db = setup(); const o = create(db, 'a');
  o.wxPaymentAttempted = true; o.expireAt = Date.now() - 1;
  svc.releaseOrder(db, o.id);
  assert.equal(o.status, 'pending_pay'); assert.equal(db.earnings.get('u').dividendOrderFrozenFen, 100);
  o.wxClosedConfirmedAt = new Date().toISOString(); svc.releaseOrder(db, o.id); svc.releaseOrder(db, o.id);
  assert.equal(db.earnings.get('u').dividendBalanceFen, 1000);
  assert.equal(db.earnings.get('u').dividendOrderFrozenFen, 0);
  assert.equal(db.earningFlows.where(f => f.status === 'dividend_order_release').length, 1);
});
test('微信迟到成功且占用已释放时记录收款并进入复核，不重复扣余额', () => {
  const db = setup(); const o = create(db, 'a');
  o.expireAt = Date.now() - 1; svc.releaseOrder(db, o.id);
  const r = svc.onPaid(db, { orderId: o.id, wxTransactionId: 'late' });
  assert.equal(r.value.progressReview, true); assert.equal(o.status, 'paid');
  assert.equal(db.earnings.get('u').dividendBalanceFen, 1000);
  assert.equal(db.commissionRecords.all().length, 0);
  svc.refundOrder(db, { orderId: o.id });
  assert.equal(o.dividendRefundNeedsReview, true); assert.equal(db.earnings.get('u').dividendBalanceFen, 1000);
});
test('余额上限、微信最低一分、不同订单并发占用及不能提现', () => {
  const db = setup();
  assert.throws(() => create(db, 'full', 1000), /至少1分/);
  assert.throws(() => create(db, 'negative', -1), /非负整数/);
  assert.throws(() => create(db, 'fraction', 1.5), /非负整数/);
  create(db, 'a', 600);
  assert.throws(() => create(db, 'b', 500, 'p2'), /余额不足/);
  assert.throws(() => withdraw.applyWithdraw(db, { userId: 'u', fen: 100, idempotencyKey: 'w' }), /余额不足/);
  assert.equal(db.earnings.get('u').dividendBalanceFen, 400);
  assert.equal(db.earnings.get('u').dividendOrderFrozenFen, 600);
});
test('安全暂停和历史混合账户均不能使用消费余额', () => {
  const db = setup(); db.switches.set('financialSafetyHold', true);
  assert.throws(() => create(db, 'a'), /暂停/);
  db.switches.set('financialSafetyHold', false); db.merchants.insert({ id: 'u' });
  assert.throws(() => create(db, 'a'), /核对/);
  assert.equal(db.earnings.get('u').dividendBalanceFen, 1000);
});
test('余额占用在 SQLite 重启后可继续支付并安全退款', () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dividend-order-'));
  try {
    const file = path.join(dir, 'db.sqlite'); let db = createStore({ sqlitePath: file });
    db.users.insert({ id: 'u' }); db.merchants.insert({ id: 'm' }); db.categories.insert({ id: 'c', r: 0.5 });
    db.products.insert({ id: 'p', categoryId: 'c', merchantId: 'm', status: 'on_sale', deliveryType: 'store', priceFen: 1000, costFen: 200 });
    db.earnings.insert({ id: 'u', balanceFen: 0, dividendBalanceFen: 1000 });
    const id = create(db, 'a', 100).id;
    db.users.db.close(); db = createStore({ sqlitePath: file });
    assert.equal(db.earnings.get('u').dividendOrderFrozenFen, 100);
    svc.onPaid(db, { orderId: id });
    db.users.db.close(); db = createStore({ sqlitePath: file });
    assert.equal(db.orders.get(id).dividendReservationStatus, 'spent');
    svc.refundOrder(db, { orderId: id });
    assert.equal(db.earnings.get('u').dividendBalanceFen, 1000);
    db.users.db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('余额冻结、释放中断时事务回滚，不丢钱、不重复还款', () => {
  const db = setup();
  const insert = db.earningFlows.insert;
  db.earningFlows.insert = () => { throw new Error('写流水失败'); };
  assert.throws(() => create(db, 'a'), /写流水失败/);
  db.earningFlows.insert = insert;
  assert.equal(db.earnings.get('u').dividendBalanceFen, 1000);
  assert.equal(db.orders.all().length, 0);
  const o = create(db, 'a'); o.expireAt = Date.now() - 1;
  db.earningFlows.insert = () => { throw new Error('写流水失败'); };
  assert.throws(() => svc.releaseOrder(db, o.id), /写流水失败/);
  db.earningFlows.insert = insert;
  assert.equal(db.orders.get(o.id).status, 'pending_pay');
  assert.equal(db.earnings.get('u').dividendBalanceFen, 900);
  assert.equal(db.earnings.get('u').dividendOrderFrozenFen, 100);
  svc.releaseOrder(db, o.id);
  assert.equal(db.earnings.get('u').dividendBalanceFen, 1000);
});
test('季度消费仅统计微信实付，不将余额抵扣部分重复计入', () => {
  const db = setup(); const o = create(db, 'a', 100);
  svc.onPaid(db, { orderId: o.id });
  const now = new Date(); const q = Math.floor(now.getUTCMonth() / 3) + 1;
  const row = svc.computeQuarterCandidates(db, { quarterLabel: `${now.getUTCFullYear()}Q${q}` }).find(x => x.userId === 'u');
  assert.equal(row.quarterConsumptionFen, 900);
});
test('支付待核对订单不得发货、核销或自动收货，售后仍可申请', () => {
  const db = setup(); const fulfillment = require('../src/domain/fulfillment');
  const o = create(db, 'review'); o.expireAt = Date.now() - 1; svc.releaseOrder(db, o.id); svc.onPaid(db, { orderId: o.id });
  assert.throws(() => fulfillment.verifyStoreOrder(db, { orderId: o.id, verifyCode: o.verifyCode }), /待核对/);
  db.orders.update(o.id, { deliveryType: 'express' });
  assert.throws(() => fulfillment.shipOrder(db, { orderId: o.id, trackingNo: '12345' }), /待核对/);
  db.orders.update(o.id, { status: 'shipped', shippedAt: '2020-01-01T00:00:00.000Z' });
  assert.deepEqual(fulfillment.autoReceiveShipped(db), []);
  assert.throws(() => fulfillment.confirmReceipt(db, { orderId: o.id, userId: 'u' }), /待核对/);
  assert.equal(fulfillment.applyAfterSale(db, { orderId: o.id, userId: 'u', reason: '申请订单退款' }).afterSaleStatus, 'applying');
});
