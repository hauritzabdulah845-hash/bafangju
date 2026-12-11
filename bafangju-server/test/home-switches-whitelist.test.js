'use strict';
/**
 * 致命-1 回归：/api/home 未鉴权下发全部 switches，含明文 AppSecret（db.switches.wxmp）。
 * 修复口径：/api/home 只白名单下发前端渲染所需布尔开关；后台改读鉴权接口 GET /api/admin/switches，
 * 且该接口也不下发 wxmp 密钥（小程序码配置有独立脱敏接口）。
 */
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.WX_APPID = '';
process.env.WX_SECRET = '';
process.env.ADMIN_USER = 'admin';
process.env.ADMIN_PASSWORD = 'HomeWhitelistAdminPwd2026';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { app, db } = require('../src/server');

let server;
let base;

before(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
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
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { /* keep null */ }
  return { status: res.status, data, text };
}

test('致命-1：/api/home 未登录不得泄漏 wxmp AppSecret，switches 只下发白名单布尔开关', async () => {
  db.switches.set('wxmp', { appid: 'wxTestAppId123456', secret: 'SUPER_SECRET_VALUE_42' });

  const home = await api('/api/home');
  assert.strictEqual(home.status, 200);
  assert.ok(!home.text.includes('SUPER_SECRET_VALUE_42'), '响应体不得包含 AppSecret 明文');
  assert.ok(!home.text.includes('wxTestAppId123456'), '响应体不得包含 wxmp appid');
  assert.ok(!('wxmp' in (home.data.switches || {})), 'switches 不得含 wxmp');
  // 白名单外数值/对象开关也不下发（分佣比例、限额等属内部配置）
  for (const k of ['commissionPlanA', 'commissionPlanB', 'withdrawMinFen', 'reserveDistributableRatio', 'quarterWeights']) {
    assert.ok(!(k in (home.data.switches || {})), `switches 不得含内部配置 ${k}`);
  }
  // 前端渲染所需布尔开关仍在
  assert.strictEqual(typeof home.data.switches.withdrawEnabled, 'boolean');
  assert.strictEqual(home.data.downgrade, false);
});

test('致命-1：GET /api/admin/switches 需管理员鉴权，且不下发 wxmp 密钥', async () => {
  const anon = await api('/api/admin/switches');
  assert.strictEqual(anon.status, 401);

  const admin = await api('/api/admin/login', { method: 'POST', body: { username: process.env.ADMIN_USER, password: process.env.ADMIN_PASSWORD } });
  assert.strictEqual(admin.status, 200);

  const r = await api('/api/admin/switches', { token: admin.data.token });
  assert.strictEqual(r.status, 200);
  assert.ok(!r.text.includes('SUPER_SECRET_VALUE_42'), '后台开关接口也不得下发 AppSecret 明文');
  assert.ok(!('wxmp' in (r.data.switches || {})), 'switches 不得含 wxmp');
  // 后台治理页所需的数值参数仍可读
  assert.strictEqual(typeof r.data.switches.adRewardWithdrawMinFen, 'number');
  assert.strictEqual(typeof r.data.switches.withdrawEnabled, 'boolean');
});


test('历史审核开关被忽略且不可重新配置，兼容旧客户端不再隐藏功能', async () => {
  db.switches.set('auditDowngrade', true);
  const home = await api('/api/home');
  assert.strictEqual(home.data.downgrade, false);
  assert.ok(!('auditDowngrade' in home.data.switches));
  const admin = await api('/api/admin/login', { method: 'POST', body: { username: process.env.ADMIN_USER, password: process.env.ADMIN_PASSWORD } });
  const token = admin.data.token;
  assert.ok(!('auditDowngrade' in (await api('/api/admin/switches', { token })).data.switches));
  assert.strictEqual((await api('/api/admin/switches', { method: 'POST', token, body: { key: 'auditDowngrade', value: false } })).status, 400);
  assert.strictEqual(db.switches.get('auditDowngrade'), true); // 历史值保留，不作数据库迁移
});
