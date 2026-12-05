'use strict';
/**
 * 团队列表展示名（displayName）与昵称保存：
 * - 优先级：实名脱敏（由 realnameName 生成，只保留首字）> 真实昵称 > 系统占位昵称；
 * - 隐私：团队接口绝不下发全名 realnameName 与脱敏身份证号 realnameMasked；
 * - 昵称保存：占位昵称可被用户主动覆盖，真实昵称也可改；违禁词被内容安全拦截。
 */
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.ADMIN_PASSWORD = 'TeamDisplay2026x';
process.env.NODE_ENV = 'development';

const test = require('node:test');
const assert = require('node:assert');
const { createStore } = require('../src/store');
const promotion = require('../src/domain/promotion');
const { app, db } = require('../src/server');

function seedMember(dbx, inviterId, fields) {
  return dbx.users.insert({
    openid: 'oDisp' + Math.random().toString(36).slice(2, 10),
    directUserId: inviterId,
    createdAt: new Date().toISOString(),
    ...fields,
  }).id;
}

test('团队展示名：实名脱敏 > 真实昵称 > 占位昵称，且不下发全名/身份证脱敏号', () => {
  const dbx = createStore({});
  const inviter = dbx.users.insert({ openid: 'oInviterDisp', nickname: '邀请人', createdAt: new Date().toISOString() }).id;
  const realnamed = seedMember(dbx, inviter, {
    nickname: '微信昵称甲', realnameName: '张三丰', realnameMasked: '1101**********0015',
  });
  const nicked = seedMember(dbx, inviter, { nickname: '小明同学' });
  const placeholder = seedMember(dbx, inviter, { nickname: '用户SqVs' });
  const twoChar = seedMember(dbx, inviter, { nickname: '用户Ab12', realnameName: '李四' });

  const team = promotion.teamMembers(dbx, inviter);
  const byId = Object.fromEntries(team.map((m) => [m.id, m]));
  assert.strictEqual(byId[realnamed].displayName, '张**', '已实名应展示脱敏姓名（只留首字）');
  assert.strictEqual(byId[nicked].displayName, '小明同学', '无实名应展示真实昵称');
  assert.strictEqual(byId[placeholder].displayName, '用户SqVs', '占位昵称原样展示');
  assert.strictEqual(byId[twoChar].displayName, '李*', '两字姓名脱敏为首字+*');
  // 隐私：全名与身份证脱敏号绝不出现在接口返回中
  const raw = JSON.stringify(team);
  assert.ok(!raw.includes('张三丰'), '不得下发全名');
  assert.ok(!raw.includes('李四'), '不得下发全名');
  assert.ok(!raw.includes('1101**********0015'), '不得下发脱敏身份证号');
  for (const m of team) {
    assert.ok(!('realnameName' in m) && !('realnameMasked' in m), '返回行不得含实名字段');
  }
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

test('昵称保存：占位昵称可被覆盖、真实昵称可再改、违禁词被拦截', async () => {
  db.switches.delete('wxmp');
  db.switches.set('contentSecurityBlockWords', '违禁昵称词');
  try {
    await withServer(async ({ call }) => {
      const login = await call('POST', '/api/user/login', { deviceId: 'team-display-device' });
      assert.strictEqual(login.status, 200, JSON.stringify(login.data));
      const token = login.data.token;
      assert.ok(/^用户[0-9A-Za-z]{4}$/.test(login.data.nickname || ''), `新注册应为占位昵称，实际：${login.data.nickname}`);

      const saved = await call('POST', '/api/user/profile', { nickname: '微信昵称甲' }, token);
      assert.strictEqual(saved.status, 200, JSON.stringify(saved.data));
      assert.strictEqual(saved.data.nickname, '微信昵称甲', '占位昵称应被用户填写的昵称覆盖');

      const renamed = await call('POST', '/api/user/profile', { nickname: '新昵称乙' }, token);
      assert.strictEqual(renamed.status, 200, JSON.stringify(renamed.data));
      assert.strictEqual(renamed.data.nickname, '新昵称乙', '真实昵称允许用户主动再改');

      const bad = await call('POST', '/api/user/profile', { nickname: '我的违禁昵称词' }, token);
      assert.strictEqual(bad.status, 422, JSON.stringify(bad.data));
      assert.strictEqual(bad.data.code, 'CONTENT_REJECTED');

      const profile = await call('GET', '/api/user/profile', null, token);
      assert.strictEqual(profile.data.nickname, '新昵称乙', '被拦截的昵称不得落库');
    });
  } finally {
    db.switches.delete('contentSecurityBlockWords');
  }
});
