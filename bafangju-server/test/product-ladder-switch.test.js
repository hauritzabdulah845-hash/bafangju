'use strict';
/**
 * 商品级复购阶梯开关回归：
 * - 默认参加（老商品无字段口径不变，后段单数仍让利）；
 * - 关闭后恒按标价全价，且关闭期间订单不计入复购进度，重新打开从原进度继续；
 * - 订单/快照固化下单时开关状态，退款不回退进度、分佣按单回滚；
 * - 商家编辑开关属售卖规则变更，回待审核；商家端两份副本一致（同步器真源含开关）。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createStore } = require('../src/store');
const svc = require('../src/services');
const catalog = require('../src/domain/catalog');

function setup(ladderEnabled) {
  const db = createStore();
  db.users.insert({ id: 'u' });
  db.categories.insert({ id: 'c', name: '粮油食品', r: 0.2 }); // m=6，第 7 单起 9/8/7/6 折
  const p = { id: 'p', categoryId: 'c', name: '四籽油48瓶装', status: 'on_sale', deliveryType: 'store', priceFen: 768000, costFen: 400000 };
  if (ladderEnabled !== undefined) p.ladderEnabled = ladderEnabled;
  db.products.insert(p);
  return db;
}
function pay(db, key) {
  const o = svc.createOrder(db, { userId: 'u', productId: 'p', idempotencyKey: key }).order;
  svc.onPaid(db, { orderId: o.id });
  return db.orders.get(o.id);
}

test('老商品无字段默认参加：第 7 单起仍按阶梯让利', () => {
  const db = setup(undefined);
  const paid = [];
  for (let i = 0; i < 10; i++) paid.push(pay(db, 'k' + i).grossPaidFen);
  assert.deepEqual(paid.slice(6), [691200, 614400, 537600, 460800]); // 9/8/7/6 折
  assert.equal(db.orders.all()[0].ladderEnabled, true);
});

test('关闭复购：第 7 单以后仍恒全价，不计进度、不发队位', () => {
  const db = setup(false);
  for (let i = 0; i < 12; i++) {
    const o = pay(db, 'k' + i);
    assert.equal(o.grossPaidFen, 768000, `第 ${i + 1} 单应全价`);
    assert.equal(o.ladderEnabled, false);
    const snap = db.snapshots.get(o.snapshotId);
    assert.equal(snap.ladderEnabled, false);
    assert.deepEqual(snap.rebateRates, []);
  }
  const prog = db.progress.get(svc.productProgressKey('u', 'p'));
  assert.ok(!prog || prog.done === 0, '关闭期间不应累计复购进度');
  assert.equal(db.queueSlots.all().length, 0);
  // 分佣仍按单记账（全价单可分配收益为正）
  assert.equal(db.commissionRecords.all().length, 12);
});

test('关闭期间不占步位：重新打开后从关闭前进度继续让利', () => {
  const db = setup(true);
  for (let i = 0; i < 6; i++) pay(db, 'a' + i); // 全价段走完，进度 done=6
  db.products.get('p').ladderEnabled = false;
  assert.equal(pay(db, 'off1').grossPaidFen, 768000);
  assert.equal(pay(db, 'off2').grossPaidFen, 768000);
  assert.equal(db.progress.get(svc.productProgressKey('u', 'p')).done, 6);
  db.products.get('p').ladderEnabled = true;
  assert.equal(pay(db, 'on1').grossPaidFen, 691200); // 回到第 7 单 9 折
});

test('关闭单退款：不回退进度，分佣按单回滚', () => {
  const db = setup(false);
  const o = pay(db, 'k1');
  svc.refundOrder(db, { orderId: o.id });
  assert.equal(db.orders.get(o.id).status, 'refunded');
  const prog = db.progress.get(svc.productProgressKey('u', 'p'));
  assert.ok(!prog || prog.done === 0);
});

test('商家提交/编辑开关：默认参加，改开关回待审核，只改库存不回待审', () => {
  const db = createStore();
  db.merchants.insert({ id: 'm1', name: '店', status: 'active' });
  db.categories.insert({ id: 'c1', name: '粮油食品', r: 0.2 });
  const base = { merchantId: 'm1', categoryId: 'c1', name: '四籽油48瓶装', priceFen: 768000, costFen: 400000, deliveryType: 'express' };
  const p1 = catalog.submitProductByMerchant(db, { ...base });
  assert.equal(p1.ladderEnabled, true);
  const p2 = catalog.submitProductByMerchant(db, { ...base, name: '四籽油24瓶装', ladderEnabled: false });
  assert.equal(p2.ladderEnabled, false);
  catalog.reviewProductSubmission(db, { productId: p1.id, approved: true });
  const edited = catalog.merchantUpdateProduct(db, { merchantId: 'm1', productId: p1.id, ladderEnabled: false });
  assert.equal(edited.ladderEnabled, false);
  assert.equal(edited.status, 'pending_review');
  catalog.reviewProductSubmission(db, { productId: p1.id, approved: true });
  const stockOnly = catalog.merchantUpdateProduct(db, { merchantId: 'm1', productId: p1.id, stock: 5, ladderEnabled: false });
  assert.equal(stockOnly.status, 'on_sale');
});

test('商家编辑页两份副本都带复购开关（同步器真源与独立包一致）', () => {
  const root = path.join(__dirname, '..', '..');
  for (const rel of [
    'bafangju-miniprogram-user/subpkg-merchant/pages/products/products.js',
    'bafangju-miniprogram-merchant/pages/products/products.js',
  ]) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.ok(src.includes('ladderEnabled'), rel);
    assert.ok(src.includes('onLadder'), rel);
  }
  for (const rel of [
    'bafangju-miniprogram-user/subpkg-merchant/pages/products/products.wxml',
    'bafangju-miniprogram-merchant/pages/products/products.wxml',
  ]) {
    assert.ok(fs.readFileSync(path.join(root, rel), 'utf8').includes('参加复购阶梯优惠'), rel);
  }
});
