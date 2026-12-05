'use strict';
/**
 * 致命-2 / 致命-3 回归：
 * - 致命-2：幂等键未按用户隔离且缺失不拒 → 跨用户串单/串账。
 *   修复口径：键加 userId 前缀命名空间；下单/提现键缺失强制报错（路由层转 400）；
 *   广告奖励提现缺失键时服务端生成唯一键（不去重），传键时同样按用户隔离。
 * - 致命-3：分佣归属可由客户端指定（盗佣）。
 *   修复口径：createOrder 不再接受 directUserId/indirectUserId/leaderUserId，
 *   归属一律服务端按绑定关系链推导（直推=绑定邀请人，间推=邀请人的邀请人，
 *   团队长=链上最近的 V2+ 在册团队长）。
 */
const test = require('node:test');
const assert = require('node:assert');
const { createStore } = require('../src/store');
const svc = require('../src/services');
const withdraw = require('../src/domain/withdraw');
const adReward = require('../src/domain/adReward');

function setup() {
  const db = createStore();
  db.categories.insert({ id: 'c1', name: '粮油食品', r: 0.2 });
  db.products.insert({ id: 'p1', categoryId: 'c1', name: '大米', priceFen: 1000, costFen: 300, deliveryType: 'store', status: 'on_sale' });
  return db;
}

test('致命-2：下单缺失 idempotencyKey 直接报错，不再共用 create:undefined', () => {
  const db = setup();
  db.users.insert({ id: 'u1', nickname: 'u1' });
  assert.throws(() => svc.createOrder(db, { userId: 'u1', productId: 'p1' }), /idempotencyKey/);
  assert.throws(() => svc.createOrder(db, { userId: 'u1', productId: 'p1', idempotencyKey: '' }), /idempotencyKey/);
  assert.strictEqual(db.orders.all().length, 0);
});

test('致命-2：不同用户使用相同幂等键互不串单；同用户同键仍回放', () => {
  const db = setup();
  db.users.insert({ id: 'u1', nickname: 'u1' });
  db.users.insert({ id: 'u2', nickname: 'u2' });
  const a = svc.createOrder(db, { userId: 'u1', productId: 'p1', idempotencyKey: 'mp123' });
  const b = svc.createOrder(db, { userId: 'u2', productId: 'p1', idempotencyKey: 'mp123' });
  assert.strictEqual(b.replay, false);
  assert.notStrictEqual(b.order.id, a.order.id);
  assert.strictEqual(b.order.userId, 'u2');
  const again = svc.createOrder(db, { userId: 'u1', productId: 'p1', idempotencyKey: 'mp123' });
  assert.strictEqual(again.replay, true);
  assert.strictEqual(again.order.id, a.order.id);
  assert.strictEqual(db.orders.all().length, 2);
});

test('致命-2：提现缺失键报错；不同用户同键互不串账', () => {
  const db = setup();
  db.users.insert({ id: 'u1', nickname: 'u1' });
  db.users.insert({ id: 'u2', nickname: 'u2' });
  db.earnings.insert({ id: 'u1', balanceFen: 100000, frozenFen: 0 });
  db.earnings.insert({ id: 'u2', balanceFen: 100000, frozenFen: 0 });
  assert.throws(() => withdraw.applyWithdraw(db, { userId: 'u1', fen: 1000 }), /idempotencyKey/);
  const a = withdraw.applyWithdraw(db, { userId: 'u1', fen: 1000, idempotencyKey: 'w123' });
  const b = withdraw.applyWithdraw(db, { userId: 'u2', fen: 2000, idempotencyKey: 'w123' });
  assert.strictEqual(b.replay, false);
  assert.notStrictEqual(b.request.id, a.request.id);
  assert.strictEqual(db.earnings.get('u1').balanceFen, 99000);
  assert.strictEqual(db.earnings.get('u2').balanceFen, 98000);
  const again = withdraw.applyWithdraw(db, { userId: 'u1', fen: 1000, idempotencyKey: 'w123' });
  assert.strictEqual(again.replay, true);
  assert.strictEqual(db.earnings.get('u1').balanceFen, 99000); // 回放不重复扣
});

test('致命-2：广告奖励提现传键时按用户隔离（同键不同用户各建一单）', () => {
  const db = setup();
  for (const id of ['u1', 'u2']) {
    db.users.insert({ id, nickname: id, realnameHash: 'h', realnameName: '测试', cashBalanceFen: 50000 });
  }
  const a = adReward.applyRewardWithdraw(db, { userId: 'u1', fen: 1000, idempotencyKey: 'rw1' });
  const b = adReward.applyRewardWithdraw(db, { userId: 'u2', fen: 1000, idempotencyKey: 'rw1' });
  assert.strictEqual(b.replay, false);
  assert.notStrictEqual(b.withdrawal.id, a.withdrawal.id);
  const again = adReward.applyRewardWithdraw(db, { userId: 'u1', fen: 1000, idempotencyKey: 'rw1' });
  assert.strictEqual(again.replay, true);
});

test('致命-3：客户端传 directUserId/leaderUserId 被忽略，归属按绑定链服务端推导', () => {
  const db = setup();
  db.users.insert({ id: 'grand', nickname: 'grand' });
  db.users.insert({ id: 'promoter', nickname: 'promoter', directUserId: 'grand' });
  db.users.insert({ id: 'buyer', nickname: 'buyer', directUserId: 'promoter' });
  db.users.insert({ id: 'thief', nickname: 'thief' });
  const { order } = svc.createOrder(db, {
    userId: 'buyer', productId: 'p1', idempotencyKey: 'k1',
    directUserId: 'thief', indirectUserId: 'thief', leaderUserId: 'thief',
  });
  assert.strictEqual(order.directUserId, 'promoter');
  assert.strictEqual(order.indirectUserId, 'grand');
  assert.notStrictEqual(order.leaderUserId, 'thief');
  // 支付后分佣记录同样归属绑定链
  svc.onPaid(db, { orderId: order.id });
  const rec = db.commissionRecords.where((r) => r.orderId === order.id)[0];
  assert.ok(rec);
  assert.strictEqual(rec.directUserId, 'promoter');
  assert.notStrictEqual(rec.leaderUserId, 'thief');
});
