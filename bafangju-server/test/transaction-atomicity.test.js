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
  const r = db.transaction(() => {
    db.users.insert({ id: 'u1', nickname: '甲' });
    return 42;
  });
  assert.strictEqual(r, 42);
  assert.ok(db.users.get('u1'));
});

test('高-6：嵌套事务内层失败只回滚内层，外层捕获后可继续提交', () => {
  const db = createStore();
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
  assert.throws(() => db.idempotency.run('k2', () => {
    db.idempotency.run('k2', () => 1);
  }), /处理中/);
  // 外层失败后占位已清，可正常重试
  const r = db.idempotency.run('k2', () => 'ok');
  assert.strictEqual(r.value, 'ok');
});

test('高-6：崩溃残留 processing 键可重跑（内存模拟 + SQLite 重启回收）', () => {
  const db = createStore();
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
