'use strict';
/**
 * 转账结果回调端点 /api/payment/notify-transfer 的回归（H3）：
 * ① 微信回调驱动确认收款：SUCCESS → confirmTransfer（释放冻结/流水），重复回调幂等 ack；
 * ② FAIL/CANCELLED → expireOneTransfer + 重发（回 remainingFen），幂等防重复出款；
 * ③ 中间态（PROCESSING）只 ack 不推进；非转账事件忽略；未知单号 404；未接入通道 501。
 */
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.WX_APPID = ''; process.env.WX_SECRET = '';
process.env.ADMIN_USER = 'admin'; process.env.ADMIN_PASSWORD = 'TransferNotifyTestPassword2026';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { app, db } = require('../src/server');
const transfer = require('../src/domain/transfer');
const withdraw = require('../src/domain/withdraw');

function setupTransfer(fen = 5000) {
  const uid = `tn-${Math.random().toString(36).slice(2, 10)}`;
  db.users.insert({ id: uid, nickname: uid });
  db.earnings.insert({ id: uid, balanceFen: 100000, frozenFen: 0, receiverOpenid: 'o'.repeat(28) });
  const { request } = withdraw.applyWithdraw(db, { userId: uid, fen, idempotencyKey: `k-${uid}` });
  withdraw.approveWithdraw(db, { requestId: request.id, operator: 'admin' });
  const t = db.withdrawTransfers.where((x) => x.requestId === request.id)[0];
  t.dispatchState = 'submitted'; // mock 发放路径不落 dispatchState；补足后再模拟回调
  return { uid, request, t };
}

function fakeProvider(verify) {
  return { name: 'wechat', verifyTransferNotify: verify, async queryBill() { throw new Error('not used'); } };
}

function post(base, body) {
  return fetch(base + '/api/payment/notify-transfer', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  }).then(async r => ({ status: r.status, data: await r.json() }));
}

test('HTTP 转账结果回调：SUCCESS 确认收款并幂等；FAIL 退回重发；中间态不推进；未知单号 404；通道缺失 501', async () => {
  const server = app.listen(0); await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const original = transfer.getTransferProvider;
  const state = {};
  transfer.getTransferProvider = () => fakeProvider(async () => state.payload);
  try {
    // ---- ① SUCCESS 确认收款 ----
    const { uid, request, t: t1 } = setupTransfer(5000);
    state.payload = { outBillNo: t1.transferNo, transferBillNo: 'TB_SUCCESS', state: 'SUCCESS', eventType: 'TRANSFER.SUCCESS' };
    const r1 = await post(base, { resource: {} });
    assert.equal(r1.status, 200);
    assert.equal(t1.status, 'confirmed');
    assert.equal(t1.confirmedAt && true, true);
    const acc = db.earnings.get(uid);
    assert.equal(acc.withdrawFrozenFen, 0, '确认收款后冻结归零');
    assert.equal(db.earningFlows.where(f => f.ref === `withdraw:${request.id}` && f.status === 'withdraw_confirm').length, 1);

    // 重复回调：幂等 ack，不重复推进
    const r1b = await post(base, { resource: {} });
    assert.equal(r1b.status, 200);
    assert.equal(db.earningFlows.where(f => f.ref === `withdraw:${request.id}` && f.status === 'withdraw_confirm').length, 1);

    // ---- ② FAIL 退回重发 ----
    const { uid: uid2, request: request2, t: t2 } = setupTransfer(5000);
    state.payload = { outBillNo: t2.transferNo, transferBillNo: 'TB_FAIL', state: 'FAIL', eventType: 'TRANSFER.FAIL' };
    const r2 = await post(base, { resource: {} });
    assert.equal(r2.status, 200);
    assert.equal(t2.status, 'expired_refunded');
    // 退回后重发：剩余金额已重新进入发放流程（回 approved 并重发）
    const req2 = db.withdrawRequests.get(request2.id);
    assert.equal(['approved', 'issuing', 'done'].includes(req2.status), true);
    const reIssued = db.withdrawTransfers.where(x => x.requestId === request2.id && x.id !== t2.id);
    assert.equal(reIssued.length, 1, '失败/取消后应重发一笔');
    assert.equal(reIssued[0].status, 'transferred_pending_confirm');

    // ---- ③ 中间态只 ack ----
    const { uid: uid3, t: t3 } = setupTransfer(5000);
    state.payload = { outBillNo: t3.transferNo, transferBillNo: '', state: 'PROCESSING', eventType: 'TRANSFER.PROCESSING' };
    const r3 = await post(base, { resource: {} });
    assert.equal(r3.status, 200);
    assert.equal(t3.status, 'transferred_pending_confirm', '中间态不推进');
    assert.equal(db.earnings.get(uid3).withdrawFrozenFen, 5000, '中间态不释放冻结');

    // ---- ④ 未知单号 → 404 ----
    state.payload = { outBillNo: 'TX_DOES_NOT_EXIST', transferBillNo: '', state: 'SUCCESS', eventType: 'TRANSFER.SUCCESS' };
    const r4 = await post(base, { resource: {} });
    assert.equal(r4.status, 404);

    // ---- ⑤ 非转账事件 ignored ----
    state.payload = { ignored: true, eventType: 'NOTIFY.OTHER' };
    const r5 = await post(base, { resource: {} });
    assert.equal(r5.status, 200);
    assert.equal(r5.data.message, 'ignored');

    // ---- ⑥ 通道未接入 → 501 ----
    transfer.getTransferProvider = () => ({ name: 'unconfigured' });
    const r6 = await post(base, { resource: {} });
    assert.equal(r6.status, 501);
  } finally {
    transfer.getTransferProvider = original;
    await new Promise(r => server.close(r));
  }
});
