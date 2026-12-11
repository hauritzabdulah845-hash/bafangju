'use strict';
/**
 * 收益账本统一记账（中-11 挂账冲抵 + 中-14 流水完整）：
 * - 所有「入账」类余额变动（分佣结算、团队长分红、排队分红、季度分红）统一经本模块，
 *   入账时先冲抵挂账 debtFen，归零自动解除 withdrawBlocked（中-11：此前挂账只增不减、永不解封）；
 * - 每次变动必写 earningFlows（带 ref），余额可仅凭流水对账（中-14）。
 *
 * 流水口径：fen 为业务金额（毛额）；发生冲抵时另写一条 status='debt_offset' 流水，
 * 其 fen 为冲抵部分，实际入余额 = 毛额 − 冲抵额。对账公式：
 *   balanceFen 增量 = Σ(入账流水 fen) − Σ(debt_offset fen) − Σ(扣减类流水 fen)。
 * 提现发放/确认/完成为备忘流水（withdraw_issue/withdraw_confirm/withdraw_done，
 * 中-14 在 withdraw.js 补写）：余额已在申请时 withdraw_freeze 扣减，备忘流水只记
 * 生命周期事实，不参与余额增量公式。
 * 本模块不改变既有余额数值口径：无挂账时与旧直改余额完全一致。
 */
const { audit } = require('../store');
const financialAccounts = require('./financialAccounts');

function ensureEarningAccount(db, userId) {
  let acc = db.earnings.get(userId);
  if (!acc) acc = db.earnings.insert({ id: String(userId), balanceFen: 0, frozenFen: 0, dividendBalanceFen: 0 });
  if (acc.balanceFen == null) acc.balanceFen = 0;
  if (acc.frozenFen == null) acc.frozenFen = 0;
  if (acc.dividendBalanceFen == null) acc.dividendBalanceFen = 0;
  return acc;
}

function recordFlow(db, { userId, fen, status, ref }) {
  return db.earningFlows.insert({ userId: String(userId), fen, status, ref, ts: new Date().toISOString() });
}

/** 挂账冲抵：入账 fen 先抵 debtFen，归零自动解封；冲抵部分写 debt_offset 流水 */
function offsetDebt(db, acc, fen, ref) {
  const debt = acc.debtFen || 0;
  if (debt <= 0 || fen <= 0) return { offsetFen: 0, netFen: fen };
  const offsetFen = Math.min(debt, fen);
  acc.debtFen = debt - offsetFen;
  if (acc.debtFen === 0) acc.withdrawBlocked = false; // 挂账清零自动解封（中-11）
  recordFlow(db, { userId: acc.id, fen: offsetFen, status: 'debt_offset', ref });
  return { offsetFen, netFen: fen - offsetFen };
}

function assertPositiveFen(fen) {
  if (!Number.isInteger(fen) || fen <= 0) throw new Error('入账金额须为正整数分');
}

/** 入可提现余额（先冲挂账）：分佣结算、团队长分红等走此口 */
function creditBalance(db, { userId, fen, status, ref }) {
  assertPositiveFen(fen);
  const acc = ensureEarningAccount(db, userId);
  const { offsetFen, netFen } = offsetDebt(db, acc, fen, ref);
  acc.balanceFen += netFen;
  recordFlow(db, { userId, fen, status, ref });
  return { acc, offsetFen, netFen };
}

/** 入消费余额（先冲挂账）：排队分红、季度分红走此口 */
function creditDividend(db, { userId, fen, status, ref }) {
  assertPositiveFen(fen);
  const acc = ensureEarningAccount(db, userId);
  const { offsetFen, netFen } = offsetDebt(db, acc, fen, ref);
  acc.dividendBalanceFen += netFen;
  recordFlow(db, { userId, fen, status, ref });
  return { acc, offsetFen, netFen };
}

/**
 * 后台人工核销挂账（中-11）：运营确认无需追偿时核销（可部分），归零自动解封，留审计+流水。
 * 核销额超过挂账时按挂账全额核销（不产生负挂账）。
 */
function writeOffDebt(db, { userId, fen, operator = 'admin', note = '' }) {
  financialAccounts.assertUnambiguous(db, userId);
  return db.transaction(() => {
    assertPositiveFen(fen);
    const acc = db.earnings.get(userId);
    if (!acc) throw new Error('收益账户不存在');
    const debt = acc.debtFen || 0;
    if (debt <= 0) throw new Error('该账户无挂账，无需核销');
    const writtenFen = Math.min(fen, debt);
    acc.debtFen = debt - writtenFen;
    if (acc.debtFen === 0) acc.withdrawBlocked = false;
    recordFlow(db, { userId, fen: writtenFen, status: 'debt_writeoff', ref: `admin:${operator}` });
    audit(db, operator, 'debt.writeoff', {
      userId: String(userId), fen: writtenFen, debtFenAfter: acc.debtFen, note: String(note || '').slice(0, 200),
    });
    return { userId: String(userId), writtenFen, debtFen: acc.debtFen, withdrawBlocked: !!acc.withdrawBlocked };
  });
}

module.exports = { ensureEarningAccount, recordFlow, offsetDebt, creditBalance, creditDividend, writeOffDebt };
