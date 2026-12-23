'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createStore, audit } = require('../src/store');
const withdraw = require('../src/domain/withdraw');
const transfer = require('../src/domain/transfer');
const dividend = require('../src/domain/dividend');
const quarter = require('../src/domain/quarter');
const commission = require('../src/domain/commission');
const adReward = require('../src/domain/adReward');
const svc = require('../src/services');
const createDailyJobs = require('../src/daily-jobs');

function setup() {
  const db = createStore();
  db.users.insert({ id: '1', realnameHash: 'verified' });
  db.merchants.insert({ id: '1', financialIsolationState: 'isolated' });
  db.earnings.insert({ id: '1', balanceFen: 1000, frozenFen: 0, withdrawFrozenFen: 0 });
  return db;
}

test('财务暂停阻止新增提现、已批准发放及重试，但在途确认仍可推进', async () => {
  const db = setup();
  const request = withdraw.applyWithdraw(db, { userId: '1', fen: 100, idempotencyKey: 'before' }).request;
  db.switches.set('financialSafetyHold', true);
  assert.throws(() => withdraw.applyWithdraw(db, { userId: '1', fen: 100, idempotencyKey: 'after' }), /暂停|维护/);
  assert.throws(() => withdraw.approveWithdraw(db, { requestId: request.id }), /暂停/);
  assert.equal(db.withdrawRequests.get(request.id).status, 'pending_review');
  assert.equal(db.withdrawTransfers.all().length, 0);
  assert.throws(() => transfer.retryFailedTransfers(db), /暂停/);
  assert.equal(withdraw.withdrawStatus(db, '1').withdrawEnabled, false);
  const t = db.withdrawTransfers.insert({ userId: '1', requestId: request.id, fen: 100, status: 'transferred_pending_confirm', confirmDeadline: 1 });
  assert.equal((await withdraw.expireStaleTransfers(db)).paused, true);
  assert.equal(t.status, 'transferred_pending_confirm');
  withdraw.confirmTransfer(db, { transferId: t.id, userId: '1' });
  assert.equal(t.status, 'confirmed');
  assert.equal(db.earnings.get('1').withdrawFrozenFen, 0);
});

test('财务暂停阻止排队、季度、团队长分红和奖励提现，失败不落资金流水', async () => {
  const db = setup();
  dividend.grantQueueSlot(db, '1', 'p1');
  db.switches.set('financialSafetyHold', true);
  assert.equal(dividend.dailyPayout(db, { date: '2026-01-01', poolBalanceFen: 100, dailyRatio: 1, maxSeats: 1, isUserActive: () => true }).paused, true);
  assert.equal(db.queueSlots.all()[0].status, 'waiting');
  assert.throws(() => svc.runQuarterPayout(db, { quarterLabel: '2026Q1' }), /暂停/);
  assert.throws(() => quarter.quarterPayout(db, { quarter: '2026Q1', poolFen: 100, weights: [], scaleCoefficients: {} }), /暂停/);
  assert.throws(() => commission.distributeLeaderPoolJob(db, { batchKey: 'b1' }), /暂停/);
  assert.throws(() => adReward.applyRewardWithdraw(db, { userId: '1', fen: 100 }), /暂停/);
  await assert.rejects(adReward.autoPayRewardWithdraw(db, { withdrawalId: 'x' }), /暂停/);
  await assert.rejects(adReward.payRewardWithdraw(db, { withdrawalId: 'x' }), /暂停/);
  assert.equal((await adReward.expireRewardWithdrawals(db)).paused, true);
  assert.equal(db.dividendPayouts.all().length, 0);
  assert.equal(db.quarterPayouts.all().length, 0);
});

test('财务暂停时商家货款保留待核对，不创建新余额；已结算单保持幂等', () => {
  const db = setup();
  db.orders.insert({ id: 'x', merchantId: '1', payType: 'WX_PAY', paidFen: 1000, status: 'done', costFen: 300 });
  db.commissionRecords.insert({ orderId: 'x', status: 'frozen', baseFen: 531, unattributedFen: 371, splitFen: { platform: 54, direct: 371, indirect: 0, leader: 0, indirectToPool: 106 } });
  assert.equal(commission.merchantShareOf(db, db.orders.get('x')), 469);
  db.switches.set('financialSafetyHold', true);
  assert.throws(() => commission.settleMerchantOrder(db, 'x'), /暂停/);
  assert.equal(db.orders.get('x').merchantSettledAt, undefined);
  assert.equal(db.earnings.get('1').balanceFen, 1000);
  db.orders.insert({ id: 'already', merchantId: '1', status: 'done', merchantSettledAt: '2026-01-01', merchantSettledFen: 80 });
  assert.equal(commission.settleMerchantOrder(db, 'already').replay, true);
});

test('暂停不占当日分红与补发跑批幂等键，解除后能继续', () => {
  const db = setup(); let payouts = 0; let issued = 0;
  db.withdrawRequests.insert({ id: 'wr', userId: '1', status: 'approved', remainingFen: 100 });
  const ctx = { db, audit,
    svc: { releaseOrder() {}, snapshotActivity: () => 0, runTaskStreakBonus: () => ({}), poolBalanceFen: () => 100, isUserActive: () => true },
    dividend: { dailyPayout: () => { payouts++; return { paidFen: 0 }; } },
    withdraw: { expireStaleTransfers: () => ({}), issueQueuedWithdrawals: () => { issued++; } },
    adReward: { expireRewardWithdrawals: () => ({}) }, commission: { settleDue: () => [] },
    merchant: { releaseExpiredAdSlots: () => [] }, fulfillment: { autoReceiveShipped: () => [] }, upload: { purgeExpiredQuota: () => 0 },
  };
  const jobs = createDailyJobs(ctx);
  db.switches.set('financialSafetyHold', true); jobs.runDailyJobsOnce();
  assert.equal(payouts, 0); assert.equal(issued, 0);
  db.switches.set('financialSafetyHold', false); jobs.runDailyJobsOnce();
  assert.equal(payouts, 1); assert.equal(issued, 1);
  jobs.runDailyJobsOnce(); assert.equal(payouts, 1); assert.equal(issued, 1);
});

test('真实转账仅超时不认定微信已退款，不退余额、不重发，待查单确认', async () => {
  const db = setup();
  db._transferProvider = { name: 'wechat' };
  db.withdrawRequests.insert({ id: 'q', userId: '1', status: 'done', remainingFen: 0 });
  const t = db.withdrawTransfers.insert({ userId: '1', requestId: 'q', fen: 100, status: 'transferred_pending_confirm', confirmDeadline: 1 });
  db.users.get('1').cashBalanceFen = 0;
  const rw = db.rewardWithdrawals.insert({ userId: '1', fen: 100, status: 'pending_confirm', confirmDeadline: 1 });
  // 查单前置口径：无 queryBill 凭证时 blocked 不退回不重发（needsRemoteVerification 旧标记已被 blockedCount 取代）
  assert.equal((await withdraw.expireStaleTransfers(db)).blockedCount, 1);
  assert.equal((await adReward.expireRewardWithdrawals(db)).blockedCount, 1);
  assert.equal(t.status, 'transferred_pending_confirm');
  assert.equal(db.withdrawRequests.get('q').remainingFen, 0);
  assert.equal(rw.status, 'pending_confirm');
  assert.equal(db.users.get('1').cashBalanceFen, 0);
  assert.equal(db.cashLedger.all().length, 0);
});
