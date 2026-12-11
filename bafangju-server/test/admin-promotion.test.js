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
const adminPromotion = require('../src/domain/adminPromotion');
let server, base, token;

before(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
  const r = await fetch(base + '/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'TestAdminPwd2026' }) });
  token = (await r.json()).token;
});
after(async () => { await new Promise((resolve) => server.close(resolve)); });

test('推广关系仅允许总账号访问，且不泄露用户敏感字段', async () => {
  db.users.insert({ id: 'p100', nickname: '推广者', inviteCode: 'ABC234', realnameName: '张三', realnameMasked: '身份证号', phone: '13800000000' });
  db.users.insert({ id: 'p101', nickname: '成员一', directUserId: 'p100', boundAt: '2026-12-01T01:02:03Z' });
  db.users.insert({ id: 'p102', nickname: '成员二', directUserId: 'p100' });
  db.users.insert({ id: 'p103', nickname: '间接成员', directUserId: 'p101' });
  const url = base + '/api/admin/promotion-members?parentId=p100';
  assert.equal((await fetch(url)).status, 401);
  adminUsers.create(db, { username: 'promo_op', password: 'TestOperator-123456', permissions: ['orders'], actor: 'admin' });
  const sub = adminUsers.login(db, { username: 'promo_op', password: 'TestOperator-123456' });
  assert.equal((await fetch(url, { headers: { authorization: 'Bearer ' + sub.token } })).status, 403);
  const res = await fetch(url, { headers: { authorization: 'Bearer ' + token } });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.parent.displayName, '张*');
  assert.equal(data.parent.directCount, 2);
  assert.deepEqual(data.items.map((u) => u.id), ['p101', 'p102']);
  assert.equal(data.items[0].directCount, 1);
  assert.equal(data.items[0].boundAt, '2026-12-01T01:02:03Z');
  assert.equal(data.items[1].boundAt, null);
  assert.doesNotMatch(JSON.stringify(data), /张三|身份证号|13800000000/);
  assert.equal((await fetch(base + '/api/admin/promotion-members?parentId=missing', { headers: { authorization: 'Bearer ' + token } })).status, 404);
});

test('搜索和分页可定位用户；不修改邀请码或关系', () => {
  for (let i = 0; i < 110; i++) db.users.insert({ id: 'search-' + i, nickname: '批量用户', directUserId: 'p100' });
  const result = adminPromotion.list(db, { parentId: 'p100', query: 'search-', page: 2 });
  assert.equal(result.total, 110);
  assert.equal(result.items.length, 50);
  assert.equal(result.totalPages, 3);
  assert.equal(adminPromotion.list(db, { query: 'abc234' }).items[0].id, 'p100');
  assert.equal(db.users.get('search-0').inviteCode, undefined);
  assert.equal(db.users.get('search-0').directUserId, 'p100');
});
