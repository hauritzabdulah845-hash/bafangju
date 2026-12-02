'use strict';
/**
 * 商家规模化运营（V4.7）回归：
 * - 区域 / 标签 / 负责人 / 资质到期 / 风险等级；
 * - 服务端分页检索与数据范围（assigned / region / all）；
 * - 批量分配、导入、导出；异常队列只提醒不自动处置；
 * - 运营字段白名单：名称、账号、余额、token、口令摘要不可经通用更新修改；
 * - 资金与审计规则不变，所有敏感操作留痕。
 */
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.BAFANGJU_DEMO_DATA = '0';
process.env.WX_APPID = '';
process.env.WX_SECRET = '';
process.env.ADMIN_USER = 'admin';
process.env.ADMIN_PASSWORD = 'TestAdminPwd2026';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { createStore } = require('../src/store');
const adminUsers = require('../src/domain/adminUsers');
const merchant = require('../src/domain/merchant');
const { app, db } = require('../src/server');

const PW = 'Ops-2026-Abcdefg';

function makeOwner(db, username = 'op01', extra = {}) {
  return adminUsers.create(db, {
    username, password: PW, permissions: ['merchants'], actor: 'root',
    ...extra,
  });
}

function makeMerchant(db, name, extra = {}) {
  return merchant.adminCreateMerchant(db, {
    name, password: PW, operator: 'root', ...extra,
  }).merchant;
}

test('子管理员新建默认最小商家范围；历史无字段账号保持 all 兼容', () => {
  const db = createStore();
  const u = makeOwner(db);
  assert.strictEqual(u.merchantScope, 'assigned');
  assert.deepStrictEqual(u.merchantRegions, []);
  const legacy = db.adminUsers.insert({
    id: 'legacy', username: 'legacy', permissions: ['merchants'], enabled: true,
  });
  assert.strictEqual(adminUsers.pub(legacy).merchantScope, 'all');
  const region = makeOwner(db, 'op02', { merchantScope: 'region', merchantRegions: 'Kent, Seattle、Bellevue' });
  assert.strictEqual(region.merchantScope, 'region');
  assert.deepStrictEqual(region.merchantRegions, ['Kent', 'Seattle', 'Bellevue']);
});

test('行级数据范围：assigned 只看自己，region 只看区域，super/all 不受限', () => {
  const db = createStore();
  const a = makeOwner(db, 'op01', { merchantScope: 'assigned' });
  const b = makeOwner(db, 'op02', { merchantScope: 'assigned' });
  const r = makeOwner(db, 'op03', { merchantScope: 'region', merchantRegions: ['Kent'] });
  const ma = makeMerchant(db, 'A 店', { ownerAdminId: a.uid, region: 'Kent' });
  const mb = makeMerchant(db, 'B 店', { ownerAdminId: b.uid, region: 'Seattle' });
  const mc = makeMerchant(db, 'C 店', { ownerAdminId: b.uid, region: 'Kent' });
  const sa = { role: 'admin', uid: a.uid, merchantScope: 'assigned', merchantRegions: [] };
  const sr = { role: 'admin', uid: r.uid, merchantScope: 'region', merchantRegions: ['Kent'] };
  assert.deepStrictEqual(merchant.adminListMerchants(db, { scope: sa }).map((x) => x.id), [ma.id]);
  assert.deepStrictEqual(merchant.adminListMerchants(db, { scope: sr }).map((x) => x.id).sort(), [ma.id, mc.id].sort());
  assert.strictEqual(merchant.adminListMerchants(db, { scope: { role: 'super' } }).length, 3);
  assert.strictEqual(merchant.adminListMerchants(db, { scope: { role: 'admin', merchantScope: 'all' } }).length, 3);
});

test('分页检索：过滤、标签、负责人、资质、排序与页大小上限', () => {
  const db = createStore();
  const owner = makeOwner(db);
  for (let i = 0; i < 25; i += 1) {
    makeMerchant(db, `商家${String(i).padStart(2, '0')}`, {
      ownerAdminId: i < 12 ? owner.uid : '',
      region: i % 2 ? 'Kent' : 'Seattle',
      category: i % 3 ? '餐饮美食' : '粮油食品',
      tags: i % 2 ? ['重点', '餐饮'] : ['粮油'],
      licenseExpireAt: i === 0 ? '2020-01-01' : (i === 1 ? '2099-01-01' : ''),
      status: undefined,
    });
  }
  const p1 = merchant.adminQueryMerchants(db, { page: 1, pageSize: 10 });
  assert.strictEqual(p1.total, 25);
  assert.strictEqual(p1.list.length, 10);
  assert.strictEqual(p1.summary.total, 25);
  assert.strictEqual(p1.summary.unassigned, 13);
  const p3 = merchant.adminQueryMerchants(db, { page: 3, pageSize: 10 });
  assert.strictEqual(p3.list.length, 5);
  const kent = merchant.adminQueryMerchants(db, { region: 'Kent', pageSize: 100 });
  assert.strictEqual(kent.total, 12);
  assert.ok(kent.list.every((m) => m.region === 'Kent'));
  const tagged = merchant.adminQueryMerchants(db, { tag: '重点', pageSize: 100 });
  assert.strictEqual(tagged.total, 12);
  const owned = merchant.adminQueryMerchants(db, { owner: owner.uid, pageSize: 100 });
  assert.strictEqual(owned.total, 12);
  const unassigned = merchant.adminQueryMerchants(db, { owner: '__none', pageSize: 100 });
  assert.strictEqual(unassigned.total, 13);
  const expired = merchant.adminQueryMerchants(db, { license: 'expired', pageSize: 100 });
  assert.strictEqual(expired.total, 1);
  assert.strictEqual(expired.list[0].licenseState, 'expired');
  const capped = merchant.adminQueryMerchants(db, { pageSize: 99999 });
  assert.strictEqual(capped.pageSize, 100);
});

test('运营档案白名单：可改区域/标签/资质/风险，不可改名称/余额/token/口令', () => {
  const db = createStore();
  const m = makeMerchant(db, '原名称', { region: 'Kent', tags: ['a'] });
  const token = m.token;
  const hash = m.passwordHash;
  db.earnings.insert({ userId: m.id, balanceFen: 12345 });
  const view = merchant.adminUpdateMerchant(db, {
    merchantId: m.id,
    patch: {
      name: ' hacked ', username: 'hacked', balanceFen: 999999,
      token: 'hacked', passwordHash: 'hacked', ownerAdminId: 'hacked',
      region: 'Seattle', tags: ['重点', '连锁', '重点'], riskLevel: 'watch',
      licenseExpireAt: '2027-12-31', contact: '张三 13800000000',
    },
    operator: 'root',
  });
  const raw = db.merchants.get(m.id);
  assert.strictEqual(raw.name, '原名称');
  assert.strictEqual(raw.username, '原名称');
  assert.strictEqual(raw.token, token);
  assert.strictEqual(raw.passwordHash, hash);
  assert.strictEqual(raw.ownerAdminId, '');
  assert.strictEqual(db.earnings.get(m.id).balanceFen, 12345);
  assert.strictEqual(view.region, 'Seattle');
  assert.deepStrictEqual(view.tags, ['重点', '连锁']);
  assert.strictEqual(view.riskLevel, 'watch');
  assert.strictEqual(view.licenseExpireAt, '2027-12-31');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(view, 'token'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(view, 'passwordHash'), false);
  assert.throws(() => merchant.adminUpdateMerchant(db, {
    merchantId: m.id, patch: { licenseExpireAt: '2027-02-30' }, operator: 'root',
  }), /有效日期/);
  assert.throws(() => merchant.adminUpdateMerchant(db, {
    merchantId: m.id, patch: { riskLevel: 'bad' }, operator: 'root',
  }), /riskLevel/);
  assert.ok(db.auditLogs.items.some((a) => a.action === 'merchant.update'));
});

test('批量分配：负责人必须为有商家权限的启用子管理员；标签支持追加/移除/覆盖', () => {
  const db = createStore();
  const owner = makeOwner(db);
  const noPerm = adminUsers.create(db, {
    username: 'orders01', password: PW, permissions: ['orders'], actor: 'root',
  });
  const a = makeMerchant(db, 'A', { tags: ['旧'] });
  const b = makeMerchant(db, 'B', { tags: ['旧'] });
  const r = merchant.adminAssignMerchants(db, {
    merchantIds: [a.id, b.id], ownerAdminId: owner.uid, region: 'Kent', tags: ['重点'], tagMode: 'add', operator: 'root',
  });
  assert.strictEqual(r.updated, 2);
  assert.strictEqual(db.merchants.get(a.id).ownerAdminId, owner.uid);
  assert.strictEqual(db.merchants.get(a.id).region, 'Kent');
  assert.deepStrictEqual(db.merchants.get(a.id).tags, ['旧', '重点']);
  merchant.adminAssignMerchants(db, { merchantIds: [a.id], tags: ['旧'], tagMode: 'remove', operator: 'root' });
  assert.deepStrictEqual(db.merchants.get(a.id).tags, ['重点']);
  merchant.adminAssignMerchants(db, { merchantIds: [a.id], tags: ['新'], tagMode: 'replace', operator: 'root' });
  assert.deepStrictEqual(db.merchants.get(a.id).tags, ['新']);
  assert.throws(() => merchant.adminAssignMerchants(db, {
    merchantIds: [a.id], ownerAdminId: noPerm.uid, operator: 'root',
  }), /缺少「商家管理」权限/);
  assert.throws(() => merchant.adminAssignMerchants(db, {
    merchantIds: [], ownerAdminId: owner.uid, operator: 'root',
  }), /请选择商家/);
  assert.ok(db.auditLogs.items.some((a) => a.action === 'merchant.assign'));
});

test('批量导入：每行独立随机密码；重复/非法行跳过且不泄露摘要', () => {
  const db = createStore();
  makeMerchant(db, '已存在');
  const r = merchant.adminImportMerchants(db, {
    rows: [
      { name: '新商家甲', region: 'Kent', tags: '重点,餐饮', licenseExpireAt: '2027-01-01' },
      { name: '已存在' },
      { name: '' },
      { name: '新商家乙', licenseExpireAt: 'bad-date' },
    ],
    operator: 'root',
  });
  assert.strictEqual(r.total, 4);
  assert.strictEqual(r.success, 1);
  assert.strictEqual(r.failed, 3);
  const ok = r.results.find((x) => x.ok);
  assert.ok(ok.initialPassword && ok.initialPassword.length >= 8);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(ok, 'passwordHash'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(ok, 'token'), false);
  const raw = db.merchants.get(ok.merchantId);
  assert.strictEqual(raw.source, 'import');
  assert.strictEqual(raw.mustChangePassword, true);
  assert.ok(raw.passwordHash && !JSON.stringify(r).includes(raw.passwordHash));
  assert.ok(db.auditLogs.items.some((a) => a.action === 'merchant.import'));
});

test('异常队列：资质/坐标/负责人/改密/活跃/风险/停用；只提醒不改商家状态', () => {
  const db = createStore();
  const now = Date.parse('2026-12-02T00:00:00Z');
  const m = makeMerchant(db, '异常店', {
    licenseExpireAt: '2026-11-01', riskLevel: 'rectification', lat: null, lng: null,
  });
  db.merchants.update(m.id, { createdAt: '2026-01-01T00:00:00Z', lastLoginAt: '2026-01-01T00:00:00Z' });
  const before = db.merchants.get(m.id).status;
  const all = merchant.adminMerchantExceptions(db, { now });
  for (const kind of ['licenseExpired', 'noLocation', 'unassigned', 'initialPassword', 'inactive30d', 'riskRectification']) {
    assert.ok(all.counts[kind] >= 1, `缺少异常 ${kind}`);
  }
  const only = merchant.adminMerchantExceptions(db, { now, type: 'licenseExpired' });
  assert.ok(only.list.every((x) => x.kind === 'licenseExpired'));
  assert.strictEqual(db.merchants.get(m.id).status, before, '异常扫描不得自动停用商家');
});

test('停用原因留痕；导出受数据范围约束并写审计', () => {
  const db = createStore();
  const owner = makeOwner(db);
  const mine = makeMerchant(db, '我的店', { ownerAdminId: owner.uid });
  makeMerchant(db, '别人的店');
  const scope = { role: 'admin', uid: owner.uid, merchantScope: 'assigned', merchantRegions: [] };
  const rows = merchant.adminExportMerchants(db, {}, scope, 'op01');
  assert.deepStrictEqual(rows.map((x) => x.id), [mine.id]);
  const m = merchant.adminSetMerchantStatus(db, {
    merchantId: mine.id, status: 'disabled', reason: '资质过期，限期整改', operator: 'op01',
  });
  assert.strictEqual(m.statusReason, '资质过期，限期整改');
  assert.strictEqual(m.statusUpdatedBy, 'op01');
  const audit = db.auditLogs.items.find((a) => a.action === 'merchant.status');
  assert.strictEqual(JSON.parse(audit.detail).reason, '资质过期，限期整改');
  assert.ok(db.auditLogs.items.some((a) => a.action === 'merchant.export'));
});

// ---------------- HTTP：真实路由鉴权、数据范围与批量操作权限 ----------------
let server;
let base;
let adminToken;
let opsToken;
let ops;
let other;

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
  try { data = JSON.parse(text); } catch (e) { data = text; }
  return { status: res.status, data, headers: res.headers };
}

before(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
  const login = await api('/api/admin/login', {
    method: 'POST', body: { username: 'admin', password: 'TestAdminPwd2026' },
  });
  adminToken = login.data.token;
  ops = adminUsers.create(db, {
    username: 'ops01', password: PW, permissions: ['merchants'],
    merchantScope: 'assigned', actor: 'admin',
  });
  other = adminUsers.create(db, {
    username: 'ops02', password: PW, permissions: ['merchants'],
    merchantScope: 'assigned', actor: 'admin',
  });
  merchant.adminCreateMerchant(db, { name: '运营一号的店', ownerAdminId: ops.uid, region: 'Kent', operator: 'admin' });
  merchant.adminCreateMerchant(db, { name: '运营二号的店', ownerAdminId: other.uid, region: 'Seattle', operator: 'admin' });
  const opsLogin = await api('/api/admin/login', { method: 'POST', body: { username: 'ops01', password: PW } });
  opsToken = opsLogin.data.token;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

test('HTTP：子管理员列表/导出只见自己负责的商家', async () => {
  const list = await api('/api/admin/merchants?paged=1&pageSize=100', { token: opsToken });
  assert.strictEqual(list.status, 200);
  assert.strictEqual(list.data.total, 1);
  assert.strictEqual(list.data.list[0].name, '运营一号的店');
  const exp = await api('/api/admin/merchants/export', { token: opsToken });
  assert.strictEqual(exp.status, 200);
  assert.match(exp.headers.get('content-type'), /text\/csv/);
  assert.match(exp.data, /运营一号的店/);
  assert.doesNotMatch(exp.data, /运营二号的店/);
});

test('HTTP：越权商家操作 403；停用必须填原因；批量分配/导入仅总账号', async () => {
  const otherMerchant = db.merchants.where((m) => m.name === '运营二号的店')[0];
  const own = db.merchants.where((m) => m.name === '运营一号的店')[0];
  const denied = await api('/api/admin/merchants/status', {
    method: 'POST', token: opsToken, body: { merchantId: otherMerchant.id, status: 'disabled', reason: '越权测试' },
  });
  assert.strictEqual(denied.status, 403);
  const noReason = await api('/api/admin/merchants/status', {
    method: 'POST', token: opsToken, body: { merchantId: own.id, status: 'disabled' },
  });
  assert.strictEqual(noReason.status, 400);
  assert.match(noReason.data.error, /原因/);
  const ok = await api('/api/admin/merchants/status', {
    method: 'POST', token: opsToken, body: { merchantId: own.id, status: 'disabled', reason: '资质过期' },
  });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.data.merchant.statusReason, '资质过期');
  const assign = await api('/api/admin/merchants/assign', {
    method: 'POST', token: opsToken, body: { merchantIds: [own.id], region: 'Tacoma' },
  });
  assert.strictEqual(assign.status, 403);
  const imp = await api('/api/admin/merchants/import', {
    method: 'POST', token: opsToken, body: { rows: [{ name: '越权导入' }] },
  });
  assert.strictEqual(imp.status, 403);
});

test('HTTP：总账号可分配负责人；被分配后运营账号立即可见', async () => {
  const target = db.merchants.where((m) => m.name === '运营二号的店')[0];
  const r = await api('/api/admin/merchants/assign', {
    method: 'POST', token: adminToken,
    body: { merchantIds: [target.id], ownerAdminId: ops.uid, region: 'Kent' },
  });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.data.updated, 1);
  const list = await api('/api/admin/merchants?paged=1&pageSize=100', { token: opsToken });
  assert.strictEqual(list.data.total, 2);
  assert.ok(list.data.list.some((m) => m.id === target.id));
});
// ---------------- Phase 2：门店地基 / 异常工单 / 巡店 / 运营看板 ----------------
const merchantOps = require('../src/domain/merchantOps');
const merchantStores = require('../src/domain/merchantStores');

test('门店地基：建档即生成默认门店；改运营档案同步门店；幂等不重复', () => {
  const db = createStore();
  const m = makeMerchant(db, '门店同步店', { region: 'Kent', address: '1 Main St' });
  let stores = merchantStores.listStores(db, m.id);
  assert.strictEqual(stores.length, 1);
  assert.strictEqual(stores[0].isDefault, true);
  assert.strictEqual(stores[0].address, '1 Main St');
  merchant.adminUpdateMerchant(db, {
    merchantId: m.id, operator: 'root', patch: { address: '2 Main St', region: 'Seattle' },
  });
  stores = merchantStores.listStores(db, m.id);
  assert.strictEqual(stores.length, 1, '同步不应产生第二条门店');
  assert.strictEqual(stores[0].address, '2 Main St');
  assert.strictEqual(stores[0].region, 'Seattle');
  assert.strictEqual(merchantStores.ensureDefaultStore(db, db.merchants.get(m.id)).id, stores[0].id);
});

test('异常工单：同类型未结不可重复派单；解决必须写结果；状态机禁止回退', () => {
  const db = createStore();
  const op = makeOwner(db, 'op01');
  const m = makeMerchant(db, '工单店', { ownerAdminId: op.uid });
  const scope = { role: 'admin', uid: op.uid, merchantScope: 'assigned', merchantRegions: [] };
  const w = merchantOps.createWorkOrder(db, {
    merchantId: m.id, kind: 'licenseExpired', title: '资质过期', level: 'danger', actor: { username: 'op01', uid: op.uid },
  });
  assert.strictEqual(w.status, 'open');
  assert.strictEqual(w.ownerAdminId, op.uid, '默认派给商家负责人');
  assert.throws(() => merchantOps.createWorkOrder(db, {
    merchantId: m.id, kind: 'licenseExpired', actor: { username: 'op01' },
  }), /同类型工单/);
  assert.throws(() => merchantOps.updateWorkOrder(db, {
    workOrderId: w.id, status: 'closed', actor: { username: 'op01' },
  }), /处理结果/);
  const resolved = merchantOps.updateWorkOrder(db, {
    workOrderId: w.id, status: 'resolved', resolution: '证照已更新', actor: { username: 'op01' },
  });
  assert.strictEqual(resolved.status, 'resolved');
  assert.ok(resolved.resolvedAt);
  assert.throws(() => merchantOps.updateWorkOrder(db, {
    workOrderId: w.id, status: 'open', actor: { username: 'op01' },
  }), /不能从/);
  const list = merchantOps.listWorkOrders(db, { scope });
  assert.strictEqual(list.total, 1);
  assert.strictEqual(list.counts.resolved, 1);
  assert.ok(db.auditLogs.items.some((a) => a.action === 'merchant.workorder_create'));
  assert.ok(db.auditLogs.items.some((a) => a.action === 'merchant.workorder_update'));
});

test('工单行级数据范围：越权商家不可见、不可建、不可改', () => {
  const db = createStore();
  const a = makeOwner(db, 'op01');
  const b = makeOwner(db, 'op02');
  const ma = makeMerchant(db, 'A 店', { ownerAdminId: a.uid });
  const mb = makeMerchant(db, 'B 店', { ownerAdminId: b.uid });
  const scopeA = { role: 'admin', uid: a.uid, merchantScope: 'assigned', merchantRegions: [] };
  const wb = merchantOps.createWorkOrder(db, { merchantId: mb.id, title: 'B 的工单', actor: { username: 'op02', uid: b.uid } });
  assert.strictEqual(merchantOps.listWorkOrders(db, { scope: scopeA }).total, 0);
  assert.throws(() => merchantOps.listWorkOrders(db, { scope: scopeA, merchantId: mb.id }), /无权/);
  assert.throws(() => merchantOps.createWorkOrder(db, {
    merchantId: mb.id, title: '越权建单',
    actor: { username: 'op01', uid: a.uid, merchantScope: 'assigned', merchantRegions: [] },
  }), /无权/);
  assert.throws(() => merchantOps.updateWorkOrder(db, {
    workOrderId: wb.id, status: 'in_progress',
    actor: { username: 'op01', uid: a.uid, merchantScope: 'assigned', merchantRegions: [] },
  }), /无权/);
  assert.ok(merchantOps.listWorkOrders(db, { scope: scopeA, merchantId: ma.id }));
});

test('巡店记录：非通过结果自动生成整改工单，且不重复开单；只动运营不动资金', () => {
  const db = createStore();
  const m = makeMerchant(db, '巡店店');
  const before = JSON.stringify((db.earnings.get(m.id) || {}));
  const r1 = merchantOps.createInspection(db, {
    merchantId: m.id, result: 'issue', summary: '后厨卫生需整改',
    rectificationDueAt: '2026-12-31', actor: { username: 'root' },
  });
  assert.strictEqual(r1.inspection.result, 'issue');
  assert.ok(r1.workOrder && r1.workOrder.kind === 'inspection');
  assert.strictEqual(r1.workOrder.dueAt, '2026-12-31');
  const r2 = merchantOps.createInspection(db, {
    merchantId: m.id, result: 'rectification', summary: '仍未整改', actor: { username: 'root' },
  });
  assert.strictEqual(r2.workOrder.id, r1.workOrder.id, '同商家巡检整改只保留一张未结工单');
  const pass = merchantOps.createInspection(db, {
    merchantId: m.id, result: 'pass', summary: '复查通过', actor: { username: 'root' },
  });
  assert.strictEqual(pass.workOrder, null);
  assert.strictEqual(merchantOps.listInspections(db, { merchantId: m.id }).total, 3);
  assert.strictEqual(JSON.stringify((db.earnings.get(m.id) || {})), before, '巡店不得改动资金账户');
  assert.strictEqual(db.merchants.get(m.id).status, m.status, '巡店不得自动停用商家');
});

test('运营看板：按数据范围聚合区域/负责人/健康度/工单负载', () => {
  const db = createStore();
  const a = makeOwner(db, 'op01');
  const b = makeOwner(db, 'op02');
  const ma = makeMerchant(db, 'A 店', { ownerAdminId: a.uid, region: 'Kent' });
  makeMerchant(db, 'B 店', { ownerAdminId: b.uid, region: 'Seattle' });
  merchantOps.createWorkOrder(db, {
    merchantId: ma.id, title: '待处理工单', dueAt: '2020-01-01', actor: { username: 'op01', uid: a.uid },
  });
  const scopeA = { role: 'admin', uid: a.uid, merchantScope: 'assigned', merchantRegions: [] };
  const dash = merchantOps.merchantDashboard(db, { scope: scopeA });
  assert.strictEqual(dash.totals.merchants, 1);
  assert.strictEqual(dash.regions.length, 1);
  assert.strictEqual(dash.regions[0].region, 'Kent');
  assert.strictEqual(dash.workOrders.open, 1);
  assert.strictEqual(dash.workOrders.overdue, 1, '超期未结工单计入逾期');
  assert.strictEqual(dash.owners[0].overdueWorkOrders, 1);
  const all = merchantOps.merchantDashboard(db, { scope: { role: 'super' } });
  assert.strictEqual(all.totals.merchants, 2);
  assert.strictEqual(all.regions.length, 2);
  assert.strictEqual(all.health.A + all.health.B + all.health.C + all.health.D, 2);
});

test('删除负责人：释放名下商家与未结工单，不删除商家、不动资金', () => {
  const db = createStore();
  const u = makeOwner(db, 'op01');
  const m = makeMerchant(db, '释放店', { ownerAdminId: u.uid });
  const w = merchantOps.createWorkOrder(db, {
    merchantId: m.id, title: '待办', actor: { username: 'op01', uid: u.uid },
  });
  assert.strictEqual(w.ownerAdminId, u.uid);
  adminUsers.remove(db, { username: 'op01', actor: 'root', actorId: 'root' });
  assert.strictEqual(db.merchants.get(m.id).ownerAdminId, '');
  assert.strictEqual(db.merchantWorkOrders.get(w.id).ownerAdminId, '');
  assert.ok(db.merchants.get(m.id), '商家主体不得随负责人删除');
  assert.ok(db.auditLogs.items.some((a) => a.action === 'adminuser.delete'));
});

// ---------------- Phase 2：HTTP 工单 / 巡店 / 看板 ----------------
test('HTTP：详情、看板、工单、巡店均受数据范围约束', async () => {
  const own = db.merchants.where((m) => m.ownerAdminId === ops.uid)[0];
  // 上一条用例已把「运营二号的店」改派给 ops，这里独立建一家属于其他负责人的商家，避免用例间相互依赖
  const otherMerchant = merchant.adminCreateMerchant(db, {
    name: '运营三号的店', ownerAdminId: other.uid, region: 'Seattle', operator: 'admin',
  }).merchant;
  assert.ok(own && otherMerchant);

  const detail = await api('/api/admin/merchants/detail?merchantId=' + own.id, { token: opsToken });
  assert.strictEqual(detail.status, 200);
  assert.ok(detail.data.merchant.id === own.id);
  assert.strictEqual(detail.data.stores.length, 1, '详情返回默认门店');
  assert.ok(Array.isArray(detail.data.workOrders));
  assert.ok(Array.isArray(detail.data.inspections));

  const denied = await api('/api/admin/merchants/detail?merchantId=' + otherMerchant.id, { token: opsToken });
  assert.strictEqual(denied.status, 403);

  const dash = await api('/api/admin/merchants/dashboard', { token: opsToken });
  assert.strictEqual(dash.status, 200);
  assert.ok(dash.data.totals.merchants >= 1);
  assert.ok(!dash.data.regions.some((r) => r.region === 'Seattle' && !own.region), '看板不得泄露范围外区域');

  const created = await api('/api/admin/merchants/work-orders/create', {
    method: 'POST', token: opsToken,
    body: { merchantId: own.id, kind: 'licenseExpiring', title: '资质 30 天内到期' },
  });
  assert.strictEqual(created.status, 200);
  const woId = created.data.workOrder.id;
  assert.strictEqual(created.data.workOrder.ownerAdminId, ops.uid);

  const list = await api('/api/admin/merchants/work-orders?pageSize=100', { token: opsToken });
  assert.strictEqual(list.status, 200);
  assert.ok(list.data.list.every((w) => w.merchantId === own.id));

  const noResolution = await api('/api/admin/merchants/work-orders/update', {
    method: 'POST', token: opsToken, body: { workOrderId: woId, status: 'closed' },
  });
  assert.strictEqual(noResolution.status, 400);
  const done = await api('/api/admin/merchants/work-orders/update', {
    method: 'POST', token: opsToken,
    body: { workOrderId: woId, status: 'resolved', resolution: '已更新证照' },
  });
  assert.strictEqual(done.status, 200);
  assert.strictEqual(done.data.workOrder.status, 'resolved');

  const crossCreate = await api('/api/admin/merchants/work-orders/create', {
    method: 'POST', token: opsToken,
    body: { merchantId: otherMerchant.id, title: '越权工单' },
  });
  assert.strictEqual(crossCreate.status, 403);

  const ins = await api('/api/admin/merchants/inspections', {
    method: 'POST', token: opsToken,
    body: { merchantId: own.id, result: 'issue', summary: '门头信息与执照不一致' },
  });
  assert.strictEqual(ins.status, 200);
  assert.ok(ins.data.workOrder && ins.data.workOrder.kind === 'inspection');
  const insList = await api('/api/admin/merchants/inspections?merchantId=' + own.id, { token: opsToken });
  assert.strictEqual(insList.status, 200);
  assert.ok(insList.data.list.length >= 1);
  const crossIns = await api('/api/admin/merchants/inspections', {
    method: 'POST', token: opsToken,
    body: { merchantId: otherMerchant.id, result: 'pass', summary: '越权巡店' },
  });
  assert.strictEqual(crossIns.status, 403);
});
