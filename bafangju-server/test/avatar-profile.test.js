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
  wx.compressImage = ({src,success}) => success({tempFilePath:src}); wx.getFileSystemManager = () => ({ readFile: ({success}) => success({data:'image'}) }); wx.showLoading = () => {}; wx.hideLoading = () => {}; wx.showToast = () => {};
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

/**
 * 头像更换服务端回归（与远程私有头像模型合并）：
 * ① purpose=avatar 上传必须登录且绑定预期账号，落私有目录；
 * ② 上传后写回个人资料，GET profile 返回受控头像接口（刷新/重进不丢）；
 * ③ 生产环境图片安全检测待审（review）不拦截本人头像保存，risky 仍拦截；
 * ④ 团队名单仅在成员授权分享时下发受控头像地址，未授权不下发。
 */
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.WX_APPID = '';
process.env.WX_SECRET = '';
process.env.ADMIN_USER = 'admin';
process.env.ADMIN_PASSWORD = 'admin123456';
process.env.NODE_ENV = 'development';

const os = require('os');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bfj-avatar-'));
process.env.BAFANGJU_UPLOAD_DIR = path.join(TMP_ROOT, 'public');
process.env.BAFANGJU_UPLOAD_PRIVATE_DIR = path.join(TMP_ROOT, 'private');

const { before, after } = require('node:test');
const assertStrict = require('node:assert');
const { app: serverApp, db: serverDb } = require('../src/server');
const promotion = require('../src/domain/promotion');

let server;
let base;

before(async () => {
  server = serverApp.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

async function api(p, { method = 'GET', token, body } = {}) {
  const res = await fetch(base + p, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: 'Bearer ' + token } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, 2)]);

async function login(deviceId) {
  const r = await api('/api/user/login', { method: 'POST', body: { deviceId } });
  assertStrict.strictEqual(r.status, 200);
  return r.data;
}

test('头像上传必须登录并绑定预期账号，登录后上传写回资料可读回', async () => {
  const guest = await api('/api/upload', {
    method: 'POST',
    body: { dataBase64: JPEG.toString('base64'), ext: 'jpg', purpose: 'avatar' },
  });
  assertStrict.strictEqual(guest.status, 401);

  const me = await login('avatar-dev-1');
  const wrongAccount = await api('/api/upload', {
    method: 'POST', token: me.token,
    body: { dataBase64: JPEG.toString('base64'), ext: 'jpg', purpose: 'avatar', expectedUserId: '999999' },
  });
  assertStrict.strictEqual(wrongAccount.status, 409);

  const up = await api('/api/upload', {
    method: 'POST', token: me.token,
    body: { dataBase64: JPEG.toString('base64'), ext: 'jpg', purpose: 'avatar', expectedUserId: String(me.userId) },
  });
  assertStrict.strictEqual(up.status, 200);
  assertStrict.match(up.data.url, /^\/private-avatars\/[0-9a-f-]{36}\.jpg$/);
  assertStrict.strictEqual(up.data.scope, 'private');

  const saved = await api('/api/user/profile', {
    method: 'POST', token: me.token,
    body: { avatarUrl: up.data.url, expectedUserId: String(me.userId) },
  });
  assertStrict.strictEqual(saved.status, 200);
  assertStrict.strictEqual(saved.data.avatarUrl, '/api/user/avatar');
  assertStrict.strictEqual(serverDb.users.get(String(me.userId)).avatarUrl, up.data.url);

  const got = await api('/api/user/profile', { token: me.token });
  assertStrict.strictEqual(got.data.avatarUrl, '/api/user/avatar');
});

test('生产待审不拦截本人头像，risky 仍拦截', async () => {
  const me = await login('avatar-dev-2');
  const reviewUrl = '/private-avatars/11111111-1111-4111-8111-111111111111.jpg';
  const riskyUrl = '/private-avatars/22222222-2222-4222-8222-222222222222.jpg';
  for (const [mediaUrl, status] of [[reviewUrl, 'review'], [riskyUrl, 'risky']]) {
    serverDb.contentReviews.insert({
      kind: 'image', mediaUrl, status, provider: 'wechat',
      targetType: 'user_avatar', targetId: String(me.userId),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
  }
  process.env.NODE_ENV = 'production';
  try {
    serverDb.users.update(String(me.userId), { avatarPending: reviewUrl });
    const ok = await api('/api/user/profile', {
      method: 'POST', token: me.token,
      body: { avatarUrl: reviewUrl, expectedUserId: String(me.userId) },
    });
    assertStrict.strictEqual(ok.status, 200);
    assertStrict.strictEqual(ok.data.avatarUrl, '/api/user/avatar');
    assertStrict.strictEqual(serverDb.users.get(String(me.userId)).avatarUrl, reviewUrl);

    serverDb.users.update(String(me.userId), { avatarPending: riskyUrl });
    const bad = await api('/api/user/profile', {
      method: 'POST', token: me.token,
      body: { avatarUrl: riskyUrl, expectedUserId: String(me.userId) },
    });
    assertStrict.strictEqual(bad.status, 422);
  } finally {
    process.env.NODE_ENV = 'development';
  }
});

test('团队名单仅在成员授权分享时下发受控头像地址', async () => {
  const inviter = await login('avatar-dev-inviter');
  const member = await login('avatar-dev-member');
  const boundAt = new Date().toISOString();
  serverDb.users.update(member.userId, {
    directUserId: String(inviter.userId),
    boundAt,
    avatarUrl: '/private-avatars/33333333-3333-4333-8333-333333333333.jpg',
  });

  let row = promotion.teamMembers(serverDb, inviter.userId, { includeSharedProfile: true })
    .find((m) => String(m.id) === String(member.userId));
  assertStrict.ok(row);
  assertStrict.strictEqual(row.profileShared, false);
  assertStrict.strictEqual(row.avatarUrl, '');

  serverDb.users.update(member.userId, {
    teamProfileSharing: {
      version: promotion.TEAM_PROFILE_CONSENT_VERSION,
      inviterId: String(inviter.userId),
      boundAt,
      grantedAt: new Date().toISOString(),
    },
  });
  row = promotion.teamMembers(serverDb, inviter.userId, { includeSharedProfile: true })
    .find((m) => String(m.id) === String(member.userId));
  assertStrict.strictEqual(row.profileShared, true);
  assertStrict.strictEqual(row.avatarUrl, `/api/user/team-avatar/${member.userId}`);
});

/**
 * 换头像点击无反应修复回归：
 * ① chooseAvatar open-type 失败（binderror）不静默，弹窗给相册选图兜底；
 * ② 相册选图走同一 purpose=avatar 压缩上传链路；
 * ③ app.js 必须注册 wx.onNeedPrivacyAuthorization，privacy.onNeed 无弹窗页也 resolve。
 */
test('chooseAvatar 失败弹窗兜底，相册选图走同一头像上传链路', async () => {
  const { app, page, wx, api } = setup(); app.globalData.userId = '1';
  const calls = []; let modal = null;
  wx.showModal = (opts) => { modal = opts; };
  wx.chooseMedia = ({ success }) => success({ tempFiles: [{ tempFilePath: 'wxfile://album' }] });
  wx.compressImage = ({ src, success }) => success({ tempFilePath: src });
  wx.getFileSystemManager = () => ({ readFile: ({ success }) => success({ data: 'image' }) });
  wx.showLoading = () => {}; wx.hideLoading = () => {}; wx.showToast = () => {};
  api.post = (url, data) => { calls.push({ url, data }); return Promise.resolve(url === '/api/upload' ? { url: '/private-avatars/9.png' } : { userId: '1', avatarUrl: '/api/user/avatar' }); };
  page.onChooseAvatarError({ detail: { errMsg: 'chooseAvatar:fail privacy not authorized' } });
  assert.ok(modal && /相册/.test(modal.content), '失败必须弹窗说明并给兜底');
  modal.success({ confirm: true }); await tick(); await tick();
  assert.equal(calls[0].url, '/api/upload'); assert.equal(calls[0].data.purpose, 'avatar');
  assert.equal(calls[0].data.expectedUserId, '1'); assert.equal(page.data.avatarUrl, 'wxfile://private-avatar');
  // 空 avatarUrl 回调同样不静默
  modal = null; page.onChooseAvatar({ detail: {} });
  assert.ok(modal, '空回调必须弹窗兜底');
});

test('隐私授权回调已注册且无自定义弹窗时也 resolve 不挂起', async () => {
  const appSrc = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  assert.match(appSrc, /wx\.onNeedPrivacyAuthorization\(privacy\.onNeed\)/);
  const loadPrivacy = (wx) => {
    const mod = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(root, 'utils/privacy.js'), 'utf8'), { wx, module: mod });
    return mod.exports;
  };
  // 无弹窗挂载 + 官方弹窗同意 → resolve agree
  let resolved = null;
  loadPrivacy({ getStorageSync: () => '', requirePrivacyAuthorize: ({ success }) => success() })
    .onNeed((r) => { resolved = r; });
  assert.equal(resolved.event, 'agree');
  // 无弹窗挂载 + 官方弹窗拒绝 → resolve disagree（不挂起）
  resolved = null;
  loadPrivacy({ getStorageSync: () => '', requirePrivacyAuthorize: ({ fail }) => fail() })
    .onNeed((r) => { resolved = r; });
  assert.equal(resolved.event, 'disagree');
  // 有弹窗挂载 → 通知展示，同意后 resolve agree 且带 buttonId
  const wx = { getStorageSync: () => '', setStorageSync: () => {} };
  const privacy = loadPrivacy(wx);
  let shown = false; privacy.subscribe((s) => { shown = s; });
  resolved = null; privacy.onNeed((r) => { resolved = r; });
  assert.equal(shown, true); assert.equal(resolved, null);
  privacy.agree();
  assert.equal(resolved.event, 'agree'); assert.equal(resolved.buttonId, 'privacy-agree');
});
