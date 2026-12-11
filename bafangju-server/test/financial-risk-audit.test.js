'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStore } = require('../src/store');
const { auditFinancialRisk } = require('../tools/audit-financial-risk');

test('风险核查以 SQLite 只读模式报告重号及可能重复扣减，不输出收款信息、不修改数据', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'financial-audit-'));
  const p = path.join(dir, 'fixture.sqlite');
  try {
    const db = createStore({ sqlitePath: p });
    db.users.insert({ id: '1' }); db.merchants.insert({ id: '1' });
    db.earnings.insert({ id: '1', balanceFen: 500, receiverOpenid: 'secret-openid' });
    db.orders.insert({ id: '9', merchantSettledAt: '2026-01-01', merchantSettledFen: 50 });
    db.commissionRecords.insert({ orderId: '9', status: 'settled', unattributedFen: 30 });
    db.withdrawRequests.insert({ userId: '1', status: 'issuing' });
    db.withdrawTransfers.insert({ userId: '1', status: 'transferred_pending_confirm' });
    db.users.db.close();
    const before = fs.readFileSync(p);
    const report = auditFinancialRisk(p);
    assert.equal(report.userMerchantSameIdCount, 1);
    assert.equal(report.sameIdWithEarningsAccountCount, 1);
    assert.equal(report.ambiguousSameIdAccountBalanceFen, 500);
    assert.equal(report.pendingRequestsWithSameIdCount, 1);
    assert.equal(report.pendingTransfersWithSameIdCount, 1);
    assert.equal(report.merchantOrdersPossiblyDoubleDeductedCount, 1);
    assert.doesNotMatch(JSON.stringify(report), /secret-openid/);
    assert.equal(report.sameIds, undefined);
    assert.deepEqual(auditFinancialRisk(p, true).sameIds, ['1']);
    assert.deepEqual(fs.readFileSync(p), before);
    assert.throws(() => auditFinancialRisk(path.join(dir, 'missing.sqlite')), /数据库路径/);
    assert.equal(fs.existsSync(path.join(dir, 'missing.sqlite')), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('只读核查余额冻结及混合支付流水不一致，不将微信实付和抵扣额混同', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-audit-')); const file = path.join(dir, 'db.sqlite');
  try {
    const db = createStore({ sqlitePath: file });
    db.earnings.insert({ id: 'u', dividendOrderFrozenFen: 100 });
    db.orders.insert({ id: 'a', userId: 'u', paidFen: 900, grossPaidFen: 1000, dividendUseFen: 100, dividendReservationStatus: 'held' });
    db.earningFlows.insert({ userId: 'u', fen: 100, status: 'dividend_order_hold', ref: 'order:a' });
    db.users.db.close();
    let r = auditFinancialRisk(file, true);
    assert.equal(r.walletOrderCount, 1); assert.equal(r.walletFrozenMismatchAccountCount, 0); assert.equal(r.walletFlowMismatchOrderCount, 0); assert.equal(r.walletInvalidAmountOrderCount, 0);
    const reopen = createStore({ sqlitePath: file });
    reopen.earnings.update('u', { dividendOrderFrozenFen: 0 });
    reopen.orders.update('a', { grossPaidFen: 999 });
    reopen.earningFlows.insert({ userId: 'u', fen: 100, status: 'dividend_order_hold', ref: 'order:a' });
    reopen.users.db.close();
    r = auditFinancialRisk(file, true);
    assert.deepEqual(r.walletFrozenMismatchAccountIds, ['u']); assert.deepEqual(r.walletFlowMismatchOrderIds, ['a']); assert.deepEqual(r.walletInvalidAmountOrderIds, ['a']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
