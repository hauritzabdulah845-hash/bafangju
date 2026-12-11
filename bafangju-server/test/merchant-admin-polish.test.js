'use strict';
/**
 * 商家管理改造 PR3 收尾：
 * - 历史证照从入驻申请表回填（只补空缺、不覆盖、幂等，启动迁移自动触发）；
 * - 平台商家列表搜索/筛选（名称账号联系人、状态、类目、未选点、未绑定）；
 * - 敏感操作二次确认（前端）+ 商家相关审计可查。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { createStore, audit } = require('../src/store');
const merchant = require('../src/domain/merchant');
const { backfillMerchantLicenses } = require('../src/migrations');

test('历史证照回填：只补空缺不覆盖已有，重复跑幂等', () => {
  const db = createStore();
  const { merchant: m } = merchant.adminCreateMerchant(db, { name: '老店粮油', phone: '13700000000', operator: 'admin' });
  db.merchantApplications.insert({
    name: '老店粮油', status: 'approved', merchantId: m.id, phone: '13800000000',
    licenseImgUrl: '/uploads-private/old-lic.jpg', shopImgUrl: '/uploads-private/old-shop.jpg',
    appliedAt: new Date().toISOString(),
  });
  const r1 = backfillMerchantLicenses(db, { audit });
  assert.deepStrictEqual(r1, { merchants: 1, fields: 2 }); // 证照两项，电话已有不覆盖
  const row = db.merchants.get(m.id);
  assert.strictEqual(row.licenseImgUrl, '/uploads-private/old-lic.jpg');
  assert.strictEqual(row.shopImgUrl, '/uploads-private/old-shop.jpg');
  assert.strictEqual(row.phone, '13700000000');
  const r2 = backfillMerchantLicenses(db, { audit });
  assert.deepStrictEqual(r2, { merchants: 0, fields: 0 }); // 幂等
  assert.strictEqual(db.auditLogs.items.filter((x) => x.action === 'merchant.license_backfill').length, 1);
});

test('证照回填：同名匹配兜底，待审/驳回申请不回填', () => {
  const db = createStore();
  const { merchant: a } = merchant.adminCreateMerchant(db, { name: '同名匹配店', operator: 'admin' });
  db.merchantApplications.insert({
    name: '同名匹配店', status: 'approved', phone: '13600000000',
    licenseImgUrl: '/uploads-private/a-lic.jpg', shopImgUrl: '', appliedAt: new Date().toISOString(),
  });
  const { merchant: b } = merchant.adminCreateMerchant(db, { name: '待审不回填店', operator: 'admin' });
  db.merchantApplications.insert({
    name: '待审不回填店', status: 'pending_review', merchantId: b.id, phone: '13500000000',
    licenseImgUrl: '/uploads-private/b-lic.jpg', appliedAt: new Date().toISOString(),
  });
  backfillMerchantLicenses(db, { audit });
  assert.strictEqual(db.merchants.get(a.id).licenseImgUrl, '/uploads-private/a-lic.jpg');
  assert.strictEqual(db.merchants.get(a.id).phone, '13600000000');
  assert.ok(!db.merchants.get(b.id).licenseImgUrl);
});

test('商家列表搜索筛选：关键词/状态/类目/未选点/未绑定', () => {
  const db = createStore();
  merchant.adminCreateMerchant(db, {
    name: '张记粮油', contact: '张三', username: 'zhangji', category: '粮油食品',
    lat: 30.5, lng: 104.0, phone: '13811110000', operator: 'admin',
  });
  const { merchant: m2 } = merchant.adminCreateMerchant(db, {
    name: '李记餐饮', contact: '李四', username: 'liji', category: '餐饮', operator: 'admin',
  });
  merchant.adminSetMerchantStatus(db, { merchantId: m2.id, status: 'disabled', operator: 'boss' });
  assert.strictEqual(merchant.adminListMerchants(db).length, 2); // 无筛选返回全部
  assert.strictEqual(merchant.adminListMerchants(db, { q: '张三' }).length, 1);
  assert.strictEqual(merchant.adminListMerchants(db, { q: 'liji' })[0].name, '李记餐饮');
  assert.strictEqual(merchant.adminListMerchants(db, { q: '1381111' }).length, 1);
  assert.strictEqual(merchant.adminListMerchants(db, { status: 'disabled' })[0].name, '李记餐饮');
  assert.strictEqual(merchant.adminListMerchants(db, { category: '粮油食品' }).length, 1);
  assert.strictEqual(merchant.adminListMerchants(db, { unlocated: '1' })[0].name, '李记餐饮');
  assert.strictEqual(merchant.adminListMerchants(db, { unbound: '1' }).length, 2);
  assert.strictEqual(merchant.adminListMerchants(db, { q: '不存在' }).length, 0);
});

test('商家审计查询：只回该商家 merchant.* 动作，新→旧', () => {
  const db = createStore();
  const { merchant: m } = merchant.adminCreateMerchant(db, { name: '审计测试店', operator: 'boss' });
  merchant.adminUpdateMerchant(db, { merchantId: m.id, intro: '新简介', operator: 'boss' });
  merchant.adminSetMerchantStatus(db, { merchantId: m.id, status: 'disabled', operator: 'boss' });
  merchant.adminCreateMerchant(db, { name: '另一家店', operator: 'boss' });
  const logs = merchant.merchantAuditLogs(db, { merchantId: m.id });
  assert.deepStrictEqual(logs.map((x) => x.action),
    ['merchant.status', 'merchant.update', 'merchant.create']);
  assert.ok(logs.every((x) => x.actor === 'boss'));
  assert.ok(logs[1].detail.changes.intro);
  assert.throws(() => merchant.merchantAuditLogs(db, {}), /请指定商家/);
});

test('前端：筛选栏、审计入口、敏感操作二次确认齐全', () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/admin.html'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, '../public/js/admin-merchants.js'), 'utf8');
  for (const id of ['mchQ', 'mchStatus', 'mchCategory', 'mchUnlocated', 'mchUnbound', 'mmAuditList']) {
    assert.ok(html.includes(`id="${id}"`), `缺少 ${id}`);
  }
  assert.ok(js.includes('/api/admin/merchants/audit'));
  assert.ok(js.includes('确认把商家')); // 绑定二次确认
  assert.ok(js.includes('确认重置商家')); // 重置密码二次确认
  assert.ok(js.includes('确认重新启用商家')); // 启用也确认
  assert.ok(js.includes('确认为停用商家'));
  assert.ok(js.includes('确认为商家')); // 重置 token 确认（原有）
});
