'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..', 'public');
const script = fs.readFileSync(path.join(root, 'js/admin-promotion.js'), 'utf8');
const escape = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function fixture(authed) {
  const nodes = {};
  const get = (id) => nodes[id] || (nodes[id] = { value: '', textContent: '', innerHTML: '', hidden: false, disabled: false });
  const ctx = { document: { getElementById: get }, URLSearchParams, escHtml: escape, authed };
  vm.createContext(ctx);
  vm.runInContext(script, ctx);
  return { ctx, get };
}
const result = (items, parent = null, page = 1, totalPages = 1) => ({ ok: true, json: async () => ({ items, parent, page, totalPages, total: items.length }) });

test('推广页提供搜索、路径、用户列表和分页，关系说明清晰', () => {
  const html = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
  const pane = html.slice(html.indexOf('<div class="pane" id="pane-promotion">'), html.indexOf('<!-- ============ 经营看板'));
  for (const id of ['promotionQuery', 'promotionBreadcrumb', 'promotionParent', 'promotionList', 'promotionPrev', 'promotionNext']) assert.match(pane, new RegExp(`id="${id}"`));
  assert.match(pane, /搜索范围为全部用户/);
  assert.match(pane, /转发但未绑定不会显示/);
  assert.doesNotMatch(pane, /<table/);
});

test('全局搜索、向下查看、面包屑返回保留搜索和页码，详情安全转义', async () => {
  const urls = [];
  const people = {
    first: { id: '1', displayName: '<张*>', directCount: 1, inviteCode: 'ABC', inviterId: null },
    child: { id: '2', displayName: '李*', directCount: 0, inviterId: '1', inviterName: '<张*>', boundAt: null },
  };
  const { ctx, get } = fixture(async (url) => {
    urls.push(url);
    const q = new URLSearchParams(url.split('?')[1]);
    if (q.get('parentId') === '1') return result([people.child], people.first);
    if (q.get('parentId') === '2') return result([], people.child);
    return result([people.first], null, Number(q.get('page')), 2);
  });
  get('promotionQuery').value = '张';
  await ctx.searchPromotion();
  assert.equal(new URLSearchParams(urls.at(-1).split('?')[1]).get('q'), '张');
  assert.match(get('promotionList').innerHTML, /&lt;张\*&gt;/);
  assert.doesNotMatch(get('promotionList').innerHTML, /<张\*>/);
  assert.match(get('promotionList').innerHTML, /<details/);
  await ctx.promotionPage(1);
  await ctx.promotionOpen(0);
  assert.match(get('promotionBreadcrumb').innerHTML, /全部用户.*&lt;张\*&gt;/);
  assert.match(get('promotionList').innerHTML, /绑定时间（北京时间）：未知/);
  assert.equal(new URLSearchParams(urls.at(-1).split('?')[1]).get('q'), null);
  await ctx.promotionOpen(0);
  assert.match(get('promotionList').innerHTML, /暂无已绑定的直属/);
  assert.match(get('promotionBreadcrumb').innerHTML, /李\*/);
  await ctx.promotionCrumb(0);
  assert.equal(new URLSearchParams(urls.at(-1).split('?')[1]).get('parentId'), '1');
  await ctx.promotionCrumb(-1);
  const params = new URLSearchParams(urls.at(-1).split('?')[1]);
  assert.equal(params.get('q'), '张');
  assert.equal(params.get('page'), '2');
  assert.equal(get('promotionParent').hidden, true);
  await ctx.promotionOpen(0);
  get('promotionQuery').value = '李';
  await ctx.searchPromotion();
  assert.equal(new URLSearchParams(urls.at(-1).split('?')[1]).get('parentId'), null);
  assert.equal(new URLSearchParams(urls.at(-1).split('?')[1]).get('q'), '李');
});

test('请求失败清空旧关系，过期请求不能覆盖最新结果', async () => {
  let resolveOld;
  let calls = 0;
  const { ctx, get } = fixture((url) => {
    calls++;
    if (calls === 1) return new Promise((resolve) => { resolveOld = resolve; });
    if (calls === 2) return Promise.resolve(result([{ id: 'new', displayName: '新用户', directCount: 0 }]));
    return Promise.reject(new Error('连接中断'));
  });
  const old = ctx.loadPromotion();
  await ctx.searchPromotion();
  resolveOld(result([{ id: 'old', displayName: '旧用户', directCount: 0 }]));
  await old;
  assert.match(get('promotionList').innerHTML, /新用户/);
  assert.doesNotMatch(get('promotionList').innerHTML, /旧用户/);
  await ctx.loadPromotion();
  assert.match(get('promotionList').innerHTML, /连接中断/);
  assert.doesNotMatch(get('promotionList').innerHTML, /新用户/);
  assert.equal(get('promotionPrev').disabled, true);
});
