'use strict';
/**
 * 提现反复拒审根因修复回归测试（2026-12-05）：
 * - 通道 unconfigured 时申请直接报错，不扣余额不建单（杜绝「已完成但钱不到账」假成功）；
 * - 拆笔尾巴：当日剩余额度不足一整笔时按剩余额度发放，不再整笔顺延；
 * - 转账同步提交失败（确定未提交微信）自动退回可提现余额，不卡冻结；
 * - 商家提现旅程：登录 → 绑收款 → 申请 → 自动发放 → 确认收款全程跑通（提审主路径）。
 */
const test = require('node:test');
const assert = require('node:assert');
const withdraw = require('../src/domain/withdraw');
const merchant = require('../src/domain/merchant');
const transfer = require('../src/domain/transfer');
const { createStore } = require('../src/store');

const OPENID = 'oX1234567890abcdef1234567890abcd';

function freshDb() {
  const db = createStore({});
  db.switches.set('withdrawEnabled', true);
  db.switches.set('withdrawMinFen', 30);
  db.switches.set('withdrawPerTxnLimitFen', 50000);
  db.switches.set('withdrawDailyLimitFen', 200000);
  db.switches.set('transferConfirmTimeoutHours', 24);
  return db;
}

function seedUser(db, balanceFen) {
  const u = db.users.insert({ nickname: '测试用户', createdAt: new Date().toISOString() });
  db.earnings.insert({ id: u.id, userId: u.id, balanceFen, frozenFen: 0, withdrawFrozenFen: 0 });
  return u;
}

test('拒审修复：通道 unconfigured 时申请直接报错，不扣余额不建单', () => {
  const db = freshDb();
  db._transferProvider = { name: 'unconfigured' };
  const u = seedUser(db, 10000);
  assert.throws(
    () => withdraw.applyWithdraw(db, { userId: u.id, fen: 3000, idempotencyKey: 'k1' }),
    /提现通道未就绪/,
  );
  const acc = db.earnings.get(u.id);
  assert.strictEqual(acc.balanceFen, 10000);
  assert.strictEqual(acc.withdrawFrozenFen, 0);
  assert.strictEqual(db.withdrawRequests.where((r) => r.userId === u.id).length, 0);
});

test('拒审修复：拆笔尾巴按当日剩余额度发放，不再整笔顺延', () => {
  const db = freshDb();
  // 当日额度只剩 ¥300（已发 ¥1700），申请 ¥800：旧逻辑发 ¥0，新逻辑发 ¥300
  const u = seedUser(db, 100000);
  const today = require('../src/domain/bizdate').today();
  db.withdrawTransfers.insert({
    requestId: 'prev', userId: u.id, fen: 170000, status: 'confirmed', issueDate: today,
    transferNo: 'TXprev', issuedAt: new Date().toISOString(),
  });
  const { request } = withdraw.applyWithdraw(db, { userId: u.id, fen: 80000, idempotencyKey: 'k2' });
  const issue = withdraw.approveWithdraw(db, { requestId: request.id, operator: 'system:auto' });
  assert.strictEqual(issue.issuedFen, 30000);
  assert.strictEqual(issue.deferredFen, 50000);
  const t = db.withdrawTransfers.where((x) => x.requestId === request.id)[0];
  assert.strictEqual(t.fen, 30000);
  assert.strictEqual(t.status, 'transferred_pending_confirm');
});

test('拒审修复：拆笔尾巴不足最低限额时并入本笔或整笔顺延', () => {
  const db = freshDb();
  db.switches.set('withdrawDailyLimitFen', 80); // 当日额度 ¥0.80
  const u = seedUser(db, 10000);
  // 申请 ¥1.00：额度 80 分，发 80 会留 20 分尾巴（<30 不可发）→ 应发 70 分留 30 分
  const { request } = withdraw.applyWithdraw(db, { userId: u.id, fen: 100, idempotencyKey: 'k3' });
  const issue = withdraw.approveWithdraw(db, { requestId: request.id, operator: 'system:auto' });
  assert.strictEqual(issue.issuedFen, 70);
  assert.strictEqual(issue.deferredFen, 30);
});

test('拒审修复：转账同步提交失败自动退回余额，不卡冻结', () => {
  const db = freshDb();
  const u = seedUser(db, 10000);
  db._transferHook = () => { throw new Error('商家转账未配置（缺少商户材料）'); };
  const { request } = withdraw.applyWithdraw(db, { userId: u.id, fen: 3000, idempotencyKey: 'k4' });
  withdraw.approveWithdraw(db, { requestId: request.id, operator: 'system:auto' });
  const t = db.withdrawTransfers.where((x) => x.requestId === request.id)[0];
  assert.strictEqual(t.status, 'submit_failed');
  assert.ok(t.refundedAt, '失败笔应已自动退回');
  const acc = db.earnings.get(u.id);
  assert.strictEqual(acc.balanceFen, 10000); // 全额退回
  assert.strictEqual(acc.withdrawFrozenFen, 0); // 冻结释放
  // 已退回笔不再重试（防重复出款）
  const r = transfer.retryFailedTransfers(db);
  const mine = r.find((x) => x.transferId === t.id);
  assert.strictEqual(mine.retried, false);
  assert.match(mine.reason, /已自动退回/);
});

test('拒审修复：unconfigured provider 挂接为同步抛错 hook', () => {
  const db = freshDb();
  const provider = transfer.attachIfConfigured(db, { NODE_ENV: 'production' });
  assert.strictEqual(provider.name, 'unconfigured');
  assert.strictEqual(typeof db._transferHook, 'function');
  assert.throws(() => db._transferHook({}), /商家转账未配置/);
});

test('提审主路径：商家账号登录→绑收款→申请→自动发放→确认收款全程跑通', () => {
  const db = freshDb();
  const { merchant: m, initialPassword } = merchant.adminCreateMerchant(db, {
    name: '提审测试商户', contact: '13900000000', operator: 'boss',
  });
  // 1) 账号密码登录
  const login = merchant.merchantLogin(db, { username: m.username, password: initialPassword });
  assert.ok(login.merchant.token);
  // 2) 绑收款微信
  withdraw.bindReceiver(db, { userId: m.id, openid: OPENID, name: '测试商家', operator: 'self' });
  assert.strictEqual(withdraw.receiverOf(db, m.id).bound, true);
  // 3) 预置已结算余额后申请 ¥0.30（最低限额）；账户行已由 bindReceiver 创建
  const acc = db.earnings.get(m.id);
  acc.balanceFen = 10000; acc.withdrawFrozenFen = 0;
  const { request } = withdraw.applyWithdraw(db, { userId: m.id, fen: 30, idempotencyKey: 'm1' });
  const issue = withdraw.approveWithdraw(db, { requestId: request.id, operator: 'system:auto' });
  assert.strictEqual(issue.done, true);
  const t = db.withdrawTransfers.where((x) => x.requestId === request.id)[0];
  assert.strictEqual(t.status, 'transferred_pending_confirm');
  assert.strictEqual(t.receiverOpenid, OPENID);
  // 4) 确认收款
  const confirmed = withdraw.confirmTransfer(db, { transferId: t.id, userId: m.id });
  assert.strictEqual(confirmed.status, 'confirmed');
  const acc2 = db.earnings.get(m.id);
  assert.strictEqual(acc2.balanceFen, 10000 - 30);
  assert.strictEqual(acc2.withdrawFrozenFen, 0);
});
