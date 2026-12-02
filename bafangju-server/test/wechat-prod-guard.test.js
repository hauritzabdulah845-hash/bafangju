'use strict';
/** 生产微信登录防降级：缺 AppID/AppSecret 时不得进入 devMode 或签发会话。 */
const test = require('node:test');
const assert = require('node:assert');

process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.ADMIN_PASSWORD = 'SmokeTest2026x';
process.env.NODE_ENV = 'development';
delete process.env.WX_APPID;
delete process.env.WX_SECRET;

const { app, db } = require('../src/server');
const wxmp = require('../src/domain/wxmp');

let server;
let base;

test.before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

test.after(() => { if (server) server.close(); });

async function login(body) {
  const r = await fetch(base + '/api/user/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}

test('生产缺 AppID/AppSecret：带 code 或不带 code 都不得签发 devMode 会话', async () => {
  const old = { NODE_ENV: process.env.NODE_ENV, WX_APPID: process.env.WX_APPID, WX_SECRET: process.env.WX_SECRET };
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.WX_APPID;
    delete process.env.WX_SECRET;
    db.switches.delete(wxmp.KEY);

    for (const body of [{ nickname: '伪造昵称' }, { code: 'fake-code' }]) {
      const r = await login(body);
      assert.strictEqual(r.status, 503, JSON.stringify(r.data));
      assert.strictEqual(r.data.code, 'WECHAT_LOGIN_NOT_CONFIGURED');
      assert.strictEqual(r.data.token, undefined);
    }
  } finally {
    process.env.NODE_ENV = old.NODE_ENV;
    if (old.WX_APPID === undefined) delete process.env.WX_APPID; else process.env.WX_APPID = old.WX_APPID;
    if (old.WX_SECRET === undefined) delete process.env.WX_SECRET; else process.env.WX_SECRET = old.WX_SECRET;
  }
});

test('生产配置完整：无 code 仍被拒绝；后台不能把配置保存为空', async () => {
  const old = { NODE_ENV: process.env.NODE_ENV, WX_APPID: process.env.WX_APPID, WX_SECRET: process.env.WX_SECRET };
  try {
    process.env.NODE_ENV = 'production';
    process.env.WX_APPID = 'wxprod';
    process.env.WX_SECRET = 'prod-secret';
    db.switches.delete(wxmp.KEY);

    const noCode = await login({ nickname: '不应登录' });
    assert.strictEqual(noCode.status, 400);
    assert.match(noCode.data.error, /微信登录/);

    assert.throws(
      () => wxmp.saveConfig(db, { appid: '', secret: '' }),
      /必须同时配置/,
    );
    const saved = wxmp.saveConfig(db, { appid: 'wxprod', secret: 'prod-secret' });
    assert.strictEqual(saved.configured, true);
  } finally {
    process.env.NODE_ENV = old.NODE_ENV;
    if (old.WX_APPID === undefined) delete process.env.WX_APPID; else process.env.WX_APPID = old.WX_APPID;
    if (old.WX_SECRET === undefined) delete process.env.WX_SECRET; else process.env.WX_SECRET = old.WX_SECRET;
    db.switches.delete(wxmp.KEY);
  }
});

test('assertProductionConfig：生产缺 Secret 直接抛错，开发环境允许降级', () => {
  const db = require('../src/store').createStore();
  assert.throws(
    () => wxmp.assertProductionConfig(db, { NODE_ENV: 'production', WX_APPID: 'wxonly' }),
    /禁止降级为开发态登录/,
  );
  assert.doesNotThrow(() => wxmp.assertProductionConfig(db, { NODE_ENV: 'development' }));
});