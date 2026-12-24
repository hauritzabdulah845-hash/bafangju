'use strict';
/**
 * 本地生活商户自助入驻申请：提交/重复拦截/审核通过可登录/拒绝可重申/状态查询/审计/限流。
 * 账号方式：手机号为登录账号，申请时自设密码（只存哈希），审核通过自动建档。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.ADMIN_USER = 'admin';
process.env.ADMIN_PASSWORD = 'TestAdminPwd2026';
process.env.NODE_ENV = 'development';
const { app, db } = require('../src/server');
const localMerchant = require('../src/domain/localMerchant');

let server; let base; let adminToken;
test.before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; resolve(); }); });
  const login = await call('POST', '/api/admin/login', { username: 'admin', password: 'TestAdminPwd2026' });
  assert.equal(login.status, 200);
  adminToken = login.data.token;
});
test.after(() => { if (server) server.close(); });
async function call(method, path, body, token) {
  const res = await fetch(base + path, { method, headers: {
    'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}),
  }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
const applyBody = (over = {}) => ({
  name: '申请测试面馆', category: '餐饮', contact: '张老板', phone: '13800000001',
  address: '老街 8 号', intro: '现拉现煮', password: 'apply-pass-123', ...over,
});

test('自助申请：提交成功进待审，不进商户名录与公开名录，状态可查', async () => {
  const r = await call('POST', '/api/local-merchant/apply', applyBody());
  assert.equal(r.status, 200);
  assert.equal(r.data.status, 'pending_review');
  assert.ok(r.data.applicationId);
  assert.ok(!JSON.stringify(r.data).includes('apply-pass-123'), '密码不得回显');
  assert.equal(db.localMerchants.where((m) => m.phone === '13800000001').length, 0, '审核前不建档');
  assert.ok(!(await call('GET', '/api/partners')).data.items.some((x) => x.name === '申请测试面馆'));

  const dup = await call('POST', '/api/local-merchant/apply', applyBody({ name: '另一家面馆' }));
  assert.equal(dup.status, 400, '同手机号待审不可重复提交');
  assert.match(dup.data.error, /已提交入驻申请或已开通商户账号/);

  const badPhone = await call('POST', '/api/local-merchant/apply', applyBody({ phone: '12345', name: '坏电话店' }));
  assert.equal(badPhone.status, 400);
  assert.match(badPhone.data.error, /11 位手机号/);
  const shortPwd = await call('POST', '/api/local-merchant/apply',
    applyBody({ phone: '13800000009', name: '短密码店', password: 'short' }));
  assert.equal(shortPwd.status, 400, '5 位密码拒绝');
  assert.match(shortPwd.data.error, /6 至 128/);
  const sixPwd = await call('POST', '/api/local-merchant/apply',
    applyBody({ phone: '13800000010', name: '六位密码店', password: 'abc123' }));
  assert.equal(sixPwd.status, 200, '6 位密码通过');
  assert.equal(sixPwd.data.status, 'pending_review');

  const status = await call('POST', '/api/local-merchant/apply/status',
    { phone: '13800000001', password: 'apply-pass-123' });
  assert.equal(status.status, 200);
  assert.equal(status.data.application.status, 'pending_review');
  assert.ok(!('passwordHash' in status.data.application), '状态查询不下发密码哈希');

  const wrong = await call('POST', '/api/local-merchant/apply/status',
    { phone: '13800000001', password: 'wrong-pass-123' });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.data.error, '手机号或密码不正确');
  const ghost = await call('POST', '/api/local-merchant/apply/status',
    { phone: '13800000999', password: 'apply-pass-123' });
  assert.equal(ghost.status, 400);
  assert.equal(ghost.data.error, wrong.data.error, '不存在与密码错误同文案，不泄露申请是否存在');

  const audit = db.auditLogs.items.filter((a) => a.action === 'local_merchant.apply');
  assert.equal(audit.length, 2, '含 6 位密码申请共两条提交审计');
  assert.ok(!JSON.stringify(audit[0]).includes('apply-pass-123'));
  assert.ok(!JSON.stringify(audit[0]).includes('13800000001'), '审计中手机号应脱敏');
});

test('后台审核通过：自动建档，凭手机号+自设密码登录，未填优惠不进公开名录', async () => {
  const list = await call('GET', '/api/admin/local-merchants/applications?status=pending_review', undefined, adminToken);
  assert.equal(list.status, 200);
  const appRow = list.data.find((a) => a.phone === '13800000001');
  assert.ok(appRow, '待审列表应含该申请');
  assert.ok(!('passwordHash' in appRow), '后台列表不下发密码哈希');
  assert.equal((await call('GET', '/api/admin/local-merchants/applications')).status, 401, '未登录不可看申请');

  const review = await call('POST', '/api/admin/local-merchants/applications/review',
    { applicationId: appRow.id, approved: true }, adminToken);
  assert.equal(review.status, 200);
  assert.equal(review.data.application.status, 'approved');
  assert.equal(review.data.merchant.username, '13800000001');
  assert.equal(review.data.merchant.status, 'active');

  const again = await call('POST', '/api/admin/local-merchants/applications/review',
    { applicationId: appRow.id, approved: true }, adminToken);
  assert.equal(again.status, 400, '已处理申请不可重复审核');

  const login = await call('POST', '/api/local-merchant/login',
    { username: '13800000001', password: 'apply-pass-123' });
  assert.equal(login.status, 200, '审核通过后凭手机号+自设密码登录');
  assert.equal(login.data.merchant.name, '申请测试面馆');

  assert.ok(!(await call('GET', '/api/partners')).data.items.some((x) => x.name === '申请测试面馆'),
    '未填优惠比例/优惠文本前不进公开名录');
  const saved = await call('POST', '/api/local-merchant/profile', { discountPercent: 20 }, login.data.token);
  assert.equal(saved.status, 200);
  assert.ok((await call('GET', '/api/partners')).data.items.some((x) => x.name === '申请测试面馆'),
    '填优惠比例后进公开名录');

  const status = await call('POST', '/api/local-merchant/apply/status',
    { phone: '13800000001', password: 'apply-pass-123' });
  assert.equal(status.data.application.status, 'approved');
  assert.equal(status.data.application.username, '13800000001');

  const dupAfter = await call('POST', '/api/local-merchant/apply', applyBody({ name: '重复申请店' }));
  assert.equal(dupAfter.status, 400, '已开通账号的手机号不可再申请');
  assert.match(dupAfter.data.error, /已提交入驻申请或已开通商户账号/);

  const audits = db.auditLogs.items.filter((a) => a.action === 'local_merchant.apply_approved');
  assert.equal(audits.length, 1);
  assert.equal(audits[0].actor, 'admin');
});

test('后台拒绝：须填原因，商户可见原因且同手机号可重新申请', async () => {
  const r = await call('POST', '/api/local-merchant/apply',
    applyBody({ name: '待拒绝修鞋铺', phone: '13800000002', category: '生活服务' }));
  assert.equal(r.status, 200);
  const noReason = await call('POST', '/api/admin/local-merchants/applications/review',
    { applicationId: r.data.applicationId, approved: false }, adminToken);
  assert.equal(noReason.status, 400);
  assert.match(noReason.data.error, /拒绝必须填写原因/);

  const rejected = await call('POST', '/api/admin/local-merchants/applications/review',
    { applicationId: r.data.applicationId, approved: false, reason: '门店地址不完整，请补全门牌号' }, adminToken);
  assert.equal(rejected.status, 200);
  assert.equal(rejected.data.application.status, 'rejected');

  const status = await call('POST', '/api/local-merchant/apply/status',
    { phone: '13800000002', password: 'apply-pass-123' });
  assert.equal(status.data.application.status, 'rejected');
  assert.match(status.data.application.reviewReason, /地址不完整/);
  assert.equal(db.localMerchants.where((m) => m.phone === '13800000002').length, 0, '拒绝不建档');

  const reapply = await call('POST', '/api/local-merchant/apply',
    applyBody({ name: '待拒绝修鞋铺', phone: '13800000002', category: '生活服务', address: '巷口 3 号门面' }));
  assert.equal(reapply.status, 200, '拒绝后同手机号可重新申请');

  const audits = db.auditLogs.items.filter((a) => a.action === 'local_merchant.apply_rejected');
  assert.equal(audits.length, 1);
  assert.equal(audits[0].actor, 'admin');
});

test('后台手工开户占用的手机号不可自助申请（模糊口径）', async () => {
  localMerchant.adminCreate(db, {
    name: '后台开户门店', username: 'manual-shop', password: 'manual-pass-123',
    phone: '13800000003', operator: 'admin',
  });
  const r = await call('POST', '/api/local-merchant/apply',
    applyBody({ name: '冒用电话店', phone: '13800000003' }));
  assert.equal(r.status, 400);
  assert.match(r.data.error, /已提交入驻申请或已开通商户账号/);
});

test('申请接口限流：单 IP 高频提交返回 429', async () => {
  let limited = false;
  for (let i = 0; i < 8 && !limited; i++) {
    const r = await call('POST', '/api/local-merchant/apply', applyBody({
      name: `限流测试店${i}`, phone: `1380000010${i}`,
    }));
    if (r.status === 429) limited = true;
  }
  assert.ok(limited, '超过单 IP 每小时 10 次应限流');
});
