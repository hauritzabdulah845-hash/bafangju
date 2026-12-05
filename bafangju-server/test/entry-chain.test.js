'use strict';
/**
 * 商户上传资料 / 入驻审核链路回归测试。
 * 覆盖两个真实踩过的坑：
 * ① 小程序未选点时 JSON 显式传 null，Number(null)===0 会把门店坐标写成 (0,0)；
 * ② 后台列表渲染把 authed() 返回的 Response 当数组用，入驻申请/风控列表直接空白。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createStore } = require('../src/store');
const merchant = require('../src/domain/merchant');

const VALID = {
  name: '链路测试面馆', contact: '张三', phone: '13800001111',
  category: '餐饮美食', address: '益阳市赫山区测试路 1 号',
  licenseImgUrl: '/uploads-private/abcdef.png',
};

test('未选点（小程序显式 null）不会被写进 (0,0)，审核建档后仍为 null', () => {
  const db = createStore({});
  const a = merchant.submitEntryApplication(db, { ...VALID, lat: null, lng: null });
  assert.strictEqual(a.lat, null);
  assert.strictEqual(a.lng, null);
  const r = merchant.reviewEntryApplication(db, { applicationId: a.id, approved: true, operator: 'tester' });
  assert.strictEqual(r.application.status, 'approved');
  assert.strictEqual(r.merchant.lat, null);
  assert.strictEqual(r.merchant.lng, null);
});

test('已选点坐标原样保留；越界值与空串归一化为 null', () => {
  const db = createStore({});
  const a = merchant.submitEntryApplication(db, { ...VALID, lat: 23.1291, lng: 113.3644 });
  assert.deepEqual([a.lat, a.lng], [23.1291, 113.3644]);
  const b = merchant.submitEntryApplication(db, {
    ...VALID, name: '越界测试店', phone: '13800002222', lat: 999, lng: '',
  });
  assert.strictEqual(b.lat, null);
  assert.strictEqual(b.lng, null);
});

test('后台列表接口必须先解析 JSON 再渲染', () => {
  const root = path.join(__dirname, '../public/js');
  const targets = {
    'admin-merchants.js': ['/api/admin/merchant-applications'],
    'admin-governance.js': ['/api/admin/risk/blacklist', '/api/admin/risk/alerts', '/api/admin/risk/appeals'],
  };
  for (const [file, endpoints] of Object.entries(targets)) {
    const lines = fs.readFileSync(path.join(root, file), 'utf8').split('\n');
    for (const ep of endpoints) {
      const line = lines.find((l) => l.includes("authed('" + ep + "')"));
      assert.ok(line, file + ' 缺少 ' + ep + ' 调用');
      assert.match(line, /\.then\(\(r\) => r\.json\(\)\)/,
        file + ' 的 ' + ep + ' 必须解析 Response，否则 .map 会抛 TypeError');
    }
  }
});

test('商家资料接口：只读白名单，不下发证照地址与登录凭据', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/routes/merchant.js'), 'utf8');
  const from = src.indexOf("app.get('/api/merchant/profile'");
  assert.ok(from >= 0, '缺少 /api/merchant/profile 路由');
  const body = src.slice(from, from + 1800);
  assert.match(body, /const m = req\.merchant/, '必须走商家鉴权后的自身身份');
  assert.match(body, /licenseSubmitted: !!a\.licenseImgUrl/, '证照只回传是否已提交');
  assert.ok(!/res\.json\(\{\s*\.\.\.m/.test(body), '不得整行 spread 商家记录');
  assert.ok(!/passwordHash|licenseImgUrl:/.test(body.replace('licenseSubmitted: !!a.licenseImgUrl', '')),
    '不得把摘要或证照 URL 返回给小程序');
});

test('致命-8：未注册入驻页已删除，商家协议不再承诺可更新', () => {
  // 提审呈现为单商家自营：entry 页（分包+独立包）已随批次 C 删除，不得残留文件或导航引用
  const root = path.join(__dirname, '../../bafangju-miniprogram-user/subpkg-merchant/pages');
  assert.ok(!fs.existsSync(path.join(root, 'entry/entry.js')), '分包 entry 页应已删除');
  assert.ok(!fs.existsSync(path.join(root, 'entry/entry.wxml')), '分包 entry 页应已删除');
  const agreement = fs.readFileSync(path.join(root, 'agreement/agreement.wxml'), 'utf8');
  assert.ok(!/查看与更新店铺信息|我的 → 客服/.test(agreement), '协议不得再承诺页面内自助更新或不存在的客服入口');
});

test('致命-8：入驻前端入口已移除，后端入驻申请域函数仍保留供线下开通', () => {
  const userRoot = path.join(__dirname, '../../bafangju-miniprogram-user');
  for (const rel of ['pages/profile/profile.wxml', 'pages/profile/profile.js',
    'subpkg-merchant/pages/profile/profile.wxml', 'subpkg-merchant/pages/login/login.js',
    'pages/index/index.js', 'pages/index/index.wxml']) {
    const src = fs.readFileSync(path.join(userRoot, rel), 'utf8');
    assert.ok(!src.includes('entry/entry'), rel + ' 不得再引用已删除的 entry 页');
    assert.ok(!src.includes('goMerchants') && !src.includes('goMerchantDetail'), rel + ' 不得保留已删除页面的 handler');
  }
  assert.ok(!fs.existsSync(path.join(userRoot, 'pages/merchants/merchants.js')), 'merchants 页应已删除');
  assert.ok(!fs.existsSync(path.join(userRoot, 'pages/merchant-detail/merchant-detail.js')), 'merchant-detail 页应已删除');
  // 后端域函数保留（管理员线下开通/审核链路不变），仅前端自助入口下线
  assert.strictEqual(typeof merchant.submitEntryApplication, 'function');
});

test('入驻进度自助查询接口：双因子匹配且信息收窄（前端入口已下线，接口保留）', () => {
  // 服务端：名称+手机号双因子，只回状态/时间/驳回原因，不回证照与申请内容
  const pub = fs.readFileSync(path.join(__dirname, '../src/routes/public.js'), 'utf8');
  const from = pub.indexOf("app.get('/api/merchant-entry/status'");
  assert.ok(from >= 0, '缺少 GET /api/merchant-entry/status 路由');
  const body = pub.slice(from, from + 1200);
  assert.match(body, /a\.name === name && a\.phone === phone/, '必须名称+手机号双因子匹配');
  assert.ok(!/licenseImgUrl|shopImgUrl|contact/.test(body), '进度查询不得返回证照地址或联系人信息');
});
