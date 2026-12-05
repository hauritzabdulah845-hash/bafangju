'use strict';
/**
 * 批次 B · 中-26 每日跑批子步独立回归：
 * 单步失败不拖垮整天（其余子步照常执行、失败记审计），失败子步下轮单独重试，
 * 已完成子步靠持久化幂等键回放不重跑（重启同理）。
 */
const test = require('node:test');
const assert = require('node:assert');
const { createStore, audit } = require('../src/store');
const createDailyJobs = require('../src/daily-jobs');

function stubCtx(db, overrides = {}) {
  const calls = { snapshot: 0, streak: 0, payout: 0, expire: 0, issue: 0, settle: 0, ads: 0, receive: 0, purge: 0 };
  const ctx = {
    db,
    audit,
    svc: {
      snapshotActivity: () => { calls.snapshot += 1; return 3; },
      runTaskStreakBonus: () => { calls.streak += 1; return { awarded: 1 }; },
      poolBalanceFen: () => 0,
      isUserActive: () => true,
      releaseOrder: () => {},
    },
    dividend: { dailyPayout: () => { calls.payout += 1; return { paidFen: 100 }; } },
    withdraw: {
      expireStaleTransfers: () => { calls.expire += 1; },
      issueQueuedWithdrawals: () => { calls.issue += 1; return { issuedFen: 0 }; },
    },
    adReward: { expireRewardWithdrawals: () => ({ expiredCount: 0 }) },
    commission: { settleDue: () => { calls.settle += 1; return []; } },
    merchant: { releaseExpiredAdSlots: () => { calls.ads += 1; return []; } },
    fulfillment: { autoReceiveShipped: () => { calls.receive += 1; return []; } },
    upload: { purgeExpiredQuota: () => { calls.purge += 1; } },
    ...overrides,
  };
  return { ctx, calls };
}

test('中-26：单步失败不拖垮整天，其余子步照常执行且失败记审计', () => {
  const db = createStore();
  const { ctx, calls } = stubCtx(db);
  ctx.dividend.dailyPayout = () => { calls.payout += 1; throw new Error('分红步注入失败'); };
  const r = createDailyJobs(ctx).runDailyJobsOnce();
  assert.deepStrictEqual(r.failedSteps, ['dailyPayout']);
  assert.strictEqual(calls.snapshot, 1);
  assert.strictEqual(calls.streak, 1);
  assert.strictEqual(calls.expire, 1, '失败步之后的步骤仍执行');
  assert.strictEqual(calls.settle, 1);
  assert.strictEqual(calls.purge, 1);
  assert.ok(db.auditLogs.items.some((a) => a.action === 'daily_jobs_step_error'), '单步失败应记审计');
  assert.ok(db.auditLogs.items.some((a) => a.action === 'daily_jobs_error'), '汇总失败应记审计');
  const summary = db.auditLogs.items.filter((a) => a.action === 'daily_jobs').pop();
  assert.ok(summary && JSON.parse(summary.detail).failedSteps.includes('dailyPayout'));
});

test('中-26：失败子步下轮单独重试成功，已完成子步不重跑', () => {
  const db = createStore();
  const { ctx, calls } = stubCtx(db);
  let failPayout = true;
  ctx.dividend.dailyPayout = () => {
    calls.payout += 1;
    if (failPayout) throw new Error('暂时失败');
    return { paidFen: 100 };
  };
  const jobs = createDailyJobs(ctx);
  jobs.runDailyJobsOnce();
  assert.strictEqual(calls.payout, 1);
  failPayout = false;
  const r2 = jobs.runDailyJobsOnce(); // 下分钟调度
  assert.deepStrictEqual(r2.failedSteps, []);
  assert.strictEqual(calls.payout, 2, '失败步应重试');
  assert.strictEqual(calls.snapshot, 1, '已完成步不重跑');
  assert.strictEqual(calls.settle, 1, '已完成步不重跑');
  // 再跑一轮：全部回放，不再执行任何子步
  jobs.runDailyJobsOnce();
  assert.strictEqual(calls.payout, 2);
  assert.strictEqual(calls.snapshot, 1);
});

test('中-26：进程重启（新实例）同日不重跑已完成子步', () => {
  const db = createStore();
  const { ctx, calls } = stubCtx(db);
  createDailyJobs(ctx).runDailyJobsOnce();
  assert.strictEqual(calls.payout, 1);
  createDailyJobs(ctx).runDailyJobsOnce(); // 模拟重启：内存状态清零，靠持久化幂等键
  assert.strictEqual(calls.payout, 1, '重启后同日不得再次执行分红等资金步骤');
  assert.strictEqual(calls.snapshot, 1);
});

test('中-26：提现补发逐单隔离，一单失败不影响其余单且整步可重试', () => {
  const db = createStore();
  const { ctx, calls } = stubCtx(db);
  db.withdrawRequests.insert({ id: 'wr1', userId: 'u1', fen: 1000, status: 'approved', remainingFen: 1000 });
  db.withdrawRequests.insert({ id: 'wr2', userId: 'u2', fen: 1000, status: 'approved', remainingFen: 1000 });
  const issuedFor = [];
  let failWr1 = true;
  ctx.withdraw.issueQueuedWithdrawals = (dbArg, { requestId }) => {
    calls.issue += 1;
    if (requestId === 'wr1' && failWr1) throw new Error('wr1 注入失败');
    issuedFor.push(requestId);
    return { issuedFen: 1000 };
  };
  const jobs = createDailyJobs(ctx);
  const r1 = jobs.runDailyJobsOnce();
  assert.deepStrictEqual(r1.failedSteps, ['withdrawIssue']);
  assert.deepStrictEqual(issuedFor, ['wr2'], 'wr2 不应被 wr1 失败拖垮');
  failWr1 = false;
  const r2 = jobs.runDailyJobsOnce();
  assert.deepStrictEqual(r2.failedSteps, []);
  assert.ok(issuedFor.includes('wr1'), '重试应补发 wr1');
});
