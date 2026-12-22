'use strict';
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.WX_APPID = '';
process.env.WX_SECRET = '';
process.env.ADMIN_USER = 'admin';
process.env.ADMIN_PASSWORD = 'TestAdminPwd2026';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { app, db } = require('../src/server');
const catalog = require('../src/domain/catalog');
const adminUsers = require('../src/domain/adminUsers');
let server, base, token;
async function request(path, body, auth = token) {
  const res = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: 'Bearer ' + auth } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, data: await res.json() };
}
before(async () => {
  server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`;
  token = (await request('/api/admin/login', { username: 'admin', password: 'TestAdminPwd2026' }, null)).data.token;
  db.categories.insert({ id: 'detail-category', name: '测试类目', r: 0.2 });
});
after(async () => { if (server) await new Promise((r) => server.close(r)); });

test('详情图创建、排序、删除和公开展示；非法输入不产生部分更新且留审计', async () => {
  const one = '/uploads/detail-1.png', two = '/img/products/detail-2.jpg';
  const create = { categoryId: 'detail-category', name: '详情测试', priceFen: 9900, costFen: 4000, deliveryType: 'store', description: '商品介绍', imageUrl: '/uploads/main.png', detailImages: [one, two] };
  assert.equal((await request('/api/admin/catalog/products', create, null)).status, 401);
  const result = await request('/api/admin/catalog/products', create);
  assert.equal(result.status, 200); const id = result.data.product.id;
  assert.deepEqual(result.data.product.detailImages, [one, two]);
  const publicProduct = (await request('/api/products/' + id, undefined, null)).data;
  assert.deepEqual(publicProduct.detailImages, [one, two]);
  assert.equal(publicProduct.description, '商品介绍');
  assert.equal(publicProduct.costFen, undefined);
  for (const bad of [null, 'not-array', Array(11).fill(one), ['https://evil.test/a.png'], ['/uploads/../x.png'], ['']]) {
    assert.equal((await request('/api/admin/catalog/products/update', { id, name: '不应保存', detailImages: bad })).status, 400);
    assert.equal(db.products.get(id).name, '详情测试');
  }
  const changed = await request('/api/admin/catalog/products/update', { id, detailImages: [two, one] });
  assert.deepEqual(changed.data.product.changes.detailImages, { from: [one, two], to: [two, one] });
  assert.deepEqual((await request('/api/products/' + id, undefined, null)).data.detailImages, [two, one]);
  assert.ok(db.auditLogs.items.some((entry) => entry.action === 'catalog.product_update' && JSON.parse(entry.detail).changes.detailImages));
  await request('/api/admin/catalog/products/update', { id, detailImages: [] });
  assert.deepEqual(db.products.get(id).detailImages, []);
  assert.deepEqual((await request('/api/admin/catalog/products', { ...create, detailImages: [] })).data.product.detailImages, []);
  assert.equal((await request('/api/admin/catalog/products', { ...create, detailImages: ['https://evil.test'] })).status, 400);
});

test('旧商品兼容与商家编辑审核不受影响；商品上传权限可用', async () => {
  const p = catalog.createProduct(db, { categoryId: 'detail-category', name: '旧商品', priceFen: 5000, costFen: 3000 });
  delete p.detailImages;
  assert.equal((await request('/api/products/' + p.id, undefined, null)).status, 200);
  catalog.updateProduct(db, { id: p.id, detailImages: ['/uploads/a.png'] });
  assert.deepEqual(db.products.get(p.id).detailImages, ['/uploads/a.png']);
  db.merchants.insert({ id: 'detail-merchant', name: '商家' });
  const merchantProduct = catalog.submitProductByMerchant(db, { merchantId: 'detail-merchant', categoryId: 'detail-category', name: '待审核', priceFen: 5000, costFen: 2000 });
  assert.equal((await request('/api/products/' + merchantProduct.id, undefined, null)).status, 404);
  catalog.updateProduct(db, { id: merchantProduct.id, detailImages: ['/uploads/a.png'] });
  assert.equal(db.products.get(merchantProduct.id).status, 'pending_review');
  assert.equal((await request('/api/products/' + merchantProduct.id, undefined, null)).status, 404);
  catalog.reviewProductSubmission(db, { productId: merchantProduct.id, approved: true });
  assert.deepEqual((await request('/api/products/' + merchantProduct.id, undefined, null)).data.detailImages, ['/uploads/a.png']);
  catalog.merchantUpdateProduct(db, { merchantId: 'detail-merchant', productId: merchantProduct.id, name: '商家改名' });
  assert.equal(db.products.get(merchantProduct.id).status, 'pending_review');
  assert.deepEqual(db.products.get(merchantProduct.id).detailImages, ['/uploads/a.png']);
  assert.deepEqual(adminUsers.permsRequired('POST', '/upload'), ['content', 'catalog', 'merchants', 'localMerchants']);
});
