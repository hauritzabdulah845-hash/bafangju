'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createStore } = require('../src/store');
const svc = require('../src/services');

function setup() {
  const db = createStore();
  db.users.insert({ id: 'u1' });
  db.categories.insert({ id: 'health', r: 0.5 });
  const product = db.products.insert({
    id: 'supplement', categoryId: 'health', name: '测试商品', status: 'on_sale',
    priceFen: 28600, costFen: 10000,
  });
  return { db, product };
}

test('已明确标记的内部测试订单不再把同用户相关商品锁为进度待核对', () => {
  const { db, product } = setup();
  const sibling = db.products.insert({
    id: 'fish-oil', categoryId: 'health', name: '同类目商品', status: 'on_sale',
    priceFen: 18000, costFen: 6000,
  });
  db.orders.insert({
    id: 'legacy-test-order', userId: 'u1', productId: product.id, categoryId: product.categoryId,
    status: 'paid', payType: 'WX_PAY', productCycleVersion: 0,
    progressReview: true, progressReviewReason: '历史类目订单支付待核对',
  });

  assert.equal(svc.productPricingReview(db, 'u1', product), true, '未标记的历史异常订单应触发保护');
  assert.equal(svc.productPricingReview(db, 'u1', sibling), true, '旧版类目订单会影响同类目的商品');

  db.orders.update('legacy-test-order', { adminTestOrder: true });
  assert.equal(svc.productPricingReview(db, 'u1', product), false, '明确标记为测试的订单不应阻断真实商品复购');
  assert.equal(svc.productPricingReview(db, 'u1', sibling), false, '同类目的其他商品也应解除该测试单造成的阻断');
});

test('测试单标记不绕过真实的类目历史进度保护', () => {
  const { db, product } = setup();
  db.progress.insert({
    id: 'u1:health', userId: 'u1', categoryId: 'health', done: 1, n: 3, status: 'accumulating',
  });
  db.orders.insert({
    id: 'legacy-test-order', userId: 'u1', productId: product.id, categoryId: product.categoryId,
    status: 'paid', payType: 'WX_PAY', productCycleVersion: 0,
    progressReview: true, adminTestOrder: true,
  });

  assert.equal(svc.productPricingReview(db, 'u1', product), true,
    '不能因为标记一笔测试单，就推断无法归属的历史进度也属于测试数据');
});
