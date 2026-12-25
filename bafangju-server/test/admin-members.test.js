'use strict';
/**
 * 超管「用户与推广」回归（推广关系升级第一批）：
 * - 列表搜索/筛选/分页与聚合口径；详情上级链/直推间推/佣金三角色/提现/绑定历史；
 * - 改绑校验矩阵（自绑/绑下级成环/注销上级/本人注销/无 reason/同上级/补绑/解绑）；
 * - 商家解绑换绑（双向唯一、不动余额）；审计落账；
 * - 改绑后新订单归属变更、旧 commissionRecords 不变；子管理员 403、总账号可达。
 */
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.ADMIN_USER = 'admin';
process.env.ADMIN_PASSWORD = 'Admin#2026test';
process.env.NODE_ENV = 'development';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { createStore } = require('../src/store');
const adminMembers = require('../src/domain/adminMembers');
const merchant = require('../src/domain/merchant');
const promotion = require('../src/domain/promotion');
const svc = require('../src/services');
const { app, db: appDb } = require('../src/server');

let seq = 0;
function seedUser(db, fields = {}) {
  seq += 1;
  return db.users.insert({
    openid: 'oMemberTest' + seq + 'XYZABC',
    nickname: '用户' + seq,
    createdAt: new Date(Date.now() - seq * 60000).toISOString(),
    ...fields,
  });
}

/** 链：root → a → b → buyer；另有 orphan（无上级）、deletedUser */
function seedChain(db) {
  const root = seedUser(db, { nickname: '根节点老王', realnameName: '王建国', phone: '13912345678' });
  const a = seedUser(db, { nickname: '一级阿珍', directUserId: String(root.id) });
  const b = seedUser(db, { nickname: '二级阿强', directUserId: String(a.id) });
  const buyer = seedUser(db, { nickname: '买家小李', directUserId: String(b.id) });
  const orphan = seedUser(db, { nickname: '孤儿账号' });
  const gone = seedUser(db, { nickname: '已注销者', status: 'deleted' });
  return { root, a, b, buyer, orphan, gone };
}

test('列表：搜索/筛选/分页与聚合（直推间推/消费/佣金/商家）', () => {
  const db = createStore({});
  const { root, a, b, buyer, orphan } = seedChain(db);
  const code = promotion.ensureInviteCode(db, root.id);
  const m = merchant.adminCreateMerchant(db, { name: '列表测试店', password: 'pass123456', operator: 'test' }).merchant;
  merchant.bindMerchantUser(db, { merchantId: m.id, userId: a.id, operator: 'test' });
  db.orders.insert({ userId: String(buyer.id), name: '大米', status: 'done', paidFen: 10000, createdAt: new Date().toISOString() });
  db.orders.insert({ userId: String(buyer.id), name: '待付单', status: 'pending_pay', paidFen: 5000, createdAt: new Date().toISOString() });
  db.commissionRecords.insert({
    orderId: '1', baseFen: 1000, status: 'settled',
    splitFen: { platform: 100, direct: 700, indirect: 200, leader: 0 },
    directUserId: String(b.id), indirectUserId: String(a.id), leaderUserId: null,
    createdAt: new Date().toISOString(),
  });
  db.earnings.insert({ id: String(b.id), balanceFen: 700, frozenFen: 0, debtFen: 0 });

  const all = adminMembers.listMembers(db, { page: 1, pageSize: 2 });
  assert.strictEqual(all.total, 6);
  assert.strictEqual(all.pages, 3);
  assert.strictEqual(all.list.length, 2);
  const page3 = adminMembers.listMembers(db, { page: 99, pageSize: 2 });
  assert.strictEqual(page3.page, 3, '超页应收敛到最后一页');

  const byCode = adminMembers.listMembers(db, { keyword: code.toLowerCase() });
  assert.strictEqual(byCode.total, 1);
  assert.strictEqual(byCode.list[0].id, String(root.id));
  assert.strictEqual(byCode.list[0].directCount, 1);
  assert.strictEqual(byCode.list[0].indirectCount, 1, 'root 间推应为 b');
  assert.strictEqual(byCode.list[0].phoneMasked, '139****5678');

  const byName = adminMembers.listMembers(db, { keyword: '阿强' });
  assert.strictEqual(byName.total, 1);
  assert.strictEqual(byName.list[0].commissionTotalFen, 700);
  assert.strictEqual(byName.list[0].balanceFen, 700);
  assert.strictEqual(byName.list[0].inviter.id, String(a.id));

  const buyerRow = adminMembers.listMembers(db, { keyword: '买家小李' }).list[0];
  assert.strictEqual(buyerRow.paidTotalFen, 10000, '待支付单不计累计消费');
  assert.strictEqual(buyerRow.orderCount, 1);

  assert.strictEqual(adminMembers.listMembers(db, { hasInviter: 'false' }).total, 3, 'root/orphan/gone 无上级');
  assert.strictEqual(adminMembers.listMembers(db, { hasInviter: 'true' }).total, 3);
  const merchantsOnly = adminMembers.listMembers(db, { isMerchant: 'true' });
  assert.strictEqual(merchantsOnly.total, 1);
  assert.strictEqual(merchantsOnly.list[0].id, String(a.id));
  assert.strictEqual(merchantsOnly.list[0].merchantName, '列表测试店');
  assert.ok(orphan.id);
});

test('详情：上级链/直推间推/佣金三角色/提现/商家/等级/绑定历史，隐私脱敏', () => {
  const db = createStore({});
  const { root, a, b, buyer } = seedChain(db);
  const m = merchant.adminCreateMerchant(db, { name: '详情测试店', password: 'pass123456', operator: 'test' }).merchant;
  merchant.bindMerchantUser(db, { merchantId: m.id, userId: b.id, operator: 'test' });
  const order = db.orders.insert({
    userId: String(buyer.id), name: '四籽油', status: 'done', paidFen: 28600,
    directUserId: String(b.id), indirectUserId: String(a.id), createdAt: new Date().toISOString(),
  });
  db.commissionRecords.insert({
    orderId: String(order.id), baseFen: 1000, status: 'frozen',
    splitFen: { platform: 100, direct: 700, indirect: 200, leader: 0 },
    directUserId: String(b.id), indirectUserId: String(a.id), leaderUserId: null,
    createdAt: new Date().toISOString(),
  });
  db.earnings.insert({ id: String(b.id), balanceFen: 100, frozenFen: 700, debtFen: 0, receiverOpenid: 'oRecv' });
  db.earningFlows.insert({ userId: String(b.id), fen: 700, status: 'frozen', ref: `order:${order.id}:direct`, ts: new Date().toISOString() });
  db.withdrawRequests.insert({ userId: String(b.id), fen: 3000, status: 'done', remainingFen: 0, appliedAt: new Date().toISOString() });
  db.withdrawTransfers.insert({ requestId: '1', userId: String(b.id), fen: 3000, status: 'confirmed', issuedAt: new Date().toISOString() });
  db.contributions.insert({ id: String(b.id), weight: 30 });
  adminMembers.adminRebind(db, { userId: buyer.id, newInviterRef: String(a.id), reason: '测试改绑留痕', operator: 'admin', operatorId: 'uid-admin' });
  adminMembers.adminRebind(db, { userId: buyer.id, newInviterRef: String(b.id), reason: '测试改回', operator: 'admin', operatorId: 'uid-admin' });

  const d = adminMembers.memberDetail(db, b.id);
  assert.deepStrictEqual(d.inviterChain.map((p) => p.id), [String(a.id), String(root.id)], '上级链应逐级到根');
  assert.strictEqual(d.directs.length, 1);
  assert.strictEqual(d.directs[0].id, String(buyer.id));
  assert.strictEqual(d.directs[0].contributedFen, 700, '直推给本人贡献佣金');
  assert.strictEqual(d.directs[0].paidTotalFen, 28600);
  assert.strictEqual(d.indirects.length, 0);
  assert.strictEqual(d.commission.directFen, 700);
  assert.strictEqual(d.commission.balanceFen, 100);
  assert.strictEqual(d.commission.receiverBound, true);
  assert.strictEqual(d.commission.recentFlows.length, 1);
  assert.strictEqual(d.withdraws.length, 1);
  assert.strictEqual(d.transfers.length, 1);
  assert.strictEqual(d.merchant.name, '详情测试店');
  assert.strictEqual(d.contribution.weight, 30);
  assert.ok(d.level && d.level.level, '应含等级档案');
  assert.ok(!JSON.stringify(d).includes('王建国'), '不得下发实名全名');
  assert.ok(d.user.openidTail.startsWith('…') && d.user.openidTail.length <= 7, 'openid 只给后 6 位');

  const buyerDetail = adminMembers.memberDetail(db, buyer.id);
  const hist = buyerDetail.bindingHistory.filter((h) => h.action === 'promotion.admin_rebind');
  assert.strictEqual(hist.length, 2, '绑定变更历史应含两次超管改绑');
  assert.strictEqual(hist[0].reason, '测试改回', '历史新→旧排序');
  assert.throws(() => adminMembers.memberDetail(db, 'no-such'), /用户不存在/);
});

test('改绑校验矩阵：自绑/绑下级成环/注销上级/本人注销/无 reason/同上级/不存在', () => {
  const db = createStore({});
  const { root, a, b, buyer, gone } = seedChain(db);
  const base = { operator: 'admin', operatorId: 'uid-admin', reason: '核实后更正' };
  assert.throws(() => adminMembers.adminRebind(db, { ...base, userId: a.id, newInviterRef: String(a.id) }), /自己/);
  assert.throws(() => adminMembers.adminRebind(db, { ...base, userId: root.id, newInviterRef: String(buyer.id) }), /下级.*环|环/, '绑到曾孙辈下级应防深环');
  assert.throws(() => adminMembers.adminRebind(db, { ...base, userId: root.id, newInviterRef: String(b.id) }), /环/);
  assert.throws(() => adminMembers.adminRebind(db, { ...base, userId: buyer.id, newInviterRef: String(gone.id) }), /已注销/);
  assert.throws(() => adminMembers.adminRebind(db, { ...base, userId: gone.id, newInviterRef: String(root.id) }), /已注销/);
  assert.throws(() => adminMembers.adminRebind(db, { userId: buyer.id, newInviterRef: String(root.id), reason: '  ', operator: 'admin' }), /原因必填/);
  assert.throws(() => adminMembers.adminRebind(db, { ...base, userId: buyer.id, newInviterRef: String(b.id) }), /已绑定此上级/);
  assert.throws(() => adminMembers.adminRebind(db, { ...base, userId: buyer.id, newInviterRef: 'ZZZZZZ' }), /新上级不存在/);
  assert.throws(() => adminMembers.adminUnbind(db, { userId: root.id, reason: 'x', operator: 'admin' }), /无上级/);
  assert.throws(() => adminMembers.adminUnbind(db, { userId: buyer.id, reason: '', operator: 'admin' }), /原因必填/);
  // 校验失败不得改动原关系
  assert.strictEqual(db.users.get(String(buyer.id)).directUserId, String(b.id));
  assert.strictEqual(db.users.get(String(root.id)).directUserId || null, null);
});

test('补绑/改绑/解绑落库与审计；贡献值不补发不扣回', () => {
  const db = createStore({});
  const { root, a, orphan } = seedChain(db);
  db.contributions.insert({ id: String(root.id), weight: 10 });

  const r1 = adminMembers.adminRebind(db, {
    userId: orphan.id, newInviterRef: String(root.id), reason: '线下核实补绑', operator: 'admin', operatorId: 'uid-admin',
  });
  assert.strictEqual(r1.oldInviterId, null, '无上级补绑旧上级为 null');
  assert.strictEqual(db.users.get(String(orphan.id)).directUserId, String(root.id));
  assert.strictEqual(db.contributions.get(String(root.id)).weight, 10, '补绑不补发绑定贡献值');

  const r2 = adminMembers.adminRebind(db, {
    userId: orphan.id, newInviterRef: String(a.id), reason: '再次更正', operator: 'admin', operatorId: 'uid-admin',
  });
  assert.strictEqual(r2.oldInviterId, String(root.id));

  const r3 = adminMembers.adminUnbind(db, {
    userId: orphan.id, reason: '用户要求解除', operator: 'admin', operatorId: 'uid-admin',
  });
  assert.strictEqual(r3.oldInviterId, String(a.id));
  assert.strictEqual(db.users.get(String(orphan.id)).directUserId, null);

  const logs = db.auditLogs.items.filter((e) => e.action.startsWith('promotion.admin_'));
  assert.strictEqual(logs.length, 3);
  const first = JSON.parse(logs[0].detail);
  assert.strictEqual(first.userId, String(orphan.id));
  assert.strictEqual(first.reason, '线下核实补绑');
  assert.ok(first.impact.includes('仅影响改动后新订单分佣'), '审计须注明影响口径');
  assert.strictEqual(logs[0].actor, 'admin');
  assert.strictEqual(logs[0].actorId, 'uid-admin');
});

test('改绑后新订单归属变更，旧 commissionRecords 与旧订单快照不变', () => {
  const db = createStore({});
  const { root, a, b, buyer } = seedChain(db);
  db.categories.insert({ id: 'c1', name: '粮油食品', r: 0.2 });
  db.products.insert({
    id: 'p1', categoryId: 'c1', name: '大米', priceFen: 1000, costFen: 300,
    taxFeeRate: 0.06, opCostFen: 50, deliveryType: 'store', status: 'on_sale',
  });
  const before = svc.createOrder(db, { userId: String(buyer.id), productId: 'p1', idempotencyKey: 'mb-before' }).order;
  assert.strictEqual(before.directUserId, String(b.id));
  assert.strictEqual(before.indirectUserId, String(a.id));
  svc.onPaid(db, { orderId: before.id });
  const oldRec = db.commissionRecords.where((c) => String(c.orderId) === String(before.id))[0];
  assert.ok(oldRec, '旧订单应已记账分佣');
  const oldSnapshot = JSON.stringify({ d: oldRec.directUserId, i: oldRec.indirectUserId, s: oldRec.splitFen });

  adminMembers.adminRebind(db, {
    userId: buyer.id, newInviterRef: String(root.id), reason: '绑错人更正', operator: 'admin', operatorId: 'uid-admin',
  });
  const afterOrder = svc.createOrder(db, { userId: String(buyer.id), productId: 'p1', idempotencyKey: 'mb-after' }).order;
  assert.strictEqual(afterOrder.directUserId, String(root.id), '新订单直推应为新上级');
  assert.strictEqual(afterOrder.indirectUserId, null, '新上级无上级，间推为空');

  const recAfter = db.commissionRecords.get(oldRec.id);
  assert.strictEqual(JSON.stringify({ d: recAfter.directUserId, i: recAfter.indirectUserId, s: recAfter.splitFen }), oldSnapshot,
    '旧分佣记录不得被改绑追溯改动');
  assert.strictEqual(db.orders.get(before.id).directUserId, String(b.id), '旧订单归属快照不变');
});

test('商家解绑换绑：双向唯一恢复、不动余额、reason 必填、审计落账', () => {
  const db = createStore({});
  const { a, b } = seedChain(db);
  const m = merchant.adminCreateMerchant(db, { name: '解绑测试店', password: 'pass123456', operator: 'test' }).merchant;
  merchant.bindMerchantUser(db, { merchantId: m.id, userId: a.id, operator: 'test' });
  db.earnings.insert({ id: String(m.id), balanceFen: 236, frozenFen: 0, debtFen: 0 });

  assert.throws(() => merchant.adminUnbindMerchantUser(db, { merchantId: m.id, reason: '', operator: 'admin' }), /原因必填/);
  assert.throws(() => merchant.bindMerchantUser(db, { merchantId: m.id, userId: b.id, operator: 'test' }), /已绑定其他用户/);

  const r = merchant.adminUnbindMerchantUser(db, {
    merchantId: m.id, reason: '绑错账号', operator: 'admin', operatorId: 'uid-admin',
  });
  assert.strictEqual(r.oldUserId, String(a.id));
  assert.strictEqual(db.merchants.get(m.id).boundUserId, null);
  assert.strictEqual(db.earnings.get(String(m.id)).balanceFen, 236, '解绑不转移商家余额');
  assert.throws(() => merchant.adminUnbindMerchantUser(db, { merchantId: m.id, reason: '重复解绑', operator: 'admin' }), /未绑定/);

  // 换绑：解绑后可绑新用户，原用户可绑其他商家
  merchant.bindMerchantUser(db, { merchantId: m.id, userId: b.id, operator: 'admin' });
  assert.strictEqual(db.merchants.get(m.id).boundUserId, String(b.id));
  const m2 = merchant.adminCreateMerchant(db, { name: '解绑测试店二', password: 'pass123456', operator: 'test' }).merchant;
  merchant.bindMerchantUser(db, { merchantId: m2.id, userId: a.id, operator: 'admin' });
  assert.strictEqual(db.merchants.get(m2.id).boundUserId, String(a.id));

  const log = db.auditLogs.items.find((e) => e.action === 'merchant.admin_unbind_user');
  assert.ok(log, '商家解绑须写审计');
  const detail = JSON.parse(log.detail);
  assert.strictEqual(detail.reason, '绑错账号');
  assert.ok(detail.impact.includes('不转移商家余额'));
});

// ---------- HTTP：仅总账号 ----------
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
  return { status: res.status, data: await res.json().catch(() => null) };
}

test('HTTP 权限：子管理员访问 members 与商家解绑一律 403，总账号可达', async () => {
  const u1 = seedUser(appDb, { nickname: '接口测试上级' });
  const u2 = seedUser(appDb, { nickname: '接口测试下级', directUserId: String(u1.id) });
  const login = await api('/api/admin/login', { method: 'POST', body: { username: 'admin', password: 'Admin#2026test' } });
  assert.strictEqual(login.status, 200, JSON.stringify(login.data));
  const superToken = login.data.token;

  const created = await api('/api/admin/users/create', {
    method: 'POST', token: superToken,
    body: { username: 'membersub01', password: 'SubAdmin#2026', permissions: ['merchants', 'orders'], note: '测试子管理员' },
  });
  assert.strictEqual(created.status, 200, JSON.stringify(created.data));
  const subLogin = await api('/api/admin/login', { method: 'POST', body: { username: 'membersub01', password: 'SubAdmin#2026' } });
  assert.strictEqual(subLogin.status, 200, JSON.stringify(subLogin.data));
  const subToken = subLogin.data.token;

  for (const [method, path, body] of [
    ['GET', '/api/admin/members'],
    ['GET', `/api/admin/members/${u2.id}`],
    ['GET', `/api/admin/members/${u2.id}/tree`],
    ['POST', '/api/admin/members/bulk-rebind', { userIds: [String(u2.id)], newInviterRef: String(u1.id), reason: 'x' }],
    ['POST', `/api/admin/members/${u2.id}/rebind`, { newInviterRef: String(u1.id), reason: 'x' }],
    ['POST', `/api/admin/members/${u2.id}/unbind`, { reason: 'x' }],
    ['POST', '/api/admin/merchants/unbind-user', { merchantId: '1', reason: 'x' }],
  ]) {
    const r = await api(path, { method, token: subToken, body });
    assert.strictEqual(r.status, 403, `子管理员 ${method} ${path} 应 403，实际 ${r.status}`);
  }
  const noToken = await api('/api/admin/members');
  assert.strictEqual(noToken.status, 401);

  const list = await api('/api/admin/members?keyword=' + encodeURIComponent('接口测试'), { token: superToken });
  assert.strictEqual(list.status, 200);
  assert.strictEqual(list.data.total, 2);
  const detail = await api(`/api/admin/members/${u2.id}`, { token: superToken });
  assert.strictEqual(detail.status, 200);
  assert.strictEqual(detail.data.inviterChain[0].id, String(u1.id));
  const noReason = await api(`/api/admin/members/${u2.id}/unbind`, { method: 'POST', token: superToken, body: {} });
  assert.strictEqual(noReason.status, 400, '无 reason 应 400');
  const unbind = await api(`/api/admin/members/${u2.id}/unbind`, {
    method: 'POST', token: superToken, body: { reason: '接口测试解绑' },
  });
  assert.strictEqual(unbind.status, 200, JSON.stringify(unbind.data));
  assert.strictEqual(appDb.users.get(String(u2.id)).directUserId, null);
});

test('批量改绑：整批生效逐人审计；任一不合格整批拒绝不改一半', () => {
  const db = createStore({});
  const { root, a, b, buyer, orphan } = seedChain(db);
  const newBoss = seedUser(db, { nickname: '新上级' });

  const r = adminMembers.adminBulkRebind(db, {
    userIds: [String(a.id), String(orphan.id)], newInviterRef: String(newBoss.id),
    reason: '团队整编', operator: 'admin',
  });
  assert.strictEqual(r.count, 2);
  assert.strictEqual(db.users.get(String(a.id)).directUserId, String(newBoss.id));
  assert.strictEqual(db.users.get(String(orphan.id)).directUserId, String(newBoss.id));
  const audits = db.auditLogs.items.filter((x) => x.action === 'promotion.admin_bulk_rebind');
  assert.strictEqual(audits.length, 1);
  assert.strictEqual(JSON.parse(audits[0].detail).count, 2);

  // 名单里有人已绑此上级 → 整批拒绝，另一人也不动
  const other = seedUser(db, { nickname: '待改绑者' });
  assert.throws(() => adminMembers.adminBulkRebind(db, {
    userIds: [String(other.id), String(a.id)], newInviterRef: String(newBoss.id), reason: 'x', operator: 'admin',
  }), /已绑定此上级/);
  assert.strictEqual(db.users.get(String(other.id)).directUserId || null, null);

  // 新上级是名单中某人的下级（buyer 在 b 链下）→ 成环拒绝
  assert.throws(() => adminMembers.adminBulkRebind(db, {
    userIds: [String(b.id)], newInviterRef: String(buyer.id), reason: 'x', operator: 'admin',
  }), /形成环/);
  // 新上级在名单内 / 无 reason / 空名单
  assert.throws(() => adminMembers.adminBulkRebind(db, {
    userIds: [String(root.id)], newInviterRef: String(root.id), reason: 'x', operator: 'admin',
  }), /不能同时出现在/);
  assert.throws(() => adminMembers.adminBulkRebind(db, {
    userIds: [String(other.id)], newInviterRef: String(newBoss.id), reason: ' ', operator: 'admin',
  }));
  assert.throws(() => adminMembers.adminBulkRebind(db, {
    userIds: [], newInviterRef: String(newBoss.id), reason: 'x', operator: 'admin',
  }), /勾选/);
});

test('关系树：向下展开、超层截断明示、环节点标记不死循环', () => {
  const db = createStore({});
  const { root, a, b, buyer } = seedChain(db);
  const full = adminMembers.memberTree(db, root.id, { depth: 4 });
  assert.strictEqual(full.nodeCount, 4);
  assert.strictEqual(full.truncated, false);
  assert.strictEqual(full.tree.children[0].id, String(a.id));
  assert.strictEqual(full.tree.children[0].children[0].children[0].id, String(buyer.id));

  const shallow = adminMembers.memberTree(db, root.id, { depth: 1 });
  assert.strictEqual(shallow.truncated, true);
  assert.strictEqual(shallow.tree.children[0].truncatedChildren, 1, 'a 的直推 b 未展开应明示');
  assert.strictEqual(shallow.tree.children[0].children.length, 0);

  // 存量环：root 的上级被改成 buyer（buyer→b→a→root→buyer）
  db.users.update(String(root.id), { directUserId: String(buyer.id) });
  const cyc = adminMembers.memberTree(db, root.id, { depth: 8 });
  const leaf = cyc.tree.children[0].children[0].children[0].children[0];
  assert.strictEqual(leaf.id, String(root.id));
  assert.strictEqual(leaf.cycle, true);
  assert.throws(() => adminMembers.memberTree(db, 'no-such-user'), /用户不存在/);
  void b;
});

test('团队汇总：直推/间推/全部下级人数与直推消费，间推只给人数', () => {
  const db = createStore({});
  const { root, a, b, buyer } = seedChain(db);
  const m = merchant.adminCreateMerchant(db, { name: '汇总测试店', password: 'pass123456', operator: 'test' }).merchant;
  merchant.bindMerchantUser(db, { merchantId: m.id, userId: a.id, operator: 'test' });
  db.orders.insert({ userId: String(a.id), name: '米', status: 'done', paidFen: 3000, createdAt: new Date().toISOString() });
  db.orders.insert({ userId: String(a.id), name: '待付', status: 'pending_pay', paidFen: 9000, createdAt: new Date().toISOString() });
  db.orders.insert({ userId: String(buyer.id), name: '油', status: 'done', paidFen: 5000, createdAt: new Date().toISOString() });

  const s = promotion.teamSummary(db, root.id);
  assert.strictEqual(s.directCount, 1);
  assert.strictEqual(s.indirectCount, 1);
  assert.strictEqual(s.totalTeam, 3);
  assert.strictEqual(s.directMerchantCount, 1);
  assert.strictEqual(s.directOrderCount, 1, '只算直推已付订单');
  assert.strictEqual(s.directPaidFen, 3000);
  assert.ok(!('members' in s) && !JSON.stringify(s).includes('阿强'), '汇总不得带间推名单资料');
  void b;
});

test('账目待核对：同号历史混合账本在列表/详情不展示余额与流水', () => {
  const db = createStore({});
  const u = seedUser(db, { nickname: '同号用户' });
  db.merchants.insert({ id: String(u.id), name: '同号旧商家', status: 'active', boundUserId: String(u.id) });
  db.earnings.insert({ id: String(u.id), balanceFen: 12345, frozenFen: 100, debtFen: 0 });
  db.earningFlows.insert({ userId: String(u.id), fen: 12345, status: 'merchant_settle', ref: 'x', ts: new Date().toISOString() });

  const list = adminMembers.listMembers(db, { keyword: '同号用户' });
  assert.strictEqual(list.list[0].financialReview, true);
  assert.strictEqual(list.list[0].balanceFen, null);
  const detail = adminMembers.memberDetail(db, u.id);
  assert.strictEqual(detail.commission.financialReview, true);
  assert.strictEqual(detail.commission.balanceFen, null);
  assert.deepStrictEqual(detail.commission.recentFlows, []);
  assert.strictEqual(detail.merchant.earningsAccountId, 'merchant:' + String(u.id));
  assert.strictEqual(detail.merchant.financialIsolationState, 'review');
});
