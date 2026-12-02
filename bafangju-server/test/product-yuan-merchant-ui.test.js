'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '../..');
const money = require('../../bafangju-miniprogram-user/subpkg-merchant/utils/money');

for (const [input, expected] of [['99', 9900], ['9.90', 990], ['0.29', 29], ['0.01', 1], ['0', 0], ['', null], ['1.999', null], ['-1', null], ['1e3', null], ['90071992547410.00', null]]) {
  test(`商家端元转分 ${JSON.stringify(input)}`, () => assert.equal(money.productYuanToFen(input), expected));
}

test('H5 商家新增和编辑商品按元准确提交，空成本和多位小数拒绝', async () => {
  const nodes = {};
  const el = (id) => nodes[id] || (nodes[id] = { value: '', disabled: false, innerHTML: '' });
  for (const [id, value] of Object.entries({ pdName: '大米', pdPrice: '99.00', pdCost: '', pdCat: 'c1', pdSellingPoint: '', pdDescription: '', pdDelivery: 'store' })) el(id).value = value;
  const calls = [], toasts = [];
  const ctx = { document: { getElementById: el, addEventListener() {} }, toast: (msg) => toasts.push(msg), apiPost: async (url, body) => { calls.push({ url, body }); }, apiGet: async () => [] };
  vm.createContext(ctx); vm.runInContext(fs.readFileSync(path.join(root, 'bafangju-server/public/js/merchant-pages.js'), 'utf8'), ctx);
  vm.runInContext("P.cats = [{id:'c1'}];", ctx); ctx.loadProducts = () => {};
  await ctx.submitProduct(); assert.equal(calls.length, 0); assert.match(toasts.pop(), /成本/);
  el('pdCost').value = '0.29'; el('pdPrice').value = '99.999'; await ctx.submitProduct(); assert.equal(calls.length, 0);
  el('pdPrice').value = '99.00'; await ctx.submitProduct();
  assert.equal(calls[0].url, '/api/merchant/products/create'); assert.equal(calls[0].body.priceFen, 9900); assert.equal(calls[0].body.costFen, 29);
  vm.runInContext("P.editingId = 'p1';", ctx);
  el('pdPrice').value = '9.90'; el('pdCost').value = '2.50'; await ctx.submitProduct();
  assert.equal(calls[1].url, '/api/merchant/products/update'); assert.equal(calls[1].body.priceFen, 990); assert.equal(calls[1].body.costFen, 250);
});

test('商家小程序新增和编辑商品按元准确提交，空成本及多位小数被拒绝', async () => {
  let page; const calls = [], toasts = [];
  const api = { post: (url, body) => { calls.push({ url, body }); return Promise.resolve({ ok: true }); } };
  const ctx = { require: (name) => name.endsWith('/money') ? money : api, Page: (definition) => { page = definition; }, wx: { showToast: ({ title }) => toasts.push(title) } };
  vm.createContext(ctx); vm.runInContext(fs.readFileSync(path.join(root, 'bafangju-miniprogram-user/subpkg-merchant/pages/products/products.js'), 'utf8'), ctx);
  page.data = { ...page.data, categories: [{ id: 'c1' }], name: '大米', priceYuan: '99.00', costYuan: '', sellingPoint: '', description: '' };
  page.setData = (data) => Object.assign(page.data, data); page.cancelEdit = () => {}; page.load = () => {};
  page.submit(); assert.equal(calls.length, 0); assert.match(toasts.pop(), /成本/);
  page.data.costYuan = '0.29'; page.data.priceYuan = '99.999'; page.submit(); assert.equal(calls.length, 0);
  page.data.priceYuan = '99.00'; page.submit(); await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls[0].url, '/api/merchant/products/create'); assert.equal(calls[0].body.priceFen, 9900); assert.equal(calls[0].body.costFen, 29);
  page.data.editingId = 'p1'; page.data.priceYuan = '9.90'; page.data.costYuan = '2.50'; page.submit(); await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls[1].url, '/api/merchant/products/update'); assert.equal(calls[1].body.priceFen, 990); assert.equal(calls[1].body.costFen, 250);
});

test('商品改价不会追溯已下单的价格与成本快照', () => {
  const { createStore } = require('../src/store');
  const catalog = require('../src/domain/catalog');
  const svc = require('../src/services');
  const db = createStore(); db.categories.insert({ id: 'c1', name: '类目', r: 0.2 });
  const product = catalog.createProduct(db, { categoryId: 'c1', name: '大米', priceFen: 9900, costFen: 4529, deliveryType: 'store' });
  const { order } = svc.createOrder(db, { userId: 'u1', productId: product.id, idempotencyKey: 'yuan-snapshot' });
  const before = { priceFen: order.priceFen, costFen: order.costFen, paidFen: order.paidFen };
  catalog.updateProduct(db, { id: product.id, priceFen: 1999, costFen: 29 });
  assert.deepEqual({ priceFen: order.priceFen, costFen: order.costFen, paidFen: order.paidFen }, before);
  assert.equal(before.priceFen, 9900); assert.equal(before.costFen, 4529);
  assert.throws(() => catalog.updateProduct(db, { id: product.id, priceFen: Number.MAX_SAFE_INTEGER + 1 }), /标价/);
});
