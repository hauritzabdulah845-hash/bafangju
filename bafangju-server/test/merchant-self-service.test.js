'use strict';
/**
 * 商家管理改造 PR2：商家自助完整资料。
 * - 相册 galleryUrls ≤9 张、去重保序、只收站内公开路径，附近/详情可见；
 * - 资质字段（名称/证照/类目/地址坐标/联系人）提交变更申请，平台审核通过才落库、驳回给原因；
 * - 普通资料（电话/简介/营业时间/门头照/相册）即时生效；地址变更经门店保存自动转审核；
 * - 证照私有路径只进申请/档案，商家端视图不下发原图 URL。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { createStore } = require('../src/store');
const merchant = require('../src/domain/merchant');
const nearby = require('../src/domain/nearby');

function makeMerchant(db, extra = {}) {
  return merchant.adminCreateMerchant(db, {
    name: '张记粮油店', contact: '张三', category: '粮油食品', address: '幸福路 1 号',
    lat: 30.5728, lng: 104.0668, phone: '13800000000', operator: 'admin', ...extra,
  }).merchant;
}

test('相册：保存即时生效、去重保序、附近与详情可见，超 9 张/外链拒绝', () => {
  const db = createStore();
  const m = makeMerchant(db);
  const urls = ['/uploads/g1.jpg', '/uploads/g2.jpg', '/uploads/g1.jpg', '/uploads/g3.jpg'];
  const r = merchant.updateShopProfile(db, { merchantId: m.id, galleryUrls: urls, intro: '新简介' });
  assert.deepStrictEqual(r.merchant.galleryUrls, ['/uploads/g1.jpg', '/uploads/g2.jpg', '/uploads/g3.jpg']);
  assert.strictEqual(r.profileChange, null);
  // 排序即数组顺序：前移后保存
  merchant.updateShopProfile(db, { merchantId: m.id, galleryUrls: ['/uploads/g2.jpg', '/uploads/g1.jpg'] });
  const detail = nearby.merchantDetail(db, { merchantId: m.id });
  assert.deepStrictEqual(detail.merchant.galleryUrls, ['/uploads/g2.jpg', '/uploads/g1.jpg']);
  const list = nearby.nearbyMerchants(db, { lat: 30.5728, lng: 104.0668, radiusM: 5000 });
  assert.deepStrictEqual(list.merchants[0].galleryUrls, ['/uploads/g2.jpg', '/uploads/g1.jpg']);
  const ten = Array.from({ length: 10 }, (_, i) => `/uploads/g${i}.jpg`);
  assert.throws(() => merchant.updateShopProfile(db, { merchantId: m.id, galleryUrls: ten }), /最多 9 张/);
  assert.throws(() => merchant.updateShopProfile(db, { merchantId: m.id, galleryUrls: ['https://evil.example.com/a.jpg'] }), /相册图片/);
  assert.throws(() => merchant.updateShopProfile(db, { merchantId: m.id, galleryUrls: ['/uploads-private/lic.jpg'] }), /相册图片/);
});

test('资质变更：提交不落库、审核通过才生效、改名同步申请表', () => {
  const db = createStore();
  const m = makeMerchant(db);
  const entry = db.merchantApplications.insert({
    name: '张记粮油店', status: 'approved', merchantId: m.id, appliedAt: new Date().toISOString(),
  });
  const app = merchant.submitProfileChange(db, {
    merchantId: m.id,
    changes: { name: '张记粮油旗舰店', category: '餐饮', licenseImgUrl: '/uploads-private/new-lic.jpg', phone: '13999999999' },
  });
  assert.strictEqual(app.type, 'profile_change');
  assert.strictEqual(app.status, 'pending_review');
  assert.ok(!('phone' in app.changes), '普通资料不进资质变更');
  // 审核前旧资料继续展示
  assert.strictEqual(db.merchants.get(m.id).name, '张记粮油店');
  assert.strictEqual(nearby.merchantDetail(db, { merchantId: m.id }).merchant.name, '张记粮油店');
  // 待审期间不能重复提交
  assert.throws(() => merchant.submitProfileChange(db, { merchantId: m.id, changes: { contact: '李四' } }), /待审核/);
  const r = merchant.reviewEntryApplication(db, { applicationId: app.id, approved: true, operator: 'boss' });
  assert.ok(r.changed.includes('name') && r.changed.includes('licenseImgUrl'));
  const row = db.merchants.get(m.id);
  assert.strictEqual(row.name, '张记粮油旗舰店');
  assert.strictEqual(row.category, '餐饮');
  assert.strictEqual(row.licenseImgUrl, '/uploads-private/new-lic.jpg');
  assert.strictEqual(db.merchantApplications.get(entry.id).name, '张记粮油旗舰店');
  assert.strictEqual(merchant.latestProfileChange(db, m.id).status, 'approved');
});

test('资质变更驳回：须给原因、旧资料不变、商家可见驳回原因、可重新提交', () => {
  const db = createStore();
  const m = makeMerchant(db);
  const app = merchant.submitProfileChange(db, { merchantId: m.id, changes: { address: '解放路 9 号', lat: 31.1, lng: 121.2 } });
  assert.throws(() => merchant.reviewEntryApplication(db, { applicationId: app.id, approved: false }), /驳回必须填写原因/);
  merchant.reviewEntryApplication(db, { applicationId: app.id, approved: false, reason: '地址与营业执照不一致', operator: 'admin' });
  assert.strictEqual(db.merchants.get(m.id).address, '幸福路 1 号');
  const view = merchant.profileChangeView(merchant.latestProfileChange(db, m.id));
  assert.strictEqual(view.status, 'rejected');
  assert.strictEqual(view.reviewReason, '地址与营业执照不一致');
  const again = merchant.submitProfileChange(db, { merchantId: m.id, changes: { contact: '张三丰' } });
  assert.strictEqual(again.status, 'pending_review');
});

test('资质变更校验：无变更/重名/证照外链拒绝，视图不下发证照原图', () => {
  const db = createStore();
  const m = makeMerchant(db);
  merchant.adminCreateMerchant(db, { name: '李记副食店', operator: 'admin' });
  assert.throws(() => merchant.submitProfileChange(db, { merchantId: m.id, changes: { name: '张记粮油店' } }), /没有需要变更/);
  assert.throws(() => merchant.submitProfileChange(db, { merchantId: m.id, changes: { name: '李记副食店' } }), /名称已存在/);
  assert.throws(() => merchant.submitProfileChange(db, { merchantId: m.id, changes: { licenseImgUrl: 'https://evil.example.com/lic.jpg' } }), /证照/);
  const app = merchant.submitProfileChange(db, { merchantId: m.id, changes: { licenseImgUrl: '/uploads-private/lic2.jpg' } });
  const view = merchant.profileChangeView(app);
  assert.strictEqual(view.licenseSubmitted, true);
  assert.ok(!JSON.stringify(view).includes('lic2.jpg'), '商家端视图不得下发证照原图路径');
});

test('门店保存分流：普通资料即时生效，地址/坐标转审核且不直改', () => {
  const db = createStore();
  const m = makeMerchant(db);
  const r = merchant.updateShopProfile(db, {
    merchantId: m.id, phone: '13911112222', intro: '即时简介',
    address: '新地址 2 号', lat: 31.1, lng: 121.2,
  });
  assert.strictEqual(r.merchant.phone, '13911112222');
  assert.strictEqual(r.merchant.intro, '即时简介');
  assert.strictEqual(r.merchant.address, '幸福路 1 号', '审核前旧地址继续展示');
  assert.ok(r.profileChange && r.profileChange.status === 'pending_review');
  // 再次保存同一新地址：复用待审单，不重复建单、不报错
  const r2 = merchant.updateShopProfile(db, { merchantId: m.id, address: '新地址 2 号', lat: 31.1, lng: 121.2 });
  assert.strictEqual(r2.profileChange.id, r.profileChange.id);
  // 待审期间改成另一个地址要拦截
  assert.throws(() => merchant.updateShopProfile(db, { merchantId: m.id, address: '第三个地址', lat: 32, lng: 122 }), /待审核/);
  merchant.reviewEntryApplication(db, { applicationId: r.profileChange.id, approved: true, operator: 'admin' });
  assert.strictEqual(db.merchants.get(m.id).address, '新地址 2 号');
  assert.strictEqual(db.merchants.get(m.id).lat, 31.1);
});

test('前端入口齐全：小程序相册/入驻资料页、网页门店资料、后台变更审核标识', () => {
  const root = path.resolve(__dirname, '../..');
  const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
  const shopJs = read('bafangju-miniprogram-user/subpkg-merchant/pages/shop/shop.js');
  assert.match(shopJs, /chooseGallery/);
  assert.match(shopJs, /galleryUrls: gallery\.map/);
  assert.ok(fs.existsSync(path.join(root, 'bafangju-miniprogram-user/subpkg-merchant/pages/qualification/qualification.js')));
  assert.match(read('bafangju-miniprogram-user/app.json'), /pages\/qualification\/qualification/);
  assert.match(read('bafangju-miniprogram-user/subpkg-merchant/pages/profile/profile.wxml'), /入驻资料/);
  assert.match(read('bafangju-server/public/js/merchant-pages.js'), /loadShopProfile/);
  assert.match(read('bafangju-server/public/js/admin-merchants.js'), /资料变更/);
});
