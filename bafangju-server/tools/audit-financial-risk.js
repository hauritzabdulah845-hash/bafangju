#!/usr/bin/env node
'use strict';
/**
 * 只读风险核查，不拆账、不迁移、不修复。只接受显式数据库路径，不创建文件。
 * 在安全环境运行：node tools/audit-financial-risk.js --db=/path/to/bafangju.db
 * --details 会输出涉及的内部 ID，可能敏感，不要公开发布或粘贴客户信息。
 * SQLite 只读事务读取一致快照（包含 WAL 中已提交记录）；不会调用 createStore，避免初始化写库。
 */
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

function auditFinancialRisk(filename, details = false) {
  if (!filename || !fs.existsSync(filename) || !fs.statSync(filename).isFile()) throw new Error('必须提供存在的 SQLite 数据库路径 --db=路径');
  const sqlite = new DatabaseSync(filename, { readOnly: true });
  try {
    sqlite.exec('PRAGMA query_only=ON; BEGIN');
    const rows = (table) => sqlite.prepare(`SELECT id, data FROM "${table}"`).all().map((row) => ({ ...JSON.parse(row.data), id: String(row.id) }));
    const users = rows('users'), merchants = rows('merchants'), accounts = rows('earnings');
    const orders = rows('orders'), records = rows('commissionRecords');
    const requests = rows('withdrawRequests'), transfers = rows('withdrawTransfers');
    const pools = rows('dividendPoolFlows'), earningFlows = rows('earningFlows');
    const switches = Object.fromEntries(sqlite.prepare('SELECT key, value FROM switches').all().map((r) => [r.key, JSON.parse(r.value)]));
    const userIds = new Set(users.map((r) => r.id));
    const collisions = merchants.filter((r) => userIds.has(r.id));
    const accById = new Map(accounts.map((r) => [r.id, r]));
    const collisionAccounts = collisions.filter((m) => accById.has(m.id));
    const collidedIds = new Set(collisions.map((m) => m.id));
    const legacyOrders = orders.filter((o) => o.merchantSettledAt && !o.merchantAccountId && Number(o.merchantSettledFen) > 0);
    const recByOrder = new Map(records.filter((r) => r.status !== 'rolled_back').map((r) => [String(r.orderId), r]));
    const potentialDoubleDeduct = legacyOrders.filter((o) => Number((recByOrder.get(o.id) || {}).unattributedFen) > 0);
    const walletOrders = orders.filter((o) => Number(o.dividendUseFen) > 0);
    const heldByUser = new Map();
    for (const o of walletOrders.filter(o => o.dividendReservationStatus === 'held')) {
      const uid = String(o.userId); heldByUser.set(uid, (heldByUser.get(uid) || 0) + Number(o.dividendUseFen));
    }
    const walletAccounts = new Set([...heldByUser.keys(), ...accounts.filter(a => Number(a.dividendOrderFrozenFen) !== 0 && a.dividendOrderFrozenFen != null).map(a => a.id)]);
    const frozenMismatch = [...walletAccounts].filter(id => (Number((accById.get(id) || {}).dividendOrderFrozenFen) || 0) !== (heldByUser.get(id) || 0));
    const flowsByRef = new Map();
    for (const f of earningFlows) { const key = `${f.userId}\0${f.ref}`; if (!flowsByRef.has(key)) flowsByRef.set(key, []); flowsByRef.get(key).push(f); }
    const walletFlowMismatch = walletOrders.filter(o => {
      const flows = flowsByRef.get(`${o.userId}\0order:${o.id}`) || [];
      const count = (status) => flows.filter(f => f.status === status && Number(f.fen) === Number(o.dividendUseFen)).length;
      const total = (status) => flows.filter(f => f.status === status).length;
      const lifecycle = { held: [], released: ['dividend_order_release'], spent: ['dividend_order_spend'], refunded: ['dividend_order_spend', 'dividend_order_refund'] }[o.dividendReservationStatus];
      if (!lifecycle || count('dividend_order_hold') !== 1 || total('dividend_order_hold') !== 1) return true;
      return ['dividend_order_release', 'dividend_order_spend', 'dividend_order_refund'].some(status => total(status) !== (lifecycle.includes(status) ? 1 : 0) || (lifecycle.includes(status) && count(status) !== 1));
    });
    const walletAmountsInvalid = walletOrders.filter(o => !Number.isSafeInteger(o.dividendUseFen) || !Number.isSafeInteger(o.paidFen) || !Number.isSafeInteger(o.grossPaidFen) || o.paidFen < 1 || o.grossPaidFen !== o.paidFen + o.dividendUseFen);
    const result = {
      note: '只读风险线索，不代表资金实际归属或损失；需人工逐笔对账，未作任何修改。',
      switches: {
        financialSafetyHold: switches.financialSafetyHold === undefined ? '当前数据库无此开关（旧版本）' : switches.financialSafetyHold,
        withdrawEnabled: switches.withdrawEnabled,
        queueDividendEnabled: switches.queueDividendEnabled,
        adRewardEnabled: switches.adRewardEnabled,
      },
      userMerchantSameIdCount: collisions.length,
      sameIdWithEarningsAccountCount: collisionAccounts.length,
      ambiguousSameIdAccountBalanceFen: collisionAccounts.reduce((s, m) => s + (Number(accById.get(m.id).balanceFen) || 0), 0),
      pendingRequestsWithSameIdCount: requests.filter((r) => collidedIds.has(String(r.userId)) && ['pending_review', 'approved', 'issuing'].includes(r.status)).length,
      pendingTransfersWithSameIdCount: transfers.filter((t) => collidedIds.has(String(t.userId)) && ['transferred_pending_confirm', 'submit_failed'].includes(t.status)).length,
      merchantOrdersPossiblyDoubleDeductedCount: potentialDoubleDeduct.length,
      walletOrderCount: walletOrders.length,
      walletFrozenMismatchAccountCount: frozenMismatch.length,
      walletFlowMismatchOrderCount: walletFlowMismatch.length,
      walletInvalidAmountOrderCount: walletAmountsInvalid.length,
      walletReviewOrderCount: walletOrders.filter(o => o.dividendPaymentNeedsReview || o.dividendRefundNeedsReview || o.progressReview).length,
      poolLedgerBalanceFen: pools.reduce((s, f) => s + (f.direction === 'in' ? Number(f.fen) || 0 : -(Number(f.fen) || 0)), 0),
    };
    if (details) {
      result.walletFrozenMismatchAccountIds = frozenMismatch;
      result.walletFlowMismatchOrderIds = walletFlowMismatch.map(o => o.id);
      result.walletInvalidAmountOrderIds = walletAmountsInvalid.map(o => o.id);
      result.sameIds = collisions.map((m) => m.id);
      result.possibleDoubleDeductOrderIds = potentialDoubleDeduct.map((o) => o.id);
    }
    sqlite.exec('COMMIT');
    return result;
  } finally { sqlite.close(); }
}

if (require.main === module) {
  try {
    const dbArg = process.argv.slice(2).find((a) => a.startsWith('--db='));
    const result = auditFinancialRisk(dbArg && dbArg.slice(5), process.argv.includes('--details'));
    console.log(JSON.stringify(result, null, 2));
  } catch (e) { console.error('只读核查失败：' + e.message); process.exitCode = 1; }
}
module.exports = { auditFinancialRisk };
