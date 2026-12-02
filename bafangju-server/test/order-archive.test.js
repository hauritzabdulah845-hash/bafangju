'use strict';
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.WX_APPID = '';
process.env.WX_SECRET = '';
process.env.ADMIN_USER = 'admin';
process.env.ADMIN_PASSWORD = 'TestAdminPwd2026';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { app, db } = require('../src/server');
const adminUsers = require('../src/domain/adminUsers');
let server, base, root, sub;
async function api(path, token, body) {
  const r = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, data: await r.json() };
}
before(async () => {
  server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`;
  root = (await api('/api/admin/login', null, { username: 'admin', password: 'TestAdminPwd2026' })).data.token;
  adminUsers.create(db, { username: 'orderop', password: 'Operator-2026-Xyzw', permissions: ['orders'], actor: 'admin' });
  sub = (await api('/api/admin/login', null, { username: 'orderop', password: 'Operator-2026-Xyzw' })).data.token;
  db.products.insert({ id: 'archive-prod', name: '归档测试商品' });
  for (const [id, status] of [['a', 'done'], ['b', 'cancelled'], ['c', 'paid'], ['d', 'refunded']]) db.orders.insert({ id: `archive-${id}`, productId: 'archive-prod', status, payType: 'WX_PAY', priceFen: 100, paidFen: 100, createdAt: '2026-01-01' });
});
after(async () => { if (server) await new Promise((r) => server.close(r)); });

test('总账号归档、筛选、恢复和测试标记，保留订单与审计', async () => {
  const endpoint = '/api/admin/orders/organize';
  const req = { orderIds: ['archive-a', 'archive-b'], action: 'archive', reason: '整理历史订单' };
  assert.equal((await api(endpoint, null, req)).status, 401);
  assert.equal((await api(endpoint, sub, req)).status, 403);
  assert.equal((await api(endpoint, root, { ...req, reason: '' })).status, 400);
  assert.equal((await api(endpoint, root, { ...req, orderIds: ['archive-a', 'archive-c'] })).status, 400);
  assert.equal(db.orders.get('archive-a').adminArchivedAt, undefined);
  assert.equal((await api(endpoint, root, req)).data.count, 2);
  const active = (await api('/api/admin/orders?archive=active&keyword=archive-', root)).data;
  assert.deepEqual(active.map((o) => o.id).sort(), ['archive-c', 'archive-d']);
  const archived = (await api('/api/admin/orders?archive=archived&keyword=archive-', root)).data;
  assert.deepEqual(archived.map((o) => o.id).sort(), ['archive-a', 'archive-b']);
  assert.equal(db.orders.get('archive-a').status, 'done');
  assert.ok(db.auditLogs.items.some((x) => x.action === 'order.archive' && x.actor === 'admin'));
  await api(endpoint, root, { orderIds: ['archive-a'], action: 'mark_test', reason: '核实为测试' });
  assert.deepEqual((await api('/api/admin/orders?archive=all&test=test', root)).data.map((o) => o.id), ['archive-a']);
  await api(endpoint, root, { orderIds: ['archive-a'], action: 'restore', reason: '恢复查看' });
  assert.equal(db.orders.get('archive-a').adminArchivedAt, null);
  await api(endpoint, root, { orderIds: ['archive-a'], action: 'unmark_test', reason: '更正' });
  assert.equal(db.orders.get('archive-a').adminTestOrder, false);
});

test('退款、售后及异常阻止归档，已归档订单出现风险重新进入日常列表', async () => {
  const endpoint = '/api/admin/orders/organize';
  const req = { orderIds: ['archive-d'], action: 'archive', reason: '整理' };
  db.orders.update('archive-d', { refundStatus: 'PROCESSING' });
  assert.equal((await api(endpoint, root, req)).status, 400);
  db.orders.update('archive-d', { refundStatus: '', afterSaleStatus: 'applying' });
  assert.equal((await api(endpoint, root, req)).status, 400);
  db.orders.update('archive-d', { afterSaleStatus: '' });
  db.refundAnomalies.insert({ id: 'anomaly-archive', orderId: 'archive-d', status: 'open' });
  assert.equal((await api(endpoint, root, req)).status, 400);
  db.refundAnomalies.update('anomaly-archive', { status: 'closed' });
  assert.equal((await api(endpoint, root, req)).status, 200);
  db.orders.update('archive-d', { afterSaleStatus: 'applying' });
  const active = (await api('/api/admin/orders?archive=active&keyword=archive-d', root)).data;
  assert.equal(active.length, 1);
  assert.equal(active[0].adminEffectivelyArchived, false);
  assert.equal((await api('/api/admin/orders?archive=archived&keyword=archive-d', root)).data.length, 0);
});
