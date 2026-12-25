'use strict';
/**
 * 批次 B · 中-12 bookCommission 订单唯一性护栏回归：
 * 同 orderId 二次记账被拒（此前产生 2 条记录、冻结翻倍、结算全部入账）；
 * 已回滚后允许重新记账；不同订单互不影响。
 */
const test = require('node:test');
const assert = require('node:assert');
const { createStore } = require('../src/store');
const commission = require('../src/domain/commission');

const PLAN = { platform: 0.02, leader: 0.08, direct: 0.70, indirect: 0.20 };

test('中-12：同 orderId 重复记账被拒，冻结不翻倍', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  commission.bookCommission(db, { orderId: 'o1', baseFen: 10000, plan: PLAN, indirectEnabled: false, directUserId: 'u1', leaderUserId: 'L1' });
  assert.throws(
    () => commission.bookCommission(db, { orderId: 'o1', baseFen: 10000, plan: PLAN, indirectEnabled: false, directUserId: 'u1', leaderUserId: 'L1' }),
    /禁止重复记账/,
  );
  assert.strictEqual(db.commissionRecords.all().length, 1, '只应有一条分佣记录');
  assert.strictEqual(db.earnings.get('u1').frozenFen, 7000, '冻结不应翻倍');
  assert.strictEqual(commission.leaderPoolBalanceFen(db), 800, '团队长池不应翻倍');
});

test('中-12：结算后仍拦截重复记账；回滚后允许重新记账', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  commission.bookCommission(db, { orderId: 'o1', baseFen: 10000, plan: PLAN, indirectEnabled: false, directUserId: 'u1', leaderUserId: null });
  commission.settleOrder(db, 'o1');
  assert.throws(
    () => commission.bookCommission(db, { orderId: 'o1', baseFen: 10000, plan: PLAN, indirectEnabled: false, directUserId: 'u1', leaderUserId: null }),
    /禁止重复记账/,
    'settled 状态仍算未回滚，应拦截',
  );
  commission.rollbackOrder(db, 'o1');
  const again = commission.bookCommission(db, { orderId: 'o1', baseFen: 5000, plan: PLAN, indirectEnabled: false, directUserId: 'u1', leaderUserId: null });
  assert.ok(again.record.id, '回滚后可重新记账');
  assert.strictEqual(db.commissionRecords.where((r) => r.orderId === 'o1' && r.status === 'frozen').length, 1);
});

test('中-12：不同 orderId 互不影响（含联盟单 alliance: 前缀）', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  commission.bookCommission(db, { orderId: 'o1', baseFen: 10000, plan: PLAN, indirectEnabled: false, directUserId: 'u1', leaderUserId: null });
  commission.bookCommission(db, { orderId: 'o2', baseFen: 10000, plan: PLAN, indirectEnabled: false, directUserId: 'u1', leaderUserId: null });
  commission.bookCommission(db, { orderId: 'alliance:a1', baseFen: 10000, plan: PLAN, indirectEnabled: false, directUserId: 'u1', leaderUserId: null });
  assert.strictEqual(db.commissionRecords.all().length, 3);
  assert.strictEqual(db.earnings.get('u1').frozenFen, 21000);
});
