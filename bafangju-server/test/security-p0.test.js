'use strict';
/**
 * P0 安全回归：
 * 1) 生产种子不创建演示商家/商品/券；
 * 2) 历史演示数据一次性停用、下架、停券，且不破坏幂等性；
 * 3) 历史商家缺密码时不得回填公开默认口令；
 * 4) 生产环境 mustChangePassword 账号在改密前不能调用经营接口。
 */
const test = require('node:test');
const assert = require('node:assert');

process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.ADMIN_PASSWORD = 'SmokeTest2026x';
process.env.NODE_ENV = 'development';

const { createStore } = require('../src/store');
const adminAuth = require('../src/domain/adminAuth');
const { seed, seedNearbyMerchants } = require('../src/seed');
const { runMigrations } = require('../src/migrations');
const merchantDomain = require('../src/domain/merchant');
const { app, db } = require('../src/server');

function migrated(db) {
  runMigrations(db, { adminAuth, audit: require('../src/store').audit });
}

test('生产种子 demo=false：不创建演示商家/商品/券，只保留平台基础广告位', () => {
  const db = createStore();
  seed(db, { demo: false });
  seedNearbyMerchants(db, { demo: false });
  assert.strictEqual(db.merchants.all().length, 0);
  assert.strictEqual(db.products.all().length, 0);
  assert.strictEqual(db.coupons.all().length, 0);
  assert.ok(db.adSlots.get('ad_home_banner'));
  assert.ok(db.adSlots.get('ad_cat_grain'));
});

test('生产迁移：历史演示商家停用并轮换凭据，商品下架、优惠券暂停；重复执行不覆盖运营调整', () => {
  const db = createStore();
  seed(db);
  seedNearbyMerchants(db);
  const before = runMigrations(db, { adminAuth, audit: require('../src/store').audit, disableDemoData: true }).demoData;
  assert.strictEqual(before.disabledMerchants, 7);
  assert.ok(before.offlinedProducts >= 6);
  assert.ok(before.pausedCoupons >= 10);

  for (const m of db.merchants.all()) {
    assert.strictEqual(m.status, 'disabled');
    assert.strictEqual(m.mustChangePassword, true);
    assert.ok(m.demoDataDisabledAt);
    assert.strictEqual(adminAuth.verifyPassword('demo123456', m.passwordHash), false);
  }
  for (const p of db.products.all()) assert.strictEqual(p.status, 'off_sale');
  for (const c of db.coupons.all()) assert.strictEqual(c.status, 'paused');

  // 运营之后若主动恢复某家店铺，后续重启不应再次把它打回停用。
  const one = db.merchants.get('m_demo');
  one.status = 'active';
  const after = runMigrations(db, { adminAuth, audit: require('../src/store').audit, disableDemoData: true }).demoData;
  assert.deepStrictEqual(after, {
    disabledMerchants: 0, offlinedProducts: 0, pausedCoupons: 0, rotatedDefaultPasswords: 0,
  });
  assert.strictEqual(db.merchants.get('m_demo').status, 'active');
});

test('生产迁移：非演示商家的公开默认口令也轮换，正常商家不受影响', () => {
  const db = createStore();
  const legacy = db.merchants.insert({
    id: 'm_real_legacy', name: '真实历史商家', status: 'active', username: 'real_legacy',
    token: 'old-token', passwordHash: adminAuth.hashPassword('demo123456'), mustChangePassword: true,
  });
  const normal = db.merchants.insert({
    id: 'm_real_ok', name: '正常商家', status: 'active', username: 'real_ok',
    token: 'keep-token', passwordHash: adminAuth.hashPassword('AlreadyStrong123'), mustChangePassword: false,
  });
  const result = runMigrations(db, {
    adminAuth, audit: require('../src/store').audit, disableDemoData: true,
  }).demoData;
  assert.strictEqual(result.rotatedDefaultPasswords, 1);
  assert.strictEqual(result.disabledMerchants, 0, '非演示商家不应被停用');

  const rotated = db.merchants.get(legacy.id);
  assert.strictEqual(rotated.status, 'active');
  assert.strictEqual(rotated.mustChangePassword, true);
  assert.notStrictEqual(rotated.token, 'old-token');
  assert.strictEqual(adminAuth.verifyPassword('demo123456', rotated.passwordHash), false);

  const untouched = db.merchants.get(normal.id);
  assert.strictEqual(untouched.token, 'keep-token');
  assert.strictEqual(adminAuth.verifyPassword('AlreadyStrong123', untouched.passwordHash), true);
});

test('生产管理员建档/重置商家：弱初始密码被拒，强初始密码也必须首次改密', () => {
  const oldEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const db = createStore();
    assert.throws(
      () => merchantDomain.adminCreateMerchant(db, { name: '弱口令商家', password: 'abc123' }),
      /安全策略|至少/,
    );
    const created = merchantDomain.adminCreateMerchant(db, {
      name: '强口令商家', password: 'StrongPass123', operator: 'test',
    });
    assert.strictEqual(created.merchant.mustChangePassword, true);
    assert.throws(
      () => merchantDomain.adminResetMerchantPassword(db, {
        merchantId: created.merchant.id, password: 'abc123', operator: 'test',
      }),
      /安全策略|至少/,
    );
    const reset = merchantDomain.adminResetMerchantPassword(db, {
      merchantId: created.merchant.id, password: 'AnotherStrong123', operator: 'test',
    });
    assert.strictEqual(reset.merchant.mustChangePassword, true);
  } finally {
    process.env.NODE_ENV = oldEnv;
  }
});

test('历史商家缺密码：回填随机摘要，不得使用公开的 demo123456', () => {
  const db = createStore();
  db.merchants.insert({ id: 'm_legacy', name: '历史商家', status: 'active' });
  migrated(db);
  const m = db.merchants.get('m_legacy');
  assert.strictEqual(m.mustChangePassword, true);
  assert.ok(m.passwordHash);
  assert.strictEqual(adminAuth.verifyPassword('demo123456', m.passwordHash), false);
});

test('生产商家鉴权：初始密码未改前只能改密/退出，改密后恢复正常访问', async () => {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const oldEnv = process.env.NODE_ENV;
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

  try {
    const login = await call('POST', '/api/merchant/login', { username: '张记粮油店', password: 'demo123456' });
    assert.strictEqual(login.status, 200, JSON.stringify(login.data));
    assert.strictEqual(login.data.mustChangePassword, true);

    process.env.NODE_ENV = 'production';
    const blocked = await call('GET', '/api/merchant/overview', null, login.data.token);
    assert.strictEqual(blocked.status, 403);
    assert.strictEqual(blocked.data.code, 'PASSWORD_CHANGE_REQUIRED');

    const changed = await call('POST', '/api/merchant/change-password', {
      oldPassword: 'demo123456', newPassword: 'NewPass123456',
    }, login.data.token);
    assert.strictEqual(changed.status, 200, JSON.stringify(changed.data));

    const oldToken = await call('GET', '/api/merchant/overview', null, login.data.token);
    assert.strictEqual(oldToken.status, 401, '改密后旧 token 必须失效');

    const relogin = await call('POST', '/api/merchant/login', { username: '张记粮油店', password: 'NewPass123456' });
    assert.strictEqual(relogin.status, 200, JSON.stringify(relogin.data));
    const ok = await call('GET', '/api/merchant/overview', null, relogin.data.token);
    assert.strictEqual(ok.status, 200, JSON.stringify(ok.data));
  } finally {
    process.env.NODE_ENV = oldEnv;
    await new Promise((resolve) => server.close(resolve));
  }
});