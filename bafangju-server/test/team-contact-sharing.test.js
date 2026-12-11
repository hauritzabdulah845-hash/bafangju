'use strict';
process.env.BAFANGJU_DB_DRIVER = 'memory'; process.env.WX_APPID = ''; process.env.WX_SECRET = '';
process.env.ADMIN_USER = 'admin'; process.env.ADMIN_PASSWORD = 'TeamContactSharingTest2026';
const { test } = require('node:test'); const assert = require('node:assert/strict');
const { createStore } = require('../src/store'); const promotion = require('../src/domain/promotion');
const users = require('../src/domain/userAccount'); const { app, db } = require('../src/server');
const phone = '13800138000';
function seed(d) {
  d.users.insert({ id: 'inviter', nickname: '邀请人' }); d.users.insert({ id: 'other', nickname: '其他人' });
  d.users.insert({ id: 'member', directUserId: 'inviter', boundAt: '2026-01-01T00:00:00Z', nickname: '朋友', realnameName: '张三', phone: '13900139000', avatarUrl: '/uploads/a.png' });
}
const args = { userId: 'member', enabled: true, inviterId: 'inviter', bindingAt: '2026-01-01T00:00:00Z', consentVersion: 'team-contact-share-1', phone };
const team = (d, uid = 'inviter') => promotion.teamMembers(d, uid, { includeSharedProfile: true });

test('独立同意前绝不复用其他手机号；开启和撤回不影响姓名头像授权', () => {
  const d = createStore(); seed(d);
  promotion.setTeamProfileSharing(d, { ...args, consentVersion: 'team-profile-share-1' });
  assert.equal(team(d)[0].displayName, '张三'); assert.equal(team(d)[0].contactPhone, undefined);
  for (const bad of ['', '123', '138001380001', '138 0013 8000', 13800138000]) {
    assert.throws(() => promotion.setTeamContactSharing(d, { ...args, phone: bad }), /手机号/);
  }
  assert.throws(() => promotion.setTeamContactSharing(d, { ...args, enabled: 'true' }), /布尔/);
  assert.throws(() => promotion.setTeamContactSharing(d, { ...args, consentVersion: 'old' }), /最新/);
  assert.throws(() => promotion.setTeamContactSharing(d, { ...args, inviterId: 'other' }), /邀请人/);
  promotion.setTeamContactSharing(d, args);
  assert.equal(team(d)[0].contactPhone, phone);
  assert.equal(promotion.teamMembers(d, 'inviter')[0].contactPhone, undefined, '其他调用方默认不得查看');
  assert.equal(promotion.teamMembers(d, 'inviter')[0].displayName, '张*', '商家工作台等不能读取姓名授权');
  assert.doesNotMatch(JSON.stringify(d.auditLogs), /13800138000|13900139000/);
  promotion.setTeamProfileSharing(d, { userId: 'member', enabled: false });
  assert.equal(team(d)[0].contactPhone, phone, '两项授权独立');
  assert.equal(team(d)[0].displayName, '张*');
  promotion.setTeamContactSharing(d, { userId: 'member', enabled: false });
  assert.equal(team(d)[0].contactPhone, undefined); assert.equal(d.users.get('member').teamContactPhone, '');
  assert.equal(d.users.get('member').phone, '13900139000', '不能擅自清除其他业务手机号');
});

test('绑定关系变动、无邀请人、注销时不向他人提供；旧绑定无法重新确认', () => {
  const d = createStore(); seed(d); promotion.setTeamContactSharing(d, args);
  d.users.update('member', { directUserId: 'other' });
  assert.equal(team(d, 'other')[0].contactPhone, undefined);
  assert.equal(promotion.teamContactSharingStatus(d, 'member').hasStoredPhone, true);
  assert.equal(promotion.teamContactSharingStatus(d, 'member').phone, '');
  d.users.update('member', { directUserId: 'inviter', boundAt: 'new binding' });
  assert.equal(team(d)[0].contactPhone, undefined);
  assert.throws(() => promotion.setTeamContactSharing(d, args), /邀请人/);
  d.users.update('member', { directUserId: null });
  assert.throws(() => promotion.setTeamContactSharing(d, args), /邀请人/);
  d.users.update('member', { directUserId: 'inviter', status: 'deleted' });
  assert.equal(team(d)[0].contactPhone, undefined);
});

test('HTTP 仅本人单独授权；仅直接邀请人查看；撤回后删除且不缓存', async () => {
  seed(db); const mt = users.createSession(db, 'member'), it = users.createSession(db, 'inviter'), ot = users.createSession(db, 'other');
  const server = app.listen(0); await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = async (method, url, body, token) => {
    const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, data: await res.json(), cache: res.headers.get('cache-control') };
  };
  try {
    assert.equal((await req('GET', '/api/user/team-contact-sharing')).status, 401);
    assert.equal((await req('POST', '/api/user/team-contact-sharing', { ...args, expectedUserId: 'member' }, ot)).status, 409);
    let view = await req('GET', '/api/user/promotion/team', null, it);
    assert.equal(view.data[0].contactPhone, undefined);
    let result = await req('POST', '/api/user/team-contact-sharing', { ...args, expectedUserId: 'member' }, mt);
    assert.equal(result.status, 200); assert.match(result.cache, /no-store/); assert.equal(result.data.phone, phone);
    view = await req('GET', '/api/user/promotion/team', null, it);
    assert.equal(view.data[0].contactPhone, phone); assert.match(view.cache, /no-store/);
    // 即便商家账号绑定了邀请人用户，也不是成员同意的用户会话。
    const merchant = require('../src/domain/merchant');
    const created = merchant.adminCreateMerchant(db, { name: '隐私测试商家', operator: 'test' });
    merchant.bindMerchantUser(db, { merchantId: created.merchant.id, userId: 'inviter', operator: 'test' });
    const merchantToken = merchant.merchantLogin(db, { username: created.merchant.username, password: created.initialPassword }).merchant.token;
    const customers = await req('GET', '/api/merchant/customers', null, merchantToken);
    assert.equal(customers.status, 200); assert.equal(customers.data.members[0].contactPhone, undefined);
    assert.equal(customers.data.members[0].avatarUrl, ''); assert.equal(customers.data.members[0].displayName, '张*');

    assert.deepEqual((await req('GET', '/api/user/promotion/team?userId=inviter', null, ot)).data, []);
    assert.equal((await req('GET', '/api/user/team-contact-sharing?userId=member', null, ot)).data.phone, '');
    const session = db.userSessions.where(s => s.token === mt)[0];
    session.createdAt = new Date(Date.now() - 25 * 3600 * 1000).toISOString();
    assert.equal((await req('POST', '/api/user/team-contact-sharing', { ...args, expectedUserId: 'member' }, mt)).status, 401);
    assert.equal((await req('POST', '/api/user/team-contact-sharing', { enabled: false, expectedUserId: 'member' }, mt)).status, 200);
    assert.equal((await req('GET', '/api/user/promotion/team', null, it)).data[0].contactPhone, undefined);
    assert.equal(db.users.get('member').teamContactPhone, '');
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('账号注销清除本功能号码和授权，不向邀请人继续展示', () => {
  const d = createStore(); seed(d); promotion.setTeamContactSharing(d, args);
  users.cancelAccount(d, { userId: 'member' });
  const member = d.users.get('member');
  assert.equal(member.teamContactPhone, ''); assert.equal(member.teamContactSharing, null);
  assert.equal(team(d)[0].contactPhone, undefined);
});
