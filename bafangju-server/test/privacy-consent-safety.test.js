'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const path = require('node:path'); const vm = require('node:vm');
const root = path.join(__dirname, '../../bafangju-miniprogram-user');
function setup(wx) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'utils/privacy.js'), 'utf8'), { module, wx });
  return module.exports;
}
test('微信隐私状态优先于旧的本地标记，获取失败不静默通过', () => {
  const wx = { getStorageSync: () => 123, getPrivacySetting: ({ success }) => success({ needAuthorization: true }) };
  const p = setup(wx); let result;
  p.needAuthorization((v) => { result = v; }); assert.equal(result, true);
  wx.getPrivacySetting = ({ fail }) => fail(); p.needAuthorization(v => { result = v; }); assert.equal(result, true);
  wx.getPrivacySetting = ({ success }) => success({ needAuthorization: false }); p.needAuthorization(v => { result = v; }); assert.equal(result, false);
});
test('只有真实点击才确认；多个待决请求均按微信协议返回并可拒绝', () => {
  const p = setup({ setStorageSync() {}, getStorageSync() { return ''; } }); const states = [], results = [];
  p.requestConsent(); const unsubscribe = p.subscribe(v => states.push(v));
  assert.equal(states[0], true);
  p.onNeed(r => results.push(r)); p.onNeed(r => results.push(r));
  assert.equal(results.length, 0); p.agree();
  assert.equal(results.length, 2); assert.equal(results[0].event, 'agree'); assert.equal(results[0].buttonId, 'privacy-agree');
  p.onNeed(r => results.push(r)); p.disagree(); assert.equal(results[2].event, 'disagree');
  // 无自定义弹窗挂载：onNeed 必须 resolve（注册回调后不 resolve 会让隐私接口
  // 挂起、表现为点了没反应）；无官方弹窗可用时只能拒绝，绝不冒充同意
  unsubscribe(); p.onNeed(r => results.push(r));
  assert.equal(results.length, 4); assert.equal(results[3].event, 'disagree');
  const template = fs.readFileSync(path.join(root, 'components/privacy-popup/privacy-popup.wxml'), 'utf8');
  assert.match(template, /id="privacy-agree"[^>]*open-type="agreePrivacyAuthorization"/);
});
test('独立商家校验包不再自动代表用户同意', () => {
  const source = fs.readFileSync(path.join(root, '../bafangju-miniprogram-merchant/app.js'), 'utf8');
  assert.doesNotMatch(source, /resolve\s*\(\s*\{\s*(?:buttonId|event)/);
});

test('会话过期时隐私未同意，不调用微信登录重试', async () => {
  const src = fs.readFileSync(path.join(root, 'utils/api.js'), 'utf8');
  const module = { exports: {} }; let loginCalls = 0, prompted = 0;
  const wx = { getStorageSync: () => 'old-token', removeStorageSync() {}, request: ({ success }) => success({ statusCode: 401 }), login: () => { loginCalls++; } };
  const privacy = { needAuthorization: (cb) => cb(true), requestConsent: () => { prompted++; } };
  const app = { globalData: {} };
  vm.runInNewContext(src, { module, wx, console, Promise, getApp: () => app, require: id => id === '../config' ? { BASE_URL: 'https://example.test' } : privacy });
  await assert.rejects(module.exports.get('/api/user/profile'));
  assert.equal(loginCalls, 0); assert.equal(prompted, 1); assert.equal(app.globalData.privacyPending, true);
});

test('非 tab 页面未挂载弹窗时调用微信官方授权，未同意不得回调成功', () => {
  let official, agreed = false;
  const p = setup({ requirePrivacyAuthorize: (o) => { official = o; }, getStorageSync: () => '' });
  p.requestConsent(() => { agreed = true; }); assert.equal(agreed, false);
  official.fail(); assert.equal(agreed, false);
  const states = []; p.subscribe(v => states.push(v)); assert.equal(states[0], true);
  const p2 = setup({ requirePrivacyAuthorize: (o) => { official = o; }, getStorageSync: () => '' });
  p2.requestConsent(() => { agreed = true; }); official.success(); assert.equal(agreed, true);
});

test('多个并发官方授权请求共享弹窗且都收到明确同意', () => {
  let official, calls = 0, callbacks = 0;
  const p = setup({ requirePrivacyAuthorize: (o) => { calls++; official = o; } });
  p.requestConsent(() => callbacks++); p.requestConsent(() => callbacks++);
  assert.equal(calls, 1); assert.equal(callbacks, 0);
  official.success(); assert.equal(callbacks, 2);
});
