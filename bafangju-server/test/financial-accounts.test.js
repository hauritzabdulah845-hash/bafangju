'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStore } = require('../src/store');
const accounts = require('../src/domain/financialAccounts');
const commission = require('../src/domain/commission');
const withdraw = require('../src/domain/withdraw');
const transfer = require('../src/domain/transfer');
const promotion = require('../src/domain/promotion');
const openid1 = 'oX1234567890abcdef1234567890abcd';
const openid2 = 'oXaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
function order(db, id, mid, fen = 1000) {
  db.orders.insert({ id, merchantId: mid, status: 'done', payType: 'WX_PAY', paidFen: fen, costFen: 500 });
}
function setup() {
  const db = createStore();
  db.switches.set('withdrawEnabled', true);
  db.switches.set('withdrawMinFen', 1);
  db.users.insert({ id: '1' }); db.merchants.insert({ id: '1' });
  return db;
}
test('新同号用户和商家账户、收款人、提现冻结独立', () => {
  const db = setup();
  assert.equal(accounts.assertMerchantReady(db, '1'), 'merchant:1');
  withdraw.bindReceiver(db, { userId: '1', openid: openid1 });
  db.earnings.get('1').balanceFen = 333;
  order(db, 'a', '1');
  const result = commission.settleMerchantOrder(db, 'a');
  assert.ok(result.fen > 0);
  assert.equal(db.orders.get('a').merchantAccountId, 'merchant:1');
  withdraw.bindReceiver(db, { userId: 'merchant:1', openid: openid2 });
  assert.equal(withdraw.receiverOf(db, '1').openid, openid1);
  assert.equal(withdraw.receiverOf(db, 'merchant:1').openid, openid2);
  const request = withdraw.applyWithdraw(db, { userId: 'merchant:1', fen: 50, idempotencyKey: 'k' }).request;
  withdraw.approveWithdraw(db, { requestId: request.id });
  const t = db.withdrawTransfers.where(t => t.requestId === request.id)[0];
  assert.equal(t.receiverOpenid, openid2);
  withdraw.confirmTransfer(db, { transferId: t.id, userId: 'merchant:1' });
  assert.equal(db.earnings.get('1').balanceFen, 333);
  assert.equal(db.earnings.get('1').withdrawFrozenFen || 0, 0);
  assert.equal(db.earnings.get('merchant:1').balanceFen, result.fen - 50);
  const refund = commission.clawbackMerchantOrder(db, 'a');
  assert.equal(refund.shortfallFen, 50);
  assert.equal(db.earnings.get('merchant:1').debtFen, 50);
  assert.equal(db.earnings.get('1').balanceFen, 333);
  assert.equal(commission.clawbackMerchantOrder(db, 'a'), null);
});
test('历史同号账户封锁出款、收款绑定和余额展示，不猜测或修改旧账', async () => {
  const db = setup();
  db.earnings.insert({ id: '1', balanceFen: 600, withdrawFrozenFen: 100, receiverOpenid: openid1 });
  db.withdrawRequests.insert({ id: 'w', userId: '1', fen: 100, remainingFen: 0, status: 'issuing' });
  db.withdrawTransfers.insert({ id: 't', userId: '1', requestId: 'w', fen: 100, transferNo: 'WXtest', status: 'transferred_pending_confirm', confirmDeadline: 1 });
  order(db, 'old', '1'); db.orders.update('old', { merchantSettledAt: '2026-01-01', merchantSettledFen: 200 });
  order(db, 'new', '1');
  assert.throws(() => commission.settleMerchantOrder(db, 'new'), /核对/);
  assert.throws(() => withdraw.applyWithdraw(db, { userId: '1', fen: 50, idempotencyKey: 'k' }), /核对/);
  assert.throws(() => withdraw.bindReceiver(db, { userId: 'merchant:1', openid: openid2 }), /核对/);
  assert.throws(() => withdraw.confirmTransfer(db, { transferId: 't', userId: '1' }), /核对/);
  assert.equal((await withdraw.expireStaleTransfers(db)).reviewCount, 1);
  assert.equal(promotion.referralProfile(db, '1').balanceFen, null);
  assert.equal(promotion.promotionEarnings(db, '1').financialReview, true);
  db._transferProvider = { name: 'wechat', queryBill: async () => ({ state: 'SUCCESS', openid: openid1 }) };
  assert.deepEqual(await transfer.queryTransferForReview(db, 't'), { transferId: 't', localStatus: 'transferred_pending_confirm', remoteState: 'SUCCESS' });
  assert.equal(db.withdrawTransfers.get('t').status, 'transferred_pending_confirm');
  assert.equal(db.earnings.get('1').withdrawFrozenFen, 100);
  assert.equal(commission.clawbackMerchantOrder(db, 'old').needsReview, true);
  assert.equal(commission.clawbackMerchantOrder(db, 'old').replay, true);
  assert.equal(db.orders.get('old').merchantClawbackPendingFen, 200);
  assert.equal(db.earnings.get('1').balanceFen, 600);
  assert.equal(db.earnings.get('merchant:1'), null);
});
test('前缀与历史用户编号冲突时不将两个主体合并', () => {
  const db = setup(); db.users.insert({ id: 'merchant:1' });
  db.earnings.insert({ id: 'merchant:1', balanceFen: 700 });
  assert.equal(accounts.ensureMerchantIsolation(db, '1'), 'review');
  order(db, 'o', '1');
  assert.throws(() => commission.settleMerchantOrder(db, 'o'), /核对/);
  assert.equal(db.earnings.get('merchant:1').balanceFen, 700);
});
test('SQLite 隔离状态重启持久、结算中途失败事务回滚', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'account-isolation-'));
  try {
    const file = path.join(dir, 'data.db');
    let db = createStore({ sqlitePath: file });
    db.merchants.insert({ id: 'a' }); db.merchants.insert({ id: 'b' });
    db.earnings.insert({ id: 'b', balanceFen: 500 });
    assert.equal(accounts.ensureMerchantIsolation(db, 'a'), 'isolated');
    assert.equal(accounts.ensureMerchantIsolation(db, 'b'), 'review');
    order(db, 'o', 'a');
    const insert = db.earningFlows.insert;
    db.earningFlows.insert = () => { throw new Error('模拟故障'); };
    assert.throws(() => commission.settleMerchantOrder(db, 'o'), /模拟故障/);
    db.earningFlows.insert = insert;
    assert.equal(db.earnings.get('merchant:a'), null);
    assert.equal(db.orders.get('o').merchantSettledAt, undefined);
    commission.settleMerchantOrder(db, 'o');
    const amount = db.earnings.get('merchant:a').balanceFen;
    db.users.db.close();
    db = createStore({ sqlitePath: file });
    assert.equal(db.merchants.get('a').financialIsolationState, 'isolated');
    assert.equal(db.merchants.get('b').financialIsolationState, 'review');
    assert.equal(db.earnings.get('merchant:a').balanceFen, amount);
    assert.equal(db.earnings.get('b').balanceFen, 500);
    assert.equal(commission.settleMerchantOrder(db, 'o').replay, true);
    db.users.db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('零货款结算不制造历史混合账误报', () => {
  const db = setup();
  db.orders.insert({ id: 'zero', merchantId: '1', status: 'done', payType: 'FREE', paidFen: 0 });
  assert.equal(commission.settleMerchantOrder(db, 'zero').fen, 0);
  assert.equal(accounts.ensureMerchantIsolation(db, '1'), 'isolated');
  order(db, 'paid', '1');
  assert.equal(commission.settleMerchantOrder(db, 'paid').fen, 500);
});
