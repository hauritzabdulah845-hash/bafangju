'use strict';
/**
 * 高-3 回归：用户与总管理员 token 永不过期（会话回拨 365 天仍有效）。
 * 修复口径：用户会话 30 天滑动 TTL（lastSeenAt 刷新）；总管理员会话 7 天绝对 TTL
 *（与子管理员一致）；提现类敏感操作加近期登录校验（authAt 24h 内，否则 401 REAUTH_REQUIRED，
 * 小程序端静默重登后自动重试）。
 */
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.WX_APPID = '';
process.env.WX_SECRET = '';
process.env.ADMIN_USER = 'admin';
process.env.ADMIN_PASSWORD = 'SessionTtlAdminPwd2026';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { createStore } = require('../src/store');
const userAccount = require('../src/domain/userAccount');
const adminAuth = require('../src/domain/adminAuth');
const { app, db: appDb } = require('../src/server');

const DAY = 24 * 3600 * 1000;
const iso = (ts) => new Date(ts).toISOString();

test('高-3：用户会话 30 天滑动过期（lastSeenAt 超 30 天失效并删除）', () => {
  const db = createStore();
  db.users.insert({ id: 'u1', nickname: 'u1' });
  const token = userAccount.createSession(db, 'u1');
  assert.ok(userAccount.userByToken(db, token));
  const s = db.userSessions.where((x) => x.token === token)[0];
  s.lastSeenAt = iso(Date.now() - 31 * DAY);
  assert.strictEqual(userAccount.userByToken(db, token), null);
  assert.strictEqual(db.userSessions.where((x) => x.token === token).length, 0);
});

test('高-3：用户会话活跃时滑动续期（lastSeenAt 被刷新）', () => {
  const db = createStore();
  db.users.insert({ id: 'u1', nickname: 'u1' });
  const token = userAccount.createSession(db, 'u1');
  const s = db.userSessions.where((x) => x.token === token)[0];
  s.lastSeenAt = iso(Date.now() - 2 * DAY);
  assert.ok(userAccount.userByToken(db, token));
  assert.ok(Date.now() - Date.parse(s.lastSeenAt) < 3600 * 1000, 'lastSeenAt 应被刷新到近 1 小时内');
});

test('高-3：总管理员会话 7 天过期', () => {
  const db = createStore();
  adminAuth.ensureAdminAccount(db, {});
  const { token } = adminAuth.login(db, { username: 'admin', password: 'admin123' });
  assert.ok(adminAuth.sessionByToken(db, token));
  const s = db.adminSessions.where((x) => x.token === token)[0];
  s.createdAt = iso(Date.now() - 8 * DAY);
  assert.strictEqual(adminAuth.sessionByToken(db, token), null);
});

test('高-3：近期登录校验以登录时刻（createdAt）为准，滑动续期不重置', () => {
  const db = createStore();
  db.users.insert({ id: 'u1', nickname: 'u1' });
  const token = userAccount.createSession(db, 'u1');
  assert.strictEqual(userAccount.isRecentAuth(db, token), true);
  const s = db.userSessions.where((x) => x.token === token)[0];
  s.createdAt = iso(Date.now() - 25 * 3600 * 1000); // 25 小时前登录
  s.lastSeenAt = iso(Date.now()); // 但刚刚活跃过
  assert.strictEqual(userAccount.isRecentAuth(db, token), false);
});

// ---------- 路由层：提现需近期登录 ----------
let server;
let base;
before(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});
after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

async function api(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

test('高-3：登录超 24h 的会话提现被 401 REAUTH_REQUIRED 拦截；新登录可提现', async () => {
  const login = await api('/api/user/login', { method: 'POST', body: { deviceId: 'ttl-user-1' } });
  assert.strictEqual(login.status, 200);
  const uid = String(login.data.userId);
  appDb.earnings.insert({ id: uid, balanceFen: 100000, frozenFen: 0 });
  // 把会话登录时刻回拨 25 小时（仍在 30 天 TTL 内，但非近期登录）
  const s = appDb.userSessions.where((x) => x.token === login.data.token)[0];
  s.createdAt = iso(Date.now() - 25 * 3600 * 1000);
  const blocked = await api('/api/user/withdraw/apply', {
    method: 'POST', token: login.data.token, body: { fen: 1000, idempotencyKey: 'ttl1' },
  });
  assert.strictEqual(blocked.status, 401);
  assert.strictEqual(blocked.data.code, 'REAUTH_REQUIRED');
  // 重新登录（新会话）后可提现
  const relogin = await api('/api/user/login', { method: 'POST', body: { deviceId: 'ttl-user-1' } });
  const ok = await api('/api/user/withdraw/apply', {
    method: 'POST', token: relogin.data.token, body: { fen: 1000, idempotencyKey: 'ttl2' },
  });
  assert.strictEqual(ok.status, 200);
});
