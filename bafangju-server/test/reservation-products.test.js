'use strict';
/**
 * 预约型商品中期能力回归（服务日期 + 库存 + 核销有效期）：
 * ① 商品字段清洗：stock 非负整数/null、verifyValidDays 1~365/null、requireServiceDate 布尔；
 * ② 商家仅调库存不回审（在售即时生效），改售卖规则仍回 pending_review；
 * ③ 下单：requireServiceDate 商品必须带合法服务日期（今天~+365 天），非法/过去日期拒绝；
 * ④ 库存：下单占位 -1，售罄拒单；取消/退款归还；不限库存（null）不受影响；
 * ⑤ 支付成功起算核销有效期，过期核销码拒绝核销；
 * ⑥ 路由白名单透传 serviceDate（POST /api/orders）。
 */
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.WX_APPID = '';
process.env.WX_SECRET = '';
process.env.ADMIN_USER = 'admin';
process.env.ADMIN_PASSWORD = 'ReserveTestAdminPwd2026';

const test = require('node:test');
const assert = require('node:assert');
const { createStore } = require('../src/store');
const svc = require('../src/services');
const catalog = require('../src/domain/catalog');
const fulfillment = require('../src/domain/fulfillment');
const ua = require('../src/domain/userAccount');
const bizdate = require('../src/domain/bizdate');

function setup() {
  const db = createStore();
  db.merchants.insert({ id: 'm1', name: '山水酒店', status: 'active' });
  db.categories.insert({ id: 'c1', name: '酒店旅行', r: 0.1 });
  db.categories.insert({ id: 'c2', name: '粮油食品', r: 0.2 });
  db.users.insert({ id: 'u1', nickname: '买家', createdAt: new Date().toISOString() });
  return db;
}

function makeHotel(db, extra = {}) {
  return catalog.createProduct(db, {
    categoryId: 'c1', name: '山景房一晚', priceFen: 30000, costFen: 10000,
    deliveryType: 'store', merchantId: 'm1', ...extra,
  });
}

/* ---------------- ① 商品字段清洗 ---------------- */

test('预约字段清洗：库存非负整数、核销有效期 1~365、服务日期布尔', () => {
  const db = setup();
  const p = makeHotel(db, { stock: 5, verifyValidDays: 7, requireServiceDate: true });
  assert.strictEqual(p.stock, 5);
  assert.strictEqual(p.verifyValidDays, 7);
  assert.strictEqual(p.requireServiceDate, true);

  assert.throws(() => makeHotel(db, { stock: -1 }), /库存/);
  assert.throws(() => makeHotel(db, { stock: 1.5 }), /库存/);
  assert.throws(() => makeHotel(db, { verifyValidDays: 0 }), /有效期/);
  assert.throws(() => makeHotel(db, { verifyValidDays: 366 }), /有效期/);

  // 更新语义：undefined 不改；null 清空
  const q = catalog.updateProduct(db, { id: p.id, stock: 10 });
  assert.strictEqual(q.stock, 10);
  assert.strictEqual(q.verifyValidDays, 7); // 未传 = 不改
  const r = catalog.updateProduct(db, { id: p.id, stock: null, verifyValidDays: null, requireServiceDate: false });
  assert.strictEqual(r.stock, null);
  assert.strictEqual(r.verifyValidDays, null);
  assert.strictEqual(r.requireServiceDate, false);
});

/* ---------------- ② 商家改库存不回审 ---------------- */

test('商家仅调库存：在售保持 on_sale；改售卖规则仍回 pending_review', () => {
  const db = setup();
  const p = catalog.submitProductByMerchant(db, {
    merchantId: 'm1', categoryId: 'c1', name: '山景房一晚', priceFen: 30000, costFen: 10000,
    deliveryType: 'store', stock: 3, verifyValidDays: 7, requireServiceDate: true,
  });
  catalog.reviewProductSubmission(db, { productId: p.id, approved: true });
  assert.strictEqual(db.products.get(p.id).status, 'on_sale');

  // 库存调整（酒店每日房量）：即时生效、不回审
  const afterStock = catalog.merchantUpdateProduct(db, { merchantId: 'm1', productId: p.id, stock: 8 });
  assert.strictEqual(afterStock.status, 'on_sale');
  assert.strictEqual(db.products.get(p.id).stock, 8);
  assert.ok(db.auditLogs.slice(-10).some((l) => l.action === 'catalog.product_stock_update'));

  // 改价（售卖规则）：回待审停售
  const afterPrice = catalog.merchantUpdateProduct(db, { merchantId: 'm1', productId: p.id, priceFen: 36000 });
  assert.strictEqual(afterPrice.status, 'pending_review');
  assert.strictEqual(db.products.get(p.id).priceFen, 36000);
});

/* ---------------- ③ 服务日期校验 ---------------- */

test('服务日期：必填缺失/过去/非法格式/超远期均拒绝，合法日期落单', () => {
  const db = setup();
  const hotel = makeHotel(db, { requireServiceDate: true });

  assert.throws(
    () => svc.createOrder(db, { userId: 'u1', productId: hotel.id, idempotencyKey: 'sd1' }),
    /服务日期/
  );
  assert.throws(
    () => svc.createOrder(db, { userId: 'u1', productId: hotel.id, idempotencyKey: 'sd2', serviceDate: '2020-01-01' }),
    /不能早于今天/
  );
  assert.throws(
    () => svc.createOrder(db, { userId: 'u1', productId: hotel.id, idempotencyKey: 'sd3', serviceDate: '2026-02-30' }),
    /无效/
  );
  assert.throws(
    () => svc.createOrder(db, { userId: 'u1', productId: hotel.id, idempotencyKey: 'sd4', serviceDate: 'garbage' }),
    /YYYY-MM-DD/
  );
  assert.throws(
    () => svc.createOrder(db, { userId: 'u1', productId: hotel.id, idempotencyKey: 'sd5', serviceDate: bizdate.dayOffset(366) }),
    /365/
  );

  const tomorrow = bizdate.dayOffset(1);
  const { order } = svc.createOrder(db, { userId: 'u1', productId: hotel.id, idempotencyKey: 'sd6', serviceDate: tomorrow });
  assert.strictEqual(order.serviceDate, tomorrow);

  // 非预约商品：不传日期可以下单；传了则校验并留存
  const rice = catalog.createProduct(db, {
    categoryId: 'c2', name: '大米 5kg', priceFen: 5000, costFen: 2000, deliveryType: 'express',
  });
  const addr = ua.saveAddress(db, {
    userId: 'u1', name: '张三', phone: '13800000000', region: '广东省广州市天河区', address: '体育西路 1 号',
  });
  const { order: o1 } = svc.createOrder(db, { userId: 'u1', productId: rice.id, addressId: addr.id, idempotencyKey: 'sd7' });
  assert.strictEqual(o1.serviceDate, null);
  svc.onPaid(db, { orderId: o1.id });
  const { order: o2 } = svc.createOrder(db, {
    userId: 'u1', productId: rice.id, addressId: addr.id, idempotencyKey: 'sd8', serviceDate: bizdate.dayOffset(3),
  });
  assert.strictEqual(o2.serviceDate, bizdate.dayOffset(3));
  svc.onPaid(db, { orderId: o2.id });
  assert.throws(
    () => svc.createOrder(db, { userId: 'u1', productId: rice.id, addressId: addr.id, idempotencyKey: 'sd9', serviceDate: 'not-a-date' }),
    /YYYY-MM-DD/
  );
});

/* ---------------- ④ 库存占位与归还 ---------------- */

test('库存：下单占位、售罄拒单、取消/退款归还、不限库存不受影响', () => {
  const db = setup();
  const hotel = makeHotel(db, { stock: 1, requireServiceDate: true });
  const day = bizdate.dayOffset(1);

  const { order } = svc.createOrder(db, { userId: 'u1', productId: hotel.id, idempotencyKey: 'st1', serviceDate: day });
  assert.strictEqual(order.stockHeld, true);
  assert.strictEqual(db.products.get(hotel.id).stock, 0);

  // 售罄拒单（且不消耗幂等占位以外的状态：商品库存保持 0）
  assert.throws(
    () => svc.createOrder(db, { userId: 'u2', productId: hotel.id, idempotencyKey: 'st2', serviceDate: day }),
    /约满|售罄/
  );
  assert.strictEqual(db.products.get(hotel.id).stock, 0);

  // 超时取消 → 归还
  db.orders.update(order.id, { expireAt: Date.now() - 1 });
  svc.releaseOrder(db, order.id);
  assert.strictEqual(db.orders.get(order.id).status, 'cancelled');
  assert.strictEqual(db.products.get(hotel.id).stock, 1);
  assert.strictEqual(db.orders.get(order.id).stockHeld, false);
  // 重复释放不重复归还
  svc.releaseOrder(db, order.id);
  assert.strictEqual(db.products.get(hotel.id).stock, 1);

  // 支付后退款 → 归还
  const { order: o2 } = svc.createOrder(db, { userId: 'u1', productId: hotel.id, idempotencyKey: 'st3', serviceDate: day });
  assert.strictEqual(db.products.get(hotel.id).stock, 0);
  svc.onPaid(db, { orderId: o2.id });
  svc.refundOrder(db, { orderId: o2.id });
  assert.strictEqual(db.orders.get(o2.id).status, 'refunded');
  assert.strictEqual(db.products.get(hotel.id).stock, 1);
  assert.strictEqual(db.orders.get(o2.id).stockHeld, false);

  // 不限库存（null）：下单不扣、不占位
  const rice = catalog.createProduct(db, {
    categoryId: 'c2', name: '大米 5kg', priceFen: 5000, costFen: 2000, deliveryType: 'express',
  });
  const addr = ua.saveAddress(db, {
    userId: 'u1', name: '张三', phone: '13800000000', region: '广东省广州市天河区', address: '体育西路 1 号',
  });
  const { order: o3 } = svc.createOrder(db, { userId: 'u1', productId: rice.id, addressId: addr.id, idempotencyKey: 'st4' });
  assert.strictEqual(o3.stockHeld, false);
  assert.strictEqual(db.products.get(rice.id).stock, null);
});

test('下单中途校验失败（缺地址）回滚库存占位，不留半扣', () => {
  const db = setup();
  const rice = catalog.createProduct(db, {
    categoryId: 'c2', name: '大米 5kg', priceFen: 5000, costFen: 2000, deliveryType: 'express', stock: 3,
  });
  assert.throws(
    () => svc.createOrder(db, { userId: 'u1', productId: rice.id, idempotencyKey: 'rb1' }), // express 未带地址
    /地址/
  );
  assert.strictEqual(db.products.get(rice.id).stock, 3); // 事务回滚，库存未被扣减
});

/* ---------------- ⑤ 核销有效期 ---------------- */

test('核销有效期：支付成功起算，过期拒绝核销，未过期正常核销', () => {
  const db = setup();
  const hotel = makeHotel(db, { verifyValidDays: 7, requireServiceDate: true });
  const day = bizdate.dayOffset(1);

  const { order } = svc.createOrder(db, { userId: 'u1', productId: hotel.id, idempotencyKey: 've1', serviceDate: day });
  // 支付前不落有效期
  assert.strictEqual(db.orders.get(order.id).verifyExpireAt, undefined);
  svc.onPaid(db, { orderId: order.id });
  const paid = db.orders.get(order.id);
  assert.ok(paid.verifyExpireAt, '支付后应有核销有效期');
  const remainMs = Date.parse(paid.verifyExpireAt) - Date.now();
  assert.ok(remainMs > 6 * 86400000 && remainMs <= 7 * 86400000, '有效期 ≈ 7 天');

  // 未过期：正常核销
  fulfillment.verifyStoreOrder(db, { orderId: order.id, verifyCode: paid.verifyCode, merchantId: 'm1' });
  assert.strictEqual(db.orders.get(order.id).status, 'done');

  // 过期订单：拒绝核销
  const { order: o2 } = svc.createOrder(db, { userId: 'u1', productId: hotel.id, idempotencyKey: 've2', serviceDate: day });
  svc.onPaid(db, { orderId: o2.id });
  db.orders.update(o2.id, { verifyExpireAt: new Date(Date.now() - 1000).toISOString() });
  assert.throws(
    () => fulfillment.verifyStoreOrder(db, { orderId: o2.id, verifyCode: db.orders.get(o2.id).verifyCode, merchantId: 'm1' }),
    /过期/
  );
  assert.strictEqual(db.orders.get(o2.id).status, 'paid'); // 状态不变，可走售后退款

  // 未配置有效期：不过期
  const noExpiry = makeHotel(db, { name: '无期限券', requireServiceDate: false });
  const { order: o3 } = svc.createOrder(db, { userId: 'u1', productId: noExpiry.id, idempotencyKey: 've3' });
  svc.onPaid(db, { orderId: o3.id });
  assert.strictEqual(db.orders.get(o3.id).verifyExpireAt, undefined);
  fulfillment.verifyStoreOrder(db, { orderId: o3.id, verifyCode: db.orders.get(o3.id).verifyCode, merchantId: 'm1' });
  assert.strictEqual(db.orders.get(o3.id).status, 'done');
});

/* ---------------- ⑥ 路由白名单透传 serviceDate ---------------- */

test('POST /api/orders 透传 serviceDate；商品详情下发预约字段', async () => {
  const { app, db } = require('../src/server');
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    const login = await fetch(base + '/api/user/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: '预约用户' }),
    }).then((r) => r.json());
    const token = login.token;
    const rules = await fetch(base + '/api/rules/version').then((r) => r.json());
    await fetch(base + '/api/user/rules/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ version: rules.version, source: 'order', clientRevision: 'product-wallet-1' }),
    });

    // 服务端 db 是独立实例：补种商家/类目后建商品
    db.merchants.insert({ id: 'm1', name: '山水酒店', status: 'active' });
    db.categories.insert({ id: 'c1', name: '酒店旅行', r: 0.1 });
    const hotel = makeHotel(db, { requireServiceDate: true, stock: 4, verifyValidDays: 3 });
    const day = bizdate.dayOffset(2);

    // 商品详情：预约字段对用户端可见
    const detail = await fetch(base + '/api/products/' + hotel.id).then((r) => r.json());
    assert.strictEqual(detail.requireServiceDate, true);
    assert.strictEqual(detail.stock, 4);
    assert.strictEqual(detail.verifyValidDays, 3);

    // 缺日期 → 400
    const miss = await fetch(base + '/api/orders', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ productId: hotel.id, clientRevision: 'product-wallet-1', idempotencyKey: 'http1' }),
    });
    assert.strictEqual(miss.status, 400);
    assert.match((await miss.json()).error, /服务日期/);

    // 带日期 → 200 且订单留存
    const ok = await fetch(base + '/api/orders', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ productId: hotel.id, clientRevision: 'product-wallet-1', idempotencyKey: 'http2', serviceDate: day }),
    });
    assert.strictEqual(ok.status, 200);
    const body = await ok.json();
    assert.strictEqual(body.order.serviceDate, day);
    assert.strictEqual(body.order.stockHeld, true);
    assert.strictEqual(db.products.get(hotel.id).stock, 3);
    // 库存字段对用户端可见
    const after = await fetch(base + '/api/products/' + hotel.id).then((r) => r.json());
    assert.strictEqual(after.stock, 3);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
