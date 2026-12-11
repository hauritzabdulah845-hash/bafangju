'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const path = require('node:path'); const vm = require('node:vm');
const root = path.join(__dirname, '../../bafangju-miniprogram-user');
const tick = () => new Promise(resolve => setImmediate(resolve));
function setup() {
  const store = {}; let app, page, nextGet, nextDownload;
  const wx = { getStorageSync: k => store[k] || '', setStorageSync: (k,v) => { store[k] = v; }, removeStorageSync: k => { delete store[k]; } };
  const api = { BASE_URL: 'https://example.test', get: () => nextGet || Promise.resolve(null) };
  const avatar = { download: () => nextDownload || Promise.resolve('wxfile://private-avatar') };
  const deps = { './utils/api': api, './utils/privacy': { hasAgreed: () => true }, './utils/referral': {}, './utils/avatar': avatar };
  vm.runInNewContext(fs.readFileSync(path.join(root,'app.js'),'utf8'), { wx, require: n => deps[n], App: v => { app = v; }, getCurrentPages: () => page ? [page] : [] });
  vm.runInNewContext(fs.readFileSync(path.join(root,'pages/profile/profile.js'),'utf8'), { wx, require: n => ({ '../../utils/api': api, '../../utils/content': {}, '../../utils/mode': {} })[n], getApp: () => app, Page: v => { page = v; } });
  page.route = 'pages/profile/profile'; page.data = { ...page.data }; page.setData = v => Object.assign(page.data,v);
  return { app, page, store, wx, api, setGet: p => { nextGet = p; }, setDownload: p => { nextDownload = p; } };
}
test('本人头像仅使用受控接口下载，拒绝旧公开及外链地址', async () => {
  const { app, page, store } = setup(); app.globalData.userId = '1';
  app.setUserProfile({ avatarUrl: '/api/user/avatar' }, '1'); await tick();
  assert.equal(page.data.avatarUrl, 'wxfile://private-avatar'); assert.equal(store.avatarUrl, '/api/user/avatar');
  app.setUserProfile({ avatarUrl: '/uploads/old.png' }, '1'); await tick();
  assert.equal(page.data.avatarUrl, ''); assert.equal(store.avatarUrl, '');
  app.setUserProfile({ avatarUrl: 'https://thirdwx.qlogo.cn/avatar' }, '1'); await tick(); assert.equal(page.data.avatarUrl, '');
});
test('旧请求或异步头像不能覆盖新资料或切换后的账号', async () => {
  const { app, page, setGet, setDownload } = setup(); app.globalData.userId = '1';
  let resolveGet; setGet(new Promise(r => { resolveGet = r; })); app.loadProfile();
  app.setUserProfile({ nickname: '新用户', avatarUrl: '' }, '1');
  resolveGet({ userId: '1', nickname: '旧用户', avatarUrl: '/api/user/avatar' }); await tick();
  assert.equal(page.data.nickname, '新用户'); assert.equal(page.data.avatarUrl, '');
  let resolveImage; setDownload(new Promise(r => { resolveImage = r; }));
  app.setUserProfile({ avatarUrl: '/api/user/avatar' }, '1'); app.globalData.userId = '2';
  resolveImage('wxfile://old'); await tick(); assert.notEqual(app.globalData.avatarUrl, 'wxfile://old');
});
test('旧版无归属及公开链接缓存不可恢复', async () => {
  const { app, store } = setup(); app._privacyChecked = true; store.userId = '1'; store.userToken = 'token'; store.avatarUrl = '/uploads/a.png';
  app.loadConfig = () => {}; app.loadProfile = () => {};
  app.login(); assert.equal(app.globalData.avatarUrl, '');
  store.avatarUserId = '1'; app.login(); await tick(); assert.equal(app.globalData.avatarUrl, '');
  store.avatarUrl = '/api/user/avatar'; app.login(); await tick(); assert.equal(app.globalData.avatarUrl, 'wxfile://private-avatar');
});
test('主动选择头像上传私有用途并绑定预期账号', async () => {
  const { app, page, wx, api } = setup(); app.globalData.userId = '1'; const calls = [];
  wx.getFileSystemManager = () => ({ readFile: ({success}) => success({data:'image'}) }); wx.showLoading = () => {}; wx.hideLoading = () => {}; wx.showToast = () => {};
  api.post = (url,data) => { calls.push({url,data}); return Promise.resolve(url === '/api/upload' ? { url: '/private-avatars/123.png' } : { userId: '1', avatarUrl: '/api/user/avatar' }); };
  page.onChooseAvatar({ detail: { avatarUrl: 'wxfile://input' } }); await tick(); await tick();
  assert.equal(calls[0].data.purpose,'avatar'); assert.equal(calls[0].data.expectedUserId,'1');
  assert.equal(calls[1].data.expectedUserId,'1'); assert.equal(page.data.avatarUrl,'wxfile://private-avatar');
});

test('图片下载只向授权接口发送会话头，账号切换后丢弃响应', async () => {
  const store = { userId:'a', userToken:'secret' }; let pending, request;
  const wx = { getStorageSync: k => store[k] || '', downloadFile: args => { request=args; pending=args.success; } };
  const mod = { exports:{} };
  vm.runInNewContext(fs.readFileSync(path.join(root,'utils/avatar.js'),'utf8'), { wx, module:mod, require: () => ({ BASE_URL:'https://example.test' }), Promise });
  assert.equal(await mod.exports.download('https://evil.example/a','a'), '');
  const loading=mod.exports.download('/api/user/team-avatar/member','a');
  assert.equal(request.url,'https://example.test/api/user/team-avatar/member'); assert.equal(request.header.Authorization,'Bearer secret');
  store.userId='b'; store.userToken='other'; pending({statusCode:200,tempFilePath:'wxfile://old'}); assert.equal(await loading,'');
});

test('账号切换时立即清除旧头像、昵称与团队数据，并使旧请求失效', async () => {
  const { app, page } = setup(); app.globalData.userId='1'; app.globalData.nickname='旧昵称'; app.globalData.avatarUrl='wxfile://old';
  app.clearAccountView(); assert.equal(app.globalData.nickname,''); assert.equal(app.globalData.avatarUrl,''); assert.equal(page.data.avatarUrl,'');
});
