'use strict';
/**
 * 高-4 回归：提现冻结虚增——超时退回重发后 withdrawFrozenFen 永久多记（幽灵冻结）。
 * 修复口径（按笔释放）：冻结只在 apply 时 +fen；每笔确认收款时 -t.fen；超时退回不增冻结
 *（金额回 remainingFen 待重发，仍在冻结内）；驳回退回 remainingFen 时同步 -refundFen。
 * 守恒不变量：withdrawFrozenFen = Σ单.remainingFen + Σ笔(transferred_pending_confirm|submit_failed).fen
 */
const test = require('node:test');
const assert = require('node:assert');
const { createStore } = require('../src/store');
const withdraw = require('../src/domain/withdraw');
const transfer = require('../src/domain/transfer');

function expectedFrozen(db, userId) {
  const remaining = db.withdrawRequests.where((r) => r.userId === userId)
    .reduce((s, r) => s + (r.remainingFen || 0), 0);
  const pending = db.withdrawTransfers.where((t) => t.userId === userId &&
    ['transferred_pending_confirm', 'submit_failed'].includes(t.status))
    .reduce((s, t) => s + t.fen, 0);
  return remaining + pending;
}

function assertConserved(db, userId, step) {
  const acc = db.earnings.get(userId);
  assert.strictEqual(acc.withdrawFrozenFen || 0, expectedFrozen(db, userId), `${step}：冻结应守恒`);
}

test('高-4：提600000首日发200000→超时退回重发至发完→全部确认，冻结全程守恒且归零', async () => {
  const db = createStore();
  db.switches.set('withdrawPerTxnLimitFen', 50000);
  db.switches.set('withdrawDailyLimitFen', 200000);
  db.users.insert({ id: 'u1', nickname: 'u1' });
  db.earnings.insert({ id: 'u1', balanceFen: 600000, frozenFen: 0 });
  const { request } = withdraw.applyWithdraw(db, { userId: 'u1', fen: 600000, idempotencyKey: 'k1' });
  assertConserved(db, 'u1', 'apply 后');

  // 首日发放（日限额 200000）
  const day1 = withdraw.approveWithdraw(db, { requestId: request.id, operator: 'admin', date: '2026-12-01' });
  assert.strictEqual(day1.issuedFen, 200000);
  assertConserved(db, 'u1', '首日发放后');

  // 首日 4 笔全部超时 → 退回重发（次日）
  for (const t of db.withdrawTransfers.where((x) => x.status === 'transferred_pending_confirm')) {
    t.confirmDeadline = Date.now() - 1000;
  }
  db._transferProvider = transfer.mockTransferProvider(); // 安全批5②：查单后退回重发
  await withdraw.expireStaleTransfers(db, { now: Date.now(), date: '2026-12-02' });
  assertConserved(db, 'u1', '超时退回重发后');

  // 后续两日发完剩余
  withdraw.approveWithdraw(db, { requestId: request.id, operator: 'admin', date: '2026-12-03' });
  assertConserved(db, 'u1', '第三日发放后');
  const last = withdraw.approveWithdraw(db, { requestId: request.id, operator: 'admin', date: '2026-12-04' });
  assert.strictEqual(last.done, true);
  assertConserved(db, 'u1', '全部发完后');
  // 全部发完但未确认：冻结 = 在途待确认总额 600000（旧实现此处为 200000 幽灵冻结）
  assert.strictEqual(db.earnings.get('u1').withdrawFrozenFen, 600000);

  // 全部确认收款 → 冻结归零
  for (const t of db.withdrawTransfers.where((x) => x.status === 'transferred_pending_confirm')) {
    withdraw.confirmTransfer(db, { transferId: t.id, userId: 'u1' });
  }
  assert.strictEqual(db.earnings.get('u1').withdrawFrozenFen, 0);
  assertConserved(db, 'u1', '全部确认后');
});

test('高-4：驳回未发完提现单，冻结按 remainingFen 释放、在途笔仍冻结', () => {
  const db = createStore();
  db.switches.set('withdrawPerTxnLimitFen', 50000);
  db.switches.set('withdrawDailyLimitFen', 200000);
  db.users.insert({ id: 'u1', nickname: 'u1' });
  db.earnings.insert({ id: 'u1', balanceFen: 300000, frozenFen: 0 });
  const { request } = withdraw.applyWithdraw(db, { userId: 'u1', fen: 300000, idempotencyKey: 'k2' });
  withdraw.approveWithdraw(db, { requestId: request.id, operator: 'admin', date: '2026-12-01' }); // 发 200000，剩 100000
  assertConserved(db, 'u1', '发放后');
  const { refundFen } = withdraw.rejectWithdraw(db, { requestId: request.id, note: '异常核查', operator: 'admin' });
  assert.strictEqual(refundFen, 100000);
  assert.strictEqual(db.earnings.get('u1').balanceFen, 100000); // 300000-300000(申请扣)+100000(驳回退)
  assertConserved(db, 'u1', '驳回后');
  // 在途笔确认后冻结归零
  for (const t of db.withdrawTransfers.where((x) => x.status === 'transferred_pending_confirm')) {
    withdraw.confirmTransfer(db, { transferId: t.id, userId: 'u1' });
  }
  assert.strictEqual(db.earnings.get('u1').withdrawFrozenFen, 0);
});
