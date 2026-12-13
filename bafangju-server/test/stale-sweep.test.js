'use strict';
/**
 * 超时待确认转账 / 奖励提现的查单兜底（真实通道，每分钟跑批）：
 * 超确认时限的在途单按原单号查微信，以微信侧状态为准收口（SUCCESS→确认 / FAIL·CANCELLED→退回·重发）。
 * 零触发（非 wechat / 暂停 / 未超时 / 队列单 / 空仓）保持现状；不伪造成功。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createStore } = require('../src/store');
const transfer = require('../src/domain/transfer');
const adReward = require('../src/domain/adReward');

const OLD_NOW = Date.now() - 24 * 3600 * 1000; // 24 小时前的确认时限（已过）

function wechatProvider(remoteState) {
  return {
    name: 'wechat',
    async submitTransfer() { return { provider: 'wechat', transferBillNo: 'TB_X', outBillNo: 'TX_X', state: 'ACCEPTED', packageInfo: null }; },
    async queryBill({ outBillNo }) { return { state: remoteState }; },
  };
}

function seedTransfer(db, uid, fen = 100, dispatchState = 'submitted', deadline = OLD_NOW) {
  db.earnings.insert({ id: uid, balanceFen: 0, withdrawFrozenFen: fen, receiverOpenid: 'o'.repeat(28) });
  const req = db.withdrawRequests.insert({ userId: uid, fen, remainingFen: 0, status: 'done' });
  return db.withdrawTransfers.insert({
    requestId: req.id, userId: uid, fen, status: 'transferred_pending_confirm',
    transferNo: `TX_${uid}`, dispatchState, confirmDeadline: deadline, packageInfo: null,
  });
}

test('非真实通道（mock / 未挂接）时不查单不触碰', async () => {
  const db = createStore();
  assert.equal((await transfer.sweepStaleTransfers(db)).checked, 0);
  db._transferProvider = { name: 'mock' };
  assert.equal((await transfer.sweepStaleTransfers(db)).checked, 0);
});

test('暂停期间不查不收口', async () => {
  const db = createStore();
  db.switches.set('financialSafetyHold', true);
  db._transferProvider = wechatProvider('SUCCESS');
  const t = seedTransfer(db, 'u');
  const r = await transfer.sweepStaleTransfers(db);
  assert.equal(r.paused, true);
  assert.equal(db.withdrawTransfers.get(t.id).status, 'transferred_pending_confirm');
});

test('未超时单（确认时限未到）不查单', async () => {
  const db = createStore();
  db._transferProvider = wechatProvider('SUCCESS');
  const t = seedTransfer(db, 'u', 100, 'submitted', Date.now() + 24 * 3600 * 1000);
  const r = await transfer.sweepStaleTransfers(db);
  assert.equal(r.checked, 0);
  assert.equal(db.withdrawTransfers.get(t.id).status, 'transferred_pending_confirm');
});

test('队列单（dispatchState=queued）跳过，不查不报错', async () => {
  const db = createStore();
  db._transferProvider = wechatProvider('SUCCESS');
  const t = seedTransfer(db, 'u', 100, 'queued');
  const r = await transfer.sweepStaleTransfers(db);
  assert.equal(r.checked, 0);
  assert.equal(db.withdrawTransfers.get(t.id).status, 'transferred_pending_confirm');
});

test('超时单：微信确认 SUCCESS → 转账 confirmed 并按笔释放冻结', async () => {
  const db = createStore();
  db._transferProvider = wechatProvider('SUCCESS');
  const t = seedTransfer(db, 'u');
  const r = await transfer.sweepStaleTransfers(db);
  assert.equal(r.checked, 1);
  assert.equal(db.withdrawTransfers.get(t.id).status, 'confirmed');
  assert.equal(db.earnings.get('u').withdrawFrozenFen, 0);
});

test('超时单：微信确认 FAIL → 退回（expired_refunded）', async () => {
  const db = createStore();
  db._transferProvider = wechatProvider('FAIL');
  const t = seedTransfer(db, 'u');
  const r = await transfer.sweepStaleTransfers(db);
  assert.equal(r.checked, 1);
  assert.equal(db.withdrawTransfers.get(t.id).status, 'expired_refunded');
});

test('单笔查单失败只记审计，不阻断其余单', async () => {
  const db = createStore();
  const t = seedTransfer(db, 'u1');
  const t2 = seedTransfer(db, 'u2');
  const provider = {
    name: 'wechat',
    async queryBill({ outBillNo }) {
      if (outBillNo === t.transferNo) throw new Error('network timeout');
      return { state: 'SUCCESS' };
    },
  };
  db._transferProvider = provider;
  const r = await transfer.sweepStaleTransfers(db);
  assert.equal(r.checked, 1);
  assert.equal(db.withdrawTransfers.get(t2.id).status, 'confirmed');
  assert.equal(db.withdrawTransfers.get(t.id).status, 'transferred_pending_confirm');
  assert.equal(db.auditLogs.items.filter((a) => a.action === 'transfer.stale_sweep_error').length, 1);
});

test('奖励提现：超时 pending_confirm 在微信 SUCCESS 后置 paid', async () => {
  const db = createStore();
  db.switches.set('adRewardEnabled', true);
  db._transferProvider = wechatProvider('SUCCESS');
  db.users.insert({ id: 'u', cashBalanceFen: 0 });
  const w = db.rewardWithdrawals.insert({ userId: 'u', fen: 100, status: 'pending_confirm', confirmDeadline: OLD_NOW });
  const r = await adReward.sweepStaleRewardWithdrawals(db);
  assert.equal(r.checked, 1);
  assert.equal(db.rewardWithdrawals.get(w.id).status, 'paid');
});

test('奖励提现：微信确认 FAIL → failed 并退回现金余额', async () => {
  const db = createStore();
  db.switches.set('adRewardEnabled', true);
  db._transferProvider = wechatProvider('FAIL');
  db.users.insert({ id: 'u', cashBalanceFen: 0 });
  const w = db.rewardWithdrawals.insert({ userId: 'u', fen: 100, status: 'pending_confirm', confirmDeadline: OLD_NOW });
  const r = await adReward.sweepStaleRewardWithdrawals(db);
  assert.equal(r.checked, 1);
  assert.equal(db.rewardWithdrawals.get(w.id).status, 'failed');
  assert.equal(db.users.get('u').cashBalanceFen, 100);
});

test('奖励提现：暂停期间不清扫', async () => {
  const db = createStore();
  db.switches.set('financialSafetyHold', true);
  db._transferProvider = wechatProvider('SUCCESS');
  db.users.insert({ id: 'u', cashBalanceFen: 0 });
  const w = db.rewardWithdrawals.insert({ userId: 'u', fen: 100, status: 'pending_confirm', confirmDeadline: OLD_NOW });
  const r = await adReward.sweepStaleRewardWithdrawals(db);
  assert.equal(r.paused, true);
  assert.equal(db.rewardWithdrawals.get(w.id).status, 'pending_confirm');
});
