'use strict';
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.ADMIN_USER = 'admin';
process.env.ADMIN_PASSWORD = 'MerchantManualSettlementTest2026';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { app, db } = require('../src/server');
const merchant = require('../src/domain/merchant');
const commission = require('../src/domain/commission');
const withdraw = require('../src/domain/withdraw');
const transfer = require('../src/domain/transfer');
const bizdate = require('../src/domain/bizdate');

async function withServer(fn) {
  const server = app.listen(0); await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body, token) => {
    const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body || {}) });
    return { status: res.status, body: await res.json() };
  };
  const get = async (path, token) => { const res = await fetch(base + path, { headers: { authorization: `Bearer ${token}` } }); return { status: res.status, body: await res.json() }; };
  try { await fn({ post, get }); } finally { await new Promise(resolve => server.close(resolve)); }
}

test('商家完成订单后申请须人工审核：接口防越权、重复申请、审核与日流水', async () => withServer(async ({ post, get }) => {
  db.switches.set('financialSafetyHold', false); db.switches.set('withdrawEnabled', true);
  const { merchant: m, initialPassword } = merchant.adminCreateMerchant(db, { name: '结算测试', contact: '13900000000', operator: 'admin' });
  const login = await post('/api/merchant/login', { username: m.username, password: initialPassword });
  assert.equal(login.status, 200);
  const token = login.body.token || login.body.merchant.token;
  const account = `merchant:${m.id}`;
  withdraw.bindReceiver(db, { userId: account, openid: 'oX1234567890abcdef1234567890abcd' });
  const o = db.orders.insert({ id: 'settlement-order', merchantId: m.id, status: 'paid', payType: 'WX_PAY', paidFen: 1000, costFen: 500 });
  assert.throws(() => commission.settleMerchantOrder(db, o.id), /仅已完成/);
  db.orders.update(o.id, { status: 'done' });
  commission.settleMerchantOrder(db, o.id);
  assert.equal(commission.settleMerchantOrder(db, o.id).replay, true);
  const report = commission.merchantDailyLedger(db, m.id, bizdate.today());
  assert.equal(report.flows.filter(f => f.type === 'merchant_settle').length, 1);
  assert.ok(report.settledFen >= 100);
  const forbidden = await post('/api/merchant/withdraw/apply', { merchantId: 'another', fen: 100, idempotencyKey: 'fake' }, token);
  assert.equal(forbidden.status, 403);
  const applied = await post('/api/merchant/withdraw/apply', { fen: 100, idempotencyKey: 'm1' }, token);
  assert.equal(applied.status, 200); assert.equal(applied.body.request.status, 'pending_review');
  const requestId = applied.body.request.id;
  const replay = await post('/api/merchant/withdraw/apply', { fen: 100, idempotencyKey: 'm1' }, token);
  assert.equal(replay.body.replay, true);
  assert.equal(db.withdrawTransfers.where(x => x.requestId === requestId).length, 0);
  assert.throws(() => withdraw.approveWithdraw(db, { requestId, operator: 'system:auto' }), /人工审核/);
  assert.equal(db.withdrawRequests.get(requestId).status, 'pending_review');
  const admin = await post('/api/admin/login', { username: 'admin', password: process.env.ADMIN_PASSWORD });
  db.orders.insert({ id: 'unsettled-test', merchantId: m.id, status: 'done', progressReview: true });
  const missing = await get('/api/admin/merchants/unsettled-orders', admin.body.token);
  assert.equal(missing.status, 200);
  assert.ok(missing.body.orders.some(o => o.orderId === 'unsettled-test' && o.progressReview));
  assert.ok(!missing.body.orders.some(o => o.orderId === 'settlement-order'));
  assert.equal((await get('/api/admin/merchants/unsettled-orders', '')).status, 401);
  const daily = await get(`/api/admin/merchants/daily-settlement?merchantId=${encodeURIComponent(m.id)}&date=${bizdate.today()}`, admin.body.token);
  assert.equal(daily.status, 200); assert.equal(daily.body.settledFen, report.settledFen);
  assert.equal((await get(`/api/admin/merchants/daily-settlement?merchantId=${m.id}&date=2026-02-30`, admin.body.token)).status, 400);
  const approved = await post('/api/admin/withdraw/approve', { requestId, operator: 'forged' }, admin.body.token);
  assert.equal(approved.status, 200);
  assert.equal(db.withdrawRequests.get(requestId).merchantReviewedBy, 'admin:admin');
  assert.equal(db.withdrawTransfers.where(x => x.requestId === requestId).length, 1);
  assert.equal((await post('/api/admin/withdraw/approve', { requestId }, admin.body.token)).status, 200);
  assert.equal(db.withdrawTransfers.where(x => x.requestId === requestId).length, 1);
}));

test('申请后退款挂账时阻止审核及历史自动补发；旧自动批准单须人工复核', () => {
  const { createStore } = require('../src/store');
  const d = createStore(); d.merchants.insert({ id: 'm', financialIsolationState: 'isolated' });
  d.earnings.insert({ id: 'merchant:m', balanceFen: 500, withdrawFrozenFen: 0 });
  d.orders.insert({ id: 'o', merchantId: 'm', status: 'done', merchantAccountId: 'merchant:m', merchantSettledAt: new Date().toISOString(), merchantSettledFen: 500 });
  const request = withdraw.applyWithdraw(d, { userId: 'merchant:m', fen: 500, idempotencyKey: 'k' }).request;
  commission.clawbackMerchantOrder(d, 'o');
  assert.equal(d.earnings.get('merchant:m').debtFen, 500);
  assert.throws(() => withdraw.approveWithdraw(d, { requestId: request.id, operator: 'admin:a' }), /挂账/);
  assert.equal(request.status, 'pending_review'); assert.equal(d.withdrawTransfers.all().length, 0);
  const old = d.withdrawRequests.insert({ userId: 'merchant:m', status: 'approved', remainingFen: 100, fen: 100 });
  assert.throws(() => withdraw.issueQueuedWithdrawals(d, { requestId: old.id }), /尚未人工审核/);
  d._transferHook = () => { throw new Error('不得执行'); };
  d.withdrawTransfers.insert({ userId: 'merchant:m', requestId: old.id, status: 'submit_failed', fen: 100 });
  assert.equal(transfer.retryFailedTransfers(d)[0].retried, false);
});

test('商家日流水按北京时间且不混入其他商家', () => {
  const { createStore } = require('../src/store'); const d = createStore();
  d.merchants.insert({ id: 'm', financialIsolationState: 'isolated' });
  d.earningFlows.insert({ userId: 'merchant:m', status: 'merchant_settle', fen: 100, ref: 'order:x', ts: '2026-01-01T16:01:00Z' });
  d.earningFlows.insert({ userId: 'merchant:other', status: 'merchant_settle', fen: 300, ref: 'order:y', ts: '2026-01-01T16:01:00Z' });
  assert.equal(commission.merchantDailyLedger(d, 'm', '2026-01-01').settledFen, 0);
  assert.equal(commission.merchantDailyLedger(d, 'm', '2026-01-02').settledFen, 100);
});
