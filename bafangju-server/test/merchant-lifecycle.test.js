'use strict';
/**
 * 实体商家「停用 / 坐标 / 建档」端到端回归（HTTP 层）：
 * ① 停用商家后，用户端商品不可见、不可下单、券不可领（历史缺陷：停用只拦登录，
 *    用户仍能付款买它的货、领它的券，而商家已登不进去发货/核销）；重新启用后恢复；
 * ② 未选点商家的详情不再下发 0,0 坐标（历史缺陷：Number(null) === 0，
 *    小程序「导航去这里」会把用户带到几内亚湾）；
 * ③ 后台建档带类目 / 地址 / 坐标 → 商家进入「附近商家」（历史缺陷：建档表单漏传这三个字段）；
 * ④ 商家类目词表公开接口与商品类目同源（消除「入驻类目 / 用户端图标 / 商品类目」三套词表）。
 */
const test = require('node:test');
const assert = require('node:assert');

process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.ADMIN_PASSWORD = 'SmokeTest2026x';
process.env.NODE_ENV = 'development';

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

const GZ = { lat: 23.1291, lng: 113.3644 }; // 广州天河（演示中心）

async function adminLogin() {
  const r = await call('POST', '/api/admin/login', { username: 'admin', password: 'SmokeTest2026x' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.data));
  return r.data.token;
}

/** 建档 → 商家登录 → 上架商品（提交 + 平台审核通过）→ 发券；返回各自身份与对象 id */
async function seedShop(aToken, { name, username, lat = GZ.lat, lng = GZ.lng, category = '餐饮美食' }) {
  const created = await call('POST', '/api/admin/merchants/create', {
    name, contact: '张三 13800138000', username, password: 'lifecycle12345',
    category, address: '天河区回归路 1 号', lat, lng,
  }, aToken);
  assert.strictEqual(created.status, 200, JSON.stringify(created.data));
  const mid = created.data.merchant.id;

  const mLogin = await call('POST', '/api/merchant/login', { username, password: 'lifecycle12345' });
  assert.strictEqual(mLogin.status, 200, JSON.stringify(mLogin.data));
  const mToken = mLogin.data.token;

  const cats = await call('GET', '/api/merchant/categories', null, mToken);
  assert.strictEqual(cats.status, 200);
  const catId = cats.data[0].id;

  const prod = await call('POST', '/api/merchant/products/create', {
    categoryId: catId, name: name + '商品', priceFen: 1000, costFen: 300, deliveryType: 'express',
  }, mToken);
  assert.strictEqual(prod.status, 200, JSON.stringify(prod.data));
  const pid = prod.data.product.id;
  const review = await call('POST', '/api/admin/catalog/products/review', { productId: pid, approved: true }, aToken);
  assert.strictEqual(review.status, 200, JSON.stringify(review.data));

  const coupon = await call('POST', '/api/merchant/coupons/create', {
    title: name + '券', type: 'cash', amountOffFen: 100, minSpendFen: 0,
  }, mToken);
  assert.strictEqual(coupon.status, 200, JSON.stringify(coupon.data));

  return { mid, mToken, pid, cid: coupon.data.coupon.id };
}

/** 登录用户 + 确认规则 + 建收货地址 */
async function seedUser(code) {
  const login = await call('POST', '/api/user/login', { code });
  assert.strictEqual(login.status, 200, JSON.stringify(login.data));
  const uToken = login.data.token;
  const rules = await call('GET', '/api/rules/version');
  const confirm = await call('POST', '/api/user/rules/confirm', { version: rules.data.version }, uToken);
  assert.strictEqual(confirm.status, 200);
  const addr = await call('POST', '/api/user/addresses', {
    name: '测试', phone: '13800138000', region: '北京市', address: '示例路 1 号 101 室',
  }, uToken);
  assert.strictEqual(addr.status, 200, JSON.stringify(addr.data));
  return { uToken, addressId: addr.data.address.id };
}

test('停用商家：商品不可见 / 不可下单 / 券不可领；平台自营不受影响；重新启用后恢复', async () => {
  const aToken = await adminLogin();
  const { mid, mToken, pid, cid } = await seedShop(aToken, { name: '停用回归店', username: 'disable_shop' });
  const { uToken, addressId } = await seedUser('lifecycle_user_1');

  // 平台自营商品（无归属商家）：任何商家停用都不应影响它
  const cats = await call('GET', '/api/admin/catalog/categories', null, aToken);
  const self = await call('POST', '/api/admin/catalog/products', {
    categoryId: cats.data[0].id, name: '平台自营回归品', priceFen: 2000, costFen: 800, deliveryType: 'store',
  }, aToken);
  assert.strictEqual(self.status, 200, JSON.stringify(self.data));
  const selfId = self.data.product.id;

  // 轮播广告代投：发额度 → 建广告位 → 代投上线
  const slotRes = await call('POST', '/api/admin/adslots/create', {
    name: '停用回归轮播位', position: 'home_banner', minDays: 7, feePerCycleFen: 10000,
  }, aToken);
  assert.strictEqual(slotRes.status, 200, JSON.stringify(slotRes.data));
  await call('POST', '/api/admin/ad-quotas/grant', { merchantId: mid, fen: 30000, note: '回归测试' }, aToken);
  const adBook = await call('POST', '/api/admin/adslots/book', {
    slotId: slotRes.data.slot.id, merchantId: mid, days: 7, title: '停用回归海报',
  }, aToken);
  assert.strictEqual(adBook.status, 200, JSON.stringify(adBook.data));
  const bookingId = adBook.data.booking.id;

  // ---- 停用前：可见、可下单、可领、轮播在投 ----
  let list = await call('GET', '/api/products');
  assert.ok(list.data.some((p) => p.id === pid), '停用前商品应在列表');
  assert.strictEqual((await call('GET', '/api/products/' + pid)).status, 200);
  assert.ok((await call('GET', '/api/coupons/available')).data.some((c) => c.id === cid), '停用前券应可领');
  assert.ok(((await call('GET', '/api/home')).data.banner || []).some((b) => b.bookingId === bookingId), '停用前轮播广告应展示');
  const before = await call('POST', '/api/orders', { productId: pid, addressId, idempotencyKey: 'lc-before' }, uToken);
  assert.strictEqual(before.status, 200, JSON.stringify(before.data));
  const beforeOrderId = before.data.order.id;
  const claim0 = await call('POST', '/api/coupons/claim', { couponId: cid }, uToken);
  assert.strictEqual(claim0.status, 200, JSON.stringify(claim0.data));

  // ---- 停用 ----
  const dis = await call('POST', '/api/admin/merchants/status', { merchantId: mid, status: 'disabled' }, aToken);
  assert.strictEqual(dis.status, 200);

  list = await call('GET', '/api/products');
  assert.ok(!list.data.some((p) => p.id === pid), '停用后商品不应出现在列表');
  assert.strictEqual((await call('GET', '/api/products/' + pid)).status, 404, '停用后商品详情应 404');
  const order = await call('POST', '/api/orders', { productId: pid, addressId, idempotencyKey: 'lc-after' }, uToken);
  assert.strictEqual(order.status, 400, '停用后不得下单');
  assert.match(order.data.error, /商品不可售/);
  // 停用前已创建的待支付订单：停用后不得继续支付（避免用户付款而商家无法发货）
  const prepayDis = await call('POST', '/api/payment/prepay', { orderId: beforeOrderId }, uToken);
  assert.strictEqual(prepayDis.status, 400, '停用后待支付订单不得预下单');
  assert.match(prepayDis.data.error, /商家已停用/);
  const notifyDis = await call('POST', '/api/payment/notify', { orderId: beforeOrderId }, uToken);
  assert.strictEqual(notifyDis.status, 400, '停用后待支付订单不得模拟支付');
  // 停用后该商家的轮播广告不再展示
  assert.ok(!((await call('GET', '/api/home')).data.banner || []).some((b) => b.bookingId === bookingId), '停用后轮播广告不应展示');
  assert.ok(!(await call('GET', '/api/coupons/available')).data.some((c) => c.id === cid), '停用后券不应再展示');
  // 换一个新用户按 ID 直接领：同样拒绝（防绕过列表）
  const u2 = await seedUser('lifecycle_user_2');
  const claim = await call('POST', '/api/coupons/claim', { couponId: cid }, u2.uToken);
  assert.strictEqual(claim.status, 400, '停用后不得领券');
  assert.match(claim.data.error, /已停用/);

  // 商家端：登录被拒、既有 token 403、用户端店铺 404
  const relogin = await call('POST', '/api/merchant/login', { username: 'disable_shop', password: 'lifecycle12345' });
  assert.strictEqual(relogin.status, 400);
  assert.strictEqual((await call('GET', '/api/merchant/profile', null, mToken)).status, 403);
  assert.strictEqual((await call('GET', '/api/merchants/' + mid)).status, 404);

  // 用户已领的券仍展示（权益不隐藏），但明确标记商家已停用
  const mine = await call('GET', '/api/user/coupons', null, uToken);
  const held = mine.data.find((c) => c.couponId === cid);
  assert.ok(held, '已领取的券不应被隐藏');
  assert.strictEqual(held.merchantDisabled, true);

  // 平台自营商品不受影响
  assert.ok(list.data.some((p) => p.id === selfId), '平台自营商品不应受商家停用影响');
  const selfOrder = await call('POST', '/api/orders', { productId: selfId, idempotencyKey: 'lc-self' }, u2.uToken);
  assert.strictEqual(selfOrder.status, 200, JSON.stringify(selfOrder.data));

  // ---- 重新启用：恢复可见 / 可下单 / 可领 ----
  const en = await call('POST', '/api/admin/merchants/status', { merchantId: mid, status: 'active' }, aToken);
  assert.strictEqual(en.status, 200);
  list = await call('GET', '/api/products');
  assert.ok(list.data.some((p) => p.id === pid), '启用后商品应恢复展示');
  assert.strictEqual((await call('GET', '/api/products/' + pid)).status, 200);
  const again = await call('POST', '/api/orders', { productId: pid, addressId: u2.addressId, idempotencyKey: 'lc-reenable' }, u2.uToken);
  assert.strictEqual(again.status, 200, JSON.stringify(again.data));
  assert.strictEqual((await call('POST', '/api/payment/prepay', { orderId: beforeOrderId }, uToken)).status, 200, '启用后待支付订单应恢复可付');
  assert.ok(((await call('GET', '/api/home')).data.banner || []).some((b) => b.bookingId === bookingId), '启用后轮播广告应恢复展示');
  assert.ok((await call('GET', '/api/coupons/available')).data.some((c) => c.id === cid), '启用后券应恢复可领');
});

test('未选点商家：详情不再下发 0,0 坐标（避免导航到几内亚湾）', async () => {
  const aToken = await adminLogin();
  const created = await call('POST', '/api/admin/merchants/create', {
    name: '无坐标回归店', contact: '李四 13900139000', username: 'noloc_shop', password: 'lifecycle12345',
    category: '家政服务', address: '上门服务',
  }, aToken);
  assert.strictEqual(created.status, 200, JSON.stringify(created.data));
  const mid = created.data.merchant.id;

  const detail = await call('GET', '/api/merchants/' + mid + '?lat=' + GZ.lat + '&lng=' + GZ.lng);
  assert.strictEqual(detail.status, 200);
  assert.strictEqual(detail.data.merchant.lat, null, '未选点商家 lat 必须为 null');
  assert.strictEqual(detail.data.merchant.lng, null, '未选点商家 lng 必须为 null');
  assert.strictEqual(detail.data.merchant.distanceM, null);
  assert.strictEqual(detail.data.merchant.distanceText, '');

  // 未选点商家不进附近列表（口径不变）
  const nearby = await call('GET', '/api/merchants/nearby?lat=' + GZ.lat + '&lng=' + GZ.lng + '&radius=100000');
  assert.ok(!nearby.data.merchants.some((m) => m.id === mid));
});

test('后台建档带类目 / 地址 / 坐标 → 商家进入「附近商家」', async () => {
  const aToken = await adminLogin();
  const created = await call('POST', '/api/admin/merchants/create', {
    name: '建档回归店', contact: '王五 13700137000', username: 'create_shop', password: 'lifecycle12345',
    category: '生鲜果蔬', address: '天河区建档路 8 号', lat: 23.1301, lng: 113.3654,
  }, aToken);
  assert.strictEqual(created.status, 200, JSON.stringify(created.data));
  const mid = created.data.merchant.id;

  const row = (await call('GET', '/api/admin/merchants', null, aToken)).data.find((m) => m.id === mid);
  assert.strictEqual(row.category, '生鲜果蔬');
  assert.strictEqual(row.address, '天河区建档路 8 号');
  assert.strictEqual(row.lat, 23.1301);
  assert.strictEqual(row.lng, 113.3654);

  const nearby = await call('GET', '/api/merchants/nearby?lat=' + GZ.lat + '&lng=' + GZ.lng + '&radius=3000');
  const hit = nearby.data.merchants.find((m) => m.id === mid);
  assert.ok(hit, '带坐标建档的商家应出现在附近列表');
  assert.strictEqual(hit.category, '生鲜果蔬');

  // 非法坐标：服务端归一化为 null（不进附近），不落成 0,0
  const bad = await call('POST', '/api/admin/merchants/create', {
    name: '坐标非法店', username: 'badcoord_shop', password: 'lifecycle12345', lat: 'abc', lng: 113,
  }, aToken);
  assert.strictEqual(bad.status, 200);
  const badRow = (await call('GET', '/api/admin/merchants', null, aToken)).data.find((m) => m.id === bad.data.merchant.id);
  assert.strictEqual(badRow.lat, null);
  assert.strictEqual(badRow.lng, null);
});

test('商家类目词表：公开接口与商品类目同源', async () => {
  const r = await call('GET', '/api/merchant-categories');
  assert.strictEqual(r.status, 200);
  const names = r.data.categories.map((c) => c.name);
  assert.ok(names.includes('餐饮美食') && names.includes('生鲜果蔬'), '应包含本地生活标准类目');
  const admin = await call('GET', '/api/admin/catalog/categories', null, await adminLogin());
  assert.deepStrictEqual(names, admin.data.map((c) => c.name), '商家类目词表必须与商品类目一致（同源）');
  // 只暴露 id / name，不泄露阶梯参数 r 等运营配置
  assert.deepStrictEqual(Object.keys(r.data.categories[0]).sort(), ['id', 'name']);
});
