'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.ADMIN_PASSWORD = 'SmokeTest2026x';
process.env.NODE_ENV = 'development';
const { app, db } = require('../src/server');
const localMerchant = require('../src/domain/localMerchant');
let server; let base;
test.before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; resolve(); }); });
});
test.after(() => { if (server) server.close(); });
async function call(method, path, body, token) {
  const res = await fetch(base + path, { method, headers: {
    'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}),
  }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

test('本地生活商户与电商商家分表、分登录；公开名录只读取本地生活商户', async () => {
  const { merchant: local } = localMerchant.adminCreate(db, {
    name: '独立本地生活门店', username: 'local-life-login', password: 'local-life-pass-123',
    category: '餐饮', address: '示例街 8 号', phone: '13800138000', businessHours: '09:00-21:00',
    intro: '线下到店体验', memberOffer: '八方聚用户到店出示凭证，按约定享优惠。', operator: 'admin',
  });
  const oldEcom = db.merchants.insert({
    name: '仅电商经营的店铺', username: 'ecom-only', status: 'active', memberOffer: '不应作为本地优惠展示',
  });
  const beforeMigration = db.localMerchants.all().length;
  assert.ok(beforeMigration >= 1);

  const listing = await call('GET', '/api/partners');
  assert.equal(listing.status, 200);
  assert.ok(listing.data.items.some((x) => x.id === local.id));
  assert.ok(!listing.data.items.some((x) => x.name === oldEcom.name), '电商商家资料不得自动成为本地生活商户');
  assert.equal((await call('GET', '/api/partners/member-pass')).status, 401, '公开名录可浏览，但会员凭证必须登录后获取');

  const wrongAccount = await call('POST', '/api/local-merchant/login', { username: 'ecom-only', password: 'anything12345' });
  assert.equal(wrongAccount.status, 401, '电商商家账号不能登录本地生活商户端');
  const login = await call('POST', '/api/local-merchant/login', { username: 'local-life-login', password: 'local-life-pass-123' });
  assert.equal(login.status, 200);
  assert.equal(login.data.merchant.id, local.id);
  const memberPass = await call('GET', '/api/partners/member-pass', undefined, login.data.token);
  assert.equal(memberPass.status, 401, '商户登录态不能替代八方聚用户登录态获取会员凭证');
  const user = db.users.insert({ nickname: '已登录会员' });
  const userAccount = require('../src/domain/userAccount');
  const userToken = userAccount.createSession(db, user.id);
  const credential = await call('GET', '/api/partners/member-pass', undefined, userToken);
  assert.equal(credential.status, 200);
  assert.equal(credential.data.authenticated, true);
  assert.equal(credential.data.nickname, '已登录会员');
  assert.equal(credential.data.memberCode, String(user.id).slice(-8).toUpperCase());
  assert.equal((await fetch(base + '/api/partners/member-pass', { headers: { authorization: `Bearer ${userToken}` } })).headers.get('cache-control'), 'no-store');
  const profile = await call('GET', '/api/local-merchant/profile', undefined, login.data.token);
  assert.equal(profile.status, 200);
  assert.equal(profile.data.memberOffer, '八方聚用户到店出示凭证，按约定享优惠。');
  const updated = await call('POST', '/api/local-merchant/profile', {
    phone: '13900000000', intro: '更新后的本地生活简介',
    name: '试图改名', memberOffer: '试图修改已确认优惠',
  }, login.data.token);
  assert.equal(updated.status, 200);
  assert.equal(updated.data.profile.name, '独立本地生活门店');
  assert.equal(updated.data.profile.memberOffer, '八方聚用户到店出示凭证，按约定享优惠。');
  assert.equal(updated.data.profile.phone, '13900000000');
  assert.ok(!Object.hasOwn(updated.data.profile, 'products') && !Object.hasOwn(updated.data.profile, 'orders'));
  await call('POST', '/api/local-merchant/logout', {}, login.data.token);
  assert.equal((await call('GET', '/api/local-merchant/profile', undefined, login.data.token)).status, 401);
});

test('旧到店优惠一次性迁移到 localMerchants 并从电商档案清除', () => {
  const legacy = db.merchants.insert({
    name: '历史本地生活店', status: 'active', category: '生活服务', address: '老街 1 号',
    memberOffer: '历史已确认优惠', phone: '13700000000',
  });
  assert.ok(localMerchant.importLegacyOffers(db) >= 1);
  const migrated = db.localMerchants.where((row) => row.legacySourceId === legacy.id)[0];
  assert.ok(migrated);
  assert.equal(migrated.memberOffer, '历史已确认优惠');
  assert.equal(db.merchants.get(legacy.id).memberOffer, '');
  assert.equal(localMerchant.importLegacyOffers(db), 0, '重复启动不可重复导入');
});
