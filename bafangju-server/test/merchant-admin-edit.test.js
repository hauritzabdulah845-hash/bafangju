'use strict';
/**
 * 商家管理改造 PR1：平台后台商家完整编辑（对齐商品管理）。
 * - 新增 update 白名单：资料/资质可改，账户/资金字段传入一律忽略；
 * - 建档带完整字段；入驻审核通过带入证照与电话；
 * - 列表/详情补全字段；上传权限给 merchants；前端居中宽弹窗、无右侧抽屉。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { createStore } = require('../src/store');
const merchant = require('../src/domain/merchant');
const adminUsers = require('../src/domain/adminUsers');

test('后台建档带完整资料：类目/地址坐标/电话/简介/营业时间/门头照/证照一次落库', () => {
  const db = createStore();
  const { merchant: m } = merchant.adminCreateMerchant(db, {
    name: '张记粮油店', contact: '张三', category: '粮油食品', address: '幸福路 1 号',
    lat: 30.5728, lng: 104.0668, phone: '13800000000', intro: '本地粮油',
    businessHours: '09:00-21:00', coverUrl: '/uploads/cover1.jpg',
    licenseImgUrl: '/uploads-private/lic1.jpg', shopImgUrl: '/uploads-private/shop1.jpg',
    operator: 'admin',
  });
  const row = merchant.adminMerchantDetail(db, m.id);
  assert.strictEqual(row.category, '粮油食品');
  assert.strictEqual(row.lat, 30.5728);
  assert.strictEqual(row.phone, '13800000000');
  assert.strictEqual(row.intro, '本地粮油');
  assert.strictEqual(row.businessHours, '09:00-21:00');
  assert.strictEqual(row.coverUrl, '/uploads/cover1.jpg');
  assert.strictEqual(row.licenseImgUrl, '/uploads-private/lic1.jpg');
  assert.strictEqual(row.shopImgUrl, '/uploads-private/shop1.jpg');
  // 列表同口径补全
  assert.strictEqual(merchant.adminListMerchants(db)[0].coverUrl, '/uploads/cover1.jpg');
  assert.strictEqual(merchant.adminMerchantDetail(db, '不存在'), null);
});

test('后台编辑商家：各项参数可改、加图片、审计留痕、改名同步申请表', () => {
  const db = createStore();
  const { merchant: m } = merchant.adminCreateMerchant(db, { name: '旧店名粮油', operator: 'admin' });
  const app = db.merchantApplications.insert({
    name: '旧店名粮油', status: 'approved', merchantId: m.id, appliedAt: new Date().toISOString(),
  });
  const r = merchant.adminUpdateMerchant(db, {
    merchantId: m.id, name: '新店名粮油', contact: '李四', category: '餐饮',
    address: '解放路 2 号', lat: 31.1, lng: 121.2, phone: '13900000000',
    intro: '新简介', memberOffer: '八方聚会员到店消费享专属优惠，详情以门店确认为准。',
    businessHours: '08:30-22:00', coverUrl: '/uploads/new-cover.jpg',
    licenseImgUrl: '/uploads-private/new-lic.jpg', operator: 'boss',
  });
  assert.ok(r.changed.includes('name') && r.changed.includes('coverUrl') && r.changed.includes('licenseImgUrl'));
  const row = merchant.adminMerchantDetail(db, m.id);
  assert.strictEqual(row.name, '新店名粮油');
  assert.strictEqual(row.category, '餐饮');
  assert.strictEqual(row.coverUrl, '/uploads/new-cover.jpg');
  assert.strictEqual(row.memberOffer, '八方聚会员到店消费享专属优惠，详情以门店确认为准。');
  assert.strictEqual(db.merchantApplications.get(app.id).name, '新店名粮油'); // 申请表同步改名
  const log = db.auditLogs.items.filter((x) => x.action === 'merchant.update').pop();
  assert.ok(log, '应有 merchant.update 审计');
  assert.strictEqual(log.actor, 'boss');
  const detail = JSON.parse(log.detail);
  assert.strictEqual(detail.changes.name.from, '旧店名粮油');
  assert.strictEqual(detail.changes.name.to, '新店名粮油');
  // 无变更保存不报错、不写审计
  const before = db.auditLogs.items.length;
  const r2 = merchant.adminUpdateMerchant(db, { merchantId: m.id, name: '新店名粮油' });
  assert.deepStrictEqual(r2.changed, []);
  assert.strictEqual(db.auditLogs.items.length, before);
  // 清除选点：经纬度都传 null
  merchant.adminUpdateMerchant(db, { merchantId: m.id, lat: null, lng: null });
  assert.strictEqual(merchant.adminMerchantDetail(db, m.id).lat, null);
});

test('后台编辑白名单：账号/状态/绑定/资金字段传入一律忽略，校验拦截非法值', () => {
  const db = createStore();
  const { merchant: a } = merchant.adminCreateMerchant(db, { name: '甲商家粮油', operator: 'admin' });
  const { merchant: b } = merchant.adminCreateMerchant(db, { name: '乙商家粮油', operator: 'admin' });
  const tokenBefore = db.merchants.get(a.id).token;
  merchant.adminUpdateMerchant(db, {
    merchantId: a.id, intro: '只改简介',
    username: 'hacked', status: 'disabled', boundUserId: 'someone',
    passwordHash: 'x', token: 'x', balanceFen: 999999, mustChangePassword: false,
  });
  const after = db.merchants.get(a.id);
  assert.strictEqual(after.intro, '只改简介');
  assert.strictEqual(after.username, '甲商家粮油');
  assert.strictEqual(after.status, 'active');
  assert.strictEqual(after.boundUserId, null);
  assert.strictEqual(after.token, tokenBefore);
  // 名称与他人重名、非法图片外链、半个坐标、营业时间格式、简介超长均拦截
  assert.throws(() => merchant.adminUpdateMerchant(db, { merchantId: a.id, name: b.name }), /名称已存在/);
  assert.throws(() => merchant.adminUpdateMerchant(db, { merchantId: a.id, coverUrl: 'https://evil.example/x.jpg' }), /门头照/);
  assert.throws(() => merchant.adminUpdateMerchant(db, { merchantId: a.id, licenseImgUrl: 'https://evil.example/x.jpg' }), /证照/);
  assert.throws(() => merchant.adminUpdateMerchant(db, { merchantId: a.id, lat: 30.5 }), /坐标/);
  assert.throws(() => merchant.adminUpdateMerchant(db, { merchantId: a.id, businessHours: '9点到9点' }), /营业时间/);
  assert.throws(() => merchant.adminUpdateMerchant(db, { merchantId: a.id, intro: 'x'.repeat(121) }), /120/);
  assert.throws(() => merchant.adminUpdateMerchant(db, { merchantId: a.id, memberOffer: 'x'.repeat(201) }), /200/);
  assert.throws(() => merchant.adminUpdateMerchant(db, { merchantId: '不存在', intro: 'x' }), /商家不存在/);
});

test('入驻审核通过：证照与电话带入商家档案，后台弹窗可直接查看编辑', () => {
  const db = createStore();
  const app = merchant.submitEntryApplication(db, {
    name: '入驻测试店', contact: '王五', phone: '13700000000', category: '餐饮',
    address: '人民路 3 号', licenseImgUrl: '/uploads-private/entry-lic.jpg',
    shopImgUrl: '/uploads-private/entry-shop.jpg', lat: 30.1, lng: 104.1,
  });
  const r = merchant.reviewEntryApplication(db, { applicationId: app.id, approved: true, operator: 'admin' });
  const row = merchant.adminMerchantDetail(db, r.merchant.id);
  assert.strictEqual(row.licenseImgUrl, '/uploads-private/entry-lic.jpg');
  assert.strictEqual(row.shopImgUrl, '/uploads-private/entry-shop.jpg');
  assert.strictEqual(row.phone, '13700000000');
});

test('上传权限：merchants 可传门头照（公开安全上传）与证照（私有上传），其余模块不可传证照', () => {
  assert.ok(adminUsers.permsRequired('POST', '/upload').includes('merchants'));
  assert.strictEqual(adminUsers.permsRequired('POST', '/upload/private'), 'merchants');
  assert.strictEqual(adminUsers.permsRequired('POST', '/merchants/update'), 'merchants');
  assert.strictEqual(adminUsers.permsRequired('GET', '/merchants/detail'), 'merchants');
});

test('前端：商家管理居中宽弹窗（prod-modal）新增/编辑共用，无右侧抽屉与内嵌建档表单', () => {
  const pub = path.join(__dirname, '..', 'public');
  const html = fs.readFileSync(path.join(pub, 'admin.html'), 'utf8');
  const js = fs.readFileSync(path.join(pub, 'js', 'admin-merchants.js'), 'utf8');
  assert.ok(html.includes('id="merchantModal" class="drawer-mask prod-modal-mask"'), '应为居中宽弹窗');
  assert.ok(!html.includes('merchantDrawer'), '不应再有右侧抽屉');
  assert.ok(!html.includes('id="mchName"'), '不应再有内嵌一行建档表单');
  for (const id of ['mmName', 'mmContact', 'mmCategory', 'mmPhone', 'mmAddress', 'mmLat', 'mmLng',
    'mmBusinessHours', 'mmIntro', 'mmCoverUrl', 'mmLicenseUrl', 'mmShopImgUrl',
    'mmUsername', 'mmPassword', 'mmBoundUserRef']) {
    assert.ok(html.includes(`id="${id}"`), `弹窗缺少字段 ${id}`);
  }
  assert.ok(html.includes('href="/merchant.html"'), '平台后台应提供清晰的商家自助登录端入口');
  assert.ok(html.includes('商家登录端 · 门店资料上传'), '后台入口文案应说明商家可自行上传资料');
  assert.ok(js.includes("data-act=\"openMerchantModal\""), '列表应有编辑按钮');
  assert.ok(js.includes('/api/admin/merchants/update'), '编辑应走 update 接口');
  assert.ok(js.includes('/api/admin/merchants/create'), '新增应走 create 接口');
  assert.ok(js.includes('/api/admin/upload/private'), '证照应走私有上传');
  assert.ok(!js.includes('showMerchant'), '不应再有抽屉详情函数');
});
