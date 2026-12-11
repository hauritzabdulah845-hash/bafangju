'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const path = require('node:path'); const vm = require('node:vm');
const root = path.join(__dirname, '../../bafangju-miniprogram-user');
const src = fs.readFileSync(path.join(root, 'pages/profile/profile.js'), 'utf8');
function setup() {
  let page, dialog; const posts = [];
  const app = { globalData: { userId: 'member' } };
  const api = { post: (url, body) => { posts.push({ url, body }); return Promise.resolve({ enabled: body.enabled, inviterId: 'inviter', bindingAt: 'date' }); }, get: () => Promise.resolve(null) };
  const wx = { showModal: (v) => { dialog = v; }, showToast() {} };
  vm.runInNewContext(src, { wx, getApp: () => app, Page: p => { page = p; }, require: name => ({ '../../utils/api': api, '../../utils/content': {}, '../../utils/mode': {} })[name] });
  page.data = { ...page.data, teamSharing: { enabled: false, inviterId: 'inviter', inviterName: '王*', bindingAt: 'date' } };
  page.setData = data => Object.assign(page.data, data);
  return { page, app, posts, dialog: () => dialog };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
test('只有点选同意才发送授权请求，取消或切换账号均不授权', async () => {
  const x = setup(); x.page.changeTeamSharing();
  assert.match(x.dialog().content, /姓名/); assert.match(x.dialog().content, /直接邀请人/); assert.match(x.dialog().content, /随时关闭/);
  x.dialog().success({ confirm: false }); assert.equal(x.posts.length, 0);
  x.page.changeTeamSharing(); x.app.globalData.userId = 'other'; x.dialog().success({ confirm: true }); assert.equal(x.posts.length, 0);
  x.app.globalData.userId = 'member'; x.page.changeTeamSharing(); x.dialog().success({ confirm: true }); await tick();
  assert.equal(x.posts.length, 1); assert.equal(x.posts[0].body.enabled, true); assert.equal(x.posts[0].body.inviterId, 'inviter');
  assert.equal(x.posts[0].body.bindingAt, 'date'); assert.equal(x.posts[0].body.expectedUserId, 'member'); assert.equal(x.posts[0].body.consentVersion, 'team-profile-share-1');
  assert.equal(x.page.data.teamSharing.enabled, true);
  x.page.changeTeamSharing(); await tick();
  assert.equal(x.posts[1].body.enabled, false); assert.equal(x.page.data.teamSharing.enabled, false);
});
test('无直接邀请人时提示，不发送分享请求', () => {
  const x = setup(); x.page.data.teamSharing.inviterId = ''; x.page.changeTeamSharing();
  assert.match(x.dialog().content, /尚未绑定/); assert.equal(x.posts.length, 0);
});
