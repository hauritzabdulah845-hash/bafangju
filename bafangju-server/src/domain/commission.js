'use strict';
/**
 * 分佣记账结算（V3.3 §4.5）—— 合规要点：
 * - 不使用微信分账（上限 30%），全部为平台收益账户记账（冻结 -> 结算 -> 余额）；
 * - 按单独立核算：退款只回滚该单，周期不做事后重算（§4.7-4）；
 * - 间推默认关闭，关闭期间份额实时转入排队分红池（§4.5-6）；
 * - 低价单（可分配收益为负）分佣基数为 0，不入分红池（§4.3-4）。
 */
const { splitByWeights } = require('./money');
const { audit } = require('../store');
const ledger = require('./earningLedger');
const financialAccounts = require('./financialAccounts');
const { levelQuarterRewardEnabled } = require('./config');

/**
 * 计算某单分佣拆分（分）。基数 <= 0 时全为 0。
 * @returns {{platform,direct,indirect,leader,indirectToPool}} 各角色金额（分）
 */
function calcCommission(baseFen, plan, indirectEnabled) {
  if (!Number.isInteger(baseFen) || baseFen < 0) throw new Error('baseFen must be non-negative int');
  for (const role of ['platform', 'direct', 'indirect', 'leader']) {
    const v = plan ? plan[role] : undefined;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) {
      throw new Error(`分佣比例 ${role} 非法（须在 [0,1]）`);
    }
  }
  const raw = {
    platform: Math.floor(baseFen * plan.platform),
    direct: Math.floor(baseFen * plan.direct),
    indirect: Math.floor(baseFen * plan.indirect),
    leader: Math.floor(baseFen * plan.leader),
  };
  // 尾差并入平台服务费，保证合计 = 基数（资金守恒）
  const allocated = raw.platform + raw.direct + raw.indirect + raw.leader;
  raw.platform += baseFen - allocated;
  // 高-5：比例和>1 时平台份额为负 → 超发，抛错拦截（开关校验之外的纵深防御）
  if (raw.platform < 0 || raw.direct < 0 || raw.indirect < 0 || raw.leader < 0) {
    throw new Error('分佣比例之和超过 1，产生负份额，拒绝记账');
  }
  if (!indirectEnabled) {
    return { ...raw, indirectToPool: raw.indirect, indirect: 0 };
  }
  return { ...raw, indirectToPool: 0 };
}

/**
 * 记账：为角色收益账户写入冻结流水。返回待入分红池金额（间推关闭份额）。
 * 团队长份额写入 leaderPoolFlows 持久化流水（按预订时归属的团队长，V3.3 §4.8-11："距订单最近的在册团队长"）。
 */
function bookCommission(db, { orderId, baseFen, plan, indirectEnabled, directUserId, indirectUserId, leaderUserId }) {
  // 中-12 订单唯一性护栏：同 orderId 已有未回滚分佣记录时拒绝重复记账（域函数自带防线，
  // 不再只靠 onPaid 幂等键间接防重）；已回滚记录不拦截，允许退款后重新记账
  const existing = db.commissionRecords.where((r) => r.orderId === orderId && r.status !== 'rolled_back')[0];
  if (existing) throw new Error(`订单 ${orderId} 已记账分佣（记录 ${existing.id}，状态 ${existing.status}），禁止重复记账`);
  const split = calcCommission(baseFen, plan, indirectEnabled);
  // 总开关关（默认）：等级（团队长）佣金不产生——份额并入平台，不入辅导池、
  // 不记应计，开启后不补发关闭期间的。直推/间推口径不变，资金守恒不变。
  const levelRewardOn = levelQuarterRewardEnabled(db.switches);
  if (!levelRewardOn && split.leader > 0) {
    split.platform += split.leader;
    split.leader = 0;
  }
  const rec = db.commissionRecords.insert({
    orderId,
    baseFen,
    splitFen: split,
    status: 'frozen', // frozen -> settled | rolled_back
    directUserId: directUserId || null,
    indirectUserId: indirectEnabled ? indirectUserId || null : null,
    leaderUserId: levelRewardOn ? (leaderUserId || null) : null,
    unattributedFen: 0,
    createdAt: new Date().toISOString(),
  });
  // 冻结入账（direct / indirect 冻结；平台服务费与团队长份额走池）
  let unattributedFen = 0;
  if (split.direct > 0) {
    if (directUserId) addEarning(db, directUserId, split.direct, 'frozen', `order:${orderId}:direct`);
    else unattributedFen += split.direct; // 无推广人：不得"消失"，归平台留存（V3.4 修正 D12）
  }
  if (split.indirect > 0) {
    if (rec.indirectUserId) addEarning(db, rec.indirectUserId, split.indirect, 'frozen', `order:${orderId}:indirect`);
    else unattributedFen += split.indirect;
  }
  if (split.leader > 0) {
    // 团队长份额：只有归属到具体团队长才进辅导池；无归属归平台留存，避免永久沉淀（V3.4 修正 D3）
    if (leaderUserId) db.leaderPoolFlows.insert({ direction: 'in', leaderId: leaderUserId, fen: split.leader, orderId, ts: new Date().toISOString() });
    else unattributedFen += split.leader;
  }
  rec.unattributedFen = unattributedFen;
  return { split, record: rec, toPoolFen: split.platform + split.indirectToPool, unattributedFen };
}

function addEarning(db, userId, fen, status, ref) {
  if (status === 'balance') {
    // 中-11：入余额先冲抵挂账、归零自动解封（统一账本口径）
    ledger.creditBalance(db, { userId, fen, status: 'balance', ref });
    return;
  }
  if (status !== 'frozen') throw new Error('unknown earning status ' + status);
  const acc = ledger.ensureEarningAccount(db, userId);
  acc.frozenFen += fen;
  ledger.recordFlow(db, { userId, fen, status, ref });
}

/** 售后期结束：冻结 -> 余额（结算跑批按单调用） */
function settleOrder(db, orderId) {
  const rec = db.commissionRecords.where((r) => r.orderId === orderId && r.status === 'frozen')[0];
  if (!rec) return null;
  const s = rec.splitFen;
  const move = (userId, fen) => {
    if (!userId || fen <= 0) return;
    let acc = db.earnings.get(userId);
    if (!acc) {
      // 高-6 兜底：收益账户缺失（存量坏数据/误删）不再空指针中断整批结算——
      // 按分佣记录义务建账入账并告警留痕，冻结无从扣起按下限 0 处理（不产生负冻结）
      acc = ledger.ensureEarningAccount(db, userId);
      audit(db, 'system', 'commission.settle_missing_account', { orderId, userId, fen });
    }
    acc.frozenFen = Math.max(0, (acc.frozenFen || 0) - fen);
    // 中-11：结算入余额先冲抵挂账、归零自动解封（统一账本口径，流水 status 仍为 settle）
    ledger.creditBalance(db, { userId, fen, status: 'settle', ref: `order:${orderId}` });
  };
  move(rec.directUserId, s.direct);
  move(rec.indirectUserId, s.indirect);
  rec.status = 'settled';
  return rec;
}

/** 退款回滚（按单独立核算，周期不重算）：冻结/余额扣回，不足挂账 */
function rollbackOrder(db, orderId) {
  const rec = db.commissionRecords.where((r) => r.orderId === orderId && r.status !== 'rolled_back')[0];
  if (!rec) return null;
  const s = rec.splitFen;
  const claw = (userId, fen) => {
    if (!userId || fen <= 0) return { userId, shortfallFen: 0 };
    const acc = db.earnings.get(userId);
    if (!acc) return { userId, shortfallFen: fen };
    const takeFrozen = Math.min(acc.frozenFen, fen);
    acc.frozenFen -= takeFrozen;
    let left = fen - takeFrozen;
    const takeBalance = Math.min(acc.balanceFen, left);
    acc.balanceFen -= takeBalance;
    left -= takeBalance;
    if (left > 0) {
      acc.debtFen = (acc.debtFen || 0) + left; // 挂账并限制提现
      acc.withdrawBlocked = true;
    }
    db.earningFlows.insert({ userId, fen: fen - left, status: 'rollback', ref: `order:${orderId}`, ts: new Date().toISOString() });
    return { userId, shortfallFen: left };
  };
  const results = [claw(rec.directUserId, s.direct), claw(rec.indirectUserId, s.indirect)];
  rec.status = 'rolled_back';
  return { record: rec, results, unattributedFen: rec.unattributedFen || 0 };
}

/**
 * 售后期到期自动结算跑批（V3.4 修正 P0-3）：支付成功满 settleAfterHours 小时、
 * 且订单未退款/取消的分佣记录，由"冻结"转入"余额"。
 * 生产应替换为"按真实售后到期日"结算；当前以支付时间为准，时长后台可配置。
 */
function settleDue(db, { now = Date.now(), afterHours = 168 } = {}) {
  const windowMs = Math.max(0, Number(afterHours) || 0) * 3600 * 1000;
  const settled = [];
  for (const rec of db.commissionRecords.where((r) => r.status === 'frozen')) {
    const ref = String(rec.orderId || '');
    let start = null;
    if (ref.startsWith('alliance:')) {
      // 联盟服务单（券核销）：以核销时间作为售后期起点
      const a = db.allianceOrders.get(ref.slice('alliance:'.length));
      if (!a || a.status !== 'settled') continue;
      // V4.4 账实一致：服务费未实际收到前不解冻联盟分佣（否则平台用没到账的钱发佣金）。
      // 历史单（无应收单）按旧口径直接结算。
      const bill = db.merchantFeeBills
        ? db.merchantFeeBills.where((b) => b.allianceOrderId === a.id)[0]
        : null;
      if (bill && bill.status !== 'paid') continue;
      start = a.createdAt;
    } else {
      const order = db.orders.get(ref);
      if (!order) continue;
      if (order.status === 'refunded' || order.status === 'cancelled') continue;
      if (order.afterSaleStatus === 'applying') continue; // 售后处理中不解冻，避免退款后追不回
      // 售后期起点：收货 > 到店核销 > 发货 > 支付（V3.5 履约口径）
      start = order.receivedAt || order.storeVerifiedAt || order.shippedAt || order.paidAt;
    }
    if (!start) continue;
    if (new Date(start).getTime() + windowMs > now) continue;
    // 高-6：按单事务 + 单条失败隔离——一条坏记录只回滚自身并告警，不再中断整批结算
    try {
      const done = db.transaction(() => settleOrder(db, rec.orderId));
      if (done) settled.push(done);
    } catch (e) {
      audit(db, 'system', 'commission.settle_error', { orderId: rec.orderId, error: e.message });
    }
  }
  return settled;
}

/** 团队长池权重分配（V3.3 §4.8-11）：权重 = 辅导商家分佣基数贡献 × 系数 */
function distributeLeaderPool(db, poolFen, leaderWeights) {
  const weights = leaderWeights.map((w) => Math.max(0, Math.round(w.contributionFen * w.coefficient)));
  return splitByWeights(poolFen, weights);
}

/** 团队长池余额（分）：按流水合计 */
function leaderPoolBalanceFen(db) {
  return db.leaderPoolFlows.all().reduce((s, f) => s + (f.direction === 'in' ? f.fen : -f.fen), 0);
}

/** 各团队长辅导贡献基数（分）：归属流水中未回滚的 in 部分合计 */
function leaderContributions(db) {
  const map = new Map();
  for (const f of db.leaderPoolFlows.where((x) => x.direction === 'in' && x.leaderId && !x.rolledBack)) {
    map.set(f.leaderId, (map.get(f.leaderId) || 0) + f.fen);
  }
  return map;
}

/**
 * 团队长池分配跑批（V3.3 §4.8-11）：池余额按"辅导贡献基数 × 系数"权重分配，
 * 发放至团队长收益账户余额（辅导佣金性质，可提现），幂等（同批次键只执行一次）。
 * 未归属份额（无团队长的订单）按权重分摊给在册团队长，无在册团队长时保留池中。
 */
function distributeLeaderPoolJob(db, { batchKey, coefficient = 1.0, operator = 'admin' }) {
  if (db.switches.get('financialSafetyHold') === true) throw new Error('财务安全暂停中，暂不可发放团队长分红');
  const key = String(batchKey || '').trim();
  if (!key) throw new Error('批次键必填（batchKey），用于团队长分红幂等');
  // 批次幂等（S3）：该批次已有出账流水即视为已分配，重跑不再发钱（即使上次中途异常也只少发不重发）
  const done = db.leaderPoolFlows.where((f) => f.direction === 'out' && f.ref === key);
  if (done.length > 0) {
    return { ok: true, replay: true, paidFen: done.reduce((s, f) => s + f.fen, 0), paidCount: done.length, note: `批次 ${key} 已分配，跳过` };
  }
  // 总开关守卫（2026-12-25）：等级佣金与季度分红总开关关时池分配整体关闭——
  // 不发放、不写出账流水；存量池余额原样保留，开启后也只分配开启后的新入池。
  if (!levelQuarterRewardEnabled(db.switches)) {
    audit(db, operator, 'leader_dividend.disabled', { batchKey: key, reason: 'level_quarter_reward_off', poolFen: leaderPoolBalanceFen(db) });
    return { ok: true, replay: false, paidFen: 0, paidCount: 0, note: '等级佣金与季度分红总开关未开启，池分配已关闭；存量池余额保留不发' };
  }
  // 提审前合规守卫（2026-12-05）：方案 A 团队长比例为 0 时池分配整体关闭——
  // 不发放、不写出账流水；存量池余额原样保留在池中（不并入其他池），待后续决策处置。
  // 守卫读当前开关值：后台把 leader 改回 >0 后分配自动恢复，生产存量开关须部署后核对。
  const plan = db.switches && typeof db.switches.get === 'function' ? db.switches.get('commissionPlanA') : null;
  if (!plan || !(Number(plan.leader) > 0)) {
    audit(db, operator, 'leader_dividend.disabled', { batchKey: key, leaderRatio: plan ? plan.leader : null, poolFen: leaderPoolBalanceFen(db) });
    return { ok: true, replay: false, paidFen: 0, paidCount: 0, note: '团队长比例为 0，池分配已关闭；存量池余额保留不发' };
  }
  const { value, replay } = db.idempotency.run(`leaderDividend:${key}`, () => {
    const pool = leaderPoolBalanceFen(db);
    if (pool < 0) {
      // 高-9：负池（存量坏数据）明确跳过并告警，不再静默
      audit(db, operator, 'leader_dividend.negative_pool', { batchKey: key, poolFen: pool });
      return { paidFen: 0, paidCount: 0, note: `团队长池为负（${pool} 分），已跳过分配并告警，请人工核对` };
    }
    if (pool === 0) return { paidFen: 0, paidCount: 0, note: '池内无可分配金额' };
    const contribs = leaderContributions(db);
    const leaders = [...contribs.entries()].map(([leaderId, contributionFen]) => ({ leaderId, contributionFen, coefficient }));
    if (leaders.length === 0) return { paidFen: 0, paidCount: 0, note: '无在册团队长，份额留存池中' };
    const amounts = distributeLeaderPool(db, pool, leaders);
    const payouts = [];
    leaders.forEach((l, i) => {
      const fen = amounts[i];
      if (fen > 0) {
        addEarning(db, l.leaderId, fen, 'balance', `leader_dividend:${key}`);
        db.leaderPoolFlows.insert({ direction: 'out', leaderId: l.leaderId, fen, ref: key, ts: new Date().toISOString() });
        payouts.push({ leaderId: l.leaderId, fen });
      }
    });
    audit(db, operator, 'leader_dividend.paid', { batchKey: key, poolFen: pool, paidFen: payouts.reduce((s, p) => s + p.fen, 0) });
    return { paidFen: payouts.reduce((s, p) => s + p.fen, 0), paidCount: payouts.length, payouts };
  });
  return { ok: true, replay, ...value };
}

/**
 * 商家货款结算（提审根因修复 2026-12-07）：
 * 此前商品订单的钱只按分佣规则分给推广用户（直推/间推/团队长/平台），商家自己的
 * 收益账户永远收不到商品订单的钱——于是全站没有任何商家账号能提现（余额恒为 0），
 * 审核员走商家工作台提现必然看到 ¥0。平台定位「货款线下结算」指的是不经微信分账，
 * 不是商家白供货：商家供货成本应在订单完成时结算进商家收益账户。
 *
 * 口径：商家应得 = 实付 − 分佣拆分总额（包含平台、直推、间推、团队长及间推入池）。
 * 无归属留存已经包含在相应拆分份额中，不能重复扣减。以分佣记录为准算（与分佣同一账本口径，资金守恒）；
 * 无分佣记录的老单退回成本价 costFen；免单/零支付订单为 0。
 * 例：22 号单实付 286 分，分佣记录 base 50（平台 5 + 直推 35 + 入池 10），商家应得 236 分。
 *
 * 时点：订单完成（确认收货/到店核销/强制完成）时记入可提现余额。买家确认收货即
 * 货物已交付；之后若退款，按现有挂账机制从商家余额扣回（不足挂账并限制提现，
 * 与分佣回滚同一口径，见 clawbackMerchantOrder）。
 */
function merchantShareOf(db, order) {
  if (!order || order.payType !== 'WX_PAY') return 0;
  const paidFen = Number(order.grossPaidFen ?? order.paidFen) || 0;
  if (paidFen <= 0) return 0;
  const rec = db.commissionRecords.where((r) => r.orderId === order.id && r.status !== 'rolled_back')[0];
  if (rec && rec.splitFen) {
    const s = rec.splitFen;
    const distributed = (s.platform || 0) + (s.direct || 0) + (s.indirect || 0) + (s.leader || 0) + (s.indirectToPool || 0);
    // 无归属份额已经包含在 split 的 direct/indirect/leader 中，不能再扣一次。
    return Math.max(0, paidFen - distributed);
  }
  if (Number.isInteger(order.costFen)) return Math.max(0, order.costFen);
  return 0;
}

/** 订单完成时结算商家货款：幂等（每单只结算一次，重复调用返回 replay）。 */
function settleMerchantOrder(db, orderId) {
  return db.transaction(() => settleMerchantOrderInner(db, orderId));
}
function settleMerchantOrderInner(db, orderId) {
  const order = db.orders.get(String(orderId));
  if (!order) throw new Error('订单不存在');
  if (order.status !== 'done') throw new Error('仅已完成订单可结算商家货款');
  if (order.progressReview) throw new Error('订单支付步位待核对，暂不结算商家货款');
  if (order.merchantSettledAt) return { orderId: order.id, fen: Number(order.merchantSettledFen) || 0, replay: true };
  if (db.switches.get('financialSafetyHold') === true) throw new Error('财务安全暂停中，商家货款暂不结算');
  const share = merchantShareOf(db, order);
  if (share <= 0) {
    db.orders.update(order.id, { merchantSettledAt: new Date().toISOString(), merchantSettledFen: 0 });
    audit(db, 'system', 'merchant.settle_zero', { orderId: order.id, merchantId: order.merchantId || null });
    return { orderId: order.id, fen: 0, replay: false };
  }
  if (!order.merchantId || !db.merchants.get(String(order.merchantId))) throw new Error('商家归属不存在，暂不结算货款');
  const merchantId = String(order.merchantId);
  const accountId = financialAccounts.assertMerchantReady(db, merchantId);
  // 商家与用户账本分主体；历史未明确归属的账户只隔离、不自动转移。
  ledger.creditBalance(db, { userId: accountId, fen: share, status: 'merchant_settle', ref: `order:${order.id}` });
  db.orders.update(order.id, { merchantSettledAt: new Date().toISOString(), merchantSettledFen: share, merchantAccountId: accountId });
  audit(db, 'system', 'merchant.settle', { orderId: order.id, merchantId, fen: share });
  return { orderId: order.id, fen: share, replay: false };
}

/** 退款扣回：已结算的商家货款从余额扣回，不足挂账并限制提现（与分佣回滚同一口径）。 */
function clawbackMerchantOrder(db, orderId) {
  return db.transaction(() => clawbackMerchantOrderInner(db, orderId));
}
function clawbackMerchantOrderInner(db, orderId) {
  const order = db.orders.get(String(orderId));
  if (!order || !order.merchantSettledAt) return null;
  const fen = Number(order.merchantSettledFen) || 0;
  if (fen <= 0) return null;
  const merchantId = String(order.merchantId);
  if (order.merchantAccountId !== financialAccounts.merchantAccountId(merchantId)) {
    // 微信退款不能因为历史资金归属不清卡住，但不得擅自从可能属于用户的旧账本扣款。
    if (order.merchantClawbackPendingFen === fen) return { orderId, fen, clawedFen: 0, needsReview: true, replay: true };
    db.orders.update(order.id, { merchantClawbackPendingFen: fen });
    audit(db, 'system', 'merchant.clawback_needs_review', { orderId, merchantId, fen });
    return { orderId, fen, clawedFen: 0, needsReview: true };
  }
  const accountId = order.merchantAccountId;
  const acc = db.earnings.get(accountId);
  if (!acc) throw new Error('商家结算账户缺失，退款扣回应人工核对');
  let left = fen;
  const fromBal = Math.min(acc.balanceFen || 0, left);
  acc.balanceFen = (acc.balanceFen || 0) - fromBal;
  left -= fromBal;
  if (left > 0) {
    acc.debtFen = (acc.debtFen || 0) + left;
    acc.withdrawBlocked = true;
  }
  if (fromBal > 0) {
    ledger.recordFlow(db, { userId: accountId, fen: fromBal, status: 'merchant_rollback', ref: `order:${order.id}` });
  }
  db.orders.update(order.id, { merchantSettledAt: null, merchantSettledFen: 0 });
  audit(db, 'system', 'merchant.clawback', { orderId, merchantId, fen, shortfallFen: left });
  return { orderId, fen, clawedFen: fromBal, shortfallFen: left };
}


/** 按北京时间查询商家货款账面日流水；不是银行对账或付款确认。 */
function merchantDailyLedger(db, merchantId, date) {
  const bizdate = require('./bizdate');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date)) || !Number.isFinite(Date.parse(`${date}T00:00:00Z`)) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) throw new Error('日期无效');
  const accountId = financialAccounts.assertMerchantReady(db, String(merchantId));
  const orderRefs = new Set(db.earningFlows.where((f) => f.userId === accountId && f.status === 'merchant_settle').map((f) => f.ref));
  const flows = db.earningFlows.where((f) => f.userId === accountId && ['merchant_settle', 'merchant_rollback', 'debt_offset'].includes(f.status) && orderRefs.has(f.ref) && String(f.ref || '').startsWith('order:') && Number.isFinite(Date.parse(f.ts)) && bizdate.dayOfIso(f.ts) === date)
    .map((f) => ({ orderId: String(f.ref).slice(6), type: f.status, fen: f.fen, ts: f.ts }));
  const sum = (kind) => flows.filter((f) => f.type === kind).reduce((a, f) => a + f.fen, 0);
  const acc = db.earnings.get(accountId) || {};
  return { merchantId: String(merchantId), date, flows, settledFen: sum('merchant_settle'), recoveredFen: sum('merchant_rollback'), debtOffsetFen: sum('debt_offset'), currentDebtFen: acc.debtFen || 0, currentBalanceFen: acc.balanceFen || 0, currentFrozenFen: acc.withdrawFrozenFen || 0 };
}

module.exports = { merchantDailyLedger, calcCommission, bookCommission, settleOrder, settleDue, rollbackOrder, distributeLeaderPool, distributeLeaderPoolJob, leaderPoolBalanceFen, leaderContributions, addEarning, merchantShareOf, settleMerchantOrder, clawbackMerchantOrder };
