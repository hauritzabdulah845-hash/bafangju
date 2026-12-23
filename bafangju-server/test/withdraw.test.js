'use strict';
/**
 * 提现与结算合规测试：
 * 1) 通道关闭时拒绝；2) 挂账账户禁止提现；3) 单笔拆笔 ≤500 元；
 * 4) 单日单用户 ≤2000 元，超出顺延次日；5) 待确认收款超时退回并自动重发；
 * 6) 全程资金守恒（余额+冻结+已发 = 初始）；7) 管理员驳回退回未发放部分。
 */
const test = require('node:test');
const assert = require('node:assert');
const { createStore } = require('../src/store');
const withdraw = require('../src/domain/withdraw');
const transfer = require('../src/domain/transfer');

function fundUser(db, userId, balanceFen) {
  db.earnings.insert({ id: userId, balanceFen, frozenFen: 0 });
}

test('提现通道关闭时拒绝（维护中）', () => {
  const db = createStore();
  db.switches.set('withdrawEnabled', false);
  fundUser(db, 'u1', 100000);
  assert.throws(() => withdraw.applyWithdraw(db, { userId: 'u1', fen: 5000, idempotencyKey: 'a1' }), /维护中/);
});

test('挂账/风控账户禁止提现', () => {
  const db = createStore();
  db.switches.set('withdrawEnabled', true);
  fundUser(db, 'u1', 100000);
  db.earnings.get('u1').withdrawBlocked = true;
  assert.throws(() => withdraw.applyWithdraw(db, { userId: 'u1', fen: 5000, idempotencyKey: 'a2' }), /挂账/);
});

test('单笔拆笔 + 单日限额：6000 元 → 当日 4 笔（2000 元封顶），其余顺延 2 天发完', () => {
  const db = createStore();
  db.switches.set('withdrawEnabled', true);
  db.switches.set('withdrawPerTxnLimitFen', 50000);
  db.switches.set('withdrawDailyLimitFen', 200000);
  fundUser(db, 'u1', 600000);
  const { request } = withdraw.applyWithdraw(db, { userId: 'u1', fen: 600000, idempotencyKey: 'a3' });
  const r1 = withdraw.approveWithdraw(db, { requestId: request.id, date: '2026-10-24' });
  let txs = db.withdrawTransfers.where((t) => t.requestId === request.id);
  assert.strictEqual(txs.length, 4); // 当日 2000 元 / 500 元每笔
  assert.ok(txs.every((t) => t.fen === 50000));
  assert.strictEqual(r1.issuedFen, 200000);
  assert.strictEqual(r1.deferredFen, 400000);
  // 次日、第三日补发
  const r2 = withdraw.issueQueuedWithdrawals(db, { requestId: request.id, date: '2026-10-25' });
  assert.strictEqual(r2.issuedFen, 200000);
  const r3 = withdraw.issueQueuedWithdrawals(db, { requestId: request.id, date: '2026-10-26' });
  assert.strictEqual(r3.done, true);
  txs = db.withdrawTransfers.where((t) => t.requestId === request.id);
  assert.strictEqual(txs.length, 12);
  assert.strictEqual(db.earnings.get('u1').balanceFen, 0);
  // 高-4 按笔释放口径：全部发放但未确认收款，冻结仍含在途 600000；逐笔确认后归零
  assert.strictEqual(db.earnings.get('u1').withdrawFrozenFen, 600000);
  for (const t of txs) withdraw.confirmTransfer(db, { transferId: t.id });
  assert.strictEqual(db.earnings.get('u1').withdrawFrozenFen, 0);
});

test('单日 2000 元上限：3000 元申请 → 当日 2000 元发放，1000 元顺延', () => {
  const db = createStore();
  db.switches.set('withdrawEnabled', true);
  db.switches.set('withdrawPerTxnLimitFen', 50000);
  db.switches.set('withdrawDailyLimitFen', 200000);
  fundUser(db, 'u1', 300000);
  const { request } = withdraw.applyWithdraw(db, { userId: 'u1', fen: 300000, idempotencyKey: 'a4' });
  const r1 = withdraw.approveWithdraw(db, { requestId: request.id, date: '2026-10-24' });
  assert.strictEqual(r1.issuedFen, 200000);
  assert.strictEqual(r1.deferredFen, 100000);
  assert.strictEqual(r1.done, false);
  // 次日跑批补发剩余
  const r2 = withdraw.issueQueuedWithdrawals(db, { requestId: request.id, date: '2026-10-25' });
  assert.strictEqual(r2.issuedFen, 100000);
  assert.strictEqual(r2.done, true);
  // 日内额度校验：10-24 已发 2000 元
  assert.strictEqual(withdraw.dailyIssuedFen(db, 'u1', '2026-10-24'), 200000);
});

test('待确认收款超时：退回余额并自动重发（受日限额约束）', async () => {
  const db = createStore();
  db.switches.set('withdrawEnabled', true);
  db.switches.set('withdrawPerTxnLimitFen', 50000);
  db.switches.set('withdrawDailyLimitFen', 200000);
  fundUser(db, 'u1', 150000);
  const { request } = withdraw.applyWithdraw(db, { userId: 'u1', fen: 150000, idempotencyKey: 'a5' });
  withdraw.approveWithdraw(db, { requestId: request.id, date: '2026-10-24' });
  const acc = db.earnings.get('u1');
  // 高-4 按笔释放口径：发放后冻结仍含在途待确认 150000（3 笔 ×500 元），确认后逐笔释放
  assert.strictEqual(acc.balanceFen, 0);
  assert.strictEqual(acc.withdrawFrozenFen, 150000);
  assert.strictEqual(db.withdrawTransfers.where((t) => t.status === 'transferred_pending_confirm').length, 3);
  // 超时退回
  const now = Date.now() + 73 * 3600 * 1000;
  db._transferProvider = transfer.mockTransferProvider(); // 安全批5②：超时退回前查单，mock 模拟微信关单
  const result = await withdraw.expireStaleTransfers(db, { now, date: '2026-10-27' });
  assert.strictEqual(result.expiredFen, 150000);
  // 退回后自动重发成功（新日期额度充足）
  assert.strictEqual(db.withdrawTransfers.where((t) => t.status === 'transferred_pending_confirm').length, 3);
  assert.strictEqual(acc.balanceFen, 0);
  // 确认收款完成
  for (const t of db.withdrawTransfers.where((t) => t.status === 'transferred_pending_confirm')) {
    withdraw.confirmTransfer(db, { transferId: t.id });
  }
  assert.strictEqual(acc.withdrawFrozenFen, 0);
});

test('资金守恒：申请-退回-重发全程 余额+冻结+已确认 = 初始', async () => {
  const db = createStore();
  db.switches.set('withdrawEnabled', true);
  db.switches.set('withdrawPerTxnLimitFen', 50000);
  db.switches.set('withdrawDailyLimitFen', 200000);
  fundUser(db, 'u1', 80000);
  const init = 80000;
  const { request } = withdraw.applyWithdraw(db, { userId: 'u1', fen: 80000, idempotencyKey: 'a6' });
  withdraw.approveWithdraw(db, { requestId: request.id, date: '2026-10-24' });
  db._transferProvider = transfer.mockTransferProvider();
  await withdraw.expireStaleTransfers(db, { now: Date.now() + 100 * 3600 * 1000, date: '2026-10-28' });
  const acc = db.earnings.get('u1');
  // 高-4 按笔释放口径：冻结已含在途待确认笔，守恒式为 余额+冻结+已确认 = 初始
  const confirmed = db.withdrawTransfers.where((t) => t.userId === 'u1' && t.status === 'confirmed').reduce((s, t) => s + t.fen, 0);
  assert.strictEqual(acc.balanceFen + acc.withdrawFrozenFen + confirmed, init);
});

test('管理员驳回：未发放部分退回余额，已发笔不受影响，资金守恒', () => {
  const db = createStore();
  db.switches.set('withdrawEnabled', true);
  db.switches.set('withdrawPerTxnLimitFen', 50000);
  db.switches.set('withdrawDailyLimitFen', 200000);
  fundUser(db, 'u1', 300000);
  const { request } = withdraw.applyWithdraw(db, { userId: 'u1', fen: 300000, idempotencyKey: 'a7' });
  withdraw.approveWithdraw(db, { requestId: request.id, date: '2026-10-24' }); // 当日发 200000，剩 100000
  const acc = db.earnings.get('u1');
  assert.strictEqual(acc.balanceFen, 0);
  const r = withdraw.rejectWithdraw(db, { requestId: request.id, note: '风控复核不通过', operator: 'admin' });
  assert.strictEqual(r.refundFen, 100000);
  assert.strictEqual(r.request.status, 'rejected');
  assert.strictEqual(acc.balanceFen, 100000); // 未发放部分退回
  // 高-4 按笔释放口径：驳回只释放未发放部分冻结，已发在途 200000 仍冻结待确认
  assert.strictEqual(acc.withdrawFrozenFen, 200000);
  const confirmed = db.withdrawTransfers.where((t) => t.userId === 'u1' && t.status === 'confirmed').reduce((s, t) => s + t.fen, 0);
  assert.strictEqual(acc.balanceFen + acc.withdrawFrozenFen + confirmed, 300000);
  // 已驳回不可再发放/再驳回
  assert.throws(() => withdraw.approveWithdraw(db, { requestId: request.id }), /已驳回/);
  assert.throws(() => withdraw.rejectWithdraw(db, { requestId: request.id, note: 'x' }), /不可驳回/);
});

test('驳回待发放单：全额退回；驳回必须填原因', () => {
  const db = createStore();
  db.switches.set('withdrawEnabled', true);
  fundUser(db, 'u1', 50000);
  const { request } = withdraw.applyWithdraw(db, { userId: 'u1', fen: 50000, idempotencyKey: 'a8' });
  assert.throws(() => withdraw.rejectWithdraw(db, { requestId: request.id, note: '' }), /原因/);
  const r = withdraw.rejectWithdraw(db, { requestId: request.id, note: '异常订单复核' });
  assert.strictEqual(r.refundFen, 50000);
  assert.strictEqual(db.earnings.get('u1').balanceFen, 50000);
  assert.strictEqual(db.earnings.get('u1').withdrawFrozenFen, 0);
});
