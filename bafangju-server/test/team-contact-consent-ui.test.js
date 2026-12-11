'use strict';
const { test } = require('node:test'); const assert = require('node:assert/strict');
const fs = require('node:fs'); const path = require('node:path'); const vm = require('node:vm');
const root = path.join(__dirname, '../../bafangju-miniprogram-user');
function setup() {
  let page, dialog; const posts = []; const app = { globalData: { userId: 'member' } };
  const api = { post: (url, body) => { posts.push({ url, body }); return Promise.resolve({ enabled: body.enabled, inviterId: 'inviter', bindingAt: 'date', phone: body.phone || '' }); }, get: () => Promise.resolve(null) };
  const wx = { showModal: v => { dialog = v; }, showToast() {} };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'pages/profile/profile.js'), 'utf8'), { wx, getApp: () => app, Page: p => { page = p; }, require: name => ({ '../../utils/api': api, '../../utils/content': {}, '../../utils/mode': {} })[name] });
  page.data = { ...page.data, teamPhone: { enabled: false, inviterId: 'inviter', inviterName: '王*', bindingAt: 'date' }, teamPhoneInput: '13800138000' };
  page.setData = v => Object.assign(page.data, v);
  return { page, app, posts, dialog: () => dialog };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
test('独立弹窗确认手机号，取消、无号码或切换账号均不会授权', async () => {
  const x = setup(); x.page.confirmTeamPhone();
  assert.match(x.dialog().content, /手机号 13800138000/); assert.match(x.dialog().content, /未验证/); assert.match(x.dialog().content, /直接邀请人/);
  x.dialog().success({ confirm: false }); assert.equal(x.posts.length, 0);
  x.page.confirmTeamPhone(); x.app.globalData.userId = 'other'; x.dialog().success({ confirm: true }); assert.equal(x.posts.length, 0);
  x.app.globalData.userId = 'member'; x.page.data.teamPhoneInput = ''; x.page.confirmTeamPhone(); assert.equal(x.posts.length, 0);
  x.page.data.teamPhoneInput = '13800138000'; x.page.confirmTeamPhone(); x.dialog().success({ confirm: true }); await tick();
  assert.equal(x.posts.length, 1); assert.equal(x.posts[0].url, '/api/user/team-contact-sharing');
  assert.equal(x.posts[0].body.expectedUserId, 'member'); assert.equal(x.posts[0].body.consentVersion, 'team-contact-share-1');
  assert.equal(x.posts[0].body.phone, '13800138000'); assert.equal(x.page.data.teamPhone.enabled, true);
  x.page.revokeTeamPhone(); await tick(); assert.equal(x.posts[1].body.enabled, false); assert.equal('phone' in x.posts[1].body, false);
  assert.equal(x.page.data.teamPhoneInput, '');
});
