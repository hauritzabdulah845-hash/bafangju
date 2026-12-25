'use strict';
/**
 * 批次 B · 高-6 事务化回归测试：
 * - db.transaction 双驱动（内存快照恢复 / SQLite BEGIN·SAVEPOINT）中途抛错全回滚；
 * - 幂等键先占位（processing → done）：失败不留半截、重试只生效一次、崩溃残留可重跑；
 * - 资金路径（onPaid / refundOrder / applyWithdraw / issue / dailyPayout / quarterPayout）
 *   中途中断注入异常后断言守恒与不重复记账；
 * - settleOrder 账户缺失兜底、settleDue 单条失败不拖垮整批。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStore } = require('../src/store');
const svc = require('../src/services');
const commission = require('../src/domain/commission');
const dividend = require('../src/domain/dividend');
const quarter = require('../src/domain/quarter');
const withdraw = require('../src/domain/withdraw');

const PLAN = { platform: 0.02, leader: 0.08, direct: 0.70, indirect: 0.20 };

function tmpSqlitePath() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bfj-tx-')), 'db.sqlite');
}

/** 在表方法上注入一次性异常（模拟中途中断），返回恢复函数 */
function sabotageOnce(obj, method, message = '注入异常：中途中断') {
  const orig = obj[method].bind(obj);
  let armed = true;
  obj[method] = (...args) => {
    if (armed) { armed = false; throw new Error(message); }
    return orig(...args);
  };
  return () => { obj[method] = orig; };
}

// ==================== store 事务 API ====================

test('高-6：内存驱动事务中途抛错，多表写全部回滚（新增/修改/删除/开关/审计）', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  db.users.insert({ id: 'u1', nickname: '原名' });
  db.earnings.insert({ id: 'u1', balanceFen: 1000, frozenFen: 0 });
  const auditBefore = db.auditLogs.length;
  assert.throws(() => db.transaction(() => {
    db.users.insert({ id: 'u2', nickname: '新用户' });
    db.users.update('u1', { nickname: '改名' });
    db.earnings.get('u1').balanceFen += 500;
    db.users.delete('u1');
    db.switches.set('withdrawEnabled', false);
    db.messages.insert({ userId: 'u1', type: 'x', title: 't', body: 'b', ts: new Date().toISOString(), read: false });
    throw new Error('中途崩溃');
  }), /中途崩溃/);
  assert.strictEqual(db.users.get('u2'), null, '事务内新增行应回滚');
  assert.strictEqual(db.users.get('u1').nickname, '原名', '事务内删除+修改应恢复');
  assert.strictEqual(db.earnings.get('u1').balanceFen, 1000, '余额变动应回滚');
  assert.strictEqual(db.messages.all().length, 0, '消息应回滚');
  assert.strictEqual(db.switches.get('withdrawEnabled'), true, '开关应回滚');
  assert.strictEqual(db.auditLogs.length, auditBefore, '审计不应新增');
});

test('高-6：内存驱动事务成功提交，返回值透传', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  const r = db.transaction(() => {
    db.users.insert({ id: 'u1', nickname: '甲' });
    return 42;
  });
  assert.strictEqual(r, 42);
  assert.ok(db.users.get('u1'));
});

test('高-6：嵌套事务内层失败只回滚内层，外层捕获后可继续提交', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  db.transaction(() => {
    db.users.insert({ id: 'outer', nickname: '外层' });
    assert.throws(() => db.transaction(() => {
      db.users.insert({ id: 'inner', nickname: '内层' });
      throw new Error('内层失败');
    }), /内层失败/);
    db.users.insert({ id: 'after', nickname: '内层之后' });
  });
  assert.ok(db.users.get('outer'));
  assert.strictEqual(db.users.get('inner'), null, '内层写入应回滚');
  assert.ok(db.users.get('after'));
});

test('高-6：SQLite 驱动事务中途抛错，内存与落盘一致回滚（重开库验证）', () => {
  const p = tmpSqlitePath();
  const db = createStore({ sqlitePath: p });
  db.users.insert({ id: 'u1', nickname: '原名' });
  db.earnings.insert({ id: 'u1', balanceFen: 1000, frozenFen: 0 });
  assert.throws(() => db.transaction(() => {
    db.users.insert({ id: 'u2', nickname: '新用户' });
    db.earnings.get('u1').balanceFen += 500;
    db.earnings.insert({ id: 'u2', balanceFen: 500, frozenFen: 0 });
    throw new Error('中途崩溃');
  }), /中途崩溃/);
  assert.strictEqual(db.users.get('u2'), null);
  assert.strictEqual(db.earnings.get('u1').balanceFen, 1000);
  // 重开同一库文件：落盘侧也不应有半截数据
  const db2 = createStore({ sqlitePath: p });
  assert.strictEqual(db2.users.get('u2'), null, '落盘不应有事务内新增行');
  assert.strictEqual(db2.earnings.get('u2'), null);
  assert.strictEqual(db2.earnings.get('u1').balanceFen, 1000, '落盘余额应回滚');
  // 成功事务正常落盘
  db2.transaction(() => { db2.earnings.get('u1').balanceFen += 300; });
  const db3 = createStore({ sqlitePath: p });
  assert.strictEqual(db3.earnings.get('u1').balanceFen, 1300);
});

test('高-6：SQLite 嵌套事务 SAVEPOINT 内层回滚不影响外层落盘', () => {
  const p = tmpSqlitePath();
  const db = createStore({ sqlitePath: p });
  db.transaction(() => {
    db.users.insert({ id: 'outer', nickname: '外层' });
    assert.throws(() => db.transaction(() => {
      db.users.insert({ id: 'inner', nickname: '内层' });
      throw new Error('内层失败');
    }), /内层失败/);
  });
  const db2 = createStore({ sqlitePath: p });
  assert.ok(db2.users.get('outer'));
  assert.strictEqual(db2.users.get('inner'), null);
});

// ==================== 幂等先占位（高-6） ====================

test('高-6：幂等 fn 中途抛错不留半截、占位清除，重试只生效一次', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  db.earnings.insert({ id: 'u1', balanceFen: 0, frozenFen: 0 });
  let calls = 0;
  assert.throws(() => db.idempotency.run('k1', () => {
    calls += 1;
    db.earnings.get('u1').balanceFen += 100;
    db.earningFlows.insert({ userId: 'u1', fen: 100, status: 'balance', ref: 'k1', ts: new Date().toISOString() });
    throw new Error('中途中断');
  }), /中途中断/);
  assert.strictEqual(db.earnings.get('u1').balanceFen, 0, '失败后余额应回滚');
  assert.strictEqual(db.earningFlows.all().length, 0, '失败后流水应回滚');
  const r = db.idempotency.run('k1', () => {
    calls += 1;
    db.earnings.get('u1').balanceFen += 100;
    db.earningFlows.insert({ userId: 'u1', fen: 100, status: 'balance', ref: 'k1', ts: new Date().toISOString() });
    return 'done-value';
  });
  assert.strictEqual(r.replay, false);
  assert.strictEqual(r.value, 'done-value');
  assert.strictEqual(db.earnings.get('u1').balanceFen, 100, '重试只入账一次');
  const r2 = db.idempotency.run('k1', () => { calls += 1; return 'other'; });
  assert.strictEqual(r2.replay, true);
  assert.strictEqual(r2.value, 'done-value', 'done 后回放原值，不重跑');
  assert.strictEqual(calls, 2);
  assert.strictEqual(db.earnings.get('u1').balanceFen, 100);
});

test('高-6：幂等同键重入（fn 内再 run 同键）被拒绝', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  assert.throws(() => db.idempotency.run('k2', () => {
    db.idempotency.run('k2', () => 1);
  }), /处理中/);
  // 外层失败后占位已清，可正常重试
  const r = db.idempotency.run('k2', () => 'ok');
  assert.strictEqual(r.value, 'ok');
});

test('高-6：崩溃残留 processing 键可重跑（内存模拟 + SQLite 重启回收）', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  // 模拟崩溃残留：手动塞 processing 占位（非本进程在途）
  db.idempotency.keys.set('k3', { state: 'processing', ts: Date.now() - 60000 });
  const r = db.idempotency.run('k3', () => 'recovered');
  assert.strictEqual(r.value, 'recovered');
  assert.strictEqual(db.idempotency.recoveredProcessing, 1);

  // SQLite：上一进程留下的 processing 落盘残留，重启时清除并计数，done 键保留回放
  const p = tmpSqlitePath();
  const db1 = createStore({ sqlitePath: p });
  db1.idempotency.run('done-key', () => ({ n: 1 }));
  // 直接写一条 processing 残留到落盘（模拟崩溃时占位已落盘、业务未提交）
  const { DatabaseSync } = require('node:sqlite');
  const raw = new DatabaseSync(p);
  raw.prepare('INSERT OR REPLACE INTO idempotency (key, value) VALUES (?, ?)')
    .run('crash-key', JSON.stringify({ state: 'processing', ts: Date.now() }));
  raw.close();
  const db2 = createStore({ sqlitePath: p });
  assert.strictEqual(db2.idempotency.recoveredProcessing, 1, '启动时应回收崩溃残留');
  const rr = db2.idempotency.run('crash-key', () => 'reran');
  assert.strictEqual(rr.value, 'reran');
  const rd = db2.idempotency.run('done-key', () => ({ n: 2 }));
  assert.strictEqual(rd.replay, true);
  assert.deepStrictEqual(rd.value, { n: 1 }, '重启后 done 键仍回放');
});

test('高-6：settleOrder 收益账户缺失时建账兜底入账并告警，不再中断', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  commission.bookCommission(db, { orderId: 'o-miss', baseFen: 10000, plan: PLAN, indirectEnabled: false, directUserId: 'u1', leaderUserId: null });
  db.earnings.delete('u1'); // 模拟账户丢失
  const rec = commission.settleOrder(db, 'o-miss');
  assert.ok(rec && rec.status === 'settled');
  const acc = db.earnings.get('u1');
  assert.strictEqual(acc.balanceFen, 7000, '按分佣记录义务入账');
  assert.strictEqual(acc.frozenFen, 0, '不产生负冻结');
  assert.ok(db.auditLogs.items.some((a) => a.action === 'commission.settle_missing_account'), '应告警留痕');
});

test('高-6：settleDue 单条记录异常只隔离自身，其余照常结算', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  db.users.insert({ id: 'buyer', nickname: '买家' });
  const paidAt = new Date(Date.now() - 200 * 3600 * 1000).toISOString();
  for (const oid of ['o-good', 'o-bad']) {
    db.orders.insert({ id: oid, userId: 'buyer', payType: 'WX_PAY', status: 'paid', paidFen: 1000, paidAt, createdAt: paidAt });
    commission.bookCommission(db, { orderId: oid, baseFen: 10000, plan: PLAN, indirectEnabled: false, directUserId: 'u1', leaderUserId: null });
  }
  // 让 o-bad 的结算在写流水时抛错（按 ref 识别）
  const orig = db.earningFlows.insert.bind(db.earningFlows);
  db.earningFlows.insert = (row) => {
    if (row.ref === 'order:o-bad') throw new Error('注入异常：单条结算失败');
    return orig(row);
  };
  const settled = commission.settleDue(db, { afterHours: 168 });
  db.earningFlows.insert = orig;
  assert.strictEqual(settled.length, 1, '好记录应结算成功');
  assert.strictEqual(settled[0].orderId, 'o-good');
  assert.strictEqual(db.commissionRecords.where((r) => r.orderId === 'o-bad')[0].status, 'frozen', '坏记录保持冻结可重试');
  assert.ok(db.auditLogs.items.some((a) => a.action === 'commission.settle_error'), '应告警留痕');
  // 修复后重跑可补结算，且不重复
  const settled2 = commission.settleDue(db, { afterHours: 168 });
  assert.strictEqual(settled2.length, 1);
  assert.strictEqual(db.earnings.get('u1').balanceFen, 14000);
});

// ==================== 资金路径中途中断（高-6） ====================

function setupShop() {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  db.categories.insert({ id: 'c1', name: '粮油食品', r: 0.2 });
  db.products.insert({ id: 'p1', categoryId: 'c1', name: '大米', priceFen: 1000, costFen: 300, deliveryType: 'store', status: 'on_sale' });
  db.users.insert({ id: 'u1', nickname: 'u1' });
  return db;
}

test('高-6：onPaid 中途中断整段回滚，重试只记账一次（进度/分佣/池守恒）', () => {
  const db = setupShop();
  const { order } = svc.createOrder(db, { userId: 'u1', productId: 'p1', idempotencyKey: 'tx1' });
  const restore = sabotageOnce(db.dividendPoolFlows, 'insert'); // 分佣记账之后、入池时中断
  assert.throws(() => svc.onPaid(db, { orderId: order.id }), /中途中断/);
  restore();
  assert.strictEqual(db.orders.get(order.id).status, 'pending_pay', '订单状态应回滚');
  assert.strictEqual((db.progress.get(svc.productProgressKey('u1', 'p1')) || {}).done || 0, 0, '进度不应双计');
  assert.strictEqual(db.commissionRecords.all().length, 0, '分佣不应残留');
  assert.strictEqual(db.earnings.all().length, 0, '冻结不应残留');
  assert.strictEqual(db.dividendPoolFlows.all().length, 0, '池不应残留');
  const r = svc.onPaid(db, { orderId: order.id });
  assert.strictEqual(r.replay, false);
  assert.strictEqual(db.orders.get(order.id).status, 'paid');
  assert.strictEqual(db.progress.get(svc.productProgressKey('u1', 'p1')).done, 1);
  assert.strictEqual(db.commissionRecords.all().length, 1, '重试只记一笔分佣');
  const poolAfter = svc.poolBalanceFen(db);
  assert.ok(poolAfter > 0);
  const r2 = svc.onPaid(db, { orderId: order.id });
  assert.strictEqual(r2.replay, true, '回调重放幂等');
  assert.strictEqual(db.commissionRecords.all().length, 1);
  assert.strictEqual(svc.poolBalanceFen(db), poolAfter, '重放不重复入池');
});

test('高-6：refundOrder 中途中断整段回滚，重试只回滚一次', () => {
  const db = setupShop();
  const { order } = svc.createOrder(db, { userId: 'u1', productId: 'p1', idempotencyKey: 'tx2' });
  svc.onPaid(db, { orderId: order.id });
  const poolBefore = svc.poolBalanceFen(db);
  assert.ok(poolBefore > 0);
  const restore = sabotageOnce(db.dividendPoolFlows, 'insert'); // 池回滚流水写入时中断
  assert.throws(() => svc.refundOrder(db, { orderId: order.id }), /中途中断/);
  restore();
  assert.strictEqual(db.orders.get(order.id).status, 'paid', '退款状态应回滚');
  assert.strictEqual(db.progress.get(svc.productProgressKey('u1', 'p1')).done, 1, '进度应回滚');
  assert.strictEqual(db.commissionRecords.all()[0].status, 'frozen', '分佣不应已回滚');
  assert.strictEqual(svc.poolBalanceFen(db), poolBefore, '池应回滚');
  const r = svc.refundOrder(db, { orderId: order.id });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(db.orders.get(order.id).status, 'refunded');
  assert.strictEqual(db.commissionRecords.all()[0].status, 'rolled_back');
  assert.strictEqual(svc.poolBalanceFen(db), 0, '池入账已回滚');
  assert.throws(() => svc.refundOrder(db, { orderId: order.id }), /不可退款/, '重复退款被状态拦截');
});

test('高-6：applyWithdraw 中途中断不扣余额不建单，重试只扣一次', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  db.switches.set('withdrawEnabled', true);
  db.earnings.insert({ id: 'u1', balanceFen: 100000, frozenFen: 0 });
  const restore = sabotageOnce(db.earningFlows, 'insert');
  assert.throws(() => withdraw.applyWithdraw(db, { userId: 'u1', fen: 50000, idempotencyKey: 'txw1' }), /中途中断/);
  restore();
  assert.strictEqual(db.earnings.get('u1').balanceFen, 100000, '余额应回滚');
  assert.strictEqual(db.earnings.get('u1').withdrawFrozenFen || 0, 0, '冻结应回滚');
  assert.strictEqual(db.withdrawRequests.all().length, 0, '不应残留提现单');
  const { request, replay } = withdraw.applyWithdraw(db, { userId: 'u1', fen: 50000, idempotencyKey: 'txw1' });
  assert.strictEqual(replay, false);
  assert.strictEqual(db.earnings.get('u1').balanceFen, 50000);
  const again = withdraw.applyWithdraw(db, { userId: 'u1', fen: 50000, idempotencyKey: 'txw1' });
  assert.strictEqual(again.replay, true);
  assert.strictEqual(again.request.id, request.id);
  assert.strictEqual(db.earnings.get('u1').balanceFen, 50000, '重放不重复扣款');
});

test('高-6：issueQueuedWithdrawals 中途中断不建转账单不扣 remainingFen，重试只发一次', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  db.switches.set('withdrawEnabled', true);
  db.switches.set('withdrawPerTxnLimitFen', 50000);
  db.switches.set('withdrawDailyLimitFen', 200000);
  db.earnings.insert({ id: 'u1', balanceFen: 300000, frozenFen: 0 });
  const { request } = withdraw.applyWithdraw(db, { userId: 'u1', fen: 300000, idempotencyKey: 'txw2' });
  db.withdrawRequests.update(request.id, { status: 'approved' });
  const restore = sabotageOnce(db.messages, 'insert'); // 拆笔建单后、发消息时中断
  assert.throws(() => withdraw.issueQueuedWithdrawals(db, { requestId: request.id, date: '2026-10-24' }), /中途中断/);
  restore();
  assert.strictEqual(db.withdrawTransfers.all().length, 0, '转账单应回滚');
  assert.strictEqual(db.withdrawRequests.get(request.id).remainingFen, 300000, 'remainingFen 应回滚');
  const r = withdraw.issueQueuedWithdrawals(db, { requestId: request.id, date: '2026-10-24' });
  assert.strictEqual(r.issuedFen, 200000, '当日上限 2000 元');
  assert.strictEqual(db.withdrawTransfers.all().length, 4);
  const r2 = withdraw.issueQueuedWithdrawals(db, { requestId: request.id, date: '2026-10-24' });
  assert.strictEqual(r2.issuedFen, 0, '同日额度已满不重复发放');
  assert.strictEqual(db.withdrawTransfers.all().length, 4);
});

test('高-6：dailyPayout 中途中断不误标队位不入账，重试只发一次', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  for (const [i, u] of ['a', 'b'].entries()) {
    db.queueSlots.insert({ userId: u, periodId: `p${i}`, status: 'waiting', grantedAt: new Date(2026, 0, 1, 0, 0, i).toISOString() });
    db.earnings.insert({ id: u, balanceFen: 0, frozenFen: 0, dividendBalanceFen: 0 });
  }
  db.dividendPoolFlows.insert({ direction: 'in', fen: 100000, ts: new Date().toISOString() });
  const args = { date: '2026-10-24', poolBalanceFen: 100000, dailyRatio: 0.05, maxSeats: 100, isUserActive: () => true };
  const restore = sabotageOnce(db.dividendPoolFlows, 'insert'); // 入账后、池扣减时中断
  assert.throws(() => dividend.dailyPayout(db, args), /中途中断/);
  restore();
  assert.strictEqual(db.queueSlots.where((s) => s.status === 'paid').length, 0, '队位不应误标 paid');
  assert.strictEqual(db.earnings.get('a').dividendBalanceFen, 0, '不应半截入账');
  assert.strictEqual(db.dividendPayouts.all().length, 0);
  assert.strictEqual(svc.poolBalanceFen(db), 100000, '池应回滚');
  const r = dividend.dailyPayout(db, args);
  assert.strictEqual(r.paidFen, 5000);
  assert.strictEqual(db.earnings.get('a').dividendBalanceFen + db.earnings.get('b').dividendBalanceFen, 5000);
  const r2 = dividend.dailyPayout(db, args);
  assert.strictEqual(r2.replay, true, '同日重跑回放不重复发放');
  assert.strictEqual(db.dividendPayouts.where((p) => p.status === 'paid').length, 2);
});

test('高-6：runQuarterPayout 中途中断整段回滚（不卡 paying、不半截入账），重试只发一次', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  db.users.insert({ id: 'q1' });
  db.merchants.insert({ id: 'm-q1', boundUserId: 'q1' });
  require('./helpers/quarter-level')(db, 'q1');
  db.orders.insert({ userId: 'q1', payType: 'WX_PAY', status: 'done', priceFen: 600000, paidFen: 600000, createdAt: '2026-08-01T00:00:00.000Z' });
  db.activitySnapshots.insert({ date: '2026-08-15', userId: 'q1', active: true });
  db.adBookings.insert({ slotId: 's', merchantId: 'm-q1', feeFen: 20000, days: 7, status: 'active', startAt: '2026-08-03T00:00:00.000Z' });
  quarter.reserveDeposit(db, { source: 'ad_revenue', fen: 1000000, ref: 'seed' });
  svc.runQuarterAssessment(db, { quarterLabel: '2026Q3' });
  const restore = sabotageOnce(db.reserveFlows, 'insert'); // 用户入账后、储备出账时中断
  assert.throws(() => svc.runQuarterPayout(db, { quarterLabel: '2026Q3' }), /中途中断/);
  restore();
  assert.strictEqual(db.quarterPayouts.all().length, 0, '批次占位应随事务回滚，不卡 paying');
  assert.strictEqual((db.earnings.get('q1') || {}).dividendBalanceFen || 0, 0, '不应半截入账');
  assert.strictEqual(quarter.reserveBalanceFen(db), 1000000, '储备应回滚');
  const r = svc.runQuarterPayout(db, { quarterLabel: '2026Q3' });
  assert.strictEqual(r.paidFen, 600000);
  assert.strictEqual(db.earnings.get('q1').dividendBalanceFen, 600000);
  assert.strictEqual(quarter.reserveBalanceFen(db), 400000);
  const r2 = svc.runQuarterPayout(db, { quarterLabel: '2026Q3' });
  assert.strictEqual(r2.replay, true, '重跑回放不重复发放');
  assert.strictEqual(db.earnings.get('q1').dividendBalanceFen, 600000);
  assert.strictEqual(quarter.reserveBalanceFen(db), 400000);
});
