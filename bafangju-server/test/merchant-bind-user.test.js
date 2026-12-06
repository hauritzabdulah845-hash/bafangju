'use strict';
/**
 * 商家绑定用户账号（商家必须先是用户）：
 * - 绑定只写 boundUserId 关联字段，不动资金/分佣；
 * - 双向唯一：一个用户最多绑一个商家，一个商家最多绑一个用户，重复绑定拦截；
 * - 建档/入驻审核可选绑定（邀请码/用户ID/手机号），标识无效整单失败；
 * - 团队列表 isMerchant 标记；商家端「我的客户」= 绑定用户的直推团队。
 */
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.ADMIN_PASSWORD = 'BindUserTest2026x';
process.env.NODE_ENV = 'development';

const test = require('node:test');
const assert = require('node:assert');
const { createStore } = require('../src/store');
const merchant = require('../src/domain/merchant');
const promotion = require('../src/domain/promotion');
const { app, db } = require('../src/server');

function seedUser(dbx, fields = {}) {
  return dbx.users.insert({
    openid: 'oBind' + Math.random().toString(36).slice(2, 10),
    nickname: '测试用户',
    createdAt: new Date().toISOString(),
    ...fields,
  });
}

function seedMerchant(dbx, name) {
  return merchant.adminCreateMerchant(dbx, { name, password: 'pass123456', operator: 'test' }).merchant;
}

test('绑定成功：boundUserId 落库，展示信息走脱敏口径（实名脱敏优先）', () => {
  const dbx = createStore({});
  const m = seedMerchant(dbx, '绑定测试店甲');
  const u = seedUser(dbx, { nickname: '微信昵称甲', realnameName: '王小明' });
  const r = merchant.bindMerchantUser(dbx, { merchantId: m.id, userId: u.id, operator: 'test' });
  assert.strictEqual(r.replay, false);
  assert.strictEqual(dbx.merchants.get(m.id).boundUserId, String(u.id));
  const info = merchant.merchantBoundUserInfo(dbx, dbx.merchants.get(m.id));
  assert.strictEqual(info.bound, true);
  assert.strictEqual(info.displayName, '王**', '展示名应为脱敏实名，不下发全名');
  assert.ok(info.inviteCode, '应返回绑定用户的邀请码');
  assert.ok(!JSON.stringify(info).includes('王小明'), '不得下发实名全名');
});

test('双向唯一：用户已绑其他商家 / 商家已绑其他用户均拦截；同对重复绑定幂等', () => {
  const dbx = createStore({});
  const m1 = seedMerchant(dbx, '唯一性店一');
  const m2 = seedMerchant(dbx, '唯一性店二');
  const u1 = seedUser(dbx);
  const u2 = seedUser(dbx);
  merchant.bindMerchantUser(dbx, { merchantId: m1.id, userId: u1.id, operator: 'test' });
  assert.throws(
    () => merchant.bindMerchantUser(dbx, { merchantId: m2.id, userId: u1.id, operator: 'test' }),
    /已绑定其他商家/,
  );
  assert.throws(
    () => merchant.bindMerchantUser(dbx, { merchantId: m1.id, userId: u2.id, operator: 'test' }),
    /已绑定其他用户账号/,
  );
  const replay = merchant.bindMerchantUser(dbx, { merchantId: m1.id, userId: u1.id, operator: 'test' });
  assert.strictEqual(replay.replay, true, '同一对重复绑定应幂等成功');
  assert.throws(
    () => merchant.bindMerchantUser(dbx, { merchantId: m1.id, userId: 'no-such-user', operator: 'test' }),
    /用户不存在/,
  );
  assert.throws(
    () => merchant.bindMerchantUser(dbx, { merchantId: 'no-such-merchant', userId: u2.id, operator: 'test' }),
    /商家不存在/,
  );
});

test('resolveUserRef：邀请码 / 用户ID / 手机号均可解析，未知标识返回 null', () => {
  const dbx = createStore({});
  const u = seedUser(dbx, { phone: '13912345678' });
  const code = promotion.ensureInviteCode(dbx, u.id);
  assert.strictEqual(merchant.resolveUserRef(dbx, code).id, u.id);
  assert.strictEqual(merchant.resolveUserRef(dbx, code.toLowerCase()).id, u.id, '邀请码忽略大小写');
  assert.strictEqual(merchant.resolveUserRef(dbx, String(u.id)).id, u.id);
  assert.strictEqual(merchant.resolveUserRef(dbx, '13912345678').id, u.id);
  assert.strictEqual(merchant.resolveUserRef(dbx, '13800000000'), null);
  assert.strictEqual(merchant.resolveUserRef(dbx, ''), null);
});

test('建档可选绑定：有效标识建档即绑定；无效标识整单失败不建档；已绑用户不可再绑', () => {
  const dbx = createStore({});
  const u = seedUser(dbx, { mobile: '13798765432' });
  const { merchant: m } = merchant.adminCreateMerchant(dbx, {
    name: '建档绑定店', password: 'pass123456', boundUserRef: '13798765432', operator: 'test',
  });
  assert.strictEqual(m.boundUserId, String(u.id));
  assert.throws(
    () => merchant.adminCreateMerchant(dbx, { name: '无效标识店', password: 'pass123456', boundUserRef: 'ZZZZZZ', operator: 'test' }),
    /绑定用户不存在/,
  );
  assert.strictEqual(dbx.merchants.where((x) => x.name === '无效标识店').length, 0, '标识无效不得建档');
  assert.throws(
    () => merchant.adminCreateMerchant(dbx, { name: '重复绑定店', password: 'pass123456', boundUserRef: String(u.id), operator: 'test' }),
    /已绑定其他商家/,
  );
  // 不传 boundUserRef 的老路径不受影响
  const plain = seedMerchant(dbx, '无绑定建档店');
  assert.strictEqual(plain.boundUserId, null);
});

test('入驻审核可选绑定：通过即绑定；标识无效时申请保持待审', () => {
  const dbx = createStore({});
  const u = seedUser(dbx);
  const code = promotion.ensureInviteCode(dbx, u.id);
  const app1 = merchant.submitEntryApplication(dbx, {
    name: '入驻绑定店', contact: '李四', phone: '13611112222', category: '餐饮',
    address: '测试路 1 号', licenseImgUrl: '/uploads/license-test.png',
  });
  assert.throws(
    () => merchant.reviewEntryApplication(dbx, { applicationId: app1.id, approved: true, boundUserRef: 'BADBAD', operator: 'test' }),
    /绑定用户不存在/,
  );
  assert.strictEqual(dbx.merchantApplications.get(app1.id).status, 'pending_review', '标识无效时申请不得卡在 approved');
  const r = merchant.reviewEntryApplication(dbx, { applicationId: app1.id, approved: true, boundUserRef: code, operator: 'test' });
  assert.strictEqual(r.merchant.boundUserId, String(u.id));
});

test('团队列表 isMerchant：绑定为商家的成员为 true，普通成员为 false', () => {
  const dbx = createStore({});
  const inviter = seedUser(dbx, { nickname: '邀请人' });
  const memberMerchant = seedUser(dbx, { nickname: '成员商家', directUserId: String(inviter.id) });
  const memberPlain = seedUser(dbx, { nickname: '普通成员', directUserId: String(inviter.id) });
  const m = seedMerchant(dbx, '团队标记店');
  merchant.bindMerchantUser(dbx, { merchantId: m.id, userId: memberMerchant.id, operator: 'test' });
  const team = promotion.teamMembers(dbx, inviter.id);
  const byId = Object.fromEntries(team.map((x) => [x.id, x]));
  assert.strictEqual(byId[memberMerchant.id].isMerchant, true);
  assert.strictEqual(byId[memberPlain.id].isMerchant, false);
});

async function withServer(fn) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body, token) => {
    const r = await fetch(base + path, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: 'Bearer ' + token } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json().catch(() => ({})) };
  };
  try { await fn({ call }); } finally { await new Promise((resolve) => server.close(resolve)); }
}

test('HTTP：商家自助绑定（用户会话证明归属）→ 我的客户可见直推团队；后台补绑双向唯一', async () => {
  await withServer(async ({ call }) => {
    // 商家账号（共享 db 建档后走真实登录接口）
    const { merchant: m, initialPassword } = merchant.adminCreateMerchant(db, {
      name: 'HTTP绑定测试店', operator: 'test',
    });
    const mLogin = await call('POST', '/api/merchant/login', { username: m.username, password: initialPassword });
    assert.strictEqual(mLogin.status, 200, JSON.stringify(mLogin.data));
    const mToken = mLogin.data.token;

    // 未绑定时：customers 返回 bound:false，profile 带 boundUser.bound=false
    const before = await call('GET', '/api/merchant/customers', null, mToken);
    assert.strictEqual(before.status, 200, JSON.stringify(before.data));
    assert.strictEqual(before.data.bound, false);
    assert.deepStrictEqual(before.data.members, []);
    const prof0 = await call('GET', '/api/merchant/profile', null, mToken);
    assert.strictEqual(prof0.data.boundUser.bound, false);

    // 无效用户会话不得绑定
    const badBind = await call('POST', '/api/merchant/bind-user', { userToken: 'bogus-token' }, mToken);
    assert.strictEqual(badBind.status, 401, JSON.stringify(badBind.data));

    // 用户端登录拿会话，商家凭该会话自助绑定
    const uLogin = await call('POST', '/api/user/login', { deviceId: 'bind-user-test-device' });
    assert.strictEqual(uLogin.status, 200, JSON.stringify(uLogin.data));
    const bind = await call('POST', '/api/merchant/bind-user', { userToken: uLogin.data.token }, mToken);
    assert.strictEqual(bind.status, 200, JSON.stringify(bind.data));
    assert.strictEqual(bind.data.boundUser.bound, true);
    assert.strictEqual(bind.data.boundUser.userId, String(uLogin.data.userId));

    // 给绑定用户加一个直推成员（直接落库，口径同推广绑定）
    const member = db.users.insert({
      openid: 'oBindMember1', nickname: '客户甲', directUserId: String(uLogin.data.userId),
      createdAt: new Date().toISOString(),
    });
    const after = await call('GET', '/api/merchant/customers', null, mToken);
    assert.strictEqual(after.data.bound, true);
    assert.strictEqual(after.data.members.length, 1);
    assert.strictEqual(after.data.members[0].id, member.id);
    assert.strictEqual(after.data.members[0].displayName, '客户甲');
    assert.strictEqual(after.data.members[0].isMerchant, false);

    // 后台补绑：同一用户再绑另一商家被拦截；按邀请码绑新用户成功
    const adminLogin = await call('POST', '/api/admin/login', { username: 'admin', password: 'BindUserTest2026x' });
    assert.strictEqual(adminLogin.status, 200, JSON.stringify(adminLogin.data));
    const aToken = adminLogin.data.token;
    const { merchant: m2 } = merchant.adminCreateMerchant(db, { name: 'HTTP补绑测试店', operator: 'test' });
    const dup = await call('POST', '/api/admin/merchants/bind-user', {
      merchantId: m2.id, userRef: String(uLogin.data.userId),
    }, aToken);
    assert.strictEqual(dup.status, 400, JSON.stringify(dup.data));
    assert.match(dup.data.error, /已绑定其他商家/);
    const u2 = seedUser(db, { nickname: '后台绑定用户' });
    const code2 = promotion.ensureInviteCode(db, u2.id);
    const okBind = await call('POST', '/api/admin/merchants/bind-user', {
      merchantId: m2.id, userRef: code2,
    }, aToken);
    assert.strictEqual(okBind.status, 200, JSON.stringify(okBind.data));
    assert.strictEqual(okBind.data.boundUser.userId, String(u2.id));

    // 后台商家列表带绑定信息
    const list = await call('GET', '/api/admin/merchants', null, aToken);
    const row = list.data.find((x) => x.id === m.id);
    assert.strictEqual(row.boundUserId, String(uLogin.data.userId));
    assert.ok(row.boundUserName, '列表应带绑定用户展示名');
  });
});
