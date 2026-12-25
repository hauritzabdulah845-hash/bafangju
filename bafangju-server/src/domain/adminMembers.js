'use strict';
/**
 * 超管「用户与推广」域（推广关系升级第一批）：
 * - 用户列表 / 详情聚合（上级链、直推间推、订单、佣金、提现、商家绑定、等级、绑定变更历史）；
 * - 超管改上级 / 解绑上级（用户自助绑定仍一次性不可改，本模块是唯一例外通道，仅总账号可达，路由层拦截）；
 * 合规与资金口径：
 * - 改绑定只写 user.directUserId，天然只影响改动后新订单的分佣归属（归属下单时快照进订单）；
 *   已冻结/已结算佣金、提现、商家结算全部不动；绑定 +10 贡献值不补发、不扣回（防刷）；
 * - 等级有效人数 / 团队长归属为实时按链计算，改绑后立即变化（预期效果，弹窗明示）；
 * - 隐私：openid 只给后 6 位，实名只给脱敏名 + 已实名标记，全名绝不下发（超管也不例外）。
 */
const { audit } = require('../store');
const promotion = require('./promotion');
const svc = require('../services');
const risk = require('./risk');
const financialAccounts = require('./financialAccounts');

const IMPACT_NOTE = '仅影响改动后新订单分佣；已冻结/已结算佣金、提现与商家结算不变；等级有效人数与团队长归属实时按新关系计算；绑定贡献值不补发、不扣回';

function maskPhone(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  if (/^1\d{10}$/.test(s)) return s.slice(0, 3) + '****' + s.slice(7);
  return s.length > 4 ? s.slice(0, 2) + '***' + s.slice(-2) : '***';
}

function openidTail(openid) {
  const s = String(openid || '');
  return s ? '…' + s.slice(-6) : '';
}

/** 一次建索引：用户 / 子节点 / 商家绑定 / 订单汇总 / 佣金汇总 / 活跃时间，避免逐用户全表扫 */
function buildIndex(db) {
  const users = db.users.all();
  const byId = new Map(users.map((u) => [String(u.id), u]));
  const children = new Map(); // inviterId -> [user]
  for (const u of users) {
    if (!u.directUserId) continue;
    const k = String(u.directUserId);
    if (!children.has(k)) children.set(k, []);
    children.get(k).push(u);
  }
  const merchantByUser = new Map();
  for (const m of db.merchants.all()) {
    if (m.boundUserId) merchantByUser.set(String(m.boundUserId), m);
  }
  // 订单汇总：累计消费口径与团队页一致（排除待支付/已取消）；最近活跃取订单+登录
  const orderAgg = new Map(); // userId -> {count, paidFen, lastTs}
  for (const o of db.orders.all()) {
    const uid = String(o.userId || '');
    if (!uid) continue;
    let a = orderAgg.get(uid);
    if (!a) { a = { count: 0, paidFen: 0, lastTs: 0 }; orderAgg.set(uid, a); }
    const ts = Date.parse(o.createdAt || o.paidAt || '');
    if (!Number.isNaN(ts) && ts > a.lastTs) a.lastTs = ts;
    if (o.status !== 'pending_pay' && o.status !== 'cancelled') {
      a.count += 1;
      a.paidFen += o.paidFen || 0;
    }
  }
  // 佣金汇总：三角色累计（已回滚不计）；contributedTo: 买家 -> 给某上级贡献的佣金（详情下级名单用）
  const commAgg = new Map(); // userId -> {directFen, indirectFen, leaderFen, totalFen}
  const bumpComm = (uid, role, fen) => {
    if (!uid || !fen) return;
    const k = String(uid);
    let a = commAgg.get(k);
    if (!a) { a = { directFen: 0, indirectFen: 0, leaderFen: 0, totalFen: 0 }; commAgg.set(k, a); }
    a[role + 'Fen'] += fen;
    a.totalFen += fen;
  };
  for (const c of db.commissionRecords.all()) {
    if (c.status === 'rolled_back') continue;
    const s = c.splitFen || {};
    bumpComm(c.directUserId, 'direct', s.direct || 0);
    bumpComm(c.indirectUserId, 'indirect', s.indirect || 0);
    bumpComm(c.leaderUserId, 'leader', s.leader || 0);
  }
  return { users, byId, children, merchantByUser, orderAgg, commAgg };
}

function directOf(idx, uid) { return idx.children.get(String(uid)) || []; }
function indirectOf(idx, uid) {
  const out = [];
  for (const d of directOf(idx, uid)) out.push(...directOf(idx, d.id));
  return out;
}

function lastActiveIso(idx, u) {
  let ts = 0;
  const a = idx.orderAgg.get(String(u.id));
  if (a) ts = Math.max(ts, a.lastTs);
  const login = Date.parse(u.lastLoginAt || '');
  if (!Number.isNaN(login)) ts = Math.max(ts, login);
  return ts ? new Date(ts).toISOString() : null;
}

function briefUser(db, idx, u) {
  const inviter = u.directUserId ? idx.byId.get(String(u.directUserId)) : null;
  const merchant = idx.merchantByUser.get(String(u.id)) || null;
  const oa = idx.orderAgg.get(String(u.id)) || { count: 0, paidFen: 0 };
  const ca = idx.commAgg.get(String(u.id)) || { totalFen: 0 };
  // 收益口径收尾：用户账本用纯用户ID、商家账本用 merchant:<id>；同号历史混合账本
  // 待核对时绝不把混合余额当用户余额展示（与推广中心 financialReview 口径一致）。
  let financialReview = false;
  try { financialAccounts.assertUnambiguous(db, String(u.id)); } catch (_) { financialReview = true; }
  const acc = financialReview ? {} : (db.earnings.get(String(u.id)) || {});
  return {
    id: String(u.id),
    nickname: u.nickname || '',
    displayName: promotion.displayNameOf(u),
    avatarUrl: u.avatarUrl || '',
    inviteCode: u.inviteCode || null,
    phoneMasked: maskPhone(u.phone || u.mobile),
    status: u.status || 'active',
    inviter: inviter ? { id: String(inviter.id), displayName: promotion.displayNameOf(inviter), nickname: inviter.nickname || '' } : null,
    directCount: directOf(idx, u.id).length,
    indirectCount: indirectOf(idx, u.id).length,
    orderCount: oa.count,
    paidTotalFen: oa.paidFen,
    commissionTotalFen: ca.totalFen,
    financialReview,
    earningsAccountId: String(u.id),
    balanceFen: financialReview ? null : (acc.balanceFen || 0),
    frozenFen: financialReview ? null : (acc.frozenFen || 0),
    debtFen: financialReview ? null : (acc.debtFen || 0),
    isMerchant: !!merchant,
    merchantId: merchant ? String(merchant.id) : null,
    merchantName: merchant ? merchant.name : null,
    createdAt: u.createdAt || null,
    lastLoginAt: u.lastLoginAt || null,
    lastActiveAt: lastActiveIso(idx, u),
  };
}

function parseBool(v) {
  if (v === undefined || v === null || v === '') return null;
  if (v === true || v === 'true' || v === '1') return true;
  if (v === false || v === 'false' || v === '0') return false;
  return null;
}

/** 用户列表：搜索 ID/邀请码/昵称/手机号，筛选有无上级/是否商家，分页（注册时间倒序） */
function listMembers(db, { keyword = '', hasInviter, isMerchant, page = 1, pageSize = 20 } = {}) {
  const idx = buildIndex(db);
  const kw = String(keyword || '').trim().toLowerCase();
  const wantInviter = parseBool(hasInviter);
  const wantMerchant = parseBool(isMerchant);
  let rows = idx.users.filter((u) => {
    if (wantInviter !== null && !!u.directUserId !== wantInviter) return false;
    if (wantMerchant !== null && idx.merchantByUser.has(String(u.id)) !== wantMerchant) return false;
    if (!kw) return true;
    const hay = [u.id, u.inviteCode, u.nickname, promotion.displayNameOf(u), u.phone, u.mobile]
      .map((x) => String(x || '').toLowerCase());
    return hay.some((h) => h.includes(kw));
  });
  rows.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
    || String(b.id).localeCompare(String(a.id), undefined, { numeric: true }));
  const total = rows.length;
  const size = Math.min(100, Math.max(1, Math.floor(Number(pageSize) || 20)));
  const pages = Math.max(1, Math.ceil(total / size));
  const cur = Math.min(pages, Math.max(1, Math.floor(Number(page) || 1)));
  const slice = rows.slice((cur - 1) * size, cur * size);
  return { list: slice.map((u) => briefUser(db, idx, u)), total, page: cur, pageSize: size, pages };
}

/** 上级链：从直接上级逐级到根（环保护，异常数据不死循环） */
function inviterChain(idx, user) {
  const chain = [];
  const seen = new Set([String(user.id)]);
  let cur = user.directUserId ? idx.byId.get(String(user.directUserId)) : null;
  let cycle = false;
  while (cur) {
    if (seen.has(String(cur.id))) { cycle = true; break; }
    seen.add(String(cur.id));
    chain.push({
      id: String(cur.id),
      displayName: promotion.displayNameOf(cur),
      nickname: cur.nickname || '',
      inviteCode: cur.inviteCode || null,
      status: cur.status || 'active',
      isMerchant: idx.merchantByUser.has(String(cur.id)),
      directCount: directOf(idx, cur.id).length,
    });
    cur = cur.directUserId ? idx.byId.get(String(cur.directUserId)) : null;
  }
  return { chain, cycle };
}

/** 下级名单行：订单数/消费 + 给本人贡献的佣金（按分佣记录的买家归属聚合） */
function memberRow(db, idx, u, contributedFen) {
  const oa = idx.orderAgg.get(String(u.id)) || { count: 0, paidFen: 0 };
  return {
    id: String(u.id),
    displayName: promotion.displayNameOf(u),
    nickname: u.nickname || '',
    avatarUrl: u.avatarUrl || '',
    inviteCode: u.inviteCode || null,
    status: u.status || 'active',
    isMerchant: idx.merchantByUser.has(String(u.id)),
    joinedAt: u.createdAt || null,
    boundAt: u.boundAt || null,
    orderCount: oa.count,
    paidTotalFen: oa.paidFen,
    contributedFen: contributedFen || 0,
    directCount: directOf(idx, u.id).length,
    lastActiveAt: lastActiveIso(idx, u),
  };
}

/** 绑定变更历史：从审计日志过滤与该用户相关的绑定事件（新→旧） */
function bindingHistory(db, uid) {
  const actions = new Set([
    'promotion.bind_referral', 'promotion.admin_rebind', 'promotion.admin_unbind',
    'merchant.bind_user', 'merchant.admin_unbind_user',
  ]);
  const out = [];
  const items = db.auditLogs.items || [];
  for (let i = items.length - 1; i >= 0 && out.length < 50; i--) {
    const e = items[i];
    if (!actions.has(e.action)) continue;
    let d = {};
    try { d = JSON.parse(e.detail || '{}'); } catch (_) { d = {}; }
    const involved = String(d.userId || '') === uid
      || (e.action === 'promotion.bind_referral' && String(e.actor || '') === `user:${uid}`);
    if (!involved) continue;
    out.push({
      ts: e.ts, action: e.action, actor: e.actor,
      oldInviterId: d.oldInviterId || null,
      newInviterId: d.newInviterId || d.inviterUserId || null,
      merchantId: d.merchantId || null,
      reason: d.reason || '',
    });
  }
  return out;
}

/** 用户详情聚合 */
function memberDetail(db, userId) {
  const uid = String(userId || '');
  const idx = buildIndex(db);
  const u = idx.byId.get(uid);
  if (!u) throw new Error('用户不存在');
  const brief = briefUser(db, idx, u);
  const { chain, cycle } = inviterChain(idx, u);

  // 下级给本人贡献的佣金：分佣记录按订单买家聚合（本人为直推/间推/团长任一角色）
  const orderBuyer = new Map(db.orders.all().map((o) => [String(o.id), String(o.userId || '')]));
  const contributed = new Map(); // buyerId -> fen
  for (const c of db.commissionRecords.all()) {
    if (c.status === 'rolled_back') continue;
    const s = c.splitFen || {};
    let fen = 0;
    if (String(c.directUserId || '') === uid) fen += s.direct || 0;
    if (String(c.indirectUserId || '') === uid) fen += s.indirect || 0;
    if (String(c.leaderUserId || '') === uid) fen += s.leader || 0;
    if (!fen) continue;
    const buyer = orderBuyer.get(String(c.orderId || '').replace(/^alliance:/, ''));
    if (buyer) contributed.set(buyer, (contributed.get(buyer) || 0) + fen);
  }
  const directs = directOf(idx, uid)
    .map((d) => memberRow(db, idx, d, contributed.get(String(d.id))))
    .sort((a, b) => String(b.joinedAt || '').localeCompare(String(a.joinedAt || '')));
  const indirects = indirectOf(idx, uid)
    .map((d) => memberRow(db, idx, d, contributed.get(String(d.id))))
    .sort((a, b) => String(b.joinedAt || '').localeCompare(String(a.joinedAt || '')));

  const myOrders = db.orders.where((o) => String(o.userId) === uid)
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const acc = brief.financialReview ? {} : (db.earnings.get(uid) || {});
  const ca = idx.commAgg.get(uid) || { directFen: 0, indirectFen: 0, leaderFen: 0, totalFen: 0 };
  const flows = db.earningFlows.where((f) => String(f.userId) === uid)
    .sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || ''))).slice(0, 30)
    .map((f) => ({ id: String(f.id), fen: f.fen, status: f.status, ref: f.ref || '', ts: f.ts || null }));
  const withdraws = db.withdrawRequests.where((r) => String(r.userId) === uid)
    .sort((a, b) => String(b.appliedAt || '').localeCompare(String(a.appliedAt || ''))).slice(0, 20)
    .map((r) => ({
      id: String(r.id), fen: r.fen, status: r.status,
      remainingFen: r.remainingFen != null ? r.remainingFen : null,
      appliedAt: r.appliedAt || null,
    }));
  const transfers = db.withdrawTransfers.where((t) => String(t.userId) === uid)
    .sort((a, b) => String(b.issuedAt || '').localeCompare(String(a.issuedAt || ''))).slice(0, 20)
    .map((t) => ({
      id: String(t.id), requestId: String(t.requestId || ''), fen: t.fen, status: t.status,
      issuedAt: t.issuedAt || null, confirmedAt: t.confirmedAt || null,
    }));
  const merchant = idx.merchantByUser.get(uid) || null;
  const contribution = db.contributions.get(uid) || {};
  let level = null;
  try { level = svc.levelProfile(db, uid); } catch (_) { level = null; }
  const lastActiveTs = svc.lastActiveAt(db, uid);

  return {
    user: {
      ...brief,
      openidTail: openidTail(u.openid),
      realnameMasked: promotion.maskRealName ? promotion.maskRealName(u.realnameName) : '',
      realnamed: !!u.realnameName,
      boundAt: u.boundAt || null,
      blacklisted: risk.isBlacklisted(db, uid),
      deletedAt: u.deletedAt || null,
      lastActiveAt: lastActiveTs ? new Date(lastActiveTs).toISOString() : brief.lastActiveAt,
    },
    inviterChain: chain,
    chainCycle: cycle,
    directs,
    indirects,
    orders: {
      totalCount: brief.orderCount,
      paidTotalFen: brief.paidTotalFen,
      recent: myOrders.slice(0, 20).map((o) => ({
        id: String(o.id), name: o.name || '', status: o.status,
        paidFen: o.paidFen || 0, payType: o.payType || '',
        directUserId: o.directUserId || null, indirectUserId: o.indirectUserId || null,
        leaderUserId: o.leaderUserId || null,
        createdAt: o.createdAt || null, paidAt: o.paidAt || null,
      })),
    },
    commission: {
      directFen: ca.directFen, indirectFen: ca.indirectFen, leaderFen: ca.leaderFen, totalFen: ca.totalFen,
      financialReview: brief.financialReview,
      earningsAccountId: uid,
      balanceFen: brief.financialReview ? null : (acc.balanceFen || 0),
      frozenFen: brief.financialReview ? null : (acc.frozenFen || 0),
      withdrawFrozenFen: brief.financialReview ? null : (acc.withdrawFrozenFen || 0),
      debtFen: brief.financialReview ? null : (acc.debtFen || 0),
      withdrawBlocked: !!acc.withdrawBlocked,
      receiverBound: !!acc.receiverOpenid,
      recentFlows: brief.financialReview ? [] : flows,
    },
    withdraws: brief.financialReview ? [] : withdraws,
    transfers: brief.financialReview ? [] : transfers,
    merchant: merchant ? {
      id: String(merchant.id), name: merchant.name, status: merchant.status,
      boundUserAt: merchant.boundUserAt || null,
      earningsAccountId: financialAccounts.merchantAccountId(merchant.id),
      financialIsolationState: financialAccounts.ensureMerchantIsolation(db, merchant.id),
    } : null,
    contribution: { weight: contribution.weight || 0 },
    level,
    bindingHistory: bindingHistory(db, uid),
  };
}

function assertReason(reason) {
  const r = String(reason || '').trim();
  if (!r) throw new Error('改动原因必填');
  return r.slice(0, 200);
}

function actorOf(operator, operatorId) {
  return operatorId != null && String(operatorId) !== ''
    ? { id: String(operatorId), name: String(operator || '') }
    : String(operator || 'admin');
}

/**
 * 超管改上级（含无上级→补绑）：全链防环校验，reason 必填，写审计。
 * 不补发/不扣回绑定贡献值；只影响改动后新订单分佣。
 */
function adminRebind(db, { userId, newInviterRef, reason, operator = 'admin', operatorId } = {}) {
  const r = assertReason(reason);
  const uid = String(userId || '');
  const user = db.users.get(uid);
  if (!user) throw new Error('用户不存在');
  if (user.status === 'deleted') throw new Error('该用户已注销，不能改动绑定关系');
  const inviter = promotion.resolveInviter(db, newInviterRef);
  if (!inviter) throw new Error('新上级不存在（请核对邀请码/用户ID）');
  const newId = String(inviter.id);
  if (newId === uid) throw new Error('不能把用户绑到自己名下');
  if (inviter.status === 'deleted') throw new Error('新上级已注销，不能绑定');
  if (String(user.directUserId || '') === newId) throw new Error('该用户已绑定此上级，无需改动');
  // 防深环：沿新上级的 directUserId 链全程向上查，遇到本人即拒绝（新上级是本人下级）
  const seen = new Set();
  let cur = inviter;
  while (cur) {
    const cid = String(cur.id);
    if (cid === uid) throw new Error('新上级是该用户的下级，改绑会形成环，已拒绝');
    if (seen.has(cid)) break; // 存量异常环：不再向上追，避免死循环
    seen.add(cid);
    cur = cur.directUserId ? db.users.get(String(cur.directUserId)) : null;
  }
  const oldInviterId = user.directUserId ? String(user.directUserId) : null;
  db.users.update(uid, { directUserId: newId, boundAt: new Date().toISOString() });
  audit(db, actorOf(operator, operatorId), 'promotion.admin_rebind', {
    userId: uid, oldInviterId, newInviterId: newId, reason: r,
    operator: String(operator || ''), impact: IMPACT_NOTE,
  });
  return { userId: uid, oldInviterId, newInviterId: newId };
}

/** 超管解绑上级（变为无上级）：reason 必填，写审计；只影响改动后新订单分佣 */
function adminUnbind(db, { userId, reason, operator = 'admin', operatorId } = {}) {
  const r = assertReason(reason);
  const uid = String(userId || '');
  const user = db.users.get(uid);
  if (!user) throw new Error('用户不存在');
  if (user.status === 'deleted') throw new Error('该用户已注销，不能改动绑定关系');
  if (!user.directUserId) throw new Error('该用户当前无上级，无需解绑');
  const oldInviterId = String(user.directUserId);
  db.users.update(uid, { directUserId: null, boundAt: null });
  audit(db, actorOf(operator, operatorId), 'promotion.admin_unbind', {
    userId: uid, oldInviterId, newInviterId: null, reason: r,
    operator: String(operator || ''), impact: IMPACT_NOTE,
  });
  return { userId: uid, oldInviterId };
}

/**
 * 推广关系树：以某用户为根向下展开（默认 4 层、最多 200 个节点，防大团队拖垮后台）。
 * 环保护按路径判重；超层/超量时节点带 truncatedChildren 明示还有多少直推未展开，
 * 不静默截断。节点只给汇总（订单/消费/累计佣金），不下发手机号/openid。
 */
function memberTree(db, userId, { depth = 4, maxNodes = 200 } = {}) {
  const uid = String(userId || '');
  const idx = buildIndex(db);
  const root = idx.byId.get(uid);
  if (!root) throw new Error('用户不存在');
  const maxDepth = Math.min(8, Math.max(1, Math.floor(Number(depth) || 4)));
  const cap = Math.min(500, Math.max(10, Math.floor(Number(maxNodes) || 200)));
  let used = 0;
  let truncated = false;
  const build = (u, level, path) => {
    used += 1;
    const kids = directOf(idx, u.id)
      .slice()
      .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    const oa = idx.orderAgg.get(String(u.id)) || { count: 0, paidFen: 0 };
    const ca = idx.commAgg.get(String(u.id)) || { totalFen: 0 };
    const node = {
      id: String(u.id),
      displayName: promotion.displayNameOf(u),
      nickname: u.nickname || '',
      status: u.status || 'active',
      isMerchant: idx.merchantByUser.has(String(u.id)),
      depth: level,
      directCount: kids.length,
      orderCount: oa.count,
      paidTotalFen: oa.paidFen,
      commissionTotalFen: ca.totalFen,
      children: [],
      truncatedChildren: 0,
      cycle: false,
    };
    if (level >= maxDepth) {
      node.truncatedChildren = kids.length;
      if (kids.length) truncated = true;
      return node;
    }
    for (const kid of kids) {
      if (path.has(String(kid.id))) {
        node.children.push({
          id: String(kid.id), displayName: promotion.displayNameOf(kid), nickname: kid.nickname || '',
          status: kid.status || 'active', isMerchant: idx.merchantByUser.has(String(kid.id)),
          depth: level + 1, directCount: directOf(idx, kid.id).length,
          orderCount: 0, paidTotalFen: 0, commissionTotalFen: 0,
          children: [], truncatedChildren: 0, cycle: true,
        });
        continue;
      }
      if (used >= cap) {
        node.truncatedChildren += 1;
        truncated = true;
        continue;
      }
      path.add(String(kid.id));
      node.children.push(build(kid, level + 1, path));
      path.delete(String(kid.id));
    }
    return node;
  };
  const tree = build(root, 0, new Set([uid]));
  return { tree, depth: maxDepth, nodeCount: used, truncated };
}

/**
 * 批量改绑：把多位用户一次性改绑到同一新上级（超管，reason 必填，逐人审计）。
 * 全量预校验后才落账：任一人不合格整批拒绝、不改一半；新上级不能在名单内，
 * 其上级链也不能经过名单中任何人（否则整批改完会成环）。上限 100 人/批。
 * 口径与单人改绑一致：只影响改动后新订单分佣，贡献值不补发不扣回。
 */
function adminBulkRebind(db, { userIds, newInviterRef, reason, operator = 'admin', operatorId } = {}) {
  const r = assertReason(reason);
  const ids = [...new Set((Array.isArray(userIds) ? userIds : []).map((x) => String(x || '').trim()).filter(Boolean))];
  if (!ids.length) throw new Error('请先勾选要改绑的用户');
  if (ids.length > 100) throw new Error('单批最多改绑 100 人，请分批操作');
  const inviter = promotion.resolveInviter(db, newInviterRef);
  if (!inviter) throw new Error('新上级不存在（请核对邀请码/用户ID）');
  const newId = String(inviter.id);
  if (inviter.status === 'deleted') throw new Error('新上级已注销，不能绑定');
  if (ids.includes(newId)) throw new Error('新上级不能同时出现在待改绑名单里');
  // 新上级上级链经过名单中任何人 → 整批改完后该人指向新上级、新上级链又回到该人，成环
  const idSet = new Set(ids);
  const seen = new Set();
  let cur = inviter;
  while (cur) {
    const cid = String(cur.id);
    if (idSet.has(cid)) throw new Error('新上级是名单中某位用户的下级，批量改绑会形成环，已拒绝');
    if (seen.has(cid)) break;
    seen.add(cid);
    cur = cur.directUserId ? db.users.get(String(cur.directUserId)) : null;
  }
  for (const uid of ids) {
    const user = db.users.get(uid);
    if (!user) throw new Error(`用户 ${uid} 不存在，整批未改动`);
    if (user.status === 'deleted') throw new Error(`用户 ${uid} 已注销，整批未改动`);
    if (String(user.directUserId || '') === newId) throw new Error(`用户 ${uid} 已绑定此上级，整批未改动`);
  }
  const results = db.transaction(() => ids.map((uid) => adminRebind(db, {
    userId: uid, newInviterRef: newId, reason: r, operator, operatorId,
  })));
  audit(db, actorOf(operator, operatorId), 'promotion.admin_bulk_rebind', {
    userIds: ids, newInviterId: newId, count: ids.length, reason: r,
    operator: String(operator || ''), impact: IMPACT_NOTE,
  });
  return { count: ids.length, newInviterId: newId, results };
}

module.exports = { listMembers, memberDetail, memberTree, adminRebind, adminUnbind, adminBulkRebind, IMPACT_NOTE };
