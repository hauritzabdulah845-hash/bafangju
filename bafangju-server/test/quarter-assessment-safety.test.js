'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createStore } = require('../src/store');
const svc = require('../src/services');
const quarter = require('../src/domain/quarter');
function seed() {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  db.users.insert({ id: 'buyer' });
  require('./helpers/quarter-level')(db, 'buyer');
  const o = db.orders.insert({ userId: 'buyer', payType: 'WX_PAY', status: 'paid', paidFen: 600000, createdAt: '2026-08-01T00:00:00.000Z' });
  db.activitySnapshots.insert({ date: '2026-08-02', userId: 'buyer', active: true });
  quarter.reserveDeposit(db, { source: 'ad_revenue', fen: 10000, ref: 'test' });
  return { db, o };
}
test('同季重新核算不达标或无候选时，绝不沿用旧达标快照', () => {
  const { db, o } = seed();
  assert.equal(svc.runQuarterAssessment(db, { quarterLabel: '2026Q3' })[0].eligible, true);
  o.paidFen = 1;
  assert.equal(svc.runQuarterAssessment(db, { quarterLabel: '2026Q3' })[0].eligible, false);
  assert.equal(svc.runQuarterPayout(db, { quarterLabel: '2026Q3' }).paidFen, 0);
  assert.equal(quarter.reserveBalanceFen(db), 10000);
  o.paidFen = 600000;
  svc.runQuarterAssessment(db, { quarterLabel: '2026Q3' });
  o.status = 'refunded';
  assert.equal(svc.runQuarterAssessment(db, { quarterLabel: '2026Q3' }).length, 0);
  assert.equal(svc.runQuarterPayout(db, { quarterLabel: '2026Q3' }).paidFen, 0);
  assert.equal(db.dividendPayouts.all().length, 0);
});
test('只有历史无批次的资格快照时必须重新核算', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  db.quarterEligibility.insert({ quarter: '2026Q3', userId: 'x', eligible: true });
  assert.throws(() => svc.runQuarterPayout(db, { quarterLabel: '2026Q3' }), /重新核算/);
});
test('本人没有下单但其直推有订单的真实用户进入候选', () => {
  const { db, o } = seed();
  db.users.insert({ id: 'inviter' });
  o.directUserId = 'inviter';
  const candidate = svc.computeQuarterCandidates(db, { quarterLabel: '2026Q3' }).find(c => c.userId === 'inviter');
  assert.ok(candidate);
  assert.equal(candidate.quarterConsumptionFen, 600000);
});
test('核算后发生退款或门槛变化时，发放前必须重新核算', () => {
  const { db, o } = seed();
  svc.runQuarterAssessment(db, { quarterLabel: '2026Q3' });
  o.status = 'refunded';
  assert.throws(() => svc.runQuarterPayout(db, { quarterLabel: '2026Q3' }), /重新核算/);
  assert.equal(db.dividendPayouts.all().length, 0);
  o.status = 'paid';
  svc.runQuarterAssessment(db, { quarterLabel: '2026Q3' });
  db.switches.set('quarterThresholds', { consumptionFenByLevel: { V1: 1 }, activeRatio: 0, adSpendFenByLevel: {} });
  assert.throws(() => svc.runQuarterPayout(db, { quarterLabel: '2026Q3' }), /重新核算/);
});
test('广告贡献仅归已验证绑定的用户，不按相同编号猜测', () => {
  const { db } = seed();
  db.users.insert({ id: 'owner' });
  db.merchants.insert({ id: 'buyer', boundUserId: 'owner' });
  db.adBookings.insert({ merchantId: 'buyer', feeFen: 700, status: 'active', reviewStatus: 'approved', startAt: '2026-08-02T00:00:00.000Z' });
  db.merchants.insert({ id: 'unbound' });
  db.adBookings.insert({ merchantId: 'unbound', feeFen: 1000, status: 'active', reviewStatus: 'approved', startAt: '2026-08-02T00:00:00.000Z' });
  const rows = svc.computeQuarterCandidates(db, { quarterLabel: '2026Q3' });
  assert.equal(rows.find(r => r.userId === 'buyer').adSpendFen, 0);
  assert.equal(rows.find(r => r.userId === 'owner').adSpendFen, 700);
  assert.ok(!rows.some(r => r.userId === 'unbound'));
});
test('V0 不能套用 V1 资格门槛，即使消费和活跃达标', () => {
  const { db } = seed();
  db.users.insert({ id: 'v0' });
  db.orders.insert({ userId: 'v0', payType: 'WX_PAY', status: 'paid', paidFen: 900000, createdAt: '2026-08-01T00:00:00.000Z' });
  db.activitySnapshots.insert({ userId: 'v0', date: '2026-08-02', active: true });
  const row = svc.runQuarterAssessment(db, { quarterLabel: '2026Q3' }).find(r => r.userId === 'v0');
  assert.equal(row.level, 'V0'); assert.equal(row.eligible, false);
});
