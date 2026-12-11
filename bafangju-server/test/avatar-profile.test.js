'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '../../bafangju-miniprogram-user');

function setup() {
  const store = {}; let app, page, nextGet;
  const wx = {
    getStorageSync: (key) => store[key] || '',
    setStorageSync: (key, val) => { store[key] = val; },
    removeStorageSync: (key) => { delete store[key]; },
  };
  const api = { BASE_URL: 'https://example.test', get: () => nextGet || Promise.resolve(null) };
  const requireApp = (name) => ({ './utils/api': api, './utils/privacy': { hasAgreed: () => true }, './utils/referral': {} })[name];
  vm.runInNewContext(fs.readFileSync(path.join(root, 'app.js'), 'utf8'), {
    wx, require: requireApp, App: (v) => { app = v; }, getCurrentPages: () => page ? [page] : [],
  });
  const requirePage = (name) => ({ '../../utils/api': api, '../../utils/content': {}, '../../utils/mode': {} })[name];
  vm.runInNewContext(fs.readFileSync(path.join(root, 'pages/profile/profile.js'), 'utf8'), {
    wx, require: requirePage, getApp: () => app, Page: (v) => { page = v; },
  });
  page.route = 'pages/profile/profile'; page.data = { ...page.data }; page.setData = (v) => Object.assign(page.data, v);
  return { app, page, store, wx, api, setGet: (p) => { nextGet = p; } };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('头像只拼站内相对地址，微信头像不拼接平台域名', () => {
  const { app } = setup();
  assert.equal(app.avatarAddress('/uploads/avatar.png'), 'https://example.test/uploads/avatar.png');
  assert.equal(app.avatarAddress('https://thirdwx.qlogo.cn/mmopen/abc'), 'https://thirdwx.qlogo.cn/mmopen/abc');
  assert.equal(app.avatarAddress('https://evil.example/avatar'), '');
  assert.equal(app.avatarAddress('/uploads/../private/x'), '');
  assert.equal(app.avatarAddress(''), '');
});

test('异步个人资料到达后刷新当前页面，空头像会清空旧缓存', async () => {
  const { app, page, store, setGet } = setup(); app.globalData.userId = '1';
  let resolve; setGet(new Promise(r => { resolve = r; })); app.loadProfile();
  resolve({ userId: '1', nickname: '小明', avatarUrl: '/uploads/a.jpg' }); await tick();
  assert.equal(page.data.nickname, '小明'); assert.equal(page.data.avatarUrl, 'https://example.test/uploads/a.jpg');
  assert.equal(store.avatarUrl, '/uploads/a.jpg'); assert.equal(store.avatarUserId, '1');
  setGet(Promise.resolve({ userId: '1', nickname: '小明', avatarUrl: '' })); app.loadProfile(); await tick();
  assert.equal(page.data.avatarUrl, ''); assert.equal(store.avatarUrl, '');
});

test('旧资料请求不能覆盖新头像或切换账号', async () => {
  const { app, page, setGet } = setup(); app.globalData.userId = '1';
  let resolve; setGet(new Promise(r => { resolve = r; })); app.loadProfile();
  app.setUserProfile({ avatarUrl: '/uploads/new.png' }, '1');
  resolve({ userId: '1', avatarUrl: '/uploads/old.png' }); await tick();
  assert.equal(page.data.avatarUrl, 'https://example.test/uploads/new.png');
  setGet(new Promise(r => { resolve = r; })); app.loadProfile(); app.globalData.userId = '2';
  resolve({ userId: '1', avatarUrl: '/uploads/one.png' }); await tick();
  assert.equal(app.globalData.userId, '2');
  assert.notEqual(app.globalData.avatarUrl, 'https://example.test/uploads/one.png');
});

test('缓存头像绑定账号恢复，不复用旧版无归属缓存', () => {
  const { app, store } = setup(); app._privacyChecked = true;
  store.userId = '1'; store.userToken = 'token'; store.avatarUrl = '/uploads/a.png';
  app.loadConfig = () => {}; app.loadProfile = () => {};
  app.login(); assert.equal(app.globalData.avatarUrl, '');
  store.avatarUserId = '2'; store.avatarUrl = '/uploads/a.png'; app.login(); assert.equal(app.globalData.avatarUrl, '');
  store.avatarUserId = '1'; store.avatarUrl = '/uploads/a.png'; app.login(); assert.equal(app.globalData.avatarUrl, 'https://example.test/uploads/a.png');
});


test('用户主动选择头像后上传保存并更新界面，不自动读取微信头像', async () => {
  const { app, page, wx, api, store } = setup(); app.globalData.userId = '1';
  let calls = 0;
  wx.getFileSystemManager = () => ({ readFile: ({ success }) => success({ data: 'image' }) });
  wx.showLoading = () => {}; wx.hideLoading = () => {}; wx.showToast = () => {};
  api.post = (url, data) => { calls++; return Promise.resolve(url === '/api/upload' ? { url: '/uploads/new.png' } : { userId: '1', avatarUrl: data.avatarUrl }); };
  assert.equal(calls, 0);
  page.onChooseAvatar({ detail: { avatarUrl: 'wxfile://avatar' } });
  await tick(); await tick();
  assert.equal(calls, 2); assert.equal(page.data.avatarUrl, 'https://example.test/uploads/new.png');
  assert.equal(store.avatarUserId, '1'); assert.equal(store.avatarUrl, '/uploads/new.png');
});
