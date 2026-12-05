'use strict';
/**
 * 批次 B · 中-11 挂账冲抵回归：
 * 结算/入账先冲抵 debtFen、归零自动解封 withdrawBlocked；后台人工核销留审计。
 * 此前挂账只增不减、永不解封（新佣金结算 4000 后 debtFen 仍 4000、提现仍被拦）。
 */
const test = require('node:test');
const assert = require('node:assert');
const { createStore } = require('../src/store');
const commission = require('../src/domain/commission');
const dividend = require('../src/domain/dividend');
const ledger = require('../src/domain/earningLedger');
const withdraw = require('../src/domain/withdraw');

const PLAN = { platform: 0.02, leader: 0.08, direct: 0.70, indirect: 0.20 };

function indebtedUser(db, userId, debtFen) {
  db.earnings.insert({ id: userId, balanceFen: 0, frozenFen: 0, dividendBalanceFen: 0, debtFen, withdrawBlocked: true });
}

test('中-11：分佣结算先冲抵挂账，冲清后自动解封且可提现', () => {
  const db = createStore();
  indebtedUser(db, 'u1', 4000);
  commission.bookCommission(db, { orderId: 'o1', baseFen: 10000, plan: PLAN, indirectEnabled: false, directUserId: 'u1', leaderUserId: null });
  commission.settleOrder(db, 'o1'); // 直推 7000 入账：先冲 4000 挂账，净入 3000
  const acc = db.earnings.get('u1');
  assert.strictEqual(acc.debtFen, 0, '挂账应冲清');
  assert.strictEqual(acc.withdrawBlocked, false, '归零自动解封');
  assert.strictEqual(acc.balanceFen, 3000, '余额只入净额');
  const offset = db.earningFlows.where((f) => f.status === 'debt_offset');
  assert.strictEqual(offset.length, 1);
  assert.strictEqual(offset[0].fen, 4000);
  // 解封后可正常提现（此前永久被拦）
  db.switches.set('withdrawEnabled', true);
  const { request } = withdraw.applyWithdraw(db, { userId: 'u1', fen: 1000, idempotencyKey: 'dw1' });
  assert.ok(request.id);
});

test('中-11：部分冲抵只减挂账不解封，余额不入账', () => {
  const db = createStore();
  indebtedUser(db, 'u1', 4000);
  commission.bookCommission(db, { orderId: 'o1', baseFen: 2000, plan: PLAN, indirectEnabled: false, directUserId: 'u1', leaderUserId: null });
  commission.settleOrder(db, 'o1'); // 直推 1400 < 挂账 4000
  const acc = db.earnings.get('u1');
  assert.strictEqual(acc.debtFen, 2600);
  assert.strictEqual(acc.withdrawBlocked, true, '未冲清仍封锁');
  assert.strictEqual(acc.balanceFen, 0, '全部冲抵不入余额');
  // 后续再结算一笔冲清
  commission.bookCommission(db, { orderId: 'o2', baseFen: 10000, plan: PLAN, indirectEnabled: false, directUserId: 'u1', leaderUserId: null });
  commission.settleOrder(db, 'o2'); // 7000：冲 2600，净入 4400
  assert.strictEqual(acc.debtFen, 0);
  assert.strictEqual(acc.withdrawBlocked, false);
  assert.strictEqual(acc.balanceFen, 4400);
});

test('中-11：排队分红入账同样先冲挂账', () => {
  const db = createStore();
  indebtedUser(db, 'a', 1000);
  db.queueSlots.insert({ userId: 'a', periodId: 'p0', status: 'waiting', grantedAt: new Date(2026, 0, 1).toISOString() });
  db.dividendPoolFlows.insert({ direction: 'in', fen: 100000, ts: new Date().toISOString() });
  const r = dividend.dailyPayout(db, {
    date: '2026-10-24', poolBalanceFen: 100000, dailyRatio: 0.05, maxSeats: 100, isUserActive: () => true,
  }); // 应发 5000：冲 1000，净入消费余额 4000
  assert.strictEqual(r.paidFen, 5000, '发放总额口径不变');
  const acc = db.earnings.get('a');
  assert.strictEqual(acc.debtFen, 0);
  assert.strictEqual(acc.withdrawBlocked, false);
  assert.strictEqual(acc.dividendBalanceFen, 4000);
});

test('中-11：后台人工核销（部分/全额/超额钳制）留审计与流水，归零解封', () => {
  const db = createStore();
  indebtedUser(db, 'u1', 5000);
  const r1 = ledger.writeOffDebt(db, { userId: 'u1', fen: 2000, operator: 'admin', note: '协商免除部分' });
  assert.strictEqual(r1.writtenFen, 2000);
  assert.strictEqual(r1.debtFen, 3000);
  assert.strictEqual(r1.withdrawBlocked, true, '部分核销不解封');
  const r2 = ledger.writeOffDebt(db, { userId: 'u1', fen: 99999, operator: 'admin' });
  assert.strictEqual(r2.writtenFen, 3000, '超额按挂账全额核销');
  assert.strictEqual(r2.debtFen, 0);
  assert.strictEqual(r2.withdrawBlocked, false, '核销归零解封');
  assert.strictEqual(db.earningFlows.where((f) => f.status === 'debt_writeoff').length, 2);
  assert.strictEqual(db.auditLogs.items.filter((a) => a.action === 'debt.writeoff').length, 2, '核销留审计');
  assert.throws(() => ledger.writeOffDebt(db, { userId: 'u1', fen: 100, operator: 'admin' }), /无挂账/);
  assert.throws(() => ledger.writeOffDebt(db, { userId: 'ghost', fen: 100, operator: 'admin' }), /不存在/);
  assert.throws(() => ledger.writeOffDebt(db, { userId: 'u1', fen: 0, operator: 'admin' }), /正整数/);
});

test('中-11：无挂账时入账口径与旧直改一致（不写冲抵流水）', () => {
  const db = createStore();
  commission.bookCommission(db, { orderId: 'o1', baseFen: 10000, plan: PLAN, indirectEnabled: false, directUserId: 'u1', leaderUserId: null });
  commission.settleOrder(db, 'o1');
  const acc = db.earnings.get('u1');
  assert.strictEqual(acc.balanceFen, 7000);
  assert.strictEqual(acc.frozenFen, 0);
  assert.strictEqual(db.earningFlows.where((f) => f.status === 'debt_offset').length, 0);
});
