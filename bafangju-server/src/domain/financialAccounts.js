'use strict';
/** 收益账本主体：新商家账本与用户账本分离。历史混合账本只隔离不猜测归属。 */
const PREFIX = 'merchant:';
function merchantAccountId(merchantId) {
  const id = String(merchantId == null ? '' : merchantId).trim();
  if (!id || id.startsWith(PREFIX)) throw new Error('商家编号无效');
  return PREFIX + id;
}
function merchantIdOf(accountId) {
  const id = String(accountId || '');
  return id.startsWith(PREFIX) ? id.slice(PREFIX.length) : null;
}
/** 初次接入旧商家时，存在任何同编号旧账本/提现记录都交人工处理，不自动移动。 */
function ensureMerchantIsolation(db, merchantId) {
  const id = String(merchantId);
  const m = db.merchants.get(id);
  if (!m) throw new Error('商家不存在');
  // 保留前缀用户数据：即便商家已隔离也不能与其共用账本。
  if (db.users.get(merchantAccountId(id))) return 'review';
  if (!m.financialIsolationState) {
    const oldAccount = db.earnings.get(id);
    const oldWithdraw = db.withdrawRequests.where((r) => String(r.userId) === id).length > 0;
    const oldTransfer = db.withdrawTransfers.where((r) => String(r.userId) === id).length > 0;
    const oldFlows = db.earningFlows.where((f) => String(f.userId) === id && /^merchant_/.test(f.status || '')).length > 0;
    const oldSettled = db.orders.where((o) => String(o.merchantId || '') === id && o.merchantSettledAt && Number(o.merchantSettledFen) > 0 && !o.merchantAccountId).length > 0;
    m.financialIsolationState = (oldAccount || oldWithdraw || oldTransfer || oldFlows || oldSettled) ? 'review' : 'isolated';
  }
  return m.financialIsolationState;
}
function assertMerchantReady(db, merchantId) {
  if (ensureMerchantIsolation(db, merchantId) !== 'isolated') throw new Error('历史商家账目待核对，暂不能进行资金操作');
  return merchantAccountId(merchantId);
}
function assertUnambiguous(db, accountId) {
  const id = String(accountId);
  const mid = merchantIdOf(id);
  if (mid !== null) { assertMerchantReady(db, mid); return; }
  // 数字用户账号与旧商家账本发生重号时，不允许贸然绑定收款人、申请或补发。
  if (db.merchants.get(id) && ensureMerchantIsolation(db, id) !== 'isolated') {
    throw new Error('历史收益账目待核对，暂不能进行资金操作');
  }
}
module.exports = { merchantAccountId, merchantIdOf, ensureMerchantIsolation, assertMerchantReady, assertUnambiguous };
