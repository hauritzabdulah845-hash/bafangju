'use strict';
/**
 * 提现与结算（商家转账，V3.3 §4.5/§6/待确认 19）—— 合规要点：
 * - 分佣不入微信分账，累计在收益账户余额；提现走"商家转账"通道（真实 API 见 transfer.js，本层做记账与限额）；
 * - 申请后系统自动发放（无人工审核前置）：单笔上限（默认 1999 元，<2000 避开通道加密姓名要求）自动拆笔同日发完，
 *   单日单用户上限（默认 20000 元，微信通道上限）超出部分次日自动发放；异常单（挂账等）申请时拦截，管理员可驳回退回；
 * - 每笔转账后进入"待用户确认收款"状态（微信官方确认页，24 小时），超时未确认 → 退回余额并自动重发；
 * - 有挂账（debtFen>0 / withdrawBlocked）的账户禁止提现（§4.7 退款扣回护栏）；
 * - 全链路幂等 + 审计，账实分离：本模块只改记账余额，真实资金变动由转账回执驱动。
 */
const { audit } = require('../store');
const bizdate = require('./bizdate');
const financialAccounts = require('./financialAccounts');

/** 站内消息（§5.1 消息中心兜底通道） */
function pushMsg(db, userId, type, title, body) {
  db.messages.insert({ userId: String(userId), type, title, body, ts: new Date().toISOString(), read: false });
}

function switchVal(db, key) { return db.switches.get(key); }

/**
 * 绑定/换绑提现收款人（微信商家转账必需 openid，V3.3 §6/待确认 19）。
 * - openid 来源：小程序端 wx.login -> code2session（生产）；管理后台补录（过渡）；
 * - 同一 openid 允许属不同账户（微信侧允许）；换绑覆盖旧值并留审计；
 * - 绑定信息存收益账户行（一人一收款账户，随账户持久化）。
 */
function bindReceiver(db, { userId, openid, name, operator = 'self', reason, requireReasonOnChange = false }) {
  financialAccounts.assertUnambiguous(db, userId);
  const merchantId = financialAccounts.merchantIdOf(userId);
  if (merchantId !== null ? !db.merchants.get(merchantId) : !db.users.get(userId)) throw new Error('收款账户不存在（用户或商家）');
  if (!openid || typeof openid !== 'string' || openid.length < 20 || openid.length > 128) {
    throw new Error('openid 格式非法（长度 20-128）');
  }
  const acc = db.earnings.get(userId) || db.earnings.insert({ id: String(userId), userId: String(userId), balanceFen: 0, dividendBalanceFen: 0, frozenFen: 0 });
  const old = { openid: acc.receiverOpenid || null, name: acc.receiverName || null };
  const changed = !!(old.openid && old.openid !== openid);
  // 换绑复核（安全批）：后台人工换绑（requireReasonOnChange）必须填原因并留审计；
  // 登录自动绑定/商家自助绑定不走此口径（openid 由微信服务端换取，非人工改向）。
  const reasonText = String(reason || '').trim().slice(0, 200);
  if (requireReasonOnChange && changed && !reasonText) {
    throw new Error('换绑收款人必须填写原因');
  }
  acc.receiverOpenid = openid;
  acc.receiverName = name || null;
  acc.receiverBoundAt = new Date().toISOString();
  audit(db, operator, 'withdraw.bind_receiver', {
    userId, name: name || null, oldOpenid: old.openid, newOpenid: openid, changed,
    ...(reasonText ? { reason: reasonText } : {}),
  });
  return { userId: String(userId), openid, name: acc.receiverName, boundAt: acc.receiverBoundAt, changed };
}

/** 查询收款人绑定状态 */
function receiverOf(db, userId) {
  financialAccounts.assertUnambiguous(db, userId);
  const acc = db.earnings.get(userId);
  return {
    userId,
    bound: !!(acc && acc.receiverOpenid),
    openid: acc ? acc.receiverOpenid : null,
    name: acc ? acc.receiverName : null,
    boundAt: acc ? acc.receiverBoundAt : null,
  };
}

/** 某用户某日已发放金额（分）—— 日限额口径按转账发放日计 */
function dailyIssuedFen(db, userId, date) {
  return db.withdrawTransfers.where((t) => t.userId === userId && t.issueDate === date
    && ['transferred_pending_confirm', 'confirmed'].includes(t.status))
    .reduce((s, t) => s + t.fen, 0);
}

/** 申请提现：余额扣减 → 生成提现单（待发放，路由层随即自动发放）。幂等键必填且按用户隔离（致命-2）。
 * 高-6：经 idempotency.run 先占位 + db.transaction 执行，扣余额/冻结/建单/流水原子提交。 */
function applyWithdraw(db, { userId, fen, idempotencyKey }) {
  financialAccounts.assertUnambiguous(db, userId);
  if (switchVal(db, 'financialSafetyHold') === true || switchVal(db, 'withdrawEnabled') !== true) {
    throw new Error('提现通道维护中，请稍后再试');
  }
  // 拒审根因修复（通道未配置假成功）：生产未配齐商家转账材料时申请直接报错，
  // 不扣余额、不建单——避免「已完成但钱不到账」的假成功（mock/开发态 provider 不拦截）
  if (db._transferProvider && db._transferProvider.name === 'unconfigured') {
    throw new Error('提现通道未就绪，请稍后重试');
  }
  const key = String(idempotencyKey == null ? '' : idempotencyKey).trim();
  if (!key) throw new Error('idempotencyKey 必填（提现幂等键，缺失不受理）');
  if (!Number.isInteger(fen) || fen < switchVal(db, 'withdrawMinFen')) {
    throw new Error(`提现金额须为整数分且不低于最低限额（${switchVal(db, 'withdrawMinFen')} 分）`);
  }
  const { value: request, replay } = db.idempotency.run(`withdraw:${String(userId)}:${key}`, () => {
    const acc = db.earnings.get(userId);
    if (!acc || acc.balanceFen < fen) throw new Error('收益账户余额不足');
    if (acc.withdrawBlocked || (acc.debtFen || 0) > 0) throw new Error('账户存在挂账，暂不可提现（请联系客服处理）');
    acc.balanceFen -= fen;
    acc.withdrawFrozenFen = (acc.withdrawFrozenFen || 0) + fen;
    const req = db.withdrawRequests.insert({
      userId, fen, status: 'pending_review', // pending_review -> approved(发放中) -> done | rejected
      remainingFen: fen,
      appliedAt: new Date().toISOString(),
    });
    db.earningFlows.insert({ userId, fen, status: 'withdraw_freeze', ref: `withdraw:${req.id}`, ts: new Date().toISOString() });
    audit(db, userId, 'withdraw.apply', { requestId: req.id, fen });
    return req;
  });
  return { request, replay };
}

/**
 * 发放提现单：按单笔/单日限额拆笔发放；当日额度不足的部分留在单内次日自动发放
 * （由 jobs/issue-queued 次日再发）。申请后由系统自动调用（无人工审核前置）；
 * 管理员对历史 pending_review 单亦可手动调用。已完成单重复调用幂等返回。
 */
// 退款可能发生在申请冻结之后：有挂账时不得继续出款，须先人工核对。
function assertMerchantPayable(db, req) {
  if (financialAccounts.merchantIdOf(req.userId) === null) return;
  const acc = db.earnings.get(req.userId);
  if (!acc || acc.withdrawBlocked || (acc.debtFen || 0) > 0) throw new Error('商家账户有挂账或状态异常，请先核对后再付款');
}

function approveWithdraw(db, { requestId, operator = 'admin', date }) {
  if (switchVal(db, 'financialSafetyHold') === true) throw new Error('财务安全暂停中，暂不可发放');
  const req = db.withdrawRequests.get(requestId);
  if (!req) throw new Error('提现单不存在');
  financialAccounts.assertUnambiguous(db, req.userId);
  if (req.status === 'done') return { issuedFen: 0, deferredFen: 0, done: true };
  if (req.status === 'rejected') throw new Error('提现单已驳回，不可发放');
  const isMerchant = financialAccounts.merchantIdOf(req.userId) !== null;
  if (isMerchant) {
    if (!operator || /^(system|cron)(:|$)/i.test(String(operator))) throw new Error('商家提现须由管理员人工审核');
    assertMerchantPayable(db, req);
    // 旧自动批准但尚未发完的申请也必须重新人工确认。
    if (!req.merchantReviewedAt) {
      req.merchantReviewedAt = new Date().toISOString();
      req.merchantReviewedBy = String(operator);
      audit(db, operator, 'withdraw.merchant_review', { requestId });
    }
  }
  if (req.status === 'pending_review') {
    req.status = 'approved';
    audit(db, operator, 'withdraw.approve', { requestId });
  }
  return issueQueuedWithdrawals(db, { requestId, date });
}

/**
 * 驳回提现单（管理员异常处理）：未发放部分退回可提现余额并释放冻结，站内消息通知。
 * 已发出的转账笔不受影响（仍可确认收款）；submit_failed 笔保留可重试（其金额未退回，不重复出款）。
 */
function rejectWithdraw(db, { requestId, note, operator = 'admin' }) {
  // 高-6：退回余额/释放冻结/改单状态/流水/消息整段事务，中途中断全部回滚可重试
  return db.transaction(() => rejectWithdrawInner(db, { requestId, note, operator }));
}

function rejectWithdrawInner(db, { requestId, note, operator = 'admin' }) {
  const req = db.withdrawRequests.get(requestId);
  if (!req) throw new Error('提现单不存在');
  financialAccounts.assertUnambiguous(db, req.userId);
  if (!['pending_review', 'approved', 'issuing'].includes(req.status)) {
    throw new Error('提现单状态不可驳回');
  }
  if (!note) throw new Error('驳回必须填写原因');
  const refundFen = req.remainingFen;
  const acc = db.earnings.get(req.userId);
  if (acc) {
    acc.balanceFen += refundFen;
    // 高-4 按笔释放口径：驳回只释放未发放部分（remainingFen）的冻结，在途笔确认/退回时再逐笔释放
    acc.withdrawFrozenFen = Math.max(0, (acc.withdrawFrozenFen || 0) - refundFen);
  }
  req.status = 'rejected';
  req.remainingFen = 0;
  req.rejectNote = String(note).slice(0, 200);
  req.rejectedAt = new Date().toISOString();
  if (refundFen > 0) {
    db.earningFlows.insert({ userId: req.userId, fen: refundFen, status: 'withdraw_reject_refund', ref: `withdraw:${req.id}`, ts: new Date().toISOString() });
  }
  pushMsg(db, req.userId, 'withdraw_rejected', '提现申请未通过',
    `原因：${req.rejectNote}。未发放金额 ${(refundFen / 100).toFixed(2)} 元已退回可提现余额。`);
  audit(db, operator, 'withdraw.reject', { requestId, refundFen, note: req.rejectNote });
  return { request: req, refundFen };
}


/**
 * 转账提交失败（同步抛错 / 微信异步拒单）自动退回：金额回可提现余额并释放冻结。
 * 幂等：以 refundedAt 为退回标记，重复调用不重复退钱；已确认/已退回终态不处理。
 */
function refundSubmitFailedTransfer(db, { transferId, error } = {}) {
  return db.transaction(() => {
    const t = db.withdrawTransfers.get(transferId);
    if (!t) throw new Error('转账记录不存在');
    if (t.refundedAt) return { refunded: false, alreadyRefunded: true, transfer: t };
    if (['confirmed', 'expired_refunded'].includes(t.status)) return { refunded: false, alreadyRefunded: false, transfer: t };
    financialAccounts.assertUnambiguous(db, t.userId);
    t.status = 'submit_failed';
    t.submitError = String((error && error.message) || error || t.submitError || '转账提交失败');
    const acc = db.earnings.get(t.userId);
    if (acc) {
      acc.balanceFen += t.fen;
      acc.withdrawFrozenFen = Math.max(0, (acc.withdrawFrozenFen || 0) - t.fen);
    }
    t.refundedAt = new Date().toISOString();
    db.earningFlows.insert({ userId: t.userId, fen: t.fen, status: 'withdraw_submit_fail_refund', ref: `withdraw:${t.requestId}`, ts: new Date().toISOString() });
    pushMsg(db, t.userId, 'withdraw_failed', '提现打款失败',
      `${(t.fen / 100).toFixed(2)} 元打款失败，金额已自动退回可提现余额，可重新申请。`);
    audit(db, 'system', 'withdraw.submit_fail_refund', { transferId: t.id, requestId: t.requestId, fen: t.fen, error: t.submitError });
    return { refunded: true, alreadyRefunded: false, transfer: t };
  });
}

/**
 * 对"发放中"提现单执行拆笔发放（幂等：按单内已发笔数推进）。
 * 返回 { issuedFen, deferredFen, done }。
 */
function issueQueuedWithdrawals(db, { requestId, date }) {
  if (switchVal(db, 'financialSafetyHold') === true) throw new Error('财务安全暂停中，暂不可发放');
  // 高-6：拆笔建转账单/扣 remainingFen/改单状态整段事务，中途中断全部回滚可重试。
  // 真实通道 hook 仅排队，提交在最外层同步事务结束后执行；单号先持久化。
  return db.transaction(() => issueQueuedWithdrawalsInner(db, { requestId, date }));
}

function issueQueuedWithdrawalsInner(db, { requestId, date }) {
  const req = db.withdrawRequests.get(requestId);
  if (!req) throw new Error('提现单不存在');
  financialAccounts.assertUnambiguous(db, req.userId);
  if (!['approved', 'issuing'].includes(req.status)) throw new Error('提现单状态不可发放');
  if (financialAccounts.merchantIdOf(req.userId) !== null) {
    if (!req.merchantReviewedAt) throw new Error('商家申请尚未人工审核');
    assertMerchantPayable(db, req);
  }
  const issueDate = date || bizdate.today();
  const perTxn = switchVal(db, 'withdrawPerTxnLimitFen');
  const dailyCap = switchVal(db, 'withdrawDailyLimitFen');
  const minFen = switchVal(db, 'withdrawMinFen');
  // 高-5：非正限额会让拆笔循环 remaining 不减反增 → 死循环挂死进程，发放前抛错拦截
  if (!Number.isInteger(perTxn) || perTxn <= 0) throw new Error(`单笔提现限额非法（${perTxn}），须为正整数分`);
  if (!Number.isInteger(dailyCap) || dailyCap <= 0) throw new Error(`单日提现限额非法（${dailyCap}），须为正整数分`);
  if (!Number.isInteger(minFen) || minFen <= 0) throw new Error(`最低提现限额非法（${minFen}），须为正整数分`);
  // 安全批5②：每次发放（含超时重发、次日补发）复查开关与挂账——维护期/挂账期间只顺延不发放，
  // 金额留在 remainingFen 与冻结内，开关恢复/挂账清零后跑批自动补发（单笔/单日限额在拆笔循环内复查）
  if (switchVal(db, 'withdrawEnabled') !== true) {
    return { issuedFen: 0, deferredFen: req.remainingFen, done: false, blockedReason: 'withdraw_disabled' };
  }
  const gateAcc = db.earnings.get(req.userId);
  if (gateAcc && (gateAcc.withdrawBlocked || (gateAcc.debtFen || 0) > 0)) {
    return { issuedFen: 0, deferredFen: req.remainingFen, done: false, blockedReason: 'debt_blocked' };
  }
  let quota = dailyCap - dailyIssuedFen(db, req.userId, issueDate);
  let issuedFen = 0;
  let okFen = 0; // 实际提交成功（未同步失败退回）的金额，用于「已发起」通知口径
  // 拒审根因修复（拆笔尾巴）：旧条件 quota >= min(perTxn, remaining) 使当日剩余额度
  // 不足一整笔时一分不发。改为额度内有多少发多少（尾笔按剩余额度发放），
  // 仅当剩余额度 < 最低限额时才顺延；拆笔后尾巴 < 最低限额时并入本笔或整笔顺延。
  while (req.remainingFen > 0 && quota >= minFen) {
    let fen = Math.min(perTxn, req.remainingFen, quota);
    if (req.remainingFen - fen > 0 && req.remainingFen - fen < minFen) {
      const adjusted = req.remainingFen - minFen;
      if (adjusted >= minFen && adjusted <= quota) fen = adjusted;
      else if (req.remainingFen <= quota) fen = req.remainingFen;
      else break; // 本笔发了会留 < 最低限额的尾巴且整笔超额度，整笔顺延次日
    }
    if (fen < minFen) break;
    // 收款人 openid 随单携带（真实转账通道必需；缺失时由 hook 标记 submit_failed，补录后重试）
    const recAcc = db.earnings.get(req.userId);
    const t = db.withdrawTransfers.insert({
      requestId, userId: req.userId, fen,
      status: 'transferred_pending_confirm', // -> confirmed | expired_refunded | submit_failed
      issueDate,
      transferNo: `TX${require('node:crypto').randomBytes(15).toString('hex')}`,
      ...(db._transferProvider && db._transferProvider.name === 'wechat' ? { dispatchState: 'queued' } : {}),
      receiverOpenid: (recAcc && recAcc.receiverOpenid) || null,
      receiverName: (recAcc && recAcc.receiverName) || null,
      issuedAt: new Date().toISOString(),
      confirmDeadline: Date.now() + switchVal(db, 'transferConfirmTimeoutHours') * 3600 * 1000,
    });
    // 真实转账通道挂接时自动提交（wechat provider；mock/未挂接保持记账即发放）
    if (typeof db._transferHook === 'function') {
      try { db._transferHook(t); } catch (e) {
        // 同步抛错 = 转账确定未提交微信（如通道未配置），金额自动退回不卡「提交失败」
        refundSubmitFailedTransfer(db, { transferId: t.id, error: e });
      }
    }
    // 中-14：发放补写 earningFlows（备忘流水：余额已在申请时 withdraw_freeze 扣减，
    // 此处记录拆笔发放事实，fen 为本笔金额，ref 指向提现单，便于按单对账）
    db.earningFlows.insert({ userId: req.userId, fen, status: 'withdraw_issue', ref: `withdraw:${requestId}`, ts: new Date().toISOString() });
    req.remainingFen -= fen;
    quota -= fen;
    issuedFen += fen;
    if (t.status !== 'submit_failed') okFen += fen;
  }
  if (okFen > 0) {
    req.status = 'issuing';
    pushMsg(db, req.userId, 'withdraw_issued', '提现已发起',
      `本期已安排发起 ${(okFen / 100).toFixed(2)} 元转账；实际状态以微信查单为准。若需确认收款，请在微信官方页面操作。`);
    audit(db, 'system', 'withdraw.issue', { requestId, issueDate, issuedFen: okFen });
  }
  if (req.remainingFen === 0) {
    req.status = 'done';
    req.issuedAllAt = new Date().toISOString();
    // 高-4：冻结按笔释放（确认收款时 -t.fen），发完不再整单释放，避免与超时退回重复计
    // 中-14：整单发完补写 earningFlows 备忘流水（fen 为整单金额）
    db.earningFlows.insert({ userId: req.userId, fen: req.fen, status: 'withdraw_done', ref: `withdraw:${requestId}`, ts: new Date().toISOString() });
    audit(db, 'system', 'withdraw.done', { requestId, fen: req.fen });
  }
  return { issuedFen, deferredFen: req.remainingFen, done: req.status === 'done' };
}

/** 用户确认收款：单笔转账完成（高-6：改状态/按笔释放冻结/消息/审计整段事务） */
function confirmTransfer(db, { transferId, userId }) {
  return db.transaction(() => confirmTransferInner(db, { transferId, userId }));
}

function confirmTransferInner(db, { transferId, userId }) {
  const t = db.withdrawTransfers.get(transferId);
  if (!t) throw new Error('转账记录不存在');
  financialAccounts.assertUnambiguous(db, t.userId);
  if (userId && t.userId !== userId) throw new Error('无权操作该转账');
  if (t.status !== 'transferred_pending_confirm') throw new Error('转账状态不可确认');
  t.status = 'confirmed';
  t.confirmedAt = new Date().toISOString();
  // 高-4：按笔释放冻结（apply 时 +fen，此处确认 -t.fen，全程守恒）
  const acc = db.earnings.get(t.userId);
  if (acc) acc.withdrawFrozenFen = Math.max(0, (acc.withdrawFrozenFen || 0) - t.fen);
  // 中-14：确认收款补写 earningFlows 备忘流水（fen 为本笔金额，冻结释放与之对应）
  db.earningFlows.insert({ userId: t.userId, fen: t.fen, status: 'withdraw_confirm', ref: `withdraw:${t.requestId}`, ts: new Date().toISOString() });
  pushMsg(db, t.userId, 'withdraw_done', '提现已完成', `${(t.fen / 100).toFixed(2)} 元转账已确认收款。`);
  audit(db, t.userId, 'withdraw.confirm', { transferId, fen: t.fen });
  return t;
}

/**
 * 单笔转账终结为"退回"（超时未确认 / 微信侧 FAIL·CANCELLED 共用）：
 * - 所属单已驳回：退回可提现余额并释放该笔冻结，不再重发；
 * - 否则：金额回 remainingFen 待重发（冻结不增不减，高-4 口径），单回 approved。
 * 返回 { refundedToBalance } 供调用方决定是否重发。
 */
function expireOneTransfer(db, t) {
  // 高-6：按单笔事务（退回余额/释放冻结或回 remainingFen 待重发），跑批逐笔调用互不拖垮
  return db.transaction(() => expireOneTransferInner(db, t));
}

function expireOneTransferInner(db, t) {
  t = db.withdrawTransfers.get(t.id) || t;
  financialAccounts.assertUnambiguous(db, t.userId);
  // 安全批5②：查单 await 期间可能已被确认/处置，非待确认状态绝不重复退回重发
  if (t.status !== 'transferred_pending_confirm') return { refundedToBalance: false, skipped: true, replay: true };
  t.status = 'expired_refunded';
  const req = db.withdrawRequests.get(t.requestId);
  if (req && req.status === 'rejected') {
    // 已驳回单的在途转账终结：微信侧自动退回商户，记账直接退回用户可提现余额，不再重发
    const acc = db.earnings.get(t.userId);
    if (acc) {
      acc.balanceFen += t.fen;
      acc.withdrawFrozenFen = Math.max(0, (acc.withdrawFrozenFen || 0) - t.fen); // 高-4：同步释放该笔冻结
    }
    db.earningFlows.insert({ userId: t.userId, fen: t.fen, status: 'withdraw_expire_refund', ref: `withdraw:${t.requestId}`, ts: new Date().toISOString() });
    pushMsg(db, t.userId, 'withdraw_expired', '转账超时已退回',
      `${(t.fen / 100).toFixed(2)} 元转账超时未确认，已退回可提现余额。`);
    audit(db, 'system', 'withdraw.expire_refund', { transferId: t.id, fen: t.fen, rejectedRequest: true });
    return { refundedToBalance: true };
  }
  // 高-4：退回不增冻结——金额回 remainingFen 待重发，本就仍在冻结内（旧实现在此重复计致幽灵冻结）
  if (req) {
    req.status = 'approved'; // 重新进入发放流程
    req.remainingFen += t.fen;
  }
  pushMsg(db, t.userId, 'withdraw_expired', '转账超时已退回',
    `${(t.fen / 100).toFixed(2)} 元转账超时未确认，已退回并自动重发，请在收到后及时确认收款。`);
  audit(db, 'system', 'withdraw.expire_refund', { transferId: t.id, fen: t.fen });
  return { refundedToBalance: false };
}

/**
 * 超时退回跑批（安全批5②）：待确认超时的转账，退回重发前必须先向微信查单确认未打款。
 * - 财务安全暂停：不查单、不退回、不重发，在途单保留供人工/微信查单；
 * - 查单 SUCCESS（用户其实已确认）：本地置 confirmed 释放冻结，不退回、不重发；
 * - 查单 FAIL/CANCELLED（确认未打款）：退回 remainingFen 并自动重发（重发复查开关/挂账/限额）；
 * - 中间态（WAIT_USER_CONFIRM 等）/查单失败/无真实通道凭证：安全降级——不退回、不重发，
 *   保持待确认并写告警审计，下轮跑批再查，杜绝「微信已付、本地又重发一笔」双付。
 * - mock 通道（开发态无真钱）：查单无状态时模拟微信超时关单（CANCELLED）退回重发，保持可测；
 *   mock 查单返回具体状态时按该状态处置，查单抛错同样降级不重发。
 * - 历史账目归属待核对：跳过并计入 reviewCount，不自动处置。
 * 并发跑批以 expireCheckingAt 占用单笔（5 分钟内不重复查单），终结前复查状态。
 */
async function expireStaleTransfers(db, { now = Date.now(), date } = {}) {
  if (switchVal(db, 'financialSafetyHold') === true) {
    return { expiredCount: 0, expiredFen: 0, confirmedCount: 0, blockedCount: 0, reissued: [], reviewCount: 0, paused: true };
  }
  const issueDate = date || bizdate.today();
  let expiredFen = 0; let expiredCount = 0; let confirmedCount = 0; let blockedCount = 0;
  const stale = db.withdrawTransfers.where((t) => t.status === 'transferred_pending_confirm' && t.confirmDeadline < now);
  const affectedRequests = new Set();
  const review = [];
  for (const t of stale) {
    try { financialAccounts.assertUnambiguous(db, t.userId); }
    catch (_) { review.push(t.id); continue; }
    if (t.expireCheckingAt && now - t.expireCheckingAt < 5 * 60 * 1000) { blockedCount += 1; continue; }
    t.expireCheckingAt = now; // 同步占用后再 await 查单，防并发跑批重复处置
    let action; let state = ''; let blockReason = ''; let blockError = '';
    const provider = db._transferProvider;
    try {
      if (provider && provider.name === 'mock') {
        const remote = await provider.queryBill({ outBillNo: t.transferNo });
        state = String((remote && remote.state) || 'CANCELLED');
      } else if (provider && provider.name === 'wechat' && typeof provider.queryBill === 'function') {
        const remote = await provider.queryBill({ outBillNo: t.transferNo });
        if (remote && remote.code) throw new Error(`${remote.code} ${remote.message || ''}`.trim());
        state = String((remote && remote.state) || '');
        if (!state) throw new Error('查单未返回状态');
      } else {
        blockReason = 'no_channel';
        blockError = '无真实转账通道凭证，无法查单确认未打款';
      }
    } catch (e) {
      blockReason = 'query_failed';
      blockError = String(e.message || e);
    } finally {
      t.expireCheckingAt = null;
    }
    if (!blockReason) {
      if (state === 'SUCCESS') action = 'confirm';
      else if (state === 'FAIL' || state === 'CANCELLED') action = 'expire';
      else { blockReason = 'pending_state'; blockError = `微信侧状态 ${state}，尚未确认未打款`; }
    }
    if (blockReason) {
      blockedCount += 1;
      const cur = db.withdrawTransfers.get(t.id);
      if (cur) cur.remoteState = state || cur.remoteState;
      audit(db, 'system', 'withdraw.expire_blocked_alert', {
        transferId: t.id, requestId: t.requestId, fen: t.fen, reason: blockReason, remoteState: state || null, error: blockError,
      });
      continue;
    }
    // await 查单期间用户可能已确认收款：终结前复查状态
    const cur = db.withdrawTransfers.get(t.id);
    if (!cur || cur.status !== 'transferred_pending_confirm') continue;
    cur.remoteState = state;
    if (action === 'confirm') {
      confirmTransfer(db, { transferId: t.id, userId: t.userId });
      confirmedCount += 1;
      continue;
    }
    const { refundedToBalance, skipped } = expireOneTransfer(db, cur);
    if (skipped) continue;
    expiredCount += 1;
    expiredFen += cur.fen;
    if (!refundedToBalance) affectedRequests.add(cur.requestId);
  }
  const reissued = [];
  for (const requestId of affectedRequests) {
    try {
      reissued.push(issueQueuedWithdrawals(db, { requestId, date: issueDate }));
    } catch (e) {
      audit(db, 'system', 'withdraw.expire_reissue_error', { requestId, error: String(e.message || e) });
      reissued.push({ issuedFen: 0, deferredFen: null, done: false, blockedReason: 'reissue_error', error: String(e.message || e) });
    }
  }
  return { expiredCount, expiredFen, confirmedCount, blockedCount, reissued, reviewCount: review.length };
}

/** 提现单进度查询 */
function withdrawStatus(db, userId) {
  const requests = db.withdrawRequests.where((r) => r.userId === userId)
    .sort((a, b) => (a.appliedAt < b.appliedAt ? 1 : -1));
  const transfers = db.withdrawTransfers.where((t) => t.userId === userId)
    .sort((a, b) => (a.issuedAt < b.issuedAt ? 1 : -1));
  const acc = db.earnings.get(userId) || {};
  const rec = receiverOf(db, userId);
  return {
    requests,
    transfers,
    balanceFen: acc.balanceFen || 0,
    withdrawFrozenFen: acc.withdrawFrozenFen || 0,
    withdrawEnabled: switchVal(db, 'withdrawEnabled') === true && switchVal(db, 'financialSafetyHold') !== true,
    // 收款绑定状态（拒审根因修复：前端据此提示未绑定用户先绑定，避免申请后才失败）
    receiver: { bound: rec.bound, name: rec.name },
    limits: {
      perTxnFen: switchVal(db, 'withdrawPerTxnLimitFen'),
      dailyFen: switchVal(db, 'withdrawDailyLimitFen'),
      minFen: switchVal(db, 'withdrawMinFen'),
    },
  };
}

module.exports = { applyWithdraw, approveWithdraw, rejectWithdraw, issueQueuedWithdrawals, refundSubmitFailedTransfer, assertMerchantPayable, confirmTransfer, expireStaleTransfers, expireOneTransfer, dailyIssuedFen, withdrawStatus, bindReceiver, receiverOf };
