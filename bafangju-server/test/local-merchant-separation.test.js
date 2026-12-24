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

test('本地生活商户自设到店优惠比例：设置/修改/清空/非法拒绝/公开下发/审计', async () => {
  const { merchant: shop } = localMerchant.adminCreate(db, {
    name: '自设优惠比例门店', username: 'discount-shop', password: 'discount-pass-123',
    category: '美业', operator: 'admin',
  });
  assert.equal(localMerchant.profile(shop).discountPercent, 0, '默认未设置');
  assert.ok(!(await call('GET', '/api/partners')).data.items.some((x) => x.id === shop.id),
    '无优惠文本且未设比例时不进公开名录');
  const login = await call('POST', '/api/local-merchant/login', { username: 'discount-shop', password: 'discount-pass-123' });
  assert.equal(login.status, 200);
  const token = login.data.token;

  const set = await call('POST', '/api/local-merchant/profile', { discountPercent: '20' }, token);
  assert.equal(set.status, 200);
  assert.equal(set.data.profile.discountPercent, 20);
  const listed = (await call('GET', '/api/partners')).data.items.find((x) => x.id === shop.id);
  assert.ok(listed, '只设比例、无优惠文本也应进公开名录');
  assert.equal(listed.discountPercent, 20);
  assert.equal(listed.memberOffer, '');

  const modified = await call('POST', '/api/local-merchant/profile', { discountPercent: 15 }, token);
  assert.equal(modified.data.profile.discountPercent, 15);

  for (const bad of [101, -1, 12.5, 'abc', '1.5', true]) {
    const rejected = await call('POST', '/api/local-merchant/profile', { discountPercent: bad }, token);
    assert.equal(rejected.status, 400, `非法比例 ${JSON.stringify(bad)} 应拒绝`);
    assert.match(rejected.data.error, /优惠比例/);
  }
  assert.equal((await call('GET', '/api/local-merchant/profile', undefined, token)).data.discountPercent, 15,
    '非法提交不得改动已保存比例');

  const audits = db.auditLogs.items.filter((a) => a.action === 'local_merchant.profile_update'
    && a.actor === `local_merchant:${shop.id}`);
  assert.ok(audits.some((a) => { const d = JSON.parse(a.detail);
    return d.discountPercent === 20 && d.fields.includes('discountPercent'); }), '审计须记录字段名与比例值');

  const cleared = await call('POST', '/api/local-merchant/profile', { discountPercent: '' }, token);
  assert.equal(cleared.data.profile.discountPercent, 0, '留空清空为未设置');
  assert.ok(!(await call('GET', '/api/partners')).data.items.some((x) => x.id === shop.id),
    '清空后且无优惠文本应退出公开名录');

  const adminSet = localMerchant.adminUpdate(db, { localMerchantId: shop.id, discountPercent: 10, operator: 'admin' });
  assert.ok(adminSet.changed.includes('discountPercent'), '超管后台可改比例');
  assert.equal(localMerchant.list(db).find((x) => x.id === shop.id).discountPercent, 10, '后台列表可见比例');
  assert.throws(() => localMerchant.adminUpdate(db, { localMerchantId: shop.id, discountPercent: 200, operator: 'admin' }),
    /优惠比例/);
});

test('店招照片：商户自设后公开名录与后台列表下发 coverUrl，外链拒绝', async () => {
  const { merchant: shop } = localMerchant.adminCreate(db, {
    name: '店招醒目门店', username: 'signboard-shop', password: 'signboard-pass-123',
    category: '餐饮', discountPercent: 20, operator: 'admin',
  });
  assert.equal(localMerchant.list(db).find((x) => x.id === shop.id).coverUrl, '', '默认未上传店招，后台据此标未上传');
  const login = await call('POST', '/api/local-merchant/login', { username: 'signboard-shop', password: 'signboard-pass-123' });
  assert.equal(login.status, 200);
  const token = login.data.token;

  const external = await call('POST', '/api/local-merchant/profile', { coverUrl: 'https://example.com/sign.jpg' }, token);
  assert.equal(external.status, 400, '店招外链应拒绝');
  assert.match(external.data.error, /店招照片/);

  const set = await call('POST', '/api/local-merchant/profile', { coverUrl: '/uploads/signboard-shop.jpg' }, token);
  assert.equal(set.status, 200);
  assert.equal(set.data.profile.coverUrl, '/uploads/signboard-shop.jpg');
  const listed = (await call('GET', '/api/partners')).data.items.find((x) => x.id === shop.id);
  assert.equal(listed.coverUrl, '/uploads/signboard-shop.jpg', '顾客侧合作商户页须拿到店招大图');
  assert.equal(localMerchant.list(db).find((x) => x.id === shop.id).coverUrl, '/uploads/signboard-shop.jpg',
    '超管后台列表须拿到店招缩略图');
});

test('超管后台代管店招/相册：新建带图、编辑更换、移除清空，审计记录字段', () => {
  const { merchant: shop } = localMerchant.adminCreate(db, {
    name: '后台代管店招门店', username: 'admin-signboard-shop', password: 'admin-sign-pass-123',
    category: '美业', discountPercent: 15, operator: 'admin',
    coverUrl: '/uploads/admin-cover-a.jpg',
    galleryUrls: ['/uploads/admin-gallery-1.jpg', '/uploads/admin-gallery-2.jpg'],
  });
  let row = localMerchant.list(db).find((x) => x.id === shop.id);
  assert.equal(row.coverUrl, '/uploads/admin-cover-a.jpg', '新建时后台上传的店招须落档');
  assert.deepEqual(row.galleryUrls, ['/uploads/admin-gallery-1.jpg', '/uploads/admin-gallery-2.jpg']);
  const auditDetail = (a) => { try { return JSON.parse(a.detail); } catch { return {}; } };
  const createAudit = db.auditLogs.items.filter((a) => a.action === 'local_merchant.create'
    && String(auditDetail(a).localMerchantId) === String(shop.id)).at(-1);
  assert.ok(createAudit, '新建须留审计');
  assert.equal(auditDetail(createAudit).coverUrl, '/uploads/admin-cover-a.jpg', '新建审计须记录店招');
  assert.equal(auditDetail(createAudit).galleryCount, 2, '新建审计须记录相册张数');

  const replaced = localMerchant.adminUpdate(db, {
    localMerchantId: shop.id, operator: 'admin',
    coverUrl: '/uploads/admin-cover-b.jpg', galleryUrls: ['/uploads/admin-gallery-2.jpg'],
  });
  assert.ok(replaced.changed.includes('coverUrl'), '更换店招须计入变更字段');
  assert.ok(replaced.changed.includes('galleryUrls'), '移除相册单张须计入变更字段');
  row = localMerchant.list(db).find((x) => x.id === shop.id);
  assert.equal(row.coverUrl, '/uploads/admin-cover-b.jpg');
  assert.deepEqual(row.galleryUrls, ['/uploads/admin-gallery-2.jpg']);
  const updateAudit = db.auditLogs.items.filter((a) => a.action === 'local_merchant.update'
    && String(auditDetail(a).localMerchantId) === String(shop.id)).at(-1);
  assert.ok(auditDetail(updateAudit).fields.includes('coverUrl'), '编辑审计须记录 coverUrl 字段');
  assert.ok(auditDetail(updateAudit).fields.includes('galleryUrls'), '编辑审计须记录 galleryUrls 字段');

  const cleared = localMerchant.adminUpdate(db, { localMerchantId: shop.id, operator: 'admin', coverUrl: '' });
  assert.ok(cleared.changed.includes('coverUrl'), '移除店招须计入变更字段');
  assert.equal(localMerchant.list(db).find((x) => x.id === shop.id).coverUrl, '', '移除后店招清空');

  assert.throws(() => localMerchant.adminUpdate(db, {
    localMerchantId: shop.id, operator: 'admin', coverUrl: 'https://example.com/sign.jpg',
  }), /店招照片/, '后台代管同样拒绝外链店招');
  assert.throws(() => localMerchant.adminUpdate(db, {
    localMerchantId: shop.id, operator: 'admin', galleryUrls: ['https://example.com/a.jpg'],
  }), /相册/, '后台代管同样拒绝外链相册');
});
