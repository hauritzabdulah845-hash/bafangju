'use strict';
/**
 * 等级佣金与季度分红总开关（Niat 2026-12-25 决策）：默认关。
 * 平台盈利前等级（团队长）佣金与季度分红都不发：关闭期间团队长份额并入平台、
 * 不入辅导池、不记应计，季度分红发放入口拦截；开启后只发开启后的、不补发。
 * 直推佣金与排队分红不受影响。
 */
const test = require('node:test');
const assert = require('node:assert');
const { createStore } = require('../src/store');
const { DEFAULTS, validateSwitchValue, levelQuarterRewardEnabled } = require('../src/domain/config');
const commission = require('../src/domain/commission');
const quarter = require('../src/domain/quarter');
const svc = require('../src/services');

const PLAN = { platform: 0.02, leader: 0.08, direct: 0.70, indirect: 0.20 };

test('总开关默认关，且开关校验只接受布尔', () => {
  assert.strictEqual(DEFAULTS.levelQuarterRewardEnabled, false);
  const db = createStore();
  assert.strictEqual(db.switches.get('levelQuarterRewardEnabled'), false);
  assert.strictEqual(levelQuarterRewardEnabled(db.switches), false);
  assert.doesNotThrow(() => validateSwitchValue('levelQuarterRewardEnabled', true));
  assert.throws(() => validateSwitchValue('levelQuarterRewardEnabled', 'yes'), /布尔/);
  assert.strictEqual(svc.currentRules(db).levelQuarterRewardEnabled, false);
});

test('关时记账：团队长份额并入平台、不入池不记应计，直推不变、资金守恒', () => {
  const db = createStore();
  const { split, record, toPoolFen } = commission.bookCommission(db, {
    orderId: 'o1', baseFen: 10000, plan: PLAN, indirectEnabled: false,
    directUserId: 'u1', leaderUserId: 'L1',
  });
  assert.strictEqual(split.leader, 0);
  assert.strictEqual(split.platform, 200 + 800, '原平台 2% + 团队长 8% 并入平台');
  assert.strictEqual(split.direct, 7000);
  assert.strictEqual(split.platform + split.direct + split.indirect + split.leader + split.indirectToPool, 10000);
  assert.strictEqual(record.leaderUserId, null);
  assert.strictEqual(commission.leaderPoolBalanceFen(db), 0);
  assert.strictEqual(db.leaderPoolFlows.all().length, 0);
  assert.ok(!db.earnings.get('L1'), '团队长不应建收益账户');
  assert.strictEqual(db.earnings.get('u1').frozenFen, 7000);
  assert.strictEqual(toPoolFen, split.platform + split.indirectToPool);
});

test('关时池分配与季度分红都拦截；开启后只发开启后的新账、不补发', () => {
  const db = createStore();
  // 关闭期间记一单（团队长份额已并入平台，无应计可补）
  commission.bookCommission(db, {
    orderId: 'o-off', baseFen: 10000, plan: PLAN, indirectEnabled: false,
    directUserId: 'u1', leaderUserId: 'L1',
  });
  db.switches.set('commissionPlanA', PLAN);
  const r = commission.distributeLeaderPoolJob(db, { batchKey: 'b-off' });
  assert.strictEqual(r.paidFen, 0);
  assert.match(r.note, /总开关未开启/);
  assert.throws(
    () => quarter.quarterPayout(db, { quarter: '2026Q4', poolFen: 100, weights: [{ userId: 'u1', performance: 1, activity: 0, adContribution: 0 }], scaleCoefficients: {} }),
    /总开关未开启/,
  );
  assert.throws(() => svc.runQuarterPayout(db, { quarterLabel: '2026Q4' }), /总开关未开启/);
  assert.strictEqual(db.quarterPayouts.all().length, 0, '拦截不得落批次锁季');

  // 开启后新记一单才入池并可分配；关闭期间那单不补发
  db.switches.set('levelQuarterRewardEnabled', true);
  assert.strictEqual(svc.currentRules(db).levelQuarterRewardEnabled, true);
  commission.bookCommission(db, {
    orderId: 'o-on', baseFen: 10000, plan: PLAN, indirectEnabled: false,
    directUserId: 'u1', leaderUserId: 'L1',
  });
  assert.strictEqual(commission.leaderPoolBalanceFen(db), 800, '只有开启后一单的 8% 入池');
  const paid = commission.distributeLeaderPoolJob(db, { batchKey: 'b-on' });
  assert.strictEqual(paid.paidFen, 800);
  assert.strictEqual(db.earnings.get('L1').balanceFen, 800);
});
