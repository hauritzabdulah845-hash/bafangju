'use strict';
/**
 * 批次 B · 中-14 统一记账流水完整回归：
 * dividend/quarter 入账、FREE 扣回、withdraw 发放/确认/完成均补写 earningFlows（带 ref），
 * 余额可仅凭流水对账；既有余额数值口径不变。
 */
const test = require('node:test');
const assert = require('node:assert');
const { createStore } = require('../src/store');
const svc = require('../src/services');
const commission = require('../src/domain/commission');
const dividend = require('../src/domain/dividend');
const quarter = require('../src/domain/quarter');
const withdraw = require('../src/domain/withdraw');

const PLAN = { platform: 0.02, leader: 0.08, direct: 0.70, indirect: 0.20 };

test('中-14：排队分红入账写 earningFlows（dividend_daily + ref），消费余额可对账', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  db.queueSlots.insert({ userId: 'a', periodId: 'p0', status: 'waiting', grantedAt: new Date(2026, 0, 1).toISOString() });
  db.earnings.insert({ id: 'a', balanceFen: 0, frozenFen: 0, dividendBalanceFen: 0 });
  db.dividendPoolFlows.insert({ direction: 'in', fen: 100000, ts: new Date().toISOString() });
  dividend.dailyPayout(db, { date: '2026-10-24', poolBalanceFen: 100000, dailyRatio: 0.05, maxSeats: 100, isUserActive: () => true });
  const flows = db.earningFlows.where((f) => f.status === 'dividend_daily');
  assert.strictEqual(flows.length, 1);
  assert.strictEqual(flows[0].fen, 5000);
  assert.ok(flows[0].ref.startsWith('dividend:2026-10-24:'), 'ref 应指向日期+队位');
  assert.strictEqual(db.earnings.get('a').dividendBalanceFen, flows[0].fen, '流水与余额一致');
});

test('中-14：季度分红入账写 earningFlows（dividend_quarter + ref）', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  quarter.reserveDeposit(db, { source: 'ad_revenue', fen: 1000000, ref: 'seed' });
  const payouts = quarter.quarterPayout(db, {
    quarter: '2026Q3', poolFen: 600000,
    weights: [{ userId: 'q1', performance: 1, activity: 0, adContribution: 0 }],
    scaleCoefficients: {},
  });
  assert.strictEqual(payouts[0].fen, 600000);
  const flows = db.earningFlows.where((f) => f.status === 'dividend_quarter');
  assert.strictEqual(flows.length, 1);
  assert.strictEqual(flows[0].fen, 600000);
  assert.strictEqual(flows[0].ref, 'quarter:2026Q3');
  assert.strictEqual(db.earnings.get('q1').dividendBalanceFen, 600000);
});

test('中-14：FREE 免单退款扣回已发分红时补写 earningFlows', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  db.categories.insert({ id: 'c1', name: '粮油食品', r: 0.2 });
  db.products.insert({ id: 'p1', categoryId: 'c1', name: '大米', priceFen: 1000, costFen: 300, deliveryType: 'store', status: 'on_sale' });
  db.users.insert({ id: 'u1', nickname: 'u1' });
  const p = svc.ensureProgress(db, 'u1', db.categories.get('c1'), 6);
  const freeOrder = db.orders.insert({
    userId: 'u1', productId: 'p1', categoryId: 'c1', payType: 'FREE', status: 'paid',
    priceFen: 1000, paidFen: 0, step: 6, periodId: p.id, createdAt: new Date().toISOString(),
  });
  const slot = db.queueSlots.insert({ userId: 'u1', periodId: p.id, status: 'paid', grantedAt: new Date().toISOString() });
  db.dividendPayouts.insert({ userId: 'u1', slotId: slot.id, date: '2026-10-24', fen: 3000, status: 'paid' });
  db.earnings.insert({ id: 'u1', balanceFen: 1000, frozenFen: 0, dividendBalanceFen: 2500 });
  db.switches.set('freeOrderRefundEnabled', true);
  const r = svc.refundOrder(db, { orderId: freeOrder.id });
  assert.strictEqual(r.clawedBackFen, 3000);
  const acc = db.earnings.get('u1');
  assert.strictEqual(acc.dividendBalanceFen, 0, '先扣消费余额 2500');
  assert.strictEqual(acc.balanceFen, 500, '再扣可用余额 500');
  const flows = db.earningFlows.where((f) => f.ref === `order:${freeOrder.id}:free_clawback`);
  assert.strictEqual(flows.length, 1, 'FREE 扣回应写流水');
  assert.strictEqual(flows[0].fen, 3000);
  assert.strictEqual(flows[0].status, 'rollback');
});

test('中-14：提现发放/确认/完成补写 earningFlows，余额仅凭流水可对账', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  db.switches.set('withdrawEnabled', true);
  db.switches.set('withdrawPerTxnLimitFen', 50000);
  db.switches.set('withdrawDailyLimitFen', 200000);
  // 先经分佣结算入账 7000，再提现 100000 需足够余额：直接种子余额并记一笔结算流水对齐
  commission.bookCommission(db, { orderId: 'o1', baseFen: 200000, plan: PLAN, indirectEnabled: false, directUserId: 'u1', leaderUserId: null });
  commission.settleOrder(db, 'o1'); // 直推 140000 入余额
  const { request } = withdraw.applyWithdraw(db, { userId: 'u1', fen: 100000, idempotencyKey: 'lf1' });
  const issued = withdraw.approveWithdraw(db, { requestId: request.id, date: '2026-10-24' });
  assert.strictEqual(issued.done, true, '100000 两笔 50000 当日发完');
  const txs = db.withdrawTransfers.where((t) => t.requestId === request.id);
  assert.strictEqual(txs.length, 2);
  for (const t of txs) withdraw.confirmTransfer(db, { transferId: t.id, userId: 'u1' });

  const byStatus = (s) => db.earningFlows.where((f) => f.status === s);
  assert.strictEqual(byStatus('withdraw_freeze').length, 1);
  assert.strictEqual(byStatus('withdraw_issue').length, 2, '每笔发放一条流水');
  assert.strictEqual(byStatus('withdraw_issue').reduce((s, f) => s + f.fen, 0), 100000);
  assert.ok(byStatus('withdraw_issue').every((f) => f.ref === `withdraw:${request.id}`));
  assert.strictEqual(byStatus('withdraw_confirm').length, 2, '每笔确认一条流水');
  assert.strictEqual(byStatus('withdraw_done').length, 1, '整单完成一条流水');
  assert.strictEqual(byStatus('withdraw_done')[0].fen, 100000);
  // 仅凭流水对账：余额 = 结算入账 − 提现冻结扣减（备忘流水不参与增量）
  const acc = db.earnings.get('u1');
  const settledIn = byStatus('settle').reduce((s, f) => s + f.fen, 0);
  const frozenOut = byStatus('withdraw_freeze').reduce((s, f) => s + f.fen, 0);
  assert.strictEqual(acc.balanceFen, settledIn - frozenOut, '余额可仅凭 earningFlows 对账');
  assert.strictEqual(acc.balanceFen, 40000);
  assert.strictEqual(acc.withdrawFrozenFen, 0, '确认后冻结释放守恒');
});
