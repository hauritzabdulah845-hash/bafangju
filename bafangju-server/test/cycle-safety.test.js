'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createStore } = require('../src/store');
const svc = require('../src/services');
const commission = require('../src/domain/commission');
function setup() {
  const db = createStore();
  db.users.insert({ id: 'u' }); db.users.insert({ id: 'v' });
  db.categories.insert({ id: 'c', r: 0.5 });
  db.products.insert({ id: 'p', categoryId: 'c', name: 'p', status: 'on_sale', deliveryType: 'store', priceFen: 1000, costFen: 300 });
  return db;
}
function create(db, key, userId = 'u') { return svc.createOrder(db, { userId, productId: 'p', idempotencyKey: key }).order; }
function pay(db, key) { const o = create(db, key); svc.onPaid(db, { orderId: o.id }); return db.orders.get(o.id); }
test('同用户类目不能并发占同一步；幂等重试、他人购买和安全超时释放仍可用', () => {
  const db = setup(); const o = create(db, 'k1');
  assert.equal(create(db, 'k1').id, o.id);
  assert.throws(() => create(db, 'k2'), /待支付/);
  assert.equal(create(db, 'other', 'v').step, 1);
  o.expireAt = Date.now() - 1;
  const next = create(db, 'k2');
  assert.equal(db.orders.get(o.id).status, 'cancelled');
  assert.equal(next.step, 1);
  next.wxPaymentAttempted = true; next.expireAt = Date.now() - 1;
  assert.throws(() => create(db, 'k3'), /安全关闭/);
  assert.equal(db.orders.get(next.id).status, 'pending_pay');
});
test('老周期退款不回退新周期或改写新周期收入', () => {
  const db = setup();
  const old = []; for (let i = 0; i < 7; i++) old.push(pay(db, 'old' + i));
  const newer = pay(db, 'new'); const p = db.progress.get(svc.productProgressKey('u', 'p'));
  assert.equal(p.done, 1); assert.equal(p.periodCount, 1);
  const before = { done: p.done, alloc: p.cycleAllocFen, base: p.cycleBaseFen };
  svc.refundOrder(db, { orderId: old[0].id });
  assert.deepEqual({ done: p.done, alloc: p.cycleAllocFen, base: p.cycleBaseFen }, before);
  assert.equal(db.orders.get(newer.id).status, 'paid');
  assert.equal(db.queueSlots.all().length, 1);
});
test('已报价待付期间退款使步位变化，迟到付款确认收款但不计进度或商家结算', () => {
  const db = setup(); db.merchants.insert({ id: 'm' }); db.products.get('p').merchantId = 'm';
  const first = pay(db, 'a'); pay(db, 'b');
  const pending = create(db, 'c'); assert.equal(pending.step, 3);
  svc.refundOrder(db, { orderId: first.id });
  const r = svc.onPaid(db, { orderId: pending.id, wxTransactionId: 'tx' });
  assert.equal(r.value.progressReview, true);
  assert.equal(db.orders.get(pending.id).status, 'paid');
  assert.equal(db.progress.get(svc.productProgressKey('u', 'p')).done, 1);
  assert.equal(db.commissionRecords.where(x => x.orderId === pending.id).length, 0);
  db.orders.update(pending.id, { status: 'done' });
  assert.throws(() => commission.settleMerchantOrder(db, pending.id), /待核对/);
  svc.refundOrder(db, { orderId: pending.id });
  assert.equal(db.progress.get(svc.productProgressKey('u', 'p')).done, 1);
});
test('类目配置变更不改变进行中周期的阶梯步数', () => {
  const db = setup(); pay(db, 'a');
  db.categories.get('c').r = 0.2;
  const next = pay(db, 'b');
  assert.equal(next.cycleN, 3);
  assert.equal(db.progress.get(svc.productProgressKey('u', 'p')).n, 3);
});
test('旧订单退款无法推断周期，保留当前进度并标记核对', () => {
  const db = setup(); const old = pay(db, 'a');
  delete db.orders.get(old.id).cycleSequence;
  const p = db.progress.get(svc.productProgressKey('u', 'p')); const before = p.done;
  svc.refundOrder(db, { orderId: old.id });
  assert.equal(p.done, before);
  assert.equal(db.orders.get(old.id).progressRefundNeedsReview, true);
});
test('免单退款不足额扣回时只把真实扣回金额入池，余额不足记挂账', () => {
  const db = setup();
  const p = svc.ensureProgress(db, 'u', db.categories.get('c'), 3);
  const o = db.orders.insert({ userId: 'u', periodId: p.id, payType: 'FREE', status: 'paid' });
  const slot = db.queueSlots.insert({ userId: 'u', periodId: p.id, status: 'paid' });
  db.dividendPayouts.insert({ userId: 'u', slotId: slot.id, status: 'paid', fen: 100 });
  db.earnings.insert({ id: 'u', balanceFen: 20, dividendBalanceFen: 30, frozenFen: 0 });
  db.switches.set('freeOrderRefundEnabled', true);
  const r = svc.refundOrder(db, { orderId: o.id });
  assert.equal(r.clawedBackFen, 50); assert.equal(r.debtFen, 50);
  assert.equal(svc.poolBalanceFen(db), 50); assert.equal(db.earnings.get('u').debtFen, 50);
  assert.throws(() => svc.refundOrder(db, { orderId: o.id }), /已退款/);
});
test('历史免单和后续周期共用 ID 时拒绝猜测撤销队位', () => {
  const db = setup(); const p = svc.ensureProgress(db, 'u', db.categories.get('c'), 3);
  p.periodCount = 1; p.done = 2;
  const o = db.orders.insert({ userId: 'u', periodId: p.id, payType: 'FREE', status: 'paid' });
  db.queueSlots.insert({ userId: 'u', periodId: p.id, status: 'waiting', cycleSequence: 1 });
  db.switches.set('freeOrderRefundEnabled', true);
  assert.throws(() => svc.refundOrder(db, { orderId: o.id }), /人工核对/);
  assert.equal(db.progress.get(p.id).done, 2);
  assert.equal(db.queueSlots.all()[0].status, 'waiting');
});
test('退款使分红池出现账面缺口时不凭空补池，缺口弥补前不再发放', () => {
  const dividend = require('../src/domain/dividend');
  const db = setup(); const o = pay(db, 'a');
  const original = svc.poolBalanceFen(db); assert.ok(original > 0);
  db.dividendPoolFlows.insert({ direction: 'out', fen: original, ref: 'earlier-payout' });
  db.queueSlots.insert({ userId: 'v', periodId: 'x', status: 'waiting', grantedAt: '2026-01-01' });
  svc.refundOrder(db, { orderId: o.id });
  assert.equal(svc.poolBalanceFen(db), -original);
  let r = dividend.dailyPayout(db, { date: '2026-11-01', poolBalanceFen: svc.poolBalanceFen(db), dailyRatio: 1, maxSeats: 10, isUserActive: () => true });
  assert.equal(r.paidFen, 0);
  db.dividendPoolFlows.insert({ direction: 'in', fen: original, ref: 'verified-replenishment' });
  r = dividend.dailyPayout(db, { date: '2026-11-02', poolBalanceFen: svc.poolBalanceFen(db), dailyRatio: 1, maxSeats: 10, isUserActive: () => true });
  assert.equal(r.paidFen, 0);
  assert.equal(db.queueSlots.all()[0].status, 'waiting');
  assert.ok(db.auditLogs.items.some(a => a.action === 'dividend.pool_shortfall'));
});
test('SQLite 重启后周期标识保留，历史退款不改写当前进度', () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cycle-safety-'));
  try {
    const file = path.join(dir, 'db.sqlite');
    let db = createStore({ sqlitePath: file });
    db.users.insert({ id: 'u' }); db.categories.insert({ id: 'c', r: 0.5 });
    db.products.insert({ id: 'p', categoryId: 'c', status: 'on_sale', deliveryType: 'store', priceFen: 1000, costFen: 300 });
    const ids = []; for (let i = 0; i < 7; i++) ids.push(pay(db, 'sqlite' + i).id);
    pay(db, 'current');
    db.users.db.close();
    db = createStore({ sqlitePath: file });
    assert.equal(db.progress.get(svc.productProgressKey('u', 'p')).periodCount, 1);
    const before = db.progress.get(svc.productProgressKey('u', 'p')).cycleAllocFen;
    svc.refundOrder(db, { orderId: ids[0] });
    assert.equal(db.progress.get(svc.productProgressKey('u', 'p')).done, 1);
    assert.equal(db.progress.get(svc.productProgressKey('u', 'p')).cycleAllocFen, before);
    db.users.db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('同类目不同商品独立步位、队位与待支付订单', () => {
  const db = setup();
  db.products.insert({ id: 'p2', categoryId: 'c', name: '贵商品', status: 'on_sale', deliveryType: 'store', priceFen: 100000, costFen: 50000 });
  for (let i = 0; i < 3; i++) pay(db, 'low' + i);
  const low = create(db, 'pending-low');
  const high = svc.createOrder(db, { userId: 'u', productId: 'p2', idempotencyKey: 'pending-high' }).order;
  assert.equal(low.step, 4); assert.equal(low.paidFen, 900);
  assert.equal(high.step, 1); assert.equal(high.paidFen, 100000);
  svc.onPaid(db, { orderId: high.id }); svc.onPaid(db, { orderId: low.id });
  assert.equal(svc.currentStep(db, 'u', 'c', 'p').done, 4);
  assert.equal(svc.currentStep(db, 'u', 'c', 'p2').done, 1);
});
test('商品价格或成本变更时不得继续用不一致的周期模型计算分佣', () => {
  const db = setup(); pay(db, 'a');
  db.products.get('p').priceFen = 2000;
  assert.throws(() => create(db, 'b'), /价格或成本已变化/);
  db.products.get('p').priceFen = 1000; db.products.get('p').costFen = 400;
  assert.throws(() => create(db, 'b'), /价格或成本已变化/);
  assert.equal(svc.currentStep(db, 'u', 'c', 'p').done, 1);
});
test('未完成的旧类目进度不擅自迁至任何商品', () => {
  const db = setup();
  db.progress.insert({ id: 'u:c', userId: 'u', categoryId: 'c', done: 2, n: 3, status: 'accumulating' });
  assert.throws(() => create(db, 'a'), /历史类目进度待核对/);
  assert.equal(db.progress.get('u:c').done, 2);
  assert.equal(db.progress.get(svc.productProgressKey('u', 'p')), null);
});
