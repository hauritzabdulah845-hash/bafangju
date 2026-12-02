'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..', 'public');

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
  for (const [id, value] of Object.entries({ prodCat: '1', prodName: '测试商品', prodPrice: '9900', prodCost: '4500', prodDelivery: 'express', prodMerchant: '', prodImg: '', prodSellingPoint: '', prodDesc: '', prodTaxRate: '', prodOpCost: '' })) el(id).value = value;
  let resolvePost, calls = 0, refreshes = 0, previews = 0;
  const ctx = { document: { querySelectorAll: () => [], getElementById: el }, paneData: {}, toast() {}, closeDrawer(id, event) { if (!event || event.target === el(id)) el(id).classList.remove('on'); }, post() { calls++; return new Promise((resolve) => { resolvePost = resolve; }); } };
  vm.createContext(ctx);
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
