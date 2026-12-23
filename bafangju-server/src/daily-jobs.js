'use strict';
/**
 * 每日跑批（开发版内置调度；生产替换为 crontab / 任务框架）。
 * 合规要点：
 * - 幂等：以「自然日+子步」为键（中-26），同一自然日每子步只执行一次；
 * - 单步异常只记审计不中断其余步骤，失败子步在下分钟调度时单独重试，避免整天资金动作停摆；
 * - 所有资金相关子任务（分红/提现/分佣结算/自动收货）均为域模块内的幂等实现，重复执行不会重复发放。
 */
module.exports = function createDailyJobs(ctx) {
  const { db, svc, audit, dividend, withdraw, commission, merchant, fulfillment, upload, adReward } = ctx;
  const bizdate = require('./domain/bizdate');
  const state = { lastDate: null };

  /**
   * 超时未支付订单释放（每分钟扫描，与"每日只跑一次"的跨日跑批解耦）。
   * createOrder 写入 expireAt = 下单 + 15 分钟，但 releaseOrder 此前从未被调用，
   * 导致 pending_pay 订单永不取消、15 分钟支付时限形同虚设。
   */
  function releaseExpiredOrders() {
    const now = Date.now();
    const expired = db.orders.where((o) => o.status === 'pending_pay'
      && o.expireAt && Number(o.expireAt) < now);
    for (const o of expired) svc.releaseOrder(db, o.id);
    return expired.length;
  }

  function runDailyJobsOnce() {
    const today = bizdate.today();   // 北京时间自然日（不再用 UTC 的 toISOString）
    // 超时订单每分钟都扫描，不能放进下面的"同日只执行一次"分支里
    const ordersReleased = releaseExpiredOrders();
    // 重启后恢复尚未开始提交的持久化转账队列；未知状态绝不重发。
    require('./domain/transfer').sweepQueuedTransfers(db);
    // 超时待确认转账 / 奖励查单兜底（真实通道）：按原单号查微信收口，幂等。只查不提交，每次最多 20 笔。
    Promise.resolve()
      .then(() => Promise.all([
        require('./domain/transfer').sweepStaleTransfers(db),
        require('./domain/adReward').sweepStaleRewardWithdrawals(db),
      ]))
      .then(([t, r]) => {
        const staleTransfers = (t && t.checked) || 0, staleRewards = (r && r.checked) || 0;
        if (staleTransfers || staleRewards) audit(db, 'system:cron', 'transfer.stale_sweep', { staleTransfers, staleRewardWithdrawals: staleRewards });
      })
      .catch((e) => audit(db, 'system:cron', 'transfer.stale_sweep_error', { error: e.message }))
      .catch(() => { /* 兜底不阻断跑批 */ });
    // 微信真实支付需异步验签查单及关单，绝不只凭本地超时取消。
    if (typeof ctx.sweepExpiredWxOrders === 'function') {
      Promise.resolve().then(() => ctx.sweepExpiredWxOrders())
        .catch((e) => audit(db, 'system:cron', 'payment.sweep_error', { error: e.message }));
    }
    // 退款主动查单（S4 闭环）：每分钟触发，域内按订单节流；异步执行不阻塞跑批
    if (typeof ctx.sweepProcessingRefunds === 'function') {
      Promise.resolve()
        .then(() => ctx.sweepProcessingRefunds({ operator: 'system:cron' }))
        .catch((e) => audit(db, 'system:cron', 'refund.sweep_error', { error: e.message }));
    }
    // 中-26：各子步独立 try + 独立幂等键——单步失败只记审计并在下一分钟调度时单独重试，
    // 不再整批被幂等键缓存导致当日全部资金步骤跳过。已完成子步靠持久化幂等键回放（重启不重跑）。
    state.lastDate = today;
    const yesterday = bizdate.yesterday();
    const results = {};
    const runStep = (name, fn) => {
      try {
        const { value, replay } = db.idempotency.run(`dailyJobs:${today}:${name}`, fn);
        results[name] = { ok: true, replay, value };
      } catch (e) {
        audit(db, 'cron', 'daily_jobs_step_error', { date: today, step: name, error: e.message });
        results[name] = { ok: false, error: e.message };
      }
      return results[name];
    };
    runStep('snapshotActivity', () => svc.snapshotActivity(db, yesterday));
    // 30 天完成奖励（V3.15）：近 N 天有 N 个不同日期完成任务 → 奖励贡献值，每窗口只发一次
    runStep('taskStreakBonus', () => svc.runTaskStreakBonus(db, { date: today }));
    // 暂停不占用当日幂等键；解除暂停后同日仍可执行。
    if (db.switches.get('financialSafetyHold') !== true) runStep('dailyPayout', () => dividend.dailyPayout(db, {
      date: today,
      poolBalanceFen: svc.poolBalanceFen(db),
      dailyRatio: db.switches.get('queueDividendDailyRatio'),
      maxSeats: db.switches.get('queueDividendDailySeats'),
      isUserActive: (userId, d) => svc.isUserActive(db, userId, d),
    }));
    // 安全批5②：超时退回前须异步查单确认未打款，子步同步启动、异步完成（失败记告警审计，
    // 单据保持待确认，次日跑批或管理员手动 expire 再查；不阻塞其余子步）。
    // 财务安全暂停期间不启动任何出款相关子步，也不占用当日幂等键。
    if (db.switches.get('financialSafetyHold') !== true) runStep('expireStaleTransfers', () => {
      Promise.resolve(withdraw.expireStaleTransfers(db, { date: today }))
        .catch((e) => audit(db, 'cron', 'daily_jobs_step_error', { date: today, step: 'expireStaleTransfers', error: e.message }));
      return { started: true };
    });
    // 奖励提现待确认超时退回（拒审根因修复：与佣金链路 expire 同口径，同样先查单）
    if (db.switches.get('financialSafetyHold') !== true) runStep('expireRewardWithdrawals', () => {
      Promise.resolve(adReward.expireRewardWithdrawals(db, {}))
        .catch((e) => audit(db, 'cron', 'daily_jobs_step_error', { date: today, step: 'expireRewardWithdrawals', error: e.message }));
      return { started: true };
    });
    if (db.switches.get('financialSafetyHold') !== true) runStep('withdrawIssue', () => {
      // 逐单隔离：一单发放失败不拖垮其余单；有失败则整步抛错，下分钟重试（已发单靠剩余额度幂等不重发）
      const errors = [];
      let issued = 0;
      for (const r of db.withdrawRequests.where((x) => ['approved', 'issuing'].includes(x.status))) {
        try {
          withdraw.issueQueuedWithdrawals(db, { requestId: r.id, date: today });
          issued += 1;
        } catch (e) {
          errors.push({ requestId: r.id, error: e.message });
          audit(db, 'cron', 'daily_jobs_step_error', { date: today, step: 'withdrawIssue', requestId: r.id, error: e.message });
        }
      }
      if (errors.length > 0) throw new Error(`提现补发 ${errors.length} 单失败：${errors.map((x) => x.requestId).join(',')}`);
      return { issued };
    });
    // 分佣到期结算（V3.4）：修掉"推广收益永远冻结"的问题
    runStep('settleDue', () => commission.settleDue(db, { afterHours: db.switches.get('settleAfterHours') }));
    // 广告档期到期释放（V3.4）：修掉"广告位一次性投放后永久占用"
    runStep('releaseExpiredAdSlots', () => merchant.releaseExpiredAdSlots(db));
    // 自动收货（V3.5）：发货超时未确认 → 自动完成，售后期才起算
    runStep('autoReceiveShipped', () => fulfillment.autoReceiveShipped(db, { days: db.switches.get('autoReceiveDays') }));
    // 上传每日配额计数清理（P0-3）：只保留当天的计数，历史行不无限堆积
    runStep('purgeExpiredQuota', () => upload.purgeExpiredQuota(db));

    const failedSteps = Object.entries(results).filter(([, r]) => !r.ok).map(([name]) => name);
    const val = (name) => (results[name] && results[name].ok ? results[name].value : undefined);
    const len = (v) => (Array.isArray(v) ? v.length : 0);
    audit(db, 'cron', 'daily_jobs', {
      date: today, yesterday, ordersReleased,
      activeUsers: val('snapshotActivity') || 0,
      streakBonus: (val('taskStreakBonus') || {}).awarded || 0,
      dividendPaid: (val('dailyPayout') || {}).paidFen || 0,
      withdrawIssued: (val('withdrawIssue') || {}).issued || 0,
      commissionSettled: len(val('settleDue')),
      adsReleased: len(val('releaseExpiredAdSlots')),
      ordersAutoReceived: len(val('autoReceiveShipped')),
      failedSteps,
    });
    if (failedSteps.length > 0) {
      audit(db, 'cron', 'daily_jobs_error', { date: today, failedSteps, error: failedSteps.map((s) => `${s}: ${results[s].error}`).join('；') });
    }
    return { date: today, failedSteps, results };
  }

  return { runDailyJobsOnce };
};
