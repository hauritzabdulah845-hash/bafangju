'use strict';
/** 提现数字与微信商家转账通道对齐 + 异步拒单自动退回（2026-12-11 提审整改复核） */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createStore } = require('../src/store');
const withdraw = require('../src/domain/withdraw');
const { DEFAULTS } = require('../src/domain/config');

test('默认额度拆笔：20000 元当日拆为 <2000 元/笔同日发完，尾笔不低于起提', () => {
  const db = createStore();
  db.earnings.insert({ id: 'u1', balanceFen: 2000000, frozenFen: 0 });
  const { request } = withdraw.applyWithdraw(db, { userId: 'u1', fen: 2000000, idempotencyKey: 'ch1' });
  const r = withdraw.approveWithdraw(db, { requestId: request.id, date: '2026-12-11' });
  const txs = db.withdrawTransfers.where((t) => t.requestId === request.id);
  assert.equal(r.done, true);
  assert.equal(r.issuedFen, 2000000);
  assert.ok(txs.length > 1, '应自动拆笔');
  assert.ok(txs.every((t) => t.fen < 200000), '每笔须 <2000 元');
  assert.ok(txs.every((t) => t.fen >= DEFAULTS.withdrawMinFen), '尾笔须 >= 起提 0.10 元');
  assert.equal(txs.reduce((s, t) => s + t.fen, 0), 2000000);
});

test('起提对齐通道最低：0.09 元拒绝、0.10 元可申请', () => {
  const db = createStore();
  db.earnings.insert({ id: 'u1', balanceFen: 1000, frozenFen: 0 });
  assert.throws(() => withdraw.applyWithdraw(db, { userId: 'u1', fen: 9, idempotencyKey: 'ch2' }), /最低限额/);
  const { request } = withdraw.applyWithdraw(db, { userId: 'u1', fen: 10, idempotencyKey: 'ch3' });
  assert.equal(request.fen, 10);
});

test('异步拒单自动退回余额且防重复退回', () => {
  const db = createStore();
  db.earnings.insert({ id: 'u1', balanceFen: 100000, frozenFen: 0 });
  const { request } = withdraw.applyWithdraw(db, { userId: 'u1', fen: 50000, idempotencyKey: 'ch4' });
  withdraw.approveWithdraw(db, { requestId: request.id, date: '2026-12-11' });
  const t = db.withdrawTransfers.where((x) => x.requestId === request.id)[0];
  const acc = db.earnings.get('u1');
  assert.equal(acc.balanceFen, 50000);
  assert.equal(acc.withdrawFrozenFen, 50000);
  const r1 = withdraw.refundSubmitFailedTransfer(db, { transferId: t.id, error: new Error('微信拒单：金额低于通道最低') });
  assert.equal(r1.refunded, true);
  assert.equal(acc.balanceFen, 100000, '拒单金额退回可提现余额');
  assert.equal(acc.withdrawFrozenFen, 0, '冻结释放');
  assert.ok(db.withdrawTransfers.get(t.id).refundedAt);
  const r2 = withdraw.refundSubmitFailedTransfer(db, { transferId: t.id, error: new Error('重复回调') });
  assert.equal(r2.refunded, false);
  assert.equal(r2.alreadyRefunded, true);
  assert.equal(acc.balanceFen, 100000, '重复调用不重复退钱');
});

test('后台开关标签与新默认值一致，不再误导填旧值', () => {
  const admin = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin.html'), 'utf8');
  const gov = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin-governance.js'), 'utf8');
  assert.doesNotMatch(admin, /建议 0\.30|默认 2000|单笔最多 500 元、单人单日最多 2000 元/);
  assert.match(admin, /默认 0\.10/);
  assert.match(admin, /默认 1999/);
  assert.match(gov, /minYuan < 0\.1/);
  assert.match(gov, /maxYuan >= 2000/);
});
