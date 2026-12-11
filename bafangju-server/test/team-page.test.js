'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const pagePath = path.join(__dirname, '../../bafangju-miniprogram-user/pages/team/team.js');
const templatePath = path.join(__dirname, '../../bafangju-miniprogram-user/pages/team/team.wxml');
const time = require('../../bafangju-miniprogram-user/utils/time');
const source = fs.readFileSync(pagePath, 'utf8');

function setup(get, opts = {}) {
  let page;
  const deps = { '../../utils/api': { get }, '../../utils/content': { ready: () => Promise.resolve(), pick: () => ({}) }, '../../utils/time': time, '../../utils/avatar': { download: path => Promise.resolve(path.startsWith('/api/user/team-avatar/') ? 'wxfile://private' : '') } };
  vm.runInNewContext(source, { require: (id) => deps[id], getApp: () => ({ globalData: { userId: 'userId' in opts ? opts.userId : '1' } }), Page: (x) => { page = x; }, setTimeout: opts.setTimeout || setTimeout });
  page.data = { ...page.data };
  page.setData = (data) => { for (const [k,v] of Object.entries(data)) { const m = /^members\[(\d+)\]\.avatarFull$/.exec(k); if (m) page.data.members[Number(m[1])].avatarFull = v; else page.data[k] = v; } };
  return page;
}

test('团队页能展示已绑定好友，含脱敏名称和格式化绑定时间', async () => {
  const page = setup((url) => Promise.resolve(url.startsWith('/api/user/promotion/team') ? [{ id: '2', displayName: '张*', joinedAt: '2026-12-01T01:02:00Z', orderCount: 0, paidTotalYuan: '0.00' }] : { level: 1 }));
  await page.onShow();
  assert.equal(page.data.members.length, 1);
  assert.equal(page.data.members[0].displayName, '张*');
  assert.equal(page.data.members[0].joinedText, time.formatTime('2026-12-01T01:02:00Z'));
  assert.equal(page.data.error, '');
  assert.equal(page.data.loading, false);
});

test('列表加载失败显示错误而非空团队，可重试', async () => {
  let fail = true;
  const page = setup((url) => url.startsWith('/api/user/promotion/team') && fail ? Promise.reject(new Error('网络错误')) : Promise.resolve(url.startsWith('/api/user/promotion/team') ? [{ id: '2', displayName: '张*' }] : null));
  await page.onShow();
  assert.equal(page.data.error, '团队列表加载失败，请重试');
  fail = false;
  await page.onShow();
  assert.equal(page.data.error, '');
  assert.equal(page.data.members.length, 1);
  const wxml = fs.readFileSync(templatePath, 'utf8');
  assert.match(wxml, /wx:elif="\{\{error\}\}"/);
  assert.match(wxml, /bindtap="onShow"/);
  assert.match(wxml, /成功绑定后会显示/);
});

test('登录等待有上限：超时进入错误状态可重试，不无限加载', () => {
  const timers = [];
  const page = setup(() => Promise.resolve([]), {
    userId: '',
    setTimeout: (fn) => { timers.push(fn); },
  });
  page.onShow();
  // 逐个执行内部定时重试，直到不再排新的定时器
  let guard = 0;
  while (timers.length && guard < 100) {
    timers.shift()();
    guard += 1;
  }
  assert.ok(guard < 100, '等待重试不应无限循环');
  assert.equal(page.data.loading, false);
  assert.equal(page.data.error, '登录状态确认超时，请重试');
});

test('团队头像仅展示成员同意分享后的可信地址，未同意与无效地址均占位', async () => {
  const page = setup((url) => Promise.resolve(url.startsWith('/api/user/promotion/team') ? [
    { id: 'a', avatarUrl: 'https://evil.example/a.png', profileShared: true },
    { id: 'b', avatarUrl: 'https://thirdwx.qlogo.cn/avatar', profileShared: false },
    { id: 'c', avatarUrl: '/api/user/team-avatar/c', profileShared: true },
  ] : null));
  await page.onShow();
  assert.equal(page.data.members[0].avatarFull, ''); assert.equal(page.data.members[1].avatarFull, '');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(page.data.members[2].avatarFull, 'wxfile://private');
  page.onHide(); assert.equal(page.data.members.length, 0);
  const wxml = fs.readFileSync(templatePath, 'utf8');
  assert.match(wxml, /member-avatar-placeholder/); assert.match(wxml, /binderror="onAvatarError"/);
});
