'use strict';
/**
 * 后台「商家资料编辑 + 商家券管理」端到端回归（HTTP 层）：
 * ① 商家资料可改：名称 / 联系人 / 类目 / 地址 / 坐标（历史缺陷：后台只能建档、启停、重置口令，
 *    商家迁址、换类目只能停用重建；列表也不展示类目与是否选点）；
 * ② 平台可查全部商家券并代商家停发 / 恢复（历史缺陷：后台只有「券数」，问题券无法处置）；
 * ③ 商家券名 / 门店地址过内容安全（历史缺陷：券名与地址是内容安全漏网入口）。
 */
const test = require('node:test');
const assert = require('node:assert');

process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.ADMIN_PASSWORD = 'SmokeTest2026x';
process.env.NODE_ENV = 'development';
// 开发环境内容安全走本地违禁词（生产走微信 msg_sec_check），这里注入一个测试禁词
process.env.CONTENT_SECURITY_BLOCK_WORDS = '违规测试词';

const { app } = require('../src/server');

let server;
let base;

test.before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      base = 'http://127.0.0.1:' + server.address().port;
      resolve();
    });
  });
});

test.after(() => { if (server) server.close(); });

async function call(method, path, body, token) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: 'Bearer ' + token } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function adminLogin() {
  const r = await call('POST', '/api/admin/login', { username: 'admin', password: 'SmokeTest2026x' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.data));
  return r.data.token;
}

async function createMerchant(aToken, { name, username }) {
  const r = await call('POST', '/api/admin/merchants/create', {
    name, contact: '张三 13800138000', username, password: 'manage12345',
    category: '餐饮美食', address: '天河区管理路 1 号', lat: 23.1291, lng: 113.3644,
  }, aToken);
  assert.strictEqual(r.status, 200, JSON.stringify(r.data));
  return r.data.merchant.id;
}

test('后台编辑商家资料：名称 / 联系人 / 类目 / 地址 / 坐标（含清空坐标）', async () => {
  const aToken = await adminLogin();
  const mid = await createMerchant(aToken, { name: '编辑前店名', username: 'edit_shop' });
  const other = await createMerchant(aToken, { name: '占位店', username: 'edit_other' });

  // 改名称 / 联系人 / 类目 / 地址 / 坐标
  const upd = await call('POST', '/api/admin/merchants/update', {
    merchantId: mid, name: '编辑后店名', contact: '李四 13900139000',
    category: '生鲜果蔬', address: '天河区迁址路 9 号', lat: 23.2, lng: 113.5,
  }, aToken);
  assert.strictEqual(upd.status, 200, JSON.stringify(upd.data));
  assert.strictEqual(upd.data.merchant.name, '编辑后店名');

  // 列表与用户端详情同步（列表新增类目 / 地址 / 坐标 / 门店主页字段）
  const row = (await call('GET', '/api/admin/merchants', null, aToken)).data.find((m) => m.id === mid);
  assert.strictEqual(row.name, '编辑后店名');
  assert.strictEqual(row.contact, '李四 13900139000');
  assert.strictEqual(row.category, '生鲜果蔬');
  assert.strictEqual(row.address, '天河区迁址路 9 号');
  assert.strictEqual(row.lat, 23.2);
  assert.strictEqual(row.lng, 113.5);
  assert.ok('coverUrl' in row && 'intro' in row && 'businessHours' in row && 'phone' in row, '后台应能看到门店主页资料');

  const detail = (await call('GET', '/api/merchants/' + mid)).data.merchant;
  assert.strictEqual(detail.name, '编辑后店名');
  assert.strictEqual(detail.address, '天河区迁址路 9 号');
  assert.strictEqual(detail.lat, 23.2);

  // 登录账号不变（改名后仍用账号登录）
  const relogin = await call('POST', '/api/merchant/login', { username: 'edit_shop', password: 'manage12345' });
  assert.strictEqual(relogin.status, 200, JSON.stringify(relogin.data));

  // 审计留痕：merchant.update 记录变更前后（detail 为 JSON 字符串）
  const logs = (await call('GET', '/api/admin/audit', null, aToken)).data;
  const hit = logs.map((l) => ({ ...l, meta: JSON.parse(l.detail || '{}') }))
    .find((l) => l.action === 'merchant.update' && String(l.meta.merchantId) === String(mid));
  assert.ok(hit, '编辑商家资料应写审计日志');
  assert.strictEqual(hit.actor, 'admin');
  assert.strictEqual(hit.meta.changes.name.from, '编辑前店名');
  assert.strictEqual(hit.meta.changes.name.to, '编辑后店名');
  assert.deepStrictEqual(hit.meta.changes.coord.to, [23.2, 113.5]);

  // 清空坐标：成对置空，不再进附近
  const clr = await call('POST', '/api/admin/merchants/update', { merchantId: mid, lat: '', lng: '' }, aToken);
  assert.strictEqual(clr.status, 200, JSON.stringify(clr.data));
  const cleared = (await call('GET', '/api/admin/merchants', null, aToken)).data.find((m) => m.id === mid);
  assert.strictEqual(cleared.lat, null);
  assert.strictEqual(cleared.lng, null);
  assert.strictEqual((await call('GET', '/api/merchants/' + mid)).data.merchant.lat, null);

  // 校验：重名 / 半截坐标 / 非法坐标 / 无变更 / 不存在
  const dup = await call('POST', '/api/admin/merchants/update', { merchantId: mid, name: '占位店' }, aToken);
  assert.strictEqual(dup.status, 400);
  assert.match(dup.data.error, /名称已存在/);
  const half = await call('POST', '/api/admin/merchants/update', { merchantId: mid, lat: 23.1 }, aToken);
  assert.strictEqual(half.status, 400);
  assert.match(half.data.error, /同时/);
  const bad = await call('POST', '/api/admin/merchants/update', { merchantId: mid, lat: 999, lng: 113 }, aToken);
  assert.strictEqual(bad.status, 400);
  assert.match(bad.data.error, /坐标不合法/);
  const none = await call('POST', '/api/admin/merchants/update', { merchantId: mid }, aToken);
  assert.strictEqual(none.status, 400);
  assert.match(none.data.error, /没有需要更新/);
  const missing = await call('POST', '/api/admin/merchants/update', { merchantId: 'no-such-id', name: '任意新名字' }, aToken);
  assert.strictEqual(missing.status, 400);
  assert.match(missing.data.error, /商家不存在/);

  // 另一个商家未受影响
  const otherRow = (await call('GET', '/api/admin/merchants', null, aToken)).data.find((m) => m.id === other);
  assert.strictEqual(otherRow.name, '占位店');
});

test('后台商家券：列表可查（带商家名与统计）→ 停发后用户端不可见 / 不可领 → 恢复', async () => {
  const aToken = await adminLogin();
  const mid = await createMerchant(aToken, { name: '券管理店', username: 'coupon_shop' });
  const mLogin = await call('POST', '/api/merchant/login', { username: 'coupon_shop', password: 'manage12345' });
  assert.strictEqual(mLogin.status, 200, JSON.stringify(mLogin.data));
  const mToken = mLogin.data.token;

  const made = await call('POST', '/api/merchant/coupons/create', {
    title: '券管理回归券', type: 'cash', amountOffFen: 500, minSpendFen: 1000,
  }, mToken);
  assert.strictEqual(made.status, 200, JSON.stringify(made.data));
  const cid = made.data.coupon.id;

  // 平台列表：可见、归属正确、金额已换算成元
  let list = (await call('GET', '/api/admin/coupons?limit=200', null, aToken)).data;
  let row = list.find((c) => c.id === cid);
  assert.ok(row, '后台应能看到商家券');
  assert.strictEqual(row.merchantId, mid);
  assert.strictEqual(row.merchantName, '券管理店');
  assert.strictEqual(row.amountOffYuan, 5);
  assert.strictEqual(row.minSpendYuan, 10);
  assert.strictEqual(row.status, 'valid');
  assert.strictEqual(row.claimed, 0);
  assert.strictEqual(row.used, 0);

  // 按商家 / 状态筛选
  const byMerchant = (await call('GET', '/api/admin/coupons?merchantId=' + mid, null, aToken)).data;
  assert.ok(byMerchant.length >= 1 && byMerchant.every((c) => c.merchantId === mid));
  assert.strictEqual((await call('GET', '/api/admin/coupons?status=paused', null, aToken)).data.length, 0);

  const uLogin = await call('POST', '/api/user/login', { code: 'coupon_admin_user' });
  const uToken = uLogin.data.token;
  assert.ok((await call('GET', '/api/coupons/available')).data.some((c) => c.id === cid), '停发前用户端应可见');

  // 平台停发
  const pause = await call('POST', '/api/admin/coupons/status', { couponId: cid, status: 'paused' }, aToken);
  assert.strictEqual(pause.status, 200, JSON.stringify(pause.data));
  assert.strictEqual(pause.data.coupon.status, 'paused');
  assert.ok(!(await call('GET', '/api/coupons/available')).data.some((c) => c.id === cid), '停发后用户端不应展示');
  const claim = await call('POST', '/api/coupons/claim', { couponId: cid }, uToken);
  assert.notStrictEqual(claim.status, 200, '停发后不得领取');
  assert.strictEqual((await call('GET', '/api/admin/coupons?status=paused', null, aToken)).data.length, 1);

  // 商家端看到同一状态（平台操作即商家操作）
  const mList = (await call('GET', '/api/merchant/coupons', null, mToken)).data;
  assert.strictEqual(mList.find((c) => c.id === cid).status, 'paused');

  // 恢复
  const resume = await call('POST', '/api/admin/coupons/status', { couponId: cid, status: 'valid' }, aToken);
  assert.strictEqual(resume.status, 200, JSON.stringify(resume.data));
  assert.ok((await call('GET', '/api/coupons/available')).data.some((c) => c.id === cid), '恢复后用户端应可见');
  const claimed = await call('POST', '/api/coupons/claim', { couponId: cid }, uToken);
  assert.strictEqual(claimed.status, 200, JSON.stringify(claimed.data));
  row = (await call('GET', '/api/admin/coupons?merchantId=' + mid, null, aToken)).data.find((c) => c.id === cid);
  assert.strictEqual(row.claimed, 1);

  // 非法操作
  const badStatus = await call('POST', '/api/admin/coupons/status', { couponId: cid, status: 'expired' }, aToken);
  assert.strictEqual(badStatus.status, 400);
  const missing = await call('POST', '/api/admin/coupons/status', { couponId: 'no-such-coupon', status: 'paused' }, aToken);
  assert.strictEqual(missing.status, 400);
  assert.match(missing.data.error, /券不存在/);
});

test('商家券名 / 门店地址过内容安全（公开文本的漏网入口）', async () => {
  const aToken = await adminLogin();
  const mid = await createMerchant(aToken, { name: '内容安全店', username: 'sec_shop' });
  const mLogin = await call('POST', '/api/merchant/login', { username: 'sec_shop', password: 'manage12345' });
  const mToken = mLogin.data.token;

  // 开发环境（未接微信内容安全）走本地兜底：禁词命中即拒
  const bad = await call('POST', '/api/merchant/coupons/create', {
    title: '违规测试词优惠券', type: 'cash', amountOffFen: 100, minSpendFen: 0,
  }, mToken);
  assert.strictEqual(bad.status, 422, JSON.stringify(bad.data));
  assert.strictEqual(bad.data.code, 'CONTENT_REJECTED');
  assert.ok(!(await call('GET', '/api/admin/coupons?merchantId=' + mid, null, aToken)).data.length, '被拒的券不应落库');

  const good = await call('POST', '/api/merchant/coupons/create', {
    title: '新店开业礼金券', type: 'cash', amountOffFen: 100, minSpendFen: 0,
  }, mToken);
  assert.strictEqual(good.status, 200, JSON.stringify(good.data));

  // 门店地址同样过检
  const addrBad = await call('POST', '/api/merchant/shop', {
    intro: '干净简介', address: '违规测试词大厦 1 号',
  }, mToken);
  assert.strictEqual(addrBad.status, 422, JSON.stringify(addrBad.data));
  assert.strictEqual(addrBad.data.code, 'CONTENT_REJECTED');
  assert.strictEqual((await call('GET', '/api/merchants/' + mid)).data.merchant.address, '天河区管理路 1 号', '被拒的地址不应落库');
  const addrOk = await call('POST', '/api/merchant/shop', {
    intro: '干净简介', address: '天河区正常路 2 号',
  }, mToken);
  assert.strictEqual(addrOk.status, 200, JSON.stringify(addrOk.data));
  assert.strictEqual((await call('GET', '/api/merchants/' + mid)).data.merchant.address, '天河区正常路 2 号');
});

test('前端契约守卫：后台券状态映射 / 用户端类目图标真源 / 商家轮播广告下线自助预订', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.resolve(__dirname, '../..');

  // 1) 后台商家券 UI 必须与券域状态取值（valid / paused）对齐
  const adminMerchantsJs = fs.readFileSync(path.join(root, 'bafangju-server/public/js/admin-merchants.js'), 'utf8');
  assert.match(adminMerchantsJs, /CP_STATUS\s*=\s*\{\s*valid:\s*\[/, '后台券状态映射应使用 valid');
  assert.match(adminMerchantsJs, /data-act="toggleCoupon"[\s\S]*?data-p1="valid"/, '恢复按钮应传 valid');
  assert.doesNotMatch(adminMerchantsJs, /data-act="toggleCoupon"[^>]*data-p1="active"/, '不得把恢复状态传成 active');

  // 2) 用户端类目词表与图标唯一真源（utils/categories.js），消除三页各自维护及 🏪 破图兜底
  const catalog = require('../src/domain/catalog');
  const userCats = require(path.join(root, 'bafangju-miniprogram-user/utils/categories.js'));
  assert.deepStrictEqual(
    userCats.CATEGORY_NAMES,
    catalog.DEFAULT_CATEGORIES.map((c) => c.name),
    '用户端类目词表须与服务端 DEFAULT_CATEGORIES 一致'
  );
  assert.strictEqual(userCats.catIcon('未知测试类目'), '/assets/icons/cat-shop.png');
  for (const rel of [
    'pages/index/index.js',
    'pages/merchants/merchants.js',
    'pages/merchant-detail/merchant-detail.js',
  ]) {
    const src = fs.readFileSync(path.join(root, 'bafangju-miniprogram-user', rel), 'utf8');
    assert.match(src, /require\(['"]\.\.\/\.\.\/utils\/categories['"]\)/, rel + ' 应复用 utils/categories');
    assert.ok(!src.includes('🏪'), rel + ' 不得再用 emoji 兜底 <image src>');
  }

  // 3) 商家端轮播广告页不再向已下线（410）的 /api/merchant/adslots/book 提交
  const merchantAdsJs = fs.readFileSync(path.join(root, 'bafangju-miniprogram-user/subpkg-merchant/pages/ads/ads.js'), 'utf8');
  assert.doesNotMatch(merchantAdsJs, /api\.post\(\s*['"]\/api\/merchant\/adslots\/book['"]/, '商家端不应继续调用已 410 下线的自助预订接口');
});

