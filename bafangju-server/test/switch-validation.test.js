'use strict';
/**
 * 高-5 回归：后台开关零校验，误配即可超发资金 / 挂死进程。
 * 修复口径：POST /api/admin/switches 按 key 校验表拦截（比例和=1 且各∈[0,1]、金额正整数分、
 * ratio∈[0,1]、布尔须为布尔）；calcCommission 负份额抛错；runQuarterPayout 入账前校验
 * poolFen ≤ 储备；提现拆笔对非正限额抛错而非死循环。
 */
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.WX_APPID = '';
process.env.WX_SECRET = '';
process.env.ADMIN_USER = 'admin';
process.env.ADMIN_PASSWORD = 'SwitchValidationAdminPwd2026';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { createStore } = require('../src/store');
const commission = require('../src/domain/commission');
const withdraw = require('../src/domain/withdraw');
const quarter = require('../src/domain/quarter');
const svc = require('../src/services');
const { app, db: appDb } = require('../src/server');

let server;
let base;
let adminToken;

before(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
  const r = await api('/api/admin/login', { method: 'POST', body: { username: process.env.ADMIN_USER, password: process.env.ADMIN_PASSWORD } });
  assert.strictEqual(r.status, 200);
  adminToken = r.data.token;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

async function api(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: 'Bearer ' + token } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

test('高-5：commissionPlanA 四项和≠1 被拒且不落库；合法比例可保存', async () => {
  const beforePlan = appDb.switches.get('commissionPlanA');
  const bad = await api('/api/admin/switches', {
    method: 'POST', token: adminToken,
    body: { key: 'commissionPlanA', value: { platform: 0.5, leader: 0.5, direct: 0.5, indirect: 0.5 } },
  });
  assert.strictEqual(bad.status, 400);
  assert.deepStrictEqual(appDb.switches.get('commissionPlanA'), beforePlan);
  const good = await api('/api/admin/switches', {
    method: 'POST', token: adminToken,
    body: { key: 'commissionPlanA', value: { platform: 0.02, leader: 0.08, direct: 0.70, indirect: 0.20 } },
  });
  assert.strictEqual(good.status, 200);
});

test('高-5：ratio>1 / 负数限额 / 非整数分 / 非布尔开关被拒', async () => {
  const cases = [
    { key: 'reserveDistributableRatio', value: 2 },
    { key: 'reserveDistributableRatio', value: -0.1 },
    { key: 'withdrawPerTxnLimitFen', value: -1 },
    { key: 'withdrawPerTxnLimitFen', value: 0 },
    { key: 'withdrawMinFen', value: 30.5 },
    { key: 'withdrawEnabled', value: 'yes' },
    { key: 'adRewardShareRate', value: 1.5 },
  ];
  for (const c of cases) {
    const r = await api('/api/admin/switches', { method: 'POST', token: adminToken, body: c });
    assert.strictEqual(r.status, 400, `${c.key}=${JSON.stringify(c.value)} 应被拒`);
  }
});

test('高-5：calcCommission 比例和>1 产生负平台份额时抛错，不再超发', () => {
  const plan = { platform: 0.5, leader: 0.5, direct: 0.5, indirect: 0.5 };
  assert.throws(() => commission.calcCommission(5715, plan, true), /负|比例|份额/);
  // 合法比例仍守恒
  const ok = commission.calcCommission(5715, { platform: 0.02, leader: 0.08, direct: 0.70, indirect: 0.20 }, true);
  assert.strictEqual(ok.platform + ok.direct + ok.indirect + ok.leader, 5715);
});

test('高-5：runQuarterPayout 在 ratio 被直写为 2 时入账前抛错，用户未得款、储备未扣', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  db.users.insert({ id: 'u1', nickname: 'u1' });
  require('./helpers/quarter-level')(db, 'u1');
  quarter.reserveDeposit(db, { source: 'trade_service_fee', fen: 100000, ref: 'seed' });
  db.orders.insert({ userId: 'u1', payType: 'WX_PAY', status: 'paid', paidFen: 600000, createdAt: '2026-02-01T00:00:00.000Z' });
  db.activitySnapshots.insert({ userId: 'u1', date: '2026-02-02', active: true });
  svc.runQuarterAssessment(db, { quarterLabel: '2026Q1' });
  db.switches.set('reserveDistributableRatio', 2); // 绕过路由校验的存量坏数据
  assert.throws(() => svc.runQuarterPayout(db, { quarterLabel: '2026Q1' }), /储备|比例|poolFen/);
  assert.strictEqual(db.dividendPayouts.all().length, 0);
  assert.strictEqual(quarter.reserveBalanceFen(db), 100000);
  assert.strictEqual(db.quarterPayouts.all().length, 0); // 不留 paying 卡死批次
});

test('高-5：提现拆笔遇非正单笔限额抛错而非死循环', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  db.users.insert({ id: 'u1', nickname: 'u1' });
  db.earnings.insert({ id: 'u1', balanceFen: 100000, frozenFen: 0 });
  const { request } = withdraw.applyWithdraw(db, { userId: 'u1', fen: 5000, idempotencyKey: 'k1' });
  db.switches.set('withdrawPerTxnLimitFen', -1); // 存量坏数据
  assert.throws(() => withdraw.approveWithdraw(db, { requestId: request.id, operator: 'admin' }), /限额|正整数/);
});
