'use strict';
/**
 * 分享奖励记录（「分享了但列表里看不到」根因修复）：
 * ① bindReferral 写贡献值流水时带上被邀请人 inviteeUserId，供「分享奖励记录」回溯；
 * ② shareRewardRecords 只返回本人的 share 流水，倒序，带被邀请人展示名；其他任务类型不混入；
 * ③ 团队列表 joinedAt 用绑定时间 boundAt（老数据无 boundAt 时回退 createdAt）；
 * ④ 路由 GET /api/user/promotion/share-rewards 仅本人可见（无 token 401）。
 */
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.WX_APPID = '';
process.env.WX_SECRET = '';
process.env.ADMIN_USER = 'admin';
process.env.ADMIN_PASSWORD = 'ShareRecAdminPwd2026';

const test = require('node:test');
const assert = require('node:assert');
const { createStore } = require('../src/store');
const promotion = require('../src/domain/promotion');

function setup() {
  const db = createStore();
  db.switches.set('taskRewards', { sign_in: 10, browse: 5, ad: 15, share: 10 });
  return db;
}

/* ---------------- ①② 流水归集与过滤 ---------------- */

test('分享奖励记录：只含本人 share 流水，倒序，带被邀请人展示名', () => {
  const db = setup();
  const inviter = db.users.insert({ id: 'uInviter', nickname: '邀请人', createdAt: '2026-01-01T00:00:00.000Z' }).id;
  const e1 = db.users.insert({ id: 'uE1', nickname: '好友甲', createdAt: '2026-02-01T00:00:00.000Z' }).id;
  const e2 = db.users.insert({ id: 'uE2', nickname: '好友乙', createdAt: '2026-03-01T00:00:00.000Z' }).id;

  promotion.bindReferral(db, { userId: e1, inviterUserId: inviter });
  promotion.bindReferral(db, { userId: e2, inviterUserId: inviter });
  // 干扰数据：他人的 share 流水 + 本人的其他任务流水
  db.contributionFlows.insert({ userId: 'uOther', taskType: 'share', reward: 10, date: '2026-04-01', ts: '2026-04-01T00:00:00.000Z' });
  db.contributionFlows.insert({ userId: inviter, taskType: 'sign_in', reward: 10, date: '2026-04-02', ts: '2026-04-02T00:00:00.000Z' });

  const list = promotion.shareRewardRecords(db, inviter);
  assert.strictEqual(list.length, 2, '只应返回本人两条 share 流水');
  assert.deepStrictEqual(list.map((f) => f.inviteeUserId).sort(), [e1, e2].sort());
  assert.deepStrictEqual(list.map((f) => f.inviteeName).sort(), ['好友乙', '好友甲'].sort());
  assert.ok(list.every((f) => f.reward === 10), '奖励值取 bindReferral 的 share 配置');
  // 倒序：后绑定的排在前面
  assert.strictEqual(list[0].inviteeUserId, e2, '最新一条应排在最前');
  // 历史流水（无 inviteeUserId）不报错，展示名降级为 null
  db.contributionFlows.insert({ userId: inviter, taskType: 'share', reward: 10, date: '2025-12-01', ts: '2025-12-01T00:00:00.000Z' });
  const withLegacy = promotion.shareRewardRecords(db, inviter);
  assert.strictEqual(withLegacy.length, 3);
  assert.strictEqual(withLegacy[2].inviteeUserId, null);
  assert.strictEqual(withLegacy[2].inviteeName, null);
});

/* ---------------- ③ 团队列表绑定时间 ---------------- */

test('团队列表：joinedAt 用绑定时间 boundAt，老数据回退 createdAt', () => {
  const db = setup();
  const inviter = db.users.insert({ id: 'uInv', nickname: '邀请人', createdAt: '2026-01-01T00:00:00.000Z' }).id;
  const fresh = db.users.insert({ id: 'uFresh', nickname: '新好友', createdAt: '2026-01-05T00:00:00.000Z' }).id;
  promotion.bindReferral(db, { userId: fresh, inviterUserId: inviter });
  // 老数据：有 directUserId 但无 boundAt
  db.users.insert({ id: 'uLegacy', nickname: '老好友', directUserId: inviter, createdAt: '2025-06-01T00:00:00.000Z' });

  const team = promotion.teamMembers(db, inviter);
  const byId = Object.fromEntries(team.map((m) => [m.id, m]));
  assert.strictEqual(byId[fresh].joinedAt, db.users.get(fresh).boundAt, '新绑定应使用 boundAt');
  assert.ok(byId[fresh].joinedAt > '2026-01-05', '绑定时间晚于注册时间');
  assert.strictEqual(byId.uLegacy.joinedAt, '2025-06-01T00:00:00.000Z', '老数据回退 createdAt');
});

/* ---------------- ④ 路由：仅本人可见 ---------------- */

test('GET /api/user/promotion/share-rewards：无 token 401，本人 token 返回自己的记录', async () => {
  const { app, db } = require('../src/server');
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    const anon = await fetch(base + '/api/user/promotion/share-rewards');
    assert.strictEqual(anon.status, 401, '未登录不得读取分享记录');

    const login = await fetch(base + '/api/user/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: '推广者' }),
    }).then((r) => r.json());
    const token = login.token;
    db.switches.set('taskRewards', { sign_in: 10, browse: 5, ad: 15, share: 10 });
    const invitee = db.users.insert({ id: 'uHttpInvitee', nickname: '好友丙', createdAt: new Date().toISOString() }).id;
    promotion.bindReferral(db, { userId: invitee, inviterUserId: login.userId });

    const res = await fetch(base + '/api/user/promotion/share-rewards', { headers: { authorization: 'Bearer ' + token } });
    assert.strictEqual(res.status, 200);
    const list = await res.json();
    assert.ok(Array.isArray(list) && list.length >= 1, '应返回分享奖励记录数组');
    assert.strictEqual(list[0].inviteeUserId, invitee);
    assert.strictEqual(list[0].inviteeName, '好友丙');
    assert.strictEqual(list[0].reward, 10);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
