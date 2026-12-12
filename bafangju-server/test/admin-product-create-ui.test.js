'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..', 'public');
const escapeScript = fs.readFileSync(path.join(root, 'js/html-escape.js'), 'utf8');

test('新增商品入口和独立抽屉保留填写指引、上传及提交控件', () => {
  const html = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
  const pane = html.slice(html.indexOf('<div class="pane" id="pane-catalog">'), html.indexOf('<!-- ============ 商家管理'));
  assert.match(pane, /onclick="openCreateProduct\(\)"[^>]*>＋新增商品/);
  assert.doesNotMatch(pane, /id="prodName"/);
  const drawer = html.slice(html.indexOf('<div id="createProductDrawer"'), html.indexOf('<!-- 商品详情抽屉'));
  for (const id of ['prodName', 'prodCat', 'prodPrice', 'prodCost', 'prodImgFile', 'prodSellingPoint', 'prodDesc', 'createProductSubmit']) {
    assert.match(drawer, new RegExp(`id="${id}"`));
  }
  assert.match(drawer, /新手填写指引/);
  assert.match(drawer, /onclick="createProduct\(\)"/);
});

test('新增抽屉保留草稿、阻止重复提交，失败可重试，成功清空并关闭', async () => {
  const nodes = {};
  const el = (id) => nodes[id] || (nodes[id] = { value: '', disabled: false, style: {}, removeAttribute() {}, classList: { on: false, add() { this.on = true; }, remove() { this.on = false; } } });
  for (const [id, value] of Object.entries({ prodCat: '1', prodName: '测试商品', prodPrice: '99.00', prodCost: '45.00', prodDelivery: 'express', prodMerchant: '', prodImg: '', prodSellingPoint: '', prodDesc: '', prodTaxRate: '', prodOpCost: '' })) el(id).value = value;
  let resolvePost, calls = 0, refreshes = 0, previews = 0;
  const ctx = { document: { querySelectorAll: () => [], getElementById: el }, paneData: {}, toast() {}, closeDrawer(id, event) { if (!event || event.target === el(id)) el(id).classList.remove('on'); }, post() { calls++; return new Promise((resolve) => { resolvePost = resolve; }); } };
  vm.createContext(ctx);
  vm.runInContext(escapeScript, ctx);
  vm.runInContext(fs.readFileSync(path.join(root, 'js/admin-catalog.js'), 'utf8'), ctx);
  ctx.loadCatalog = () => { refreshes++; };
  ctx.previewEcon = () => { previews++; };
  ctx.openCreateProduct();
  ctx.closeCreateProduct({ target: {} });
  assert.equal(el('createProductDrawer').classList.on, true);
  ctx.closeCreateProduct();
  assert.equal(el('prodName').value, '测试商品');
  ctx.openCreateProduct();
  const first = ctx.createProduct();
  await ctx.createProduct();
  assert.equal(calls, 1);
  resolvePost({ error: '填写错误' }); await first;
  assert.equal(el('createProductSubmit').disabled, false);
  assert.equal(el('createProductDrawer').classList.on, true);
  assert.equal(el('prodName').value, '测试商品');
  const second = ctx.createProduct();
  resolvePost({ product: { id: '1' } }); await second;
  assert.equal(el('createProductDrawer').classList.on, false);
  assert.equal(el('prodName').value, '');
  assert.equal(refreshes, 1); assert.equal(previews, 1);
});

test('详情图上传、排序、移除及预览使用当前表单内容', async () => {
  const nodes = {};
  const el = (id) => nodes[id] || (nodes[id] = { value: '', innerHTML: '', classList: { on: false, add() { this.on = true; } } });
  for (const [id, value] of Object.entries({ prodName: '<新商品>', prodPrice: '99.00', prodImg: '/uploads/main.png', prodSellingPoint: '当季', prodDesc: '两行\n介绍' })) el(id).value = value;
  let counter = 0;
  class FileReader { readAsDataURL() { this.result = 'data:image/png;base64,YWJj'; this.onload(); } }
  const context = { document: { querySelectorAll: () => [], getElementById: el }, paneData: {}, FileReader, toast() {}, escHtml: (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])), yuan: (n) => '¥' + (n / 100).toFixed(2), post: async () => ({ url: `/uploads/${++counter}.png` }) };
  vm.createContext(context);
  vm.runInContext(escapeScript, context);
  vm.runInContext(fs.readFileSync(path.join(root, 'js/admin-catalog.js'), 'utf8'), context);
  await context.uploadDetailImages({ files: [{ size: 1000 }, { size: 2000 }], value: 'x' }, 'create');
  assert.match(el('createDetailList').innerHTML, /1\.png/);
  context.moveDetailImage('create', 1, -1);
  context.previewProductForm('create');
  const preview = el('productPreviewBody').innerHTML;
  assert.ok(preview.indexOf('/uploads/2.png') < preview.indexOf('/uploads/1.png'));
  assert.match(preview, /&lt;新商品&gt;/);
  assert.match(preview, /¥99\.00/);
  context.removeDetailImage('create', 0);
  context.previewProductForm('create');
  assert.doesNotMatch(el('productPreviewBody').innerHTML, /\/uploads\/2.png/);
  assert.match(el('productPreviewBody').innerHTML, /\/uploads\/1.png/);
  assert.equal(el('productPreviewDrawer').classList.on, true);
});

test('元输入精确转换成分：空值、负数、多位小数、溢出均被拒绝', () => {
  const context = { document: { querySelectorAll: () => [] }, paneData: {} };
  vm.createContext(context);
  vm.runInContext(escapeScript, context);
  vm.runInContext(fs.readFileSync(path.join(root, 'js/admin-catalog.js'), 'utf8'), context);
  for (const [value, expected] of [['99', 9900], ['9.90', 990], ['0.01', 1], ['0.29', 29], ['1.01', 101], ['0', 0], ['001.2', 120]]) {
    assert.equal(context.parseProductYuan(value, '金额'), expected);
  }
  for (const value of ['', '-1', '1.999', '1e3', '.5', 'abc', '90071992547410.00']) {
    assert.throws(() => context.parseProductYuan(value, '金额'));
  }
  assert.equal(context.parseProductYuan('', '运营成本', true), undefined);
  assert.equal(context.productFenToYuan(9900), '99.00');
  assert.equal(context.productFenToYuan(1), '0.01');
  assert.equal(context.productFenToYuan(0), '0.00');
  assert.throws(() => context.productPriceFields('0', '0', ''), /标价/);
  assert.throws(() => context.productPriceFields('10', '10', ''), /成本/);
});

test('新增、编辑和快捷改价以元显示和提交；非法金额不得发请求', async () => {
  const nodes = {};
  const el = (id) => nodes[id] || (nodes[id] = { value: '', disabled: false, innerHTML: '', textContent: '', style: {}, removeAttribute() {}, classList: { add() {}, remove() {}, contains: () => false } });
  const vals = { prodCat: 'c1', prodName: '大米', prodPrice: '99.00', prodCost: '45.29', prodOpCost: '0.50', prodDelivery: 'express', prodMerchant: '', prodImg: '', prodSellingPoint: '', prodDesc: '', prodTaxRate: '' };
  for (const [id, value] of Object.entries(vals)) el(id).value = value;
  const requests = [], notices = [], prompts = [];
  const context = { document: { querySelectorAll: () => [], getElementById: el }, paneData: {}, toast: (msg) => notices.push(msg), closeDrawer() {}, escHtml: (s) => String(s == null ? '' : s), yuan: (n) => '¥' + (n / 100).toFixed(2), post: async (path, body) => { requests.push({ path, body }); return { product: { id: 'p1' } }; }, prompt: () => prompts.shift() };
  vm.createContext(context);
  vm.runInContext(escapeScript, context);
  vm.runInContext(fs.readFileSync(path.join(root, 'js/admin-catalog.js'), 'utf8'), context);
  context.loadCatalog = () => {}; context.previewEcon = () => {};
  el('prodPrice').value = '1.999'; await context.createProduct();
  assert.equal(requests.length, 0); assert.match(notices.pop(), /最多两位小数/);
  el('prodPrice').value = '99.00'; await context.createProduct();
  assert.equal(requests[0].body.priceFen, 9900);
  assert.equal(requests[0].body.costFen, 4529);
  assert.equal(requests[0].body.opCostFen, 50);
  vm.runInContext("PRODUCT_CACHE = [{ id:'p1', name:'大米', categoryId:'c1', priceFen:9900, costFen:4529, opCostFen:50, status:'on_sale' }]; CATALOG_META = {cats:[{id:'c1',name:'粮油'}],merchants:[]};", context);
  context.editProduct('p1');
  // PR #16 起编辑表单改为静态弹窗 + setVal 填值，不再动态生成 pdBody 表单片段
  assert.equal(el('epPrice').value, '99.00');
  assert.equal(el('epCost').value, '45.29');
  assert.equal(el('epOpCost').value, '0.50');
  for (const [id, value] of Object.entries({ epName:'大米', epCat:'c1', epPrice:'19.99', epCost:'0.29', epOpCost:'', epTaxRate:'', epDelivery:'express', epMerchant:'', epSellingPoint:'', epDesc:'', epImg:'' })) el(id).value = value;
  await context.saveProductEdit();
  assert.equal(requests[1].body.priceFen, 1999);
  assert.equal(requests[1].body.costFen, 29);
  assert.equal(requests[1].body.opCostFen, undefined);
  prompts.push('9.90', '2.50'); await context.editPrice('p1', '9900', '4529');
  assert.equal(requests[2].body.priceFen, 990); assert.equal(requests[2].body.costFen, 250);
  prompts.push('1e3', '2'); await context.editPrice('p1', '9900', '4529');
  assert.equal(requests.length, 3);
});
