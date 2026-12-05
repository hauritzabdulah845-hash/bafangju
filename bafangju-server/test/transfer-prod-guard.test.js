'use strict';
/**
 * 高-8 回归：生产转账 mock 可被显式开启且不拦截（假发放）；live 模式下 confirm
 * 不校验微信侧真实状态。修复口径：生产遇 WX_TRANSFER_MOCK=1 拒绝启动且 provider
 * 永不返回 mock；confirm 改查单驱动（queryBill SUCCESS 才置 confirmed，
 * FAIL/CANCELLED 走退回重发，中间态保持待确认）。
 */
const test = require('node:test');
const assert = require('node:assert');
const { createStore } = require('../src/store');
const transfer = require('../src/domain/transfer');
const withdraw = require('../src/domain/withdraw');

test('高-8：生产 + WX_TRANSFER_MOCK=1 → 守卫抛错、provider 不返回 mock', () => {
  const env = { NODE_ENV: 'production', WX_TRANSFER_MOCK: '1' };
  assert.throws(() => transfer.assertProductionTransferConfig(env), /mock|模拟/);
  assert.notStrictEqual(transfer.getTransferProvider(env).name, 'mock');
  // 非生产不受影响
  assert.doesNotThrow(() => transfer.assertProductionTransferConfig({ NODE_ENV: 'development', WX_TRANSFER_MOCK: '1' }));
  assert.strictEqual(transfer.getTransferProvider({ WX_TRANSFER_MOCK: '1' }).name, 'mock');
});

function setupPendingTransfer() {
  const db = createStore();
  db.users.insert({ id: 'u1', nickname: 'u1' });
  db.earnings.insert({ id: 'u1', balanceFen: 100000, frozenFen: 0, receiverOpenid: 'o'.repeat(28) });
  const { request } = withdraw.applyWithdraw(db, { userId: 'u1', fen: 5000, idempotencyKey: 'k1' });
  withdraw.approveWithdraw(db, { requestId: request.id, operator: 'admin' });
  const t = db.withdrawTransfers.where((x) => x.requestId === request.id)[0];
  t.remoteBillNo = 'WXBILL1';
  return { db, request, t };
}

function fakeWechatProvider(state) {
  return {
    name: 'wechat',
    async queryBill() { return { state, transfer_bill_no: 'WXBILL1' }; },
  };
}

test('高-8：查单 SUCCESS 才置 confirmed 并释放冻结；中间态不确认', async () => {
  const { db, t } = setupPendingTransfer();
  db._transferProvider = fakeWechatProvider('WAIT_USER_CONFIRM');
  let r = await transfer.syncTransferState(db, { transferId: t.id, userId: 'u1' });
  assert.strictEqual(r.status, 'transferred_pending_confirm');
  assert.strictEqual(db.earnings.get('u1').withdrawFrozenFen, 5000);

  db._transferProvider = fakeWechatProvider('SUCCESS');
  r = await transfer.syncTransferState(db, { transferId: t.id, userId: 'u1' });
  assert.strictEqual(r.status, 'confirmed');
  assert.strictEqual(db.earnings.get('u1').withdrawFrozenFen, 0);
});

test('高-8：查单 CANCELLED → 退回待重发，冻结不增不减', async () => {
  const { db, request, t } = setupPendingTransfer();
  db._transferProvider = fakeWechatProvider('CANCELLED');
  const r = await transfer.syncTransferState(db, { transferId: t.id, userId: 'u1' });
  assert.strictEqual(r.status, 'expired_refunded');
  // 退回后立即重发（与超时跑批同行为）：新一笔待确认 5000，冻结仍 5000（高-4 口径）
  const pending = db.withdrawTransfers.where((x) => x.requestId === request.id && x.status === 'transferred_pending_confirm');
  assert.strictEqual(pending.length, 1);
  assert.strictEqual(pending[0].fen, 5000);
  assert.strictEqual(db.earnings.get('u1').withdrawFrozenFen, 5000);
  assert.strictEqual(db.earnings.get('u1').balanceFen, 95000);
});

test('高-8：无真实通道时 syncTransferState 拒绝（不假装查单）', async () => {
  const { db, t } = setupPendingTransfer();
  await assert.rejects(() => transfer.syncTransferState(db, { transferId: t.id, userId: 'u1' }), /通道|provider/);
});
