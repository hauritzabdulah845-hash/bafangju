'use strict';
/**
 * 安全批 A（第 1-4 项）回归：
 * 1) 通用开关白名单：wxmp/内部标记键拒绝经通用接口写（含总账号），GET 不下发；
 *    审计脱敏：新写入统一脱敏，历史审计下发时脱敏（不改库）。
 * 2) 类目图标 XSS：创建/编辑拒绝尖括号与超长，存量图标读取/启动清洗，后台转义 + CSP。
 * 3) 地址越权：字段白名单 + 会话 userId 后置覆盖，单用户上限 20。
 * 4) 提现收款人换绑：仅总账号、换绑必填 reason、operator 取会话，前端二次确认。
 */
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.WX_APPID = '';
process.env.WX_SECRET = '';
process.env.ADMIN_USER = 'admin';
process.env.ADMIN_PASSWORD = 'TestAdminPwd2026';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { createStore, audit, maskAuditDetail, maskAuditEntry } = require('../src/store');
const config = require('../src/domain/config');
const catalog = require('../src/domain/catalog');
const withdraw = require('../src/domain/withdraw');
const userAccount = require('../src/domain/userAccount');
const adminUsers = require('../src/domain/adminUsers');
const { app, db: appDb } = require('../src/server');

let server;
let base;
let adminToken;
let subToken;

async function api(p, { method = 'GET', token, body } = {}) {
  const res = await fetch(base + p, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: 'Bearer ' + token } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data, headers: res.headers };
}

before(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
  const r = await api('/api/admin/login', {
    method: 'POST', body: { username: 'admin', password: 'TestAdminPwd2026' },
  });
  assert.strictEqual(r.status, 200);
  adminToken = r.data.token;
  // 子管理员：给足 switches/withdraw/settings，验证仍写不了 wxmp、换不了收款人
  adminUsers.create(appDb, {
    username: 'secop01', password: 'Operator-2026-Xyzw',
    permissions: ['switches', 'withdraw', 'settings', 'audit'], actor: 'admin',
  });
  const s = await api('/api/admin/login', {
    method: 'POST', body: { username: 'secop01', password: 'Operator-2026-Xyzw' },
  });
  assert.strictEqual(s.status, 200);
  subToken = s.data.token;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

/* ---------------- 1. 开关白名单 ---------------- */

test('开关白名单：wxmp/内部标记/词表/未知键经通用接口一律拒绝且不落库（总账号亦然）', async () => {
  appDb.switches.set('wxmp', { appid: 'wxRealAppId1234', secret: 'REAL_SECRET_42' });
  appDb.switches.set('security.publicDefaultMerchantScanV1', { doneAt: 't', rotated: 1 });
  appDb.switches.set('contentSecurityBlockWords', '违禁词');
  for (const [key, value] of [
    ['wxmp', { appid: 'wxEvil', secret: 'evil' }],
    ['security.publicDefaultMerchantScanV1', null],
    ['contentSecurityBlockWords', ''],
    ['noSuchSwitch', true],
    ['__proto__', {}],
  ]) {
    const r = await api('/api/admin/switches', { method: 'POST', token: adminToken, body: { key, value } });
    assert.strictEqual(r.status, 400, `${key} 应被拒`);
  }
  assert.strictEqual(appDb.switches.get('wxmp').secret, 'REAL_SECRET_42');
  assert.deepStrictEqual(appDb.switches.get('security.publicDefaultMerchantScanV1'), { doneAt: 't', rotated: 1 });
  assert.strictEqual(appDb.switches.get('contentSecurityBlockWords'), '违禁词');
  // 子管理员同样拒绝
  const sub = await api('/api/admin/switches', {
    method: 'POST', token: subToken, body: { key: 'wxmp', value: { appid: 'x', secret: 'y' } },
  });
  assert.strictEqual(sub.status, 400);
  assert.strictEqual(config.isWritableSwitchKey('wxmp'), false);
  assert.strictEqual(config.isWritableSwitchKey('withdrawEnabled'), true);
});

test('开关白名单：GET 只下发运营开关；合法开关可写且审计 operator 取会话', async () => {
  const g = await api('/api/admin/switches', { token: subToken });
  assert.strictEqual(g.status, 200);
  assert.ok(!('wxmp' in g.data.switches));
  assert.ok(!('security.publicDefaultMerchantScanV1' in g.data.switches));
  assert.ok(!('contentSecurityBlockWords' in g.data.switches));
  assert.strictEqual(typeof g.data.switches.withdrawEnabled, 'boolean');

  const beforeVal = appDb.switches.get('queueDividendEnabled');
  const r = await api('/api/admin/switches', {
    method: 'POST', token: adminToken,
    body: { key: 'queueDividendEnabled', value: !beforeVal, operator: 'forged-operator' },
  });
  assert.strictEqual(r.status, 200);
  const row = appDb.auditLogs.items.filter((a) => a.action === 'switch.change').pop();
  assert.strictEqual(row.actor, 'admin', 'operator 必须取会话，忽略请求体伪造');
  await api('/api/admin/switches', {
    method: 'POST', token: adminToken, body: { key: 'queueDividendEnabled', value: beforeVal },
  });
});

test('开关校验补强：等级门槛非递增/规则版本格式错误经通用接口也被拒', async () => {
  const bad1 = await api('/api/admin/switches', {
    method: 'POST', token: adminToken,
    body: { key: 'levelThresholds', value: { V1: 100, V2: 10, V3: 1000, V4: 10000, V5: 100000, V6: 1000000 } },
  });
  assert.strictEqual(bad1.status, 400);
  const bad2 = await api('/api/admin/switches', {
    method: 'POST', token: adminToken, body: { key: 'rulesVersion', value: 'not-a-date' },
  });
  assert.strictEqual(bad2.status, 400);
});

test('小程序密钥专用接口：子管理员保存/自测 403，读脱敏状态仍可', async () => {
  assert.strictEqual(adminUsers.permsRequired('POST', '/settings/wxmp'), 'super');
  assert.strictEqual(adminUsers.permsRequired('POST', '/settings/wxmp/test'), 'super');
  assert.strictEqual(adminUsers.permsRequired('GET', '/settings/wxmp'), 'settings');
  const w = await api('/api/admin/settings/wxmp', {
    method: 'POST', token: subToken, body: { appid: 'wxEvil', secret: 'evil' },
  });
  assert.strictEqual(w.status, 403);
  assert.strictEqual(appDb.switches.get('wxmp').secret, 'REAL_SECRET_42');
  const g = await api('/api/admin/settings/wxmp', { token: subToken });
  assert.strictEqual(g.status, 200);
  assert.ok(!JSON.stringify(g.data).includes('REAL_SECRET_42'));
});

/* ---------------- 1b. 审计脱敏 ---------------- */

test('审计脱敏（新写入）：secret/openid/实名/手机/身份证统一打码，普通名称保留', () => {
  const db = createStore();
  audit(db, 'admin', 'wxmp.config_save', { appid: 'wx1234567890abcd', secret: 'SUPER_SECRET_42' });
  audit(db, 'admin', 'withdraw.bind_receiver', {
    userId: 'u1', name: '张三丰', oldOpenid: 'oAbcdefghijklmnopqrstuv', newOpenid: 'oZyxwvutsrqponmlkjihgf',
  });
  audit(db, 'u1', 'adReward.realname', { name: '李四海', masked: '4301**********1234', phone: '13800001111', idCard: '430102199001011234' });
  audit(db, 'admin', 'catalog.product_create', { productId: 'p1', name: '招牌牛肉面', note: '联系 13900002222 确认' });
  const all = db.auditLogs.items.map((a) => a.detail).join('\n');
  for (const plain of ['SUPER_SECRET_42', 'oAbcdefghijklmnopqrstuv', 'oZyxwvutsrqponmlkjihgf',
    '张三丰', '李四海', '13800001111', '13900002222', '430102199001011234', 'wx1234567890abcd']) {
    assert.ok(!all.includes(plain), `审计不得含明文 ${plain}`);
  }
  assert.ok(all.includes('招牌牛肉面'), '商品名等普通名称保留');
  assert.ok(all.includes('4301**********1234'), '预脱敏值原样保留');
  assert.ok(all.includes('张**') && all.includes('138****1111'));
  // 布尔标记不是凭据：generatedPassword: true 保留
  const d = maskAuditDetail({ generatedPassword: true, password: 'plain-pwd' }, 'merchant.reset_password');
  assert.strictEqual(d.generatedPassword, true);
  assert.strictEqual(d.password, '***');
});

test('审计脱敏（历史下发）：接口下发打码、库内原数据不改', async () => {
  const raw = {
    ts: new Date().toISOString(), actor: 'admin', actorId: '', action: 'withdraw.bind_receiver',
    detail: JSON.stringify({ userId: 'u9', name: '王五六', oldOpenid: 'oHistoricalOpenid12345', secret: 'HIST_SECRET' }),
  };
  appDb.auditLogs.push(raw); // 模拟历史明文（绕过 audit() 直推）
  const r = await api('/api/admin/audit', { token: adminToken });
  assert.strictEqual(r.status, 200);
  const found = r.data.find((a) => a.detail && a.detail.includes('u9'));
  assert.ok(found, '应能查到该条审计');
  assert.ok(!found.detail.includes('oHistoricalOpenid12345'));
  assert.ok(!found.detail.includes('HIST_SECRET'));
  assert.ok(!found.detail.includes('王五六'));
  assert.ok(raw.detail.includes('HIST_SECRET'), '历史数据本身不改，只在下发时脱敏');
  // maskAuditEntry 对非 JSON detail 做模式打码
  assert.strictEqual(maskAuditEntry({ action: 'x', detail: '电话13800001111' }).detail, '电话138****1111');
});

/* ---------------- 2. 类目图标 XSS ---------------- */

test('类目图标：创建/编辑拒绝尖括号等 HTML 字符与超长，emoji 正常', () => {
  const db = createStore();
  for (const bad of ['<img src=x onerror=alert(1)>', '<svg>', 'a"b', "a'b", '🍜🍜🍜🍜🍜🍜🍜🍜🍜']) {
    assert.throws(() => catalog.createCategory(db, { name: '测试类目', r: 0.2, icon: bad }), /类目图标/);
  }
  const c = catalog.createCategory(db, { name: '测试类目', r: 0.2, icon: '🍜' });
  assert.strictEqual(c.icon, '🍜');
  assert.throws(() => catalog.updateCategory(db, { categoryId: c.id, icon: '<script>alert(1)</script>' }), /类目图标/);
  assert.strictEqual(db.categories.get(c.id).icon, '🍜', '拒绝时不得改动原图标');
  const r = catalog.updateCategory(db, { categoryId: c.id, icon: '🛍️' });
  assert.strictEqual(r.icon, '🛍️');
  // 类目改名同口径拒绝尖括号
  assert.throws(() => catalog.updateCategory(db, { categoryId: c.id, name: '<b>x</b>' }), /尖括号/);
});

test('存量类目图标清洗：读取与启动播种时清空不合规图标，标准类目补默认 emoji', () => {
  const db = createStore();
  const bad = db.categories.insert({ name: '存量坏类目', r: 0.2, icon: '<img onerror=alert(1)>', iconImage: 'https://evil.example/x.png' });
  const list = catalog.adminListCategories(db);
  const row = list.find((c) => c.id === bad.id);
  assert.strictEqual(row.icon, '');
  assert.strictEqual(row.iconImage, '');
  assert.strictEqual(db.categories.get(bad.id).icon, '', '清洗落库而非仅展示层');

  const db2 = createStore();
  db2.categories.insert({ name: '餐饮美食', r: 0.2, icon: '<svg onload=alert(1)>' });
  catalog.seedDefaultCategories(db2);
  const seeded = db2.categories.where((c) => c.name === '餐饮美食')[0];
  assert.strictEqual(seeded.icon, '🍜', '清洗后按缺图标口径补默认 emoji');
});

test('CSP 响应头：同源收紧 + 禁嵌套/禁 object（内联脚本暂保留 unsafe-inline）', async () => {
  const res = await fetch(base + '/admin.html');
  assert.strictEqual(res.status, 200);
  const csp = res.headers.get('content-security-policy') || '';
  assert.ok(csp.includes("default-src 'self'"), csp);
  assert.ok(csp.includes("object-src 'none'"), csp);
  assert.ok(csp.includes("frame-ancestors 'none'"), csp);
  assert.ok(csp.includes("connect-src 'self'"), csp);
  assert.strictEqual(res.headers.get('x-content-type-options'), 'nosniff');
});

test('前端转义/脱敏/确认静态口径：类目 icon 转义、审计渲染脱敏、换绑确认+原因', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '../public/js', f), 'utf8');
  assert.ok(read('admin-catalog.js').includes('escHtml(c.icon'));
  assert.ok(read('admin-audit.js').includes('maskAuditValue'));
  const w = read('admin-withdraw.js');
  assert.ok(w.includes('confirm(') && w.includes('reason'), '换绑须二次确认并填原因');
});

/* ---------------- 3. 地址越权 ---------------- */

test('地址越权：请求体 userId 覆盖无效，地址只落会话用户名下', async () => {
  appDb.users.insert({ id: 'sec_addr_self', nickname: '本人' });
  appDb.users.insert({ id: 'sec_addr_victim', nickname: '受害者' });
  const token = userAccount.createSession(appDb, 'sec_addr_self');
  const r = await api('/api/user/addresses', {
    method: 'POST', token,
    body: {
      userId: 'sec_addr_victim', id: 'injected_id', isDefault: true,
      name: '张三', phone: '13800001111', region: '广东省广州市', address: '幸福路 12 号 501',
    },
  });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.data.address.userId, 'sec_addr_self');
  assert.notStrictEqual(r.data.address.id, 'injected_id');
  assert.strictEqual(userAccount.listAddresses(appDb, 'sec_addr_victim').length, 0);
  assert.strictEqual(userAccount.listAddresses(appDb, 'sec_addr_self').length, 1);
});

test('地址数量上限：单用户最多 20 条，第 21 条拒绝', () => {
  const db = createStore();
  db.users.insert({ id: 'u1', nickname: 'u1' });
  for (let i = 0; i < userAccount.MAX_ADDRESSES_PER_USER; i++) {
    userAccount.saveAddress(db, {
      userId: 'u1', name: '张三', phone: '13800001111',
      region: '广东省广州市', address: `幸福路 ${i + 1} 号 501`,
    });
  }
  assert.throws(() => userAccount.saveAddress(db, {
    userId: 'u1', name: '张三', phone: '13800001111', region: '广东省广州市', address: '幸福路 99 号 501',
  }), /最多保存 20 条/);
});

/* ---------------- 4. 提现收款人换绑复核 ---------------- */

test('换绑复核（域层）：后台换绑无 reason 拒绝，有 reason 成功且审计脱敏留痕', () => {
  const db = createStore();
  db.users.insert({ id: 'u1', nickname: 'u1' });
  const OPENID1 = 'oFirstReceiverOpenid123456';
  const OPENID2 = 'oSecondReceiverOpenid12345';
  withdraw.bindReceiver(db, { userId: 'u1', openid: OPENID1, operator: 'login_auto' });
  assert.throws(() => withdraw.bindReceiver(db, {
    userId: 'u1', openid: OPENID2, operator: 'admin', requireReasonOnChange: true,
  }), /必须填写原因/);
  assert.strictEqual(withdraw.receiverOf(db, 'u1').openid, OPENID1, '拒绝时收款人不变');
  const r = withdraw.bindReceiver(db, {
    userId: 'u1', openid: OPENID2, operator: 'admin', reason: '用户换微信', requireReasonOnChange: true,
  });
  assert.strictEqual(r.changed, true);
  const row = db.auditLogs.items.filter((a) => a.action === 'withdraw.bind_receiver').pop();
  assert.strictEqual(row.actor, 'admin');
  assert.ok(row.detail.includes('用户换微信'));
  assert.ok(!row.detail.includes(OPENID1) && !row.detail.includes(OPENID2), '审计 openid 脱敏');
  // 首次绑定（无旧收款人）不强制 reason，避免卡住补登记
  db.users.insert({ id: 'u2', nickname: 'u2' });
  const first = withdraw.bindReceiver(db, {
    userId: 'u2', openid: OPENID1, operator: 'admin', requireReasonOnChange: true,
  });
  assert.strictEqual(first.changed, false);
});

test('换绑复核（接口层）：子管理员 403；总账号无 reason 换绑 400；operator 取会话', async () => {
  assert.strictEqual(adminUsers.permsRequired('POST', '/withdraw/bind-receiver'), 'super');
  appDb.users.insert({ id: 'sec_bind_user', nickname: '绑定用户' });
  const OPENID1 = 'oAdminBindFirstOpenid12345';
  const OPENID2 = 'oAdminBindSecondOpenid1234';

  const sub = await api('/api/admin/withdraw/bind-receiver', {
    method: 'POST', token: subToken,
    body: { userId: 'sec_bind_user', openid: OPENID1, reason: '子管理员尝试' },
  });
  assert.strictEqual(sub.status, 403, '子管理员即使有 withdraw 权限也不可绑定/换绑');

  const first = await api('/api/admin/withdraw/bind-receiver', {
    method: 'POST', token: adminToken, body: { userId: 'sec_bind_user', openid: OPENID1, name: '张三' },
  });
  assert.strictEqual(first.status, 200);

  const noReason = await api('/api/admin/withdraw/bind-receiver', {
    method: 'POST', token: adminToken, body: { userId: 'sec_bind_user', openid: OPENID2 },
  });
  assert.strictEqual(noReason.status, 400);
  assert.strictEqual(withdraw.receiverOf(appDb, 'sec_bind_user').openid, OPENID1);

  const ok = await api('/api/admin/withdraw/bind-receiver', {
    method: 'POST', token: adminToken,
    body: { userId: 'sec_bind_user', openid: OPENID2, reason: '核实后换绑', operator: 'forged-operator' },
  });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.data.changed, true);
  const row = appDb.auditLogs.items
    .filter((a) => a.action === 'withdraw.bind_receiver' && a.detail.includes('sec_bind_user')).pop();
  assert.strictEqual(row.actor, 'admin', 'operator 必须取会话，忽略请求体伪造');
  assert.ok(row.detail.includes('核实后换绑'));
});
