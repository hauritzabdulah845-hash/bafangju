'use strict';
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.WX_APPID = ''; process.env.WX_SECRET = '';
process.env.ADMIN_USER = 'admin'; process.env.ADMIN_PASSWORD = 'TeamSharingTestPassword2026';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createStore } = require('../src/store');
const promotion = require('../src/domain/promotion');
const { app, db } = require('../src/server');
const users = require('../src/domain/userAccount');

function seed(d) {
  d.users.insert({ id: 'inviter', nickname: '邀请者' });
  d.users.insert({ id: 'other', nickname: '其他用户' });
  d.users.insert({ id: 'member', directUserId: 'inviter', nickname: '朋友', realnameName: '张三丰', realnameHash: 'hash', realnameMasked: '1101**********1111', avatarUrl: '/uploads/avatar.png', phone: '13800000000', createdAt: '2026-01-01' });
}
const consent = { userId: 'member', enabled: true, inviterId: 'inviter', bindingAt: '', consentVersion: 'team-profile-share-1' };

test('默认不分享，只有本人授权并绑定同一直接邀请人才可看，撤回后立即失效', () => {
  const d = createStore(); seed(d);
  let row = promotion.teamMembers(d, 'inviter', { includeSharedProfile: true })[0];
  assert.equal(row.displayName, '张**'); assert.equal(row.nickname, ''); assert.equal(row.avatarUrl, ''); assert.equal(row.profileShared, false);
  assert.doesNotMatch(JSON.stringify(row), /张三丰|1101\*|13800000000|avatar\.png/);
  assert.throws(() => promotion.setTeamProfileSharing(d, { ...consent, consentVersion: 'old' }), /最新/);
  assert.throws(() => promotion.setTeamProfileSharing(d, { ...consent, inviterId: 'other' }), /邀请人/);
  assert.throws(() => promotion.setTeamProfileSharing(d, { ...consent, enabled: 'true' }), /布尔/);
  promotion.setTeamProfileSharing(d, consent);
  row = promotion.teamMembers(d, 'inviter', { includeSharedProfile: true })[0];
  assert.equal(row.displayName, '张三丰'); assert.equal(row.nickname, '朋友'); assert.equal(row.avatarUrl, '/api/user/team-avatar/member');
  assert.doesNotMatch(JSON.stringify(row), /1101\*|13800000000|realnameHash|realnameMasked/);
  assert.equal(promotion.teamMembers(d, 'other', { includeSharedProfile: true }).length, 0);
  d.users.update('member', { directUserId: 'other' });
  row = promotion.teamMembers(d, 'other', { includeSharedProfile: true })[0];
  assert.equal(row.displayName, '张**'); assert.equal(row.avatarUrl, ''); assert.equal(row.profileShared, false);
  d.users.update('member', { directUserId: 'inviter', boundAt: 'changed' });
  assert.equal(promotion.teamMembers(d, 'inviter', { includeSharedProfile: true })[0].profileShared, false);
  assert.throws(() => promotion.setTeamProfileSharing(d, consent), /邀请人/);
  promotion.setTeamProfileSharing(d, { userId: 'member', enabled: false });
  row = promotion.teamMembers(d, 'inviter', { includeSharedProfile: true })[0];
  assert.equal(row.displayName, '张**'); assert.equal(row.avatarUrl, '');
});

test('没有邀请人不能授权，非可信头像不展示，注销后不分享', () => {
  const d = createStore(); seed(d);
  d.users.update('member', { directUserId: null });
  assert.throws(() => promotion.setTeamProfileSharing(d, consent), /邀请人/);
  d.users.update('member', { directUserId: 'inviter', avatarUrl: 'https://evil.test/a.png' });
  promotion.setTeamProfileSharing(d, consent);
  assert.equal(promotion.teamMembers(d, 'inviter', { includeSharedProfile: true })[0].avatarUrl, '');
  d.users.update('member', { status: 'deleted', nickname: '已注销用户', realnameName: '', avatarUrl: '' });
  assert.equal(promotion.teamMembers(d, 'inviter', { includeSharedProfile: true })[0].profileShared, false);
});

test('HTTP 强制登录、仅本人授权和撤回、团队私有不缓存', async () => {
  seed(db);
  const server = app.listen(0); await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body, token) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, data: await r.json(), cache: r.headers.get('cache-control') };
  };
  try {
    const mt = users.createSession(db, 'member'), it = users.createSession(db, 'inviter'), ot = users.createSession(db, 'other');
    assert.equal((await call('GET', '/api/user/team-profile-sharing')).status, 401);
    assert.equal((await call('POST', '/api/user/team-profile-sharing', { enabled: true, inviterId: 'inviter', bindingAt: '', expectedUserId: 'member', consentVersion: 'team-profile-share-1' }, ot)).status, 409);
    let r = await call('GET', '/api/user/promotion/team', null, it);
    assert.match(r.cache, /no-store/); assert.equal(r.data[0].displayName, '张**'); assert.equal(r.data[0].avatarUrl, '');
    r = await call('POST', '/api/user/team-profile-sharing', { enabled: true, inviterId: 'inviter', bindingAt: '', expectedUserId: 'member', consentVersion: 'team-profile-share-1', userId: 'other' }, mt);
    assert.equal(r.status, 200); assert.equal(r.data.enabled, true); assert.match(r.cache, /no-store/);
    r = await call('GET', '/api/user/promotion/team', null, it);
    assert.equal(r.data[0].displayName, '张三丰'); assert.equal(r.data[0].avatarUrl, '/api/user/team-avatar/member');
    assert.doesNotMatch(JSON.stringify(r.data), /1101\*|13800000000|realnameHash/);
    assert.deepEqual((await call('GET', '/api/user/promotion/team?userId=inviter', null, ot)).data, []);
    assert.equal((await call('POST', '/api/user/team-profile-sharing', { enabled: false, expectedUserId: 'member' }, mt)).status, 200);
    r = await call('GET', '/api/user/promotion/team', null, it);
    assert.equal(r.data[0].displayName, '张**'); assert.equal(r.data[0].avatarUrl, '');
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('旧会话不能开启敏感资料分享，但可以随时撤回', async () => {
  const mt = users.createSession(db, 'member');
  const session = db.userSessions.where((s) => s.token === mt)[0];
  session.createdAt = new Date(Date.now() - 25 * 3600 * 1000).toISOString();
  const server = app.listen(0); await new Promise(resolve => server.once('listening', resolve));
  try {
    const send = (body) => fetch(`http://127.0.0.1:${server.address().port}/api/user/team-profile-sharing`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${mt}` }, body: JSON.stringify(body),
    });
    assert.equal((await send({ enabled: true, inviterId: 'inviter', bindingAt: '', expectedUserId: 'member', consentVersion: 'team-profile-share-1' })).status, 401);
    assert.equal((await send({ enabled: false, expectedUserId: 'member' })).status, 200);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
