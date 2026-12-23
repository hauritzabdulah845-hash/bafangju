'use strict';
/**
 * 安全批第 5-6 项回归：
 * 5① 广告奖励提现打款原子占用（issuing）——驳回/初审/线下登记/重复打款与打款互斥，
 *    await 返回复查占用，占用被外部改动转 reconciling 对账不双付；
 * 5② 普通提现超时退回重发前查单三路径（SUCCESS 不重发 / FAIL·CANCELLED 可重发 /
 *    查单失败·中间态·无凭证不重发+告警），失败重试刷新截止并复查开关/挂账/限额；
 * 6  推广收益聚合按账户真值（普通分佣 frozen→settle 计入累计、待结算正确增减、
 *    明细流水方向/正负号/状态映射下发）。
 */
const test = require('node:test');
const assert = require('node:assert');
const { createStore } = require('../src/store');
const adReward = require('../src/domain/adReward');
const withdraw = require('../src/domain/withdraw');
const transfer = require('../src/domain/transfer');
const promotion = require('../src/domain/promotion');
const commission = require('../src/domain/commission');

const OPENID = 'oTestOpenid' + 'x'.repeat(20);

function deferred() {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function cashDb(balanceFen = 15000) {
  const db = createStore();
  db.users.insert({ id: 'w1', nickname: '奖励用户', createdAt: new Date().toISOString(), cashBalanceFen: 0 });
  adReward.submitRealname(db, { userId: 'w1', name: '张三', idCard: '11010519491231002X' });
  adReward.grantCash(db, 'w1', balanceFen, 'seed');
  db.cashLedger.all().forEach((l) => { l.ts = new Date(Date.now() - 25 * 3600 * 1000).toISOString(); });
  return db;
}

// ---------- 5① 广告提现打款占用互斥 ----------

test('安全批5①：自动打款 await 期间驳回/初审/线下登记/重复打款全被拒，落定只付一次', async () => {
  const db = cashDb();
  const gate = deferred();
  let hookCalls = 0;
  db._rewardTransferHook = () => { hookCalls += 1; return gate.promise; };
  const w = adReward.applyRewardWithdraw(db, { userId: 'w1', fen: 12000 });
  const paying = adReward.autoPayRewardWithdraw(db, { withdrawalId: w.withdrawal.id });
  // 同步段已原子占用并持久化在途状态（pending_confirm/submitting + payClaimId）
  assert.strictEqual(db.rewardWithdrawals.get(w.withdrawal.id).status, 'pending_confirm');
  assert.strictEqual(db.rewardWithdrawals.get(w.withdrawal.id).submissionState, 'submitting');
  assert.ok(db.rewardWithdrawals.get(w.withdrawal.id).payClaimId);
  assert.throws(
    () => adReward.rejectRewardWithdraw(db, { withdrawalId: w.withdrawal.id, note: '风控驳回' }),
    /打款处理中.*不可驳回/,
  );
  await assert.rejects(
    () => adReward.approveRewardWithdraw(db, { withdrawalId: w.withdrawal.id, operator: 'admin_a', operatorId: 'uid_a' }),
    /打款处理中.*不可初审/,
  );
  assert.throws(
    () => adReward.markOfflinePayout(db, {
      withdrawalId: w.withdrawal.id, voucherNo: 'V1', paidAt: '2026-12-01 10:00', operator: 'admin_a',
    }),
    /打款处理中.*不可登记线下打款/,
  );
  const again = await adReward.autoPayRewardWithdraw(db, { withdrawalId: w.withdrawal.id });
  assert.strictEqual(again.status, 'pending_confirm', '重复自动打款幂等返回在途态');
  assert.strictEqual(hookCalls, 1, '通道只调用一次');
  gate.resolve({ transferNo: 'WX202612230001' });
  const paid = await paying;
  assert.strictEqual(paid.status, 'paid');
  assert.strictEqual(db.users.get('w1').cashBalanceFen, 3000, '只扣冻结不退款，无双付');
  assert.strictEqual(db.cashLedger.where((l) => l.bizType === 'withdraw_paid').length, 1);
  assert.strictEqual(db.cashLedger.where((l) => l.bizType === 'withdraw_reject_refund').length, 0);
});

test('安全批5①：复核打款 await 期间第二次复核被拒，通道只打一次', async () => {
  const db = cashDb();
  const w = adReward.applyRewardWithdraw(db, { userId: 'w1', fen: 12000 });
  await adReward.approveRewardWithdraw(db, { withdrawalId: w.withdrawal.id, operator: 'admin_a', operatorId: 'uid_a' });
  const gate = deferred();
  let hookCalls = 0;
  db._rewardTransferHook = () => { hookCalls += 1; return gate.promise; };
  const paying = adReward.payRewardWithdraw(db, { withdrawalId: w.withdrawal.id, operator: 'admin_b', operatorId: 'uid_b' });
  assert.strictEqual(db.rewardWithdrawals.get(w.withdrawal.id).status, 'pending_confirm');
  assert.strictEqual(db.rewardWithdrawals.get(w.withdrawal.id).submissionState, 'submitting');
  await assert.rejects(
    () => adReward.payRewardWithdraw(db, { withdrawalId: w.withdrawal.id, operator: 'admin_c', operatorId: 'uid_c' }),
    /打款处理中.*不可重复打款/,
  );
  assert.throws(
    () => adReward.rejectRewardWithdraw(db, { withdrawalId: w.withdrawal.id, note: 'x' }),
    /打款处理中.*不可驳回/,
  );
  gate.resolve({ transferNo: 'WX202612230002' });
  const paid = await paying;
  assert.strictEqual(paid.status, 'paid');
  assert.strictEqual(hookCalls, 1);
  assert.strictEqual(db.users.get('w1').cashBalanceFen, 3000);
});

test('安全批5①：await 期间占用被外部改动（模拟人工改库已退款）→ 转对账不重复退款/不记已付', async () => {
  const db = cashDb();
  const gate = deferred();
  db._rewardTransferHook = () => gate.promise;
  const w = adReward.applyRewardWithdraw(db, { userId: 'w1', fen: 12000 });
  const paying = adReward.autoPayRewardWithdraw(db, { withdrawalId: w.withdrawal.id });
  // 模拟守卫之外的外部改动：单据被置 rejected 且已退款回余额
  const row = db.rewardWithdrawals.get(w.withdrawal.id);
  row.status = 'rejected';
  adReward.moveCash(db, 'w1', 12000, 'withdraw_reject_refund', `rewardWithdraw:${row.id}`);
  gate.resolve({ transferNo: 'WX202612230003' }); // 通道其实已出款
  const after = await paying;
  assert.strictEqual(after.status, 'reconciling', '转对账状态待人工查单处置');
  assert.strictEqual(after.reconcileNeeded, true);
  assert.strictEqual(db.users.get('w1').cashBalanceFen, 15000, '退款只发生一次，终结不再退款');
  assert.strictEqual(db.cashLedger.where((l) => l.bizType === 'withdraw_paid').length, 0, '不覆盖记已付');
  assert.strictEqual(adReward.cashInfo(db, 'w1').frozenFen, 12000, '对账中继续冻结，防退款金额再次提现');
  assert.ok(db.auditLogs.items.some((a) => a.action === 'adReward.withdraw_pay_reconcile_alert'));
});

test('安全批5①：通道抛错落定 pending_confirm/unknown 不退款（可能已受理，占用期间驳回被拒）', async () => {
  const db = cashDb();
  const gate = deferred();
  db._rewardTransferHook = () => gate.promise;
  const w = adReward.applyRewardWithdraw(db, { userId: 'w1', fen: 12000 });
  const paying = adReward.autoPayRewardWithdraw(db, { withdrawalId: w.withdrawal.id });
  assert.throws(
    () => adReward.rejectRewardWithdraw(db, { withdrawalId: w.withdrawal.id, note: 'x' }),
    /打款处理中/,
  );
  gate.reject(new Error('通道超时'));
  const after = await paying;
  // 提交结果不确定：保持待确认待查单，绝不退款（防微信已受理又退余额双付）
  assert.strictEqual(after.status, 'pending_confirm');
  assert.strictEqual(after.submissionState, 'unknown');
  assert.strictEqual(db.users.get('w1').cashBalanceFen, 3000);
  assert.strictEqual(db.cashLedger.where((l) => l.bizType === 'withdraw_fail_refund').length, 0);
});

// ---------- 5② 普通提现超时查单三路径 ----------

function pendingTransferDb() {
  const db = createStore();
  db.users.insert({ id: 'u1', nickname: 'u1' });
  db.earnings.insert({ id: 'u1', balanceFen: 100000, frozenFen: 0, receiverOpenid: OPENID });
  const { request } = withdraw.applyWithdraw(db, { userId: 'u1', fen: 5000, idempotencyKey: 'k1' });
  withdraw.approveWithdraw(db, { requestId: request.id, operator: 'system:auto' });
  const t = db.withdrawTransfers.where((x) => x.requestId === request.id)[0];
  t.confirmDeadline = Date.now() - 1000;
  return { db, request, t };
}

function fakeWechat(queryBill) {
  return { name: 'wechat', queryBill };
}

test('安全批5②：超时查单 SUCCESS（已打款）→ 本地确认不重发', async () => {
  const { db, request, t } = pendingTransferDb();
  db._transferProvider = fakeWechat(async () => ({ state: 'SUCCESS' }));
  const r = await withdraw.expireStaleTransfers(db, { now: Date.now() });
  assert.strictEqual(r.confirmedCount, 1);
  assert.strictEqual(r.expiredCount, 0);
  assert.strictEqual(db.withdrawTransfers.get(t.id).status, 'confirmed');
  assert.strictEqual(db.withdrawTransfers.where((x) => x.requestId === request.id).length, 1, '不产生重发笔');
  assert.strictEqual(db.earnings.get('u1').withdrawFrozenFen, 0, '确认释放冻结');
  assert.strictEqual(db.earnings.get('u1').balanceFen, 95000, '不退回余额');
});

test('安全批5②：超时查单 CANCELLED（未打款）→ 退回并重发，冻结守恒', async () => {
  const { db, request, t } = pendingTransferDb();
  db._transferProvider = fakeWechat(async () => ({ state: 'CANCELLED' }));
  const r = await withdraw.expireStaleTransfers(db, { now: Date.now() });
  assert.strictEqual(r.expiredCount, 1);
  assert.strictEqual(r.expiredFen, 5000);
  assert.strictEqual(db.withdrawTransfers.get(t.id).status, 'expired_refunded');
  const pending = db.withdrawTransfers.where((x) => x.requestId === request.id && x.status === 'transferred_pending_confirm');
  assert.strictEqual(pending.length, 1, '重发一笔待确认');
  assert.notStrictEqual(pending[0].id, t.id);
  assert.strictEqual(db.earnings.get('u1').withdrawFrozenFen, 5000);
  assert.strictEqual(db.earnings.get('u1').balanceFen, 95000);
});

test('安全批5②：查单失败/中间态/无凭证 → 不重发、保持待确认、写告警审计', async () => {
  const cases = [
    ['query_failed', fakeWechat(async () => { throw new Error('微信查单超时'); })],
    ['pending_state', fakeWechat(async () => ({ state: 'WAIT_USER_CONFIRM' }))],
    ['no_channel', undefined],
    ['no_channel', transfer.unconfiguredTransferProvider()],
  ];
  for (const [reason, provider] of cases) {
    const { db, request, t } = pendingTransferDb();
    db._transferProvider = provider;
    const r = await withdraw.expireStaleTransfers(db, { now: Date.now() });
    assert.strictEqual(r.blockedCount, 1, reason);
    assert.strictEqual(r.expiredCount, 0, reason);
    assert.strictEqual(db.withdrawTransfers.get(t.id).status, 'transferred_pending_confirm', reason);
    assert.strictEqual(db.withdrawTransfers.where((x) => x.requestId === request.id).length, 1, `${reason} 不重发`);
    assert.strictEqual(db.earnings.get('u1').balanceFen, 95000, `${reason} 不退回余额`);
    const alert = db.auditLogs.items.find((a) => a.action === 'withdraw.expire_blocked_alert');
    assert.ok(alert, `${reason} 应有告警审计`);
    assert.strictEqual(JSON.parse(alert.detail).reason, reason);
  }
});

test('安全批5②：mock 通道查单状态可注入（SUCCESS 不重发 / 抛错不重发）', async () => {
  const a = pendingTransferDb();
  a.db._transferProvider = transfer.mockTransferProvider({ queryState: 'SUCCESS' });
  const ra = await withdraw.expireStaleTransfers(a.db, { now: Date.now() });
  assert.strictEqual(ra.confirmedCount, 1);
  assert.strictEqual(a.db.withdrawTransfers.where((x) => x.requestId === a.request.id).length, 1);

  const b = pendingTransferDb();
  b.db._transferProvider = transfer.mockTransferProvider({
    queryState: () => { throw new Error('mock 查单失败'); },
  });
  const rb = await withdraw.expireStaleTransfers(b.db, { now: Date.now() });
  assert.strictEqual(rb.blockedCount, 1);
  assert.strictEqual(b.db.withdrawTransfers.get(b.t.id).status, 'transferred_pending_confirm');
});

test('安全批5②：查单确认未打款但开关关闭/挂账时只退回不重发，恢复后补发', async () => {
  const { db, request } = pendingTransferDb();
  db._transferProvider = fakeWechat(async () => ({ state: 'FAIL' }));
  db.switches.set('withdrawEnabled', false);
  const r = await withdraw.expireStaleTransfers(db, { now: Date.now() });
  assert.strictEqual(r.expiredCount, 1);
  assert.strictEqual(r.reissued[0].blockedReason, 'withdraw_disabled');
  assert.strictEqual(db.withdrawTransfers.where((x) => x.status === 'transferred_pending_confirm').length, 0, '维护期不重发');
  assert.strictEqual(db.withdrawRequests.get(request.id).remainingFen, 5000, '金额留单内待补发');
  db.switches.set('withdrawEnabled', true);
  db.earnings.get('u1').debtFen = 100;
  db.earnings.get('u1').withdrawBlocked = true;
  const blocked = withdraw.issueQueuedWithdrawals(db, { requestId: request.id });
  assert.strictEqual(blocked.blockedReason, 'debt_blocked');
  assert.strictEqual(blocked.issuedFen, 0);
  db.earnings.get('u1').debtFen = 0;
  db.earnings.get('u1').withdrawBlocked = false;
  const issued = withdraw.issueQueuedWithdrawals(db, { requestId: request.id });
  assert.strictEqual(issued.issuedFen, 5000, '开关/挂账恢复后补发');
});

// ---------- 5② 失败重试复查 ----------

function failedTransferDb() {
  const db = createStore();
  db.users.insert({ id: 'u1', nickname: 'u1' });
  db.earnings.insert({
    id: 'u1', balanceFen: 95000, frozenFen: 0, withdrawFrozenFen: 5000, receiverOpenid: OPENID,
  });
  const req = db.withdrawRequests.insert({
    userId: 'u1', fen: 5000, status: 'done', remainingFen: 0, appliedAt: new Date().toISOString(),
  });
  const t = db.withdrawTransfers.insert({
    requestId: req.id, userId: 'u1', fen: 5000, status: 'submit_failed',
    issueDate: '2026-12-01', transferNo: 'TXOLD1', receiverOpenid: OPENID,
    issuedAt: new Date(Date.now() - 48 * 3600 * 1000).toISOString(),
    confirmDeadline: Date.now() - 24 * 3600 * 1000, submitError: '通道异常',
  });
  return { db, req, t };
}

test('安全批5②：失败重试刷新确认截止与发放日', () => {
  const { db, t } = failedTransferDb();
  let submitted = 0;
  db._transferHook = () => { submitted += 1; };
  const now = Date.now();
  const r = transfer.retryFailedTransfers(db, { now, date: '2026-12-23' });
  assert.strictEqual(r[0].retried, true);
  assert.strictEqual(submitted, 1);
  const after = db.withdrawTransfers.get(t.id);
  assert.strictEqual(after.status, 'transferred_pending_confirm');
  assert.strictEqual(after.issueDate, '2026-12-23');
  assert.ok(after.confirmDeadline > now, '截止时间刷新到未来，不会被超时跑批立即退回');
  assert.strictEqual(after.submitError, null);
});

test('安全批5②：失败重试复查开关/挂账/单日限额，不满足只顺延', () => {
  const off = failedTransferDb();
  off.db._transferHook = () => { throw new Error('不应被调用'); };
  off.db.switches.set('withdrawEnabled', false);
  assert.match(transfer.retryFailedTransfers(off.db)[0].reason, /维护中/);
  assert.strictEqual(off.db.withdrawTransfers.get(off.t.id).status, 'submit_failed');

  const debt = failedTransferDb();
  debt.db._transferHook = () => { throw new Error('不应被调用'); };
  debt.db.earnings.get('u1').debtFen = 100;
  assert.match(transfer.retryFailedTransfers(debt.db)[0].reason, /挂账/);

  const cap = failedTransferDb();
  cap.db._transferHook = () => { throw new Error('不应被调用'); };
  cap.db.switches.set('withdrawDailyLimitFen', 4000);
  assert.match(transfer.retryFailedTransfers(cap.db, { date: '2026-12-23' })[0].reason, /额度不足/);
});

test('安全批5②：重试同步提交抛错恢复 submit_failed 可再重试', () => {
  const { db, t } = failedTransferDb();
  db._transferHook = () => { throw new Error('商家转账未配置'); };
  const r = transfer.retryFailedTransfers(db);
  assert.strictEqual(r[0].retried, false);
  assert.match(r[0].reason, /提交失败/);
  assert.strictEqual(db.withdrawTransfers.get(t.id).status, 'submit_failed');
});

// ---------- 5② cash 待确认超时同样先查单 ----------

test('安全批5②：cash 待确认超时查单 SUCCESS 不退回、查单失败不退回+告警', async () => {
  async function setupPendingConfirm() {
    const db = cashDb();
    db._rewardTransferHook = async () => ({ transferNo: 'WX202612230010', packageInfo: 'pkg' });
    const w = adReward.applyRewardWithdraw(db, { userId: 'w1', fen: 1000 });
    await adReward.autoPayRewardWithdraw(db, { withdrawalId: w.withdrawal.id });
    return { db, id: w.withdrawal.id };
  }
  const a = await setupPendingConfirm();
  a.db._transferProvider = fakeWechat(async () => ({ state: 'SUCCESS' }));
  const ra = await adReward.expireRewardWithdrawals(a.db, { now: Date.now() + 25 * 3600 * 1000 });
  assert.strictEqual(ra.confirmedCount, 1);
  assert.strictEqual(a.db.rewardWithdrawals.get(a.id).status, 'paid');
  assert.strictEqual(a.db.users.get('w1').cashBalanceFen, 14000, '已到账不退回余额');

  const b = await setupPendingConfirm();
  b.db._transferProvider = fakeWechat(async () => { throw new Error('查单失败'); });
  const rb = await adReward.expireRewardWithdrawals(b.db, { now: Date.now() + 25 * 3600 * 1000 });
  assert.strictEqual(rb.blockedCount, 1);
  assert.strictEqual(b.db.rewardWithdrawals.get(b.id).status, 'pending_confirm');
  assert.strictEqual(b.db.users.get('w1').cashBalanceFen, 14000, '查单失败不退回');
  assert.ok(b.db.auditLogs.items.some((x) => x.action === 'adReward.withdraw_expire_query_failed_alert'));
});

// ---------- 6 推广收益聚合 ----------

test('安全批6：普通分佣 frozen→settle 计入累计到账，待结算正确增减，团长分红同计', () => {
  const db = createStore();
  db.users.insert({ id: 'a', nickname: 'A', createdAt: new Date().toISOString() });
  const plan = { platform: 0.1, direct: 0.7, indirect: 0.1, leader: 0.1 };
  commission.bookCommission(db, {
    orderId: 'o1', baseFen: 10000, plan, indirectEnabled: false, directUserId: 'a',
  });
  let p = promotion.referralProfile(db, 'a');
  assert.strictEqual(p.frozenFen, 7000, '记账后待结算 +7000');
  assert.strictEqual(p.earnedFen, 0, '未结算不计累计到账');
  assert.strictEqual(p.totalEarnedFen, 7000, '累计收益含待结算');
  assert.strictEqual(p.frozenYuan, '70.00');

  commission.settleOrder(db, 'o1');
  p = promotion.referralProfile(db, 'a');
  assert.strictEqual(p.frozenFen, 0, '结算后待结算清零（旧口径 Σfrozen 流水仍虚高 7000）');
  assert.strictEqual(p.earnedFen, 7000, '普通分佣 settle 全计入累计（旧口径只算团长分红为 0）');
  assert.strictEqual(p.earnedYuan, '70.00');
  assert.strictEqual(p.totalEarnedFen, 7000, '结算不重复计入累计');

  commission.addEarning(db, 'a', 300, 'balance', 'leader_dividend:b1');
  p = promotion.referralProfile(db, 'a');
  assert.strictEqual(p.earnedFen, 7300, '团长分红直入余额同样计入');

  // 回滚未结算分佣：待结算减回，累计到账不受影响
  commission.bookCommission(db, {
    orderId: 'o2', baseFen: 10000, plan, indirectEnabled: false, directUserId: 'a',
  });
  assert.strictEqual(promotion.referralProfile(db, 'a').frozenFen, 7000);
  commission.rollbackOrder(db, 'o2');
  p = promotion.referralProfile(db, 'a');
  assert.strictEqual(p.frozenFen, 0, '回滚后待结算减回');
  assert.strictEqual(p.earnedFen, 7300);

  // 提现确认后累计到账不回落（余额转已提现仍属累计）
  db.earnings.get('a').receiverOpenid = OPENID;
  const { request } = withdraw.applyWithdraw(db, { userId: 'a', fen: 2000, idempotencyKey: 'pw1' });
  withdraw.approveWithdraw(db, { requestId: request.id });
  p = promotion.referralProfile(db, 'a');
  assert.strictEqual(p.earnedFen, 7300, '提现冻结中仍计累计');
  const t = db.withdrawTransfers.where((x) => x.requestId === request.id)[0];
  withdraw.confirmTransfer(db, { transferId: t.id, userId: 'a' });
  p = promotion.referralProfile(db, 'a');
  assert.strictEqual(p.balanceFen, 5300);
  assert.strictEqual(p.earnedFen, 7300, '已确认提现仍计累计到账');
});

test('安全批6：明细流水下发方向/正负号/状态映射，旧字段兼容', () => {
  const db = createStore();
  db.users.insert({ id: 'a', nickname: 'A', createdAt: new Date().toISOString() });
  const plan = { platform: 0.1, direct: 0.7, indirect: 0.1, leader: 0.1 };
  commission.bookCommission(db, {
    orderId: 'o1', baseFen: 10000, plan, indirectEnabled: false, directUserId: 'a',
  });
  commission.settleOrder(db, 'o1');
  commission.bookCommission(db, {
    orderId: 'o2', baseFen: 10000, plan, indirectEnabled: false, directUserId: 'a',
  });
  commission.rollbackOrder(db, 'o2');
  db.earnings.get('a').receiverOpenid = OPENID;
  const { request } = withdraw.applyWithdraw(db, { userId: 'a', fen: 2000, idempotencyKey: 'pw2' });
  withdraw.approveWithdraw(db, { requestId: request.id });
  const t = db.withdrawTransfers.where((x) => x.requestId === request.id)[0];
  withdraw.confirmTransfer(db, { transferId: t.id, userId: 'a' });

  const { commissions, flows } = promotion.promotionEarnings(db, 'a');
  const byStatus = Object.fromEntries(flows.map((f) => [f.status, f]));
  assert.deepStrictEqual(
    [byStatus.frozen.direction, byStatus.frozen.sign, byStatus.frozen.signedFen, byStatus.frozen.statusText],
    ['in', '+', 7000, '待结算'],
  );
  assert.deepStrictEqual(
    [byStatus.settle.direction, byStatus.settle.sign, byStatus.settle.signedFen, byStatus.settle.displayStatus],
    ['in', '+', 7000, 'settled'],
  );
  assert.deepStrictEqual(
    [byStatus.rollback.direction, byStatus.rollback.sign, byStatus.rollback.signedFen, byStatus.rollback.statusText],
    ['out', '-', -7000, '退款扣回'],
  );
  assert.deepStrictEqual(
    [byStatus.withdraw_freeze.direction, byStatus.withdraw_freeze.signedFen],
    ['out', -2000],
  );
  assert.deepStrictEqual(
    [byStatus.withdraw_confirm.direction, byStatus.withdraw_confirm.sign, byStatus.withdraw_confirm.signedFen, byStatus.withdraw_confirm.statusText],
    ['neutral', '', 0, '已确认收款'],
    '备忘流水不带正负号，避免与提现冻结重复计',
  );
  assert.strictEqual(byStatus.settle.yuan, 70, '旧 yuan 无符号字段兼容');
  assert.strictEqual(byStatus.rollback.signedYuan, '-70.00');

  const settled = commissions.find((c) => c.orderId === 'o1');
  assert.deepStrictEqual([settled.direction, settled.sign, settled.statusText], ['in', '+', '已结算到账']);
  const rolled = commissions.find((c) => c.orderId === 'o2');
  assert.deepStrictEqual([rolled.direction, rolled.sign, rolled.signedFen], ['out', '-', -7000]);
});
