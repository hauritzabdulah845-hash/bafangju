'use strict';
/**
 * 安全批第 7 项：启动合规断言 + 后台治理页只读展示。
 * 口径：基于 db.switches 生效值（库内值优先）校验方案 A 比例（平台10/直推70/
 * 间推20/团队长0）、间推开关关闭、方案 B 不生效（联盟双费率为 0）；
 * 偏离即审计告警 + 控制台警告、不阻断启动；合规时静默不落审计。
 */
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.WX_APPID = '';
process.env.WX_SECRET = '';
process.env.ADMIN_USER = 'admin';
process.env.ADMIN_PASSWORD = 'AdminPass12345';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const config = require('../src/domain/config');
const { createStore, audit } = require('../src/store');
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

function silentLogger() {
  const lines = [];
  return { lines, error: (...a) => lines.push(a.join(' ')), warn: (...a) => lines.push(a.join(' ')), log: () => {} };
}

test('第7项：合规默认生效值评估通过（方案A 10/70/20/0、间推关、方案B不生效）', () => {
  const r = config.evaluateCompliance(new Map(Object.entries(config.DEFAULTS)));
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.deviations, []);
  assert.deepStrictEqual(r.effective.commissionPlanA, { platform: 0.10, leader: 0, direct: 0.70, indirect: 0.20 });
  assert.strictEqual(r.effective.indirectReferralEnabled, false);
  assert.strictEqual(r.effective.commissionPlanBEffective, false);
});

test('第7项：生效值偏离逐项检出（旧方案A/间推开/联盟费率>0使方案B生效）', () => {
  const switches = new Map(Object.entries(config.DEFAULTS));
  // 模拟生产 DB 存量旧值：团队长 10% 的旧方案 A（代码默认已改、库内值优先）
  switches.set('commissionPlanA', { platform: 0.10, leader: 0.10, direct: 0.60, indirect: 0.20 });
  switches.set('indirectReferralEnabled', true);
  switches.set('couponServiceFeeRate', 0.03);
  const r = config.evaluateCompliance(switches);
  assert.strictEqual(r.ok, false);
  assert.deepStrictEqual(r.deviations.map((d) => d.key),
    ['commissionPlanA', 'indirectReferralEnabled', 'commissionPlanBEffective']);
  assert.strictEqual(r.effective.commissionPlanBEffective, true);
  assert.ok(r.deviations[0].message.includes('团队长'));
  // 普通对象形态同样可评估；方案缺失也算偏离而非抛错
  const r2 = config.evaluateCompliance({ indirectReferralEnabled: false });
  assert.strictEqual(r2.ok, false);
  assert.ok(r2.deviations.some((d) => d.key === 'commissionPlanA'));
});

test('第7项：启动断言合规时静默（不写审计、不刷警告）', () => {
  const store = createStore({});
  const logger = silentLogger();
  const beforeCount = store.auditLogs.length;
  const r = config.assertComplianceAtStartup(store, { audit, logger });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(store.auditLogs.length, beforeCount, '合规时不得写审计告警');
  assert.deepStrictEqual(logger.lines, []);
});

test('第7项：启动断言偏离时审计落账 + 控制台警告，且不抛错阻断启动', () => {
  const store = createStore({});
  store.switches.set('commissionPlanA', { platform: 0.10, leader: 0.10, direct: 0.60, indirect: 0.20 });
  store.switches.set('verificationServiceFeeRate', 0.05);
  const logger = silentLogger();
  let r;
  assert.doesNotThrow(() => { r = config.assertComplianceAtStartup(store, { audit, logger }); });
  assert.strictEqual(r.ok, false);
  const entries = store.auditLogs.slice(0).filter((e) => e.action === 'compliance.switch_deviation');
  assert.strictEqual(entries.length, 1, '偏离须写一条审计告警');
  const detail = JSON.parse(entries[0].detail);
  assert.deepStrictEqual(detail.deviations.map((d) => d.key), ['commissionPlanA', 'commissionPlanBEffective']);
  assert.strictEqual(detail.effective.commissionPlanA.leader, 0.10, '审计须带生效值而非代码默认');
  assert.ok(logger.lines.some((l) => l.includes('合规配置偏离')), '须有控制台警告');
  // 审计落账失败也不阻断启动
  const r2 = config.assertComplianceAtStartup(store, {
    audit: () => { throw new Error('audit down'); }, logger: silentLogger(),
  });
  assert.strictEqual(r2.ok, false);
});

test('第7项：后台开关接口附带 compliance 生效值评估（治理页只读展示数据源）', async () => {
  const login = await fetch(base + '/api/admin/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: process.env.ADMIN_USER, password: process.env.ADMIN_PASSWORD }),
  }).then((r) => r.json());
  const getSwitches = () => fetch(base + '/api/admin/switches', {
    headers: { authorization: 'Bearer ' + login.token },
  }).then((r) => r.json());

  const ok = await getSwitches();
  assert.strictEqual(ok.compliance.ok, true);
  assert.deepStrictEqual(ok.compliance.effective.commissionPlanA,
    { platform: 0.10, leader: 0, direct: 0.70, indirect: 0.20 });
  assert.strictEqual(ok.compliance.baseline.indirectReferralEnabled, false);

  const saved = db.switches.get('indirectReferralEnabled');
  try {
    db.switches.set('indirectReferralEnabled', true);
    const bad = await getSwitches();
    assert.strictEqual(bad.compliance.ok, false);
    assert.ok(bad.compliance.deviations.some((d) => d.key === 'indirectReferralEnabled'));
    assert.strictEqual(bad.compliance.effective.indirectReferralEnabled, true);
  } finally {
    db.switches.set('indirectReferralEnabled', saved);
  }
});

test('第7项：治理页含合规生效值只读卡片与渲染逻辑（偏离标红）', () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/admin.html'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, '../public/js/admin-governance.js'), 'utf8');
  assert.ok(html.includes('id="complianceView"'), 'admin.html 须有合规生效值容器');
  assert.ok(html.includes('分佣合规生效值（只读）'));
  assert.ok(js.includes('function renderCompliance'), '治理页须有合规渲染函数');
  assert.ok(js.includes('renderCompliance(sw && sw.compliance)'), 'loadSwitches 须渲染 compliance 数据');
  assert.ok(js.includes('偏离合规默认'), '偏离项须明确标注');
  assert.ok(js.includes('commissionPlanBEffective'), '须展示方案 B 是否生效');
});
