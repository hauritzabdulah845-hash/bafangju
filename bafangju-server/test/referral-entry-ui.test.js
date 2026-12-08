'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '../../bafangju-miniprogram-user');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const referral = require('../../bafangju-miniprogram-user/utils/referral');
const flush = () => new Promise((r) => setImmediate(r));

function setup(post) {
  const calls = [], toasts = [];
  const api = { BASE_URL: '', post: (url, body) => { calls.push({ url, body }); return post(url, body); } };
  let app, page;
  const wx = { showToast: (x) => toasts.push(x), getStorageSync: () => null };
  const privacy = { needAuthorization() {}, hasAgreed: () => true };
  const getCurrentPages = () => page ? [page] : [];
  const appRequire = { './utils/api': api, './utils/privacy': privacy, './utils/referral': referral };
  vm.runInNewContext(read('app.js'), { App: (x) => { app = x; }, require: (id) => appRequire[id], wx, getCurrentPages });
  app.globalData = { ...app.globalData, userId: 'friend', token: 'token' };
  const deps = { '../../utils/api': api, '../../utils/loc': { current: () => ({ name: '位置' }) }, '../../utils/env': { isDev: () => false }, '../../utils/content': { ready: () => Promise.resolve(), pick: () => ({}) }, '../../utils/ladder': {}, '../../utils/mode': {} };
  vm.runInNewContext(read('pages/index/index.js'), { Page: (x) => { page = x; }, require: (id) => deps[id], getApp: () => app, wx, setTimeout, clearTimeout });
  page.route = 'pages/index/index';
  page.data = { ...page.data };
  page.setData = (x) => Object.assign(page.data, x);
  page.load = () => {};
  page.loadUnread = () => {};
  page.applyContent = () => {};
  return { app, page, calls, toasts };
}

test('小程序码与分享链接解析为明确的用户ID；无效参数不触发', () => {
  assert.equal(referral.inviterIdFromQuery({ inviter: '222222' }), '222222');
  assert.equal(referral.inviterIdFromQuery({ scene: '222222' }), '222222');
  assert.equal(referral.inviterIdFromQuery({ scene: 'inviter%3D222222' }), '222222');
  assert.equal(referral.inviterIdFromQuery({ scene: 'i%3Du123' }), 'u123');
  assert.equal(referral.inviterIdFromQuery({ scene: '%E0%A4%A' }), '');
  assert.equal(referral.inviterIdFromQuery({ inviter: 'a&b' }), '');
});

test('冷启动与热启动重复事件只发送一次，并携带明确 ID', async () => {
  let resolve;
  const s = setup(() => new Promise((r) => { resolve = r; }));
  s.app.onShow({ path: 'pages/index/index', query: { inviter: '222222' } });
  s.page.onLoad({ inviter: '222222' });
  s.page.onShow();
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].body.inviterId, '222222');
  assert.equal('inviterUserId' in s.calls[0].body, false);
  resolve({ ok: true }); await flush();
  assert.equal(s.app._pendingReferral, null);
  s.app.onShow({ path: 'pages/index/index', query: { scene: 'i%3D9' } });
  assert.equal(s.calls.length, 2, '运行中再次打开分享也必须发送');
  resolve({ ok: true, alreadyBound: true }); await flush();
  assert.ok(s.toasts.some((x) => x.title === '已绑定该邀请'));
});

test('网络或服务暂时失败保留邀请并可重试，业务拒绝不持续重试', async () => {
  let attempt = 0;
  const s = setup(() => {
    attempt++;
    if (attempt === 1) return Promise.reject(Object.assign(new Error('网络故障'), { code: 'NETWORK' }));
    if (attempt === 2) return Promise.reject(Object.assign(new Error('服务忙'), { statusCode: 503 }));
    return Promise.resolve({ ok: true });
  });
  s.page.onLoad({ inviter: '123' }); await flush();
  assert.equal(s.app._pendingReferral.id, '123');
  assert.equal(s.page.data.bindRetry, true);
  s.page.retryReferralBinding(); await flush();
  assert.equal(s.app._pendingReferral.id, '123');
  s.page.retryReferralBinding(); await flush();
  assert.equal(s.app._pendingReferral, null);
  assert.equal(s.page.data.bindRetry, false);
  const denied = setup(() => Promise.reject(new Error('已绑定邀请人，关系不可更改')));
  denied.page.onLoad({ inviter: '123' }); await flush();
  assert.equal(denied.app._pendingReferral, null);
  assert.ok(denied.toasts.some((t) => /不可更改/.test(t.title)));
});

test('未登录等待登录；隐藏页面取消等待定时器；不会重复绑定', async () => {
  const s = setup(() => Promise.resolve({ ok: true }));
  s.app.globalData.userId = '';
  s.page.onLoad({ inviter: '123' });
  assert.equal(s.calls.length, 0);
  s.page.onHide();
  s.app.globalData.userId = 'friend';
  s.page.onShow(); await flush();
  assert.equal(s.calls.length, 1);
  assert.equal(s.app._pendingReferral, null);
});

test('旧邀请请求期间收到新邀请时，不丢新参数，页面隐藏时暂缓发送', async () => {
  let resolve;
  const s = setup(() => new Promise((r) => { resolve = r; }));
  s.page.onLoad({ inviter: 'first' });
  s.app.onShow({ path: 'pages/index/index', query: { inviter: 'second' } });
  assert.equal(s.calls.length, 1);
  s.page.onHide();
  resolve({ ok: true }); await flush();
  assert.equal(s.app._pendingReferral.id, 'second');
  assert.equal(s.calls.length, 1);
  s.page.onShow();
  assert.equal(s.calls.length, 2);
  assert.equal(s.calls[1].body.inviterId, 'second');
  resolve({ ok: true }); await flush();
});

test('未登录等待超时后显示重试入口，并能重新登录', async () => {
  const s = setup(() => Promise.resolve({ ok: true }));
  s.app.globalData.userId = '';
  s.page.onLoad({ inviter: '123' });
  s.page._bindWaitCount = 19;
  s.page.tryBind();
  assert.equal(s.page.data.bindRetry, true);
  s.app.ensureLogin = (cb) => { s.app.globalData.userId = 'friend'; cb(true); };
  s.page.retryReferralBinding(); await flush();
  s.page.onHide();
  assert.equal(s.app._pendingReferral, null);
  assert.equal(s.calls.length, 1);
  assert.match(read('pages/index/index.wxml'), /wx:if="{{bindRetry}}" bindtap="retryReferralBinding"/);
});
