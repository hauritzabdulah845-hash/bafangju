'use strict';
/**
 * 实名信息可见性（「实名了却看不到真名」根因修复）：
 * ① 本人视图：cashInfo 下发自己的姓名全名、脱敏证件号与实名时间（此前只回传 realnameName 却从未展示）；
 * ② 他人视图：团队/客户/分享记录继续走 displayNameOf 脱敏（只留姓氏首字），且绝不下发 realnameName/realnameMasked；
 * ③ 未实名：三项字段为空/为 null，前端据此显示「未实名」而不是空白。
 */
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.WX_APPID = '';
process.env.WX_SECRET = '';
process.env.ADMIN_USER = 'admin';
process.env.ADMIN_PASSWORD = 'RealnameViewPwd2026';

const test = require('node:test');
const assert = require('node:assert');
const { createStore } = require('../src/store');
const adReward = require('../src/domain/adReward');
const promotion = require('../src/domain/promotion');

// 合法身份证号（校验码正确、成年）
const ID_OK = '110101199003076114'; // 校验码正确的合法号码（1990-03-07 出生，已成年）

function setup() {
  const db = createStore();
  const me = db.users.insert({ id: 'uMe', nickname: '用户Ab12', createdAt: '2026-01-01T00:00:00.000Z' }).id;
  db.switches.set('taskRewards', { sign_in: 10, browse: 5, ad: 15, share: 10 });
  return { db, me };
}

test('本人视图：已实名后 cashInfo 下发姓名全名 + 脱敏证件号 + 实名时间', () => {
  const { db, me } = setup();
  const before = adReward.cashInfo(db, me);
  assert.strictEqual(before.realnamed, false);
  assert.strictEqual(before.realnameName, '');
  assert.strictEqual(before.realnameMasked, '');
  assert.strictEqual(before.realnameAt, null);

  const r = adReward.submitRealname(db, { userId: me, name: '张三丰', idCard: ID_OK });
  assert.strictEqual(r.name, '张三丰');

  const info = adReward.cashInfo(db, me);
  assert.strictEqual(info.realnamed, true);
  assert.strictEqual(info.realnameName, '张三丰', '本人可见自己的姓名全名');
  assert.match(info.realnameMasked, /^\d{4}\*{10}\d{4}$/, '证件号脱敏展示（前 4 后 4）');
  assert.ok(info.realnameAt, '实名时间供前端格式化展示');
});

test('他人视图：团队列表只给脱敏名，且不含实名字段', () => {
  const { db, me } = setup();
  const friend = db.users.insert({ id: 'uFriend', nickname: '用户Cd34', createdAt: '2026-02-01T00:00:00.000Z' }).id;
  adReward.submitRealname(db, { userId: friend, name: '张三丰', idCard: ID_OK });
  promotion.bindReferral(db, { userId: friend, inviterUserId: me });

  const team = promotion.teamMembers(db, me);
  const row = team.find((m) => m.id === friend);
  assert.strictEqual(row.displayName, '张**', '他人视角只留姓氏首字');
  assert.ok(!('realnameName' in row) && !('realnameMasked' in row), '他人列表不得下发实名原始字段');

  // 分享奖励记录同理：只给脱敏展示名
  const shares = promotion.shareRewardRecords(db, me);
  assert.strictEqual(shares[0].inviteeName, '张**');
  assert.ok(!('realnameName' in shares[0]));
});

test('未实名好友：他人视图中显示昵称而非空白', () => {
  const { db, me } = setup();
  const plain = db.users.insert({ id: 'uPlain', nickname: '小明同学', createdAt: '2026-03-01T00:00:00.000Z' }).id;
  promotion.bindReferral(db, { userId: plain, inviterUserId: me });
  const row = promotion.teamMembers(db, me).find((m) => m.id === plain);
  assert.strictEqual(row.displayName, '小明同学');
});
