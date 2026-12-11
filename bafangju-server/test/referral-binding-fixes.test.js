'use strict';
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.WX_APPID = '';
process.env.WX_SECRET = '';
process.env.ADMIN_USER = 'admin';
process.env.ADMIN_PASSWORD = 'ReferralAdminPwd2026';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createStore } = require('../src/store');
const promotion = require('../src/domain/promotion');

function fixture() {
  const db = createStore({});
  db.switches.set('taskRewards', { share: 10 });
  db.users.insert({ id: '222222', nickname: '分享者', inviteCode: 'AAA234' });
  db.users.insert({ id: '9', nickname: '另一人', inviteCode: '222222' });
  db.users.insert({ id: '7', nickname: '好友' });
  return db;
}

test('分享按用户 ID、手动按邀请码；旧版有歧义时拒绝而不错误归属', () => {
  const db = fixture();
  assert.throws(() => promotion.bindReferral(db, { userId: '7', inviterUserId: '222222' }), /歧义/);
  assert.equal(db.users.get('7').directUserId, undefined);
  assert.equal(db.contributionFlows.all().length, 0);
  const first = promotion.bindReferral(db, { userId: '7', inviterId: '222222' });
  assert.equal(first.inviterUserId, '222222');
  assert.equal(promotion.teamMembers(db, '222222').length, 1);
  assert.equal(promotion.teamMembers(db, '9').length, 0);
  const retry = promotion.bindReferral(db, { userId: '7', inviterId: '222222' });
  assert.equal(retry.alreadyBound, true);
  assert.equal(db.contributions.get('222222').weight, 10);
  assert.equal(db.contributionFlows.all().length, 1);
  assert.throws(() => promotion.bindReferral(db, { userId: '7', inviterId: '9' }), /不可更改/);
  db.users.insert({ id: '8', nickname: '第二个好友' });
  assert.equal(promotion.bindReferral(db, { userId: '8', inviterCode: '222222' }).inviterUserId, '9');
  assert.equal(promotion.teamMembers(db, '9').length, 1);
});

test('不允许任何长度的关系环，历史坏环不会挂起', () => {
  const db = fixture();
  db.users.update('222222', { directUserId: '9' });
  db.users.update('9', { directUserId: '7' });
  assert.throws(() => promotion.bindReferral(db, { userId: '7', inviterId: '222222' }), /不能成环/);
  assert.equal(db.users.get('7').directUserId, undefined);
  db.users.insert({ id: '8' });
  db.users.update('9', { directUserId: '222222' });
  assert.throws(() => promotion.bindReferral(db, { userId: '8', inviterId: '222222' }), /不能成环/);
});

test('奖励流水写入失败时关系和贡献值一起回滚', () => {
  const db = fixture();
  db.contributionFlows.insert = () => { throw new Error('模拟写入失败'); };
  assert.throws(() => promotion.bindReferral(db, { userId: '7', inviterId: '222222' }), /模拟写入失败/);
  assert.equal(db.users.get('7').directUserId, undefined);
  assert.equal(db.contributions.get('222222'), null);
});

test('HTTP 使用登录身份，不信任客户端 userId；团队能读到已绑定好友', async () => {
  const { app, db } = require('../src/server');
  const userAccount = require('../src/domain/userAccount');
  db.users.insert({ id: 'share999', nickname: '分享者', inviteCode: 'ZXY234' });
  db.users.insert({ id: 'friend999', nickname: '好友' });
  db.users.insert({ id: 'other999', nickname: '其他' });
  const friendToken = userAccount.createSession(db, 'friend999');
  const inviterToken = userAccount.createSession(db, 'share999');
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    const r = await fetch(base + '/api/user/bind-referral', { method: 'POST', headers: { authorization: 'Bearer ' + friendToken, 'content-type': 'application/json' }, body: JSON.stringify({ userId: 'other999', inviterId: 'share999' }) });
    assert.equal(r.status, 200);
    assert.equal(db.users.get('friend999').directUserId, 'share999');
    assert.equal(db.users.get('other999').directUserId, undefined);
    const members = await fetch(base + '/api/user/promotion/team', { headers: { authorization: 'Bearer ' + inviterToken } }).then((x) => x.json());
    assert.ok(members.some((u) => u.id === 'friend999'));
    const again = await fetch(base + '/api/user/bind-referral', { method: 'POST', headers: { authorization: 'Bearer ' + friendToken, 'content-type': 'application/json' }, body: JSON.stringify({ inviterId: 'share999' }) }).then((x) => x.json());
    assert.equal(again.alreadyBound, true);
    const otherToken = userAccount.createSession(db, 'other999');
    const original = db.contributionFlows.insert;
    db.contributionFlows.insert = () => { throw new Error('storage failure'); };
    try {
      const failed = await fetch(base + '/api/user/bind-referral', { method: 'POST', headers: { authorization: 'Bearer ' + otherToken, 'content-type': 'application/json' }, body: JSON.stringify({ inviterId: 'share999' }) });
      assert.equal(failed.status, 500);
      assert.equal(db.users.get('other999').directUserId, undefined);
      assert.doesNotMatch((await failed.json()).error, /storage failure/);
    } finally { db.contributionFlows.insert = original; }
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test('SQLite 失败回滚及重开后不会重复奖励', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'referral-'));
  try {
    const sqlitePath = path.join(dir, 'data.sqlite');
    const db = createStore({ sqlitePath });
    db.switches.set('taskRewards', { share: 10 });
    db.users.insert({ id: '1' });
    db.users.insert({ id: '2' });
    const insert = db.contributionFlows.insert;
    db.contributionFlows.insert = () => { throw new Error('模拟故障'); };
    assert.throws(() => promotion.bindReferral(db, { userId: '2', inviterId: '1' }), /模拟故障/);
    assert.equal(db.users.get('2').directUserId, undefined);
    assert.equal(db.contributions.get('1'), null);
    db.contributionFlows.insert = insert;
    promotion.bindReferral(db, { userId: '2', inviterId: '1' });
    const reopened = createStore({ sqlitePath });
    assert.equal(reopened.users.get('2').directUserId, '1');
    assert.equal(reopened.contributions.get('1').weight, 10);
    assert.equal(promotion.bindReferral(reopened, { userId: '2', inviterId: '1' }).alreadyBound, true);
    assert.equal(reopened.contributionFlows.all().length, 1);
    reopened.users.db.close();
    db.users.db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
