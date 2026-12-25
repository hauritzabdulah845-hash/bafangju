'use strict';
/**
 * 高-9 回归：已发放团队长分红在退款后追不回，池子变负。
 * 修复口径：退款回滚 leader 份额时，池内未分配部分直接退池；已分配部分从归属团队长
 * 收益账户扣回（冻结→余额→不足挂账并限制提现），池永不为负；
 * distributeLeaderPoolJob 遇负池跳过并留审计告警。
 */
const test = require('node:test');
const assert = require('node:assert');
const { createStore } = require('../src/store');
const commission = require('../src/domain/commission');
const svc = require('../src/services');

const PLAN = { platform: 0.02, leader: 0.08, direct: 0.70, indirect: 0.20 };

function setupOrder(db) {
  // 新口径（2026-12-05）：默认 commissionPlanA.leader=0，池分配被守卫关闭；
  // 本文件测的是「团队长池启用时」的分配/扣回机制，须显式把开关设回含团队长比例的方案
  db.switches.set('commissionPlanA', PLAN);
  db.users.insert({ id: 'buyer', nickname: 'buyer' });
  db.users.insert({ id: 'L1', nickname: 'L1' });
  const order = db.orders.insert({
    userId: 'buyer', productId: 'p1', categoryId: 'c1', status: 'paid',
    paidFen: 10000, allocFen: 5715, periodId: null, leaderUserId: 'L1',
    createdAt: new Date().toISOString(), paidAt: new Date().toISOString(),
  });
  const booked = commission.bookCommission(db, {
    orderId: order.id, baseFen: 5715, plan: PLAN, indirectEnabled: false,
    directUserId: null, indirectUserId: null, leaderUserId: 'L1',
  });
  assert.strictEqual(booked.split.leader, 457);
  return order;
}

test('高-9：团队长池已分配后退款，从团队长余额扣回，池不为负', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  const order = setupOrder(db);
  const dist = commission.distributeLeaderPoolJob(db, { batchKey: 'b1' });
  assert.strictEqual(dist.paidFen, 457);
  assert.strictEqual(db.earnings.get('L1').balanceFen, 457);
  assert.strictEqual(commission.leaderPoolBalanceFen(db), 0);

  svc.refundOrder(db, { orderId: order.id });
  assert.strictEqual(db.earnings.get('L1').balanceFen, 0); // 已扣回（旧实现仍为 457）
  assert.strictEqual(commission.leaderPoolBalanceFen(db), 0); // 旧实现为 -457
});

test('高-9：团队长余额不足时挂账并限制提现，池仍不为负', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  const order = setupOrder(db);
  commission.distributeLeaderPoolJob(db, { batchKey: 'b1' });
  db.earnings.get('L1').balanceFen = 0; // 模拟已提现花掉
  svc.refundOrder(db, { orderId: order.id });
  const acc = db.earnings.get('L1');
  assert.strictEqual(acc.debtFen, 457);
  assert.strictEqual(acc.withdrawBlocked, true);
  assert.strictEqual(commission.leaderPoolBalanceFen(db), 0);
});

test('高-9：池未分配时退款只退池、不动团队长账户', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  const order = setupOrder(db);
  assert.strictEqual(commission.leaderPoolBalanceFen(db), 457);
  svc.refundOrder(db, { orderId: order.id });
  assert.strictEqual(commission.leaderPoolBalanceFen(db), 0);
  assert.ok(!db.earnings.get('L1')); // 未建账户、未扣款
});

test('高-9：负池时 distributeLeaderPoolJob 跳过并留审计告警', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  db.switches.set('commissionPlanA', PLAN); // 同上：启用团队长池后才走负池分支（默认 leader=0 时先被关闭守卫拦截）
  db.leaderPoolFlows.insert({ direction: 'out', leaderId: 'L1', fen: 100, ref: 'legacy', ts: new Date().toISOString() });
  const r = commission.distributeLeaderPoolJob(db, { batchKey: 'b2' });
  assert.strictEqual(r.paidFen, 0);
  const alert = db.auditLogs.items.filter((a) => a.action === 'leader_dividend.negative_pool');
  assert.strictEqual(alert.length, 1);
});
