'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createStore } = require('../src/store');
const transfer = require('../src/domain/transfer');
const withdraw = require('../src/domain/withdraw');
const adReward = require('../src/domain/adReward');

const tick = () => new Promise(resolve => setImmediate(resolve));
function barrierProvider() {
  let release, count = 0;
  const barrier = new Promise(resolve => { release = resolve; });
  return { name: 'wechat', queryBill: async () => { if (++count === 2) release(); await barrier; return { state: 'FAIL' }; } };
}
test('真实转账：外层回滚后异步任务不得提交微信', async () => {
  const db = createStore();
  const env = { NODE_ENV: 'production', WX_APPID: 'app', WX_MCHID: 'm', WX_MERCHANT_SERIAL: 's', WX_PRIVATE_KEY: 'PRIVATE KEY test', WX_APIV3_KEY: 'key' };
  const provider = transfer.attachIfConfigured(db, env);
  let calls = 0; provider.submitTransfer = async () => { calls++; return { state: 'ACCEPTED' }; };
  db.earnings.insert({ id: 'u', balanceFen: 100, withdrawFrozenFen: 0, receiverOpenid: 'openid' });
  const r = withdraw.applyWithdraw(db, { userId: 'u', fen: 100, idempotencyKey: 'k' }).request;
  assert.throws(() => db.transaction(() => { withdraw.approveWithdraw(db, { requestId: r.id }); throw new Error('回滚'); }), /回滚/);
  await tick(); await tick();
  assert.equal(calls, 0); assert.equal(db.withdrawTransfers.all().length, 0);
});
test('转账超时保持冻结，重复扫描不能重新提交', async () => {
  const db = createStore(); let calls = 0;
  db._transferProvider = { name: 'wechat', submitTransfer: async () => { calls++; throw new Error('timeout'); } };
  db.earnings.insert({ id: 'u', balanceFen: 0, withdrawFrozenFen: 100 });
  const r = db.withdrawRequests.insert({ userId: 'u', fen: 100, remainingFen: 0, status: 'done' });
  const t = db.withdrawTransfers.insert({ requestId: r.id, userId: 'u', fen: 100, status: 'transferred_pending_confirm', dispatchState: 'queued', transferNo: 'TXfixed' });
  await transfer.dispatchQueuedTransfer(db, t.id, t.transferNo);
  assert.equal(t.dispatchState, 'unknown'); assert.equal(db.earnings.get('u').balanceFen, 0);
  assert.equal(db.earnings.get('u').withdrawFrozenFen, 100);
  assert.equal(transfer.sweepQueuedTransfers(db), 0); await tick(); assert.equal(calls, 1);
});
test('并发查单失败，同一笔仅退回一次', async () => {
  const db = createStore(); db._transferProvider = barrierProvider();
  db.earnings.insert({ id: 'u', balanceFen: 0, withdrawFrozenFen: 100 });
  const r = db.withdrawRequests.insert({ userId: 'u', fen: 100, remainingFen: 0, status: 'rejected' });
  const t = db.withdrawTransfers.insert({ requestId: r.id, userId: 'u', fen: 100, status: 'transferred_pending_confirm', transferNo: 'TXfixed' });
  await Promise.all([transfer.syncTransferState(db, { transferId: t.id, userId: 'u' }), transfer.syncTransferState(db, { transferId: t.id, userId: 'u' })]);
  assert.equal(db.earnings.get('u').balanceFen, 100);
  assert.equal(db.earningFlows.where(f => f.status === 'withdraw_expire_refund').length, 1);
});
test('奖励提现并发查单失败也只能退款一次', async () => {
  const db = createStore(); db._transferProvider = barrierProvider();
  db.users.insert({ id: 'u', cashBalanceFen: 0 });
  const w = db.rewardWithdrawals.insert({ userId: 'u', fen: 100, status: 'pending_confirm' });
  await Promise.all([adReward.syncRewardWithdrawState(db, { withdrawalId: w.id, userId: 'u' }), adReward.syncRewardWithdrawState(db, { withdrawalId: w.id, userId: 'u' })]);
  assert.equal(db.users.get('u').cashBalanceFen, 100);
  assert.equal(db.cashLedger.where(f => f.bizType === 'withdraw_fail_refund').length, 1);
});

test('SQLite 重启只恢复未开始提交的队列，未知或已提交的笔不重发', async () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bfj-transfer-restart-'));
  const file = path.join(dir, 'store.db');
  const first = createStore({ sqlitePath: file });
  first.earnings.insert({ id: 'u', balanceFen: 0, withdrawFrozenFen: 300 });
  const req = first.withdrawRequests.insert({ userId: 'u', status: 'done', remainingFen: 0, fen: 300 });
  for (const state of ['queued', 'unknown', 'submitting']) first.withdrawTransfers.insert({
    requestId: req.id, userId: 'u', fen: 100, status: 'transferred_pending_confirm', dispatchState: state, transferNo: `TX-${state}`,
  });
  const second = createStore({ sqlitePath: file }); let calls = [];
  second._transferProvider = { name: 'wechat', submitTransfer: async ({ transferNo }) => { calls.push(transferNo); return { state: 'ACCEPTED' }; } };
  assert.equal(transfer.sweepQueuedTransfers(second), 1); await tick(); await tick();
  assert.deepEqual(calls, ['TX-queued']);
  assert.equal(transfer.sweepQueuedTransfers(second), 0);
});
