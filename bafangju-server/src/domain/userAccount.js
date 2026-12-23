'use strict';
/**
 * 用户账户域：登录会话（下单强制登录态）+ 收货地址簿。
 * 合规/安全要点：
 * - 下单等购买链路必须携带登录 token，userId 一律以服务端会话解析为准，不信任前端传参；
 * - 收货信息为订单快照字段（下单时点固化），地址簿后续修改不追溯已支付订单；
 * - 快递到家商品（deliveryType=express）下单必须选择地址簿地址；到店商品（store）无需。
 */
const crypto = require('node:crypto');
const { audit } = require('../store');

/** 用户会话 TTL（高-3）：30 天滑动过期；敏感操作另需近期登录（24h） */
const USER_SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
const RECENT_AUTH_MS = 24 * 3600 * 1000;
const SLIDE_REFRESH_MS = 3600 * 1000; // 滑动续期节流：lastSeenAt 超 1 小时才写回，避免每请求落盘

/** 签发登录会话（token 持久化，重启不失效；单用户多端并存） */
function createSession(db, userId) {
  const u = db.users.get(String(userId));
  if (!u || u.status === 'deleted') throw new Error('账号不存在或已注销');
  const token = crypto.randomBytes(24).toString('hex');
  const now = new Date().toISOString();
  db.userSessions.insert({ token, userId: String(userId), createdAt: now, lastSeenAt: now });
  return token;
}

/** token → 会话行（过期自动删除；存量会话无 lastSeenAt 时以 createdAt 计） */
function sessionByToken(db, token) {
  if (!token) return null;
  const s = db.userSessions.where((x) => x.token === token)[0];
  if (!s) return null;
  const lastSeen = Date.parse(s.lastSeenAt || s.createdAt || 0);
  if (!lastSeen || Date.now() - lastSeen > USER_SESSION_TTL_MS) {
    db.userSessions.delete(s.id);
    return null;
  }
  if (Date.now() - lastSeen > SLIDE_REFRESH_MS) s.lastSeenAt = new Date().toISOString();
  return s;
}

/** 近期登录校验（提现等敏感操作）：登录时刻（createdAt）在 24h 内，滑动续期不重置 */
function isRecentAuth(db, token) {
  const s = sessionByToken(db, token);
  if (!s) return false;
  const authAt = Date.parse(s.createdAt || 0);
  return !!authAt && Date.now() - authAt <= RECENT_AUTH_MS;
}

/** token → 用户行（无效/已登出/已注销/已过期返回 null） */
function userByToken(db, token) {
  const s = sessionByToken(db, token);
  if (!s) return null;
  const u = db.users.get(s.userId);
  if (!u || u.status === 'deleted') return null;
  return u;
}

/** 登出：吊销当前会话 */
function revokeSession(db, token) {
  const s = db.userSessions.where((x) => x.token === token)[0];
  if (!s) return false;
  db.userSessions.delete(s.id);
  audit(db, s.userId, 'user.logout', {});
  return true;
}

/** 吊销某用户全部会话（注销、封禁、敏感操作后使用） */
function revokeAllSessions(db, userId) {
  const uid = String(userId);
  const rows = db.userSessions.where((s) => String(s.userId) === uid);
  for (const s of rows) db.userSessions.delete(s.id);
  return rows.length;
}

const TERMINAL_ORDER_STATUSES = new Set(['done', 'cancelled', 'refunded', 'closed', 'expired', 'free_claimed']);
const ACTIVE_REWARD_WITHDRAW = new Set(['pending_review', 'pending_offline', 'approved', 'issuing']);
const ACTIVE_TRANSFER = new Set(['transferred_pending_confirm', 'submit_failed']);

/**
 * 注销前检查：存在进行中交易、未结资金或风控限制时拒绝自助注销。
 * 只返回可直读的阻塞原因，不泄露内部流水明细。
 */
function cancellationBlockers(db, userId) {
  const uid = String(userId);
  const u = db.users.get(uid);
  if (!u || u.status === 'deleted') return [{ code: 'ALREADY_DELETED', message: '账号已注销' }];
  const blockers = [];
  const activeOrders = db.orders.where((o) => String(o.userId) === uid && !TERMINAL_ORDER_STATUSES.has(o.status)).length;
  if (activeOrders) blockers.push({ code: 'ACTIVE_ORDERS', message: `还有 ${activeOrders} 个进行中的订单，请完成支付、收货、售后或退款后再注销` });

  const acc = db.earnings.get(uid) || {};
  const funds = ['balanceFen', 'frozenFen', 'dividendBalanceFen', 'dividendOrderFrozenFen', 'withdrawFrozenFen']
    .reduce((sum, k) => sum + Math.max(0, Number(acc[k]) || 0), 0) + Math.max(0, Number(u.cashBalanceFen) || 0);
  if (funds > 0) blockers.push({ code: 'UNSETTLED_FUNDS', message: '账号仍有余额、冻结资金或待结算权益，请先处理完毕' });

  const activeWithdraw = db.withdrawRequests.where((w) => String(w.userId) === uid && !['done', 'rejected'].includes(w.status)).length;
  const activeRewardWithdraw = db.rewardWithdrawals.where((w) => String(w.userId) === uid && ACTIVE_REWARD_WITHDRAW.has(w.status)).length;
  const activeTransfers = db.withdrawTransfers.where((t) => String(t.userId) === uid && ACTIVE_TRANSFER.has(t.status)).length;
  if (activeWithdraw || activeRewardWithdraw || activeTransfers) {
    blockers.push({ code: 'PENDING_WITHDRAW', message: '还有处理中的提现或转账，请等待完成、退回或驳回后再注销' });
  }

  const activeQueue = db.queueSlots.where((s) => String(s.userId) === uid && ['waiting', 'skipped'].includes(s.status)).length;
  if (activeQueue) blockers.push({ code: 'ACTIVE_QUEUE', message: '还有待处理的排队权益，请先联系平台处理' });

  if (db.blacklist.where((b) => String(b.userId) === uid).length) {
    blockers.push({ code: 'RISK_REVIEW', message: '账号处于风控限制状态，请先通过申诉或客服处理' });
  }
  return blockers;
}

/**
 * 自助注销：吊销全部会话，删除地址/消息/会话等直接个人信息，匿名化账号资料。
 * 订单、支付、退款、分佣等依法需要留痕的记录保留在匿名用户 ID 下；
 * 广告事件中的 IP、收益账户收款 openid/姓名等直接标识同步清除。
 */
function cancelAccount(db, { userId, reasonCode = 'other', now = new Date().toISOString() } = {}) {
  const uid = String(userId);
  const u = db.users.get(uid);
  if (!u || u.status === 'deleted') throw new Error('账号不存在或已注销');
  const blockers = cancellationBlockers(db, uid);
  if (blockers.length) {
    const e = new Error(blockers[0].message);
    e.code = 'CANCELLATION_BLOCKED';
    e.blockers = blockers;
    throw e;
  }

  const sessionCount = revokeAllSessions(db, uid);
  const addresses = db.addressBook.where((a) => String(a.userId) === uid);
  for (const a of addresses) db.addressBook.delete(a.id);
  const messages = db.messages.where((m) => String(m.userId) === uid);
  for (const m of messages) db.messages.delete(m.id);
  const confirmations = db.ruleConfirmations.where((r) => String(r.userId) === uid);
  for (const r of confirmations) db.ruleConfirmations.delete(r.id);
  const claims = db.couponClaims.where((c) => String(c.userId) === uid);
  for (const c of claims) db.couponClaims.delete(c.id);
  // 内容安全记录里可能含昵称/头像等公开资料片段，随注销一并删除；商家/订单类审核留痕不属于用户个人资料。
  const contentReviews = db.contentReviews ? db.contentReviews.where((r) => (
    (r.targetType === 'user' && String(r.targetId) === uid)
    || (r.targetType === 'user_upload' && String(r.targetId) === uid)
  )) : [];
  for (const r of contentReviews) db.contentReviews.delete(r.id);

  let clearedIp = 0;
  for (const r of db.adRewardRecords.where((x) => String(x.userId) === uid)) {
    if (r.ip) { r.ip = ''; clearedIp += 1; }
  }
  for (const e of db.adVideoEvents.where((x) => String(x.userId) === uid)) {
    if (e.ip) { e.ip = ''; clearedIp += 1; }
  }

  const acc = db.earnings.get(uid);
  if (acc) {
    acc.receiverOpenid = null;
    acc.receiverName = null;
    acc.receiverBoundAt = null;
  }

  require('./avatarPrivacy').protectLegacy(db, u.avatarUrl);
  db.users.update(uid, {
    status: 'deleted',
    deletedAt: now,
    anonymizedAt: now,
    openid: null,
    unionid: null,
    nickname: '已注销用户',
    avatarUrl: '',
    avatarPending: '',
    phone: '',
    mobile: '',
    email: '',
    realnameHash: null,
    realnameName: null,
    realnameMasked: null,
    realnameAt: null,
    teamProfileSharing: null,
    teamContactSharing: null,
    teamContactPhone: '',
    lastLoginAt: null,
  });
  const record = db.userCancellations.insert({
    userId: uid,
    status: 'completed',
    reasonCode: ['not_use', 'privacy', 'other'].includes(reasonCode) ? reasonCode : 'other',
    requestedAt: now,
    completedAt: now,
    summary: {
      sessions: sessionCount,
      addresses: addresses.length,
      messages: messages.length,
      ruleConfirmations: confirmations.length,
      couponClaims: claims.length,
      contentReviews: contentReviews.length,
      clearedIp,
    },
  });
  audit(db, uid, 'user.account_cancel', { cancellationId: record.id, summary: record.summary });
  return { ok: true, cancellationId: record.id, cancelledAt: now, summary: record.summary };
}

const PHONE_RE = /^1[3-9]\d{9}$/;
// 单用户地址上限（安全批）：防脚本无限灌地址簿；20 条足够覆盖家庭/公司/亲友等正常场景
const MAX_ADDRESSES_PER_USER = 20;

/** 新增收货地址（姓名/手机号/地址强校验；userId 必须由会话注入，路由层字段白名单后置覆盖） */
function saveAddress(db, { userId, name, phone, region, address, isDefault }) {
  if (!db.users.get(userId)) throw new Error('用户不存在');
  const nm = String(name || '').trim();
  const tel = String(phone || '').trim();
  const addr = String(address || '').trim();
  const reg = String(region || '').trim();
  if (!nm) throw new Error('收货人姓名必填');
  if (nm.length > 20) throw new Error('收货人姓名过长');
  if (!PHONE_RE.test(tel)) throw new Error('手机号格式不正确');
  if (!reg) throw new Error('所在地区必填');
  if (reg.length > 60) throw new Error('所在地区过长');
  if (!addr || addr.length < 5) throw new Error('详细地址必填（不少于 5 个字）');
  if (addr.length > 120) throw new Error('详细地址过长');
  const mine = db.addressBook.where((a) => a.userId === String(userId));
  if (mine.length >= MAX_ADDRESSES_PER_USER) {
    throw new Error(`收货地址最多保存 ${MAX_ADDRESSES_PER_USER} 条，请先删除不用的地址`);
  }
  // 首个地址自动设为默认
  const hasAny = mine.length > 0;
  const def = isDefault === true || !hasAny;
  if (def) for (const a of db.addressBook.where((x) => x.userId === String(userId))) a.isDefault = false;
  const row = db.addressBook.insert({
    userId: String(userId), name: nm, phone: tel, region: reg, address: addr,
    isDefault: def, createdAt: new Date().toISOString(),
  });
  audit(db, String(userId), 'address.save', { addressId: row.id });
  return row;
}

function listAddresses(db, userId) {
  return db.addressBook
    .where((a) => a.userId === String(userId))
    .sort((a, b) => (b.isDefault === true) - (a.isDefault === true) || (a.createdAt < b.createdAt ? -1 : 1));
}

function getAddress(db, userId, addressId) {
  const a = db.addressBook.get(addressId);
  if (!a || a.userId !== String(userId)) throw new Error('收货地址不存在');
  return a;
}

/** 设默认地址 */
function setDefaultAddress(db, userId, addressId) {
  const a = getAddress(db, userId, addressId);
  for (const x of db.addressBook.where((y) => y.userId === String(userId))) x.isDefault = false;
  a.isDefault = true;
  return a;
}

function deleteAddress(db, userId, addressId) {
  const a = getAddress(db, userId, addressId);
  db.addressBook.delete(a.id);
  audit(db, String(userId), 'address.delete', { addressId: String(addressId) });
  return true;
}

/** 下单时解析收货人：addressId 必须属于当前用户；返回订单快照字段 */
function resolveReceiver(db, userId, addressId) {
  const a = getAddress(db, userId, addressId);
  return { receiverName: a.name, receiverPhone: a.phone, receiverRegion: a.region, receiverAddress: a.address, addressId: a.id };
}

module.exports = {
  createSession, userByToken, sessionByToken, isRecentAuth, revokeSession, revokeAllSessions,
  USER_SESSION_TTL_MS, RECENT_AUTH_MS,
  cancellationBlockers, cancelAccount,
  saveAddress, listAddresses, getAddress, setDefaultAddress, deleteAddress, resolveReceiver, PHONE_RE,
  MAX_ADDRESSES_PER_USER,
};
