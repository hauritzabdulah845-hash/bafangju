/**
 * 推广模块：邀请关系链绑定 / 我的团队 / 推广收益 / 推广二维码。
 * 合规要点：关系链一次性绑定不可更改（防刷）；分佣仍走方案A记账结算，前端只读展示。
 */
const crypto = require('node:crypto');
const { audit } = require('../store');
const { fenToYuan } = require('./money');
const bizdate = require('./bizdate');
const { isPlaceholderNickname } = require('./auth');
const financialAccounts = require('./financialAccounts');

// 6 位去混淆字母数字邀请码（去掉 0/O/1/I，32^6 > 10 亿容量），持久化到 user.inviteCode
const INVITE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

function ensureInviteCode(db, userId) {
  const uid = String(userId);
  const user = db.users.get(uid);
  if (!user) return uid;
  if (user.inviteCode) return user.inviteCode;
  for (let attempt = 0; attempt < 10; attempt++) {
    const bytes = crypto.randomBytes(6);
    let code = '';
    for (let i = 0; i < 6; i++) code += INVITE_ALPHABET[bytes[i] % INVITE_ALPHABET.length];
    if (!db.users.where((u) => u.inviteCode === code).length) {
      db.users.update(uid, { inviteCode: code });
      return code;
    }
  }
  // 不能把 ID 当邀请码展示：可能与其他用户的邀请码重号导致错绑。
  throw new Error('邀请码生成失败，请稍后重试');
}

/** 按 6 位邀请码（忽略大小写）或历史数字 ID 解析邀请人 */
function resolveInviter(db, codeOrId) {
  const raw = String(codeOrId || '').trim();
  if (!raw) return null;
  const upper = raw.toUpperCase();
  const byCode = db.users.where((u) => String(u.inviteCode || '').toUpperCase() === upper);
  if (byCode.length > 0) return byCode[0];
  return db.users.get(raw) || null;
}

/** 绑定邀请关系（一次性、不可更改；禁止自邀与任何长度的环）。
 * 分享/小程序码传 inviterId，手工输入传 inviterCode；老版本 inviterUserId 兼容，
 * 但 ID 和邀请码指向不同用户时拒绝，避免关系/后续收益归属到错误的人。
 */
function bindReferral(db, { userId, inviterUserId, inviterId, inviterCode }) {
  const invalid = (message) => Object.assign(new Error(message), { code: 'REFERRAL_INVALID' });
  userId = String(userId);
  return db.transaction(() => {
    const user = db.users.get(userId);
    if (!user) throw invalid('用户不存在');
    let inviter;
    if (inviterId != null) {
      inviter = db.users.get(String(inviterId).trim());
    } else if (inviterCode != null) {
      const code = String(inviterCode).trim().toUpperCase();
      inviter = code ? db.users.where((u) => String(u.inviteCode || '').toUpperCase() === code)[0] : null;
    } else {
      const raw = String(inviterUserId || '').trim();
      const byId = raw ? db.users.get(raw) : null;
      const byCode = raw ? db.users.where((u) => String(u.inviteCode || '').toUpperCase() === raw.toUpperCase())[0] : null;
      if (byId && byCode && String(byId.id) !== String(byCode.id)) {
        throw invalid('邀请信息存在歧义，请更新小程序后重新进入');
      }
      inviter = byCode || byId;
    }
    if (!inviter) throw invalid('邀请人不存在');
    const resolvedId = String(inviter.id);
    if (userId === resolvedId) throw invalid('不能邀请自己');
    if (user.directUserId) {
      // 仅自动分享入口允许对同一人幂等重试，响应丢失不重复发奖励。
      if (inviterId != null && String(user.directUserId) === resolvedId) {
        return { userId, inviterUserId: resolvedId, shareReward: 0, alreadyBound: true };
      }
      throw invalid('已绑定邀请人，关系不可更改');
    }
    const seen = new Set([userId]);
    let current = inviter;
    while (current) {
      const id = String(current.id);
      if (seen.has(id)) throw invalid('邀请关系不能成环');
      seen.add(id);
      current = current.directUserId ? db.users.get(String(current.directUserId)) : null;
    }
    db.users.update(userId, { directUserId: resolvedId, boundAt: new Date().toISOString(), teamProfileSharing: null, teamContactSharing: null, teamContactPhone: '' });
    const shareReward = Math.max(0, Math.floor(Number((db.switches.get('taskRewards') || {}).share ?? 10)));
    if (shareReward > 0) {
      const acc = db.contributions.get(resolvedId) || db.contributions.insert({ id: resolvedId, weight: 0 });
      acc.weight += shareReward;
      db.contributionFlows.insert({ userId: resolvedId, taskType: 'share', reward: shareReward, date: bizdate.today(), ts: new Date().toISOString(), inviteeUserId: userId });
    }
    audit(db, `user:${userId}`, 'promotion.bind_referral', { inviterUserId: resolvedId, shareReward });
    return { userId, inviterUserId: resolvedId, shareReward };
  });
}

/** 推广中心概览：邀请码、直推人数、推广收益汇总、绑卡状态 */
function referralProfile(db, userId) {
  const directs = db.users.where((u) => u.directUserId === String(userId));
  let financialReview = false;
  try { financialAccounts.assertUnambiguous(db, userId); } catch (_) { financialReview = true; }
  const flows = financialReview ? [] : db.earningFlows.where((f) => f.userId === String(userId));
  const totalFen = flows.reduce((s, f) => s + (f.status === 'balance' ? f.fen : 0), 0);
  const frozenFen = flows.reduce((s, f) => s + (f.status === 'frozen' ? f.fen : 0), 0);
  const acc = db.earnings.get(String(userId)) || {};
  // 活跃直推：近 30 天有已支付订单
  const cutoff = Date.now() - 30 * 86400 * 1000;
  const activeDirects = new Set(
    db.orders.where((o) => directs.some((d) => d.id === o.userId) &&
      o.status !== 'pending_pay' && o.status !== 'cancelled' &&
      new Date(o.createdAt || o.paidAt || 0).getTime() >= cutoff).map((o) => o.userId)
  );
  const self = db.users.get(String(userId)) || {};
  return {
    inviteCode: ensureInviteCode(db, userId),
    hasInviter: !!self.directUserId,
    directCount: directs.length,
    activeDirectCount: activeDirects.size,
    financialReview,
    earnedYuan: financialReview ? null : (totalFen / 100).toFixed(2),
    frozenYuan: financialReview ? null : (frozenFen / 100).toFixed(2),
    balanceFen: financialReview ? null : (acc.balanceFen || 0),
    withdrawEnabled: !financialReview && db.switches.get('withdrawEnabled') === true,
  };
}

/** 实名脱敏展示：只保留首字，其余以 * 代替。注意 realnameMasked 存的是脱敏身份证号，
 *  不能当姓名展示；全名 realnameName 绝不下发前端。 */
function maskRealName(name) {
  const chars = Array.from(String(name || '').trim());
  if (!chars.length) return '';
  if (chars.length === 1) return '*';
  return chars[0] + '*'.repeat(chars.length - 1);
}

/** 团队列表展示名：实名脱敏 > 用户真实昵称 > 系统占位昵称（「用户+4位派生码」） */
function displayNameOf(u) {
  const masked = maskRealName(u.realnameName);
  if (masked) return masked;
  if (!isPlaceholderNickname(u.nickname)) return u.nickname;
  return u.nickname || '用户';
}

// 成员只可向本人明确确认的直接邀请人分享，关系变化时自动失效。
const TEAM_PROFILE_CONSENT_VERSION = 'team-profile-share-1';
function teamProfileSharingStatus(db, userId) {
  const u = db.users.get(String(userId));
  if (!u) throw new Error('用户不存在');
  const inviterId = String(u.directUserId || '');
  const inviter = inviterId && db.users.get(inviterId);
  const validInviter = inviter && inviter.status !== 'deleted';
  const consent = u.teamProfileSharing;
  return {
    enabled: !!(validInviter && consent && consent.version === TEAM_PROFILE_CONSENT_VERSION && consent.inviterId === inviterId && consent.boundAt === String(u.boundAt || '')),
    bindingAt: validInviter ? String(u.boundAt || '') : '',
    inviterId: validInviter ? inviterId : '',
    inviterName: validInviter ? displayNameOf(inviter) : '',
  };
}

function setTeamProfileSharing(db, { userId, enabled, inviterId, bindingAt, consentVersion }) {
  if (typeof enabled !== 'boolean') throw new Error('分享设置必须为布尔值');
  return db.transaction(() => {
    const u = db.users.get(String(userId));
    if (!u || u.status === 'deleted') throw new Error('用户不存在');
    if (enabled) {
      const current = teamProfileSharingStatus(db, userId);
      if (!current.inviterId || String(inviterId || '') !== current.inviterId || typeof bindingAt !== 'string' || bindingAt !== current.bindingAt) throw new Error('直接邀请人已变更或不存在，请重新确认');
      if (consentVersion !== TEAM_PROFILE_CONSENT_VERSION) throw new Error('请阅读并确认最新分享说明');
      db.users.update(String(userId), { teamProfileSharing: { version: TEAM_PROFILE_CONSENT_VERSION, inviterId: current.inviterId, boundAt: current.bindingAt, grantedAt: new Date().toISOString() } });
    } else {
      db.users.update(String(userId), { teamProfileSharing: null });
    }
    audit(db, String(userId), 'user.team_profile_sharing', { enabled, consentVersion: enabled ? TEAM_PROFILE_CONSENT_VERSION : null, inviterId: enabled ? String(inviterId) : null });
    return teamProfileSharingStatus(db, userId);
  });
}

// 手机号为独立填写和独立同意，不复用收货、实名或商家资料。
const TEAM_CONTACT_CONSENT_VERSION = 'team-contact-share-1';
function teamContactSharingStatus(db, userId) {
  const u = db.users.get(String(userId));
  if (!u || u.status === 'deleted') throw new Error('用户不存在');
  const current = teamProfileSharingStatus(db, userId);
  const consent = u.teamContactSharing;
  const enabled = !!(current.inviterId && consent && consent.version === TEAM_CONTACT_CONSENT_VERSION
    && consent.inviterId === current.inviterId && consent.boundAt === current.bindingAt
    && /^1[3-9]\d{9}$/.test(String(u.teamContactPhone || '')));
  return { enabled, inviterId: current.inviterId, inviterName: current.inviterName, bindingAt: current.bindingAt,
    hasStoredPhone: !!u.teamContactPhone, phone: enabled ? String(u.teamContactPhone) : '' };
}

function setTeamContactSharing(db, { userId, enabled, inviterId, bindingAt, consentVersion, phone }) {
  if (typeof enabled !== 'boolean') throw new Error('分享设置必须为布尔值');
  return db.transaction(() => {
    const u = db.users.get(String(userId));
    if (!u || u.status === 'deleted') throw new Error('用户不存在');
    if (enabled) {
      const current = teamContactSharingStatus(db, userId);
      if (!current.inviterId || String(inviterId || '') !== current.inviterId || typeof bindingAt !== 'string' || bindingAt !== current.bindingAt) throw new Error('直接邀请人已变更或不存在，请重新确认');
      if (consentVersion !== TEAM_CONTACT_CONSENT_VERSION) throw new Error('请阅读并确认最新手机号分享说明');
      const number = typeof phone === 'string' ? phone.trim() : '';
      if (!/^1[3-9]\d{9}$/.test(number)) throw new Error('请填写有效格式的中国大陆 11 位手机号');
      db.users.update(String(userId), { teamContactPhone: number, teamContactSharing: {
        version: TEAM_CONTACT_CONSENT_VERSION, inviterId: current.inviterId, boundAt: current.bindingAt, grantedAt: new Date().toISOString(),
      } });
    } else {
      // 撤回时删除本功能保存的手机号；已由接收人保存的副本无法回收。
      db.users.update(String(userId), { teamContactPhone: '', teamContactSharing: null });
    }
    // 审计仅保留同意状态、版本与接收人，不记录手机号。
    audit(db, String(userId), 'user.team_contact_sharing', { enabled, consentVersion: enabled ? TEAM_CONTACT_CONSENT_VERSION : null, inviterId: enabled ? String(inviterId) : null });
    return teamContactSharingStatus(db, userId);
  });
}

function shareableAvatar(value) {
  const url = typeof value === 'string' ? value.trim() : '';
  if (/^https:\/\/(?:[a-z0-9-]+\.)*(?:qlogo\.cn|qpic\.cn)\//i.test(url)) return url;
  if (/^\/uploads\/[\w.\/-]+$/i.test(url) && !url.includes('..')) return url;
  return '';
}

/** 我的团队：直推成员列表（含其累计订单数，仅汇总不下单明细，保护隐私）。
 * isMerchant：该成员已绑定为商家（商家 boundUserId 指向此用户），前端据此显示「商家」徽标。 */
function teamMembers(db, userId, { includeSharedProfile = false } = {}) {
  const merchantUserIds = new Set(db.merchants.all().map((m) => m.boundUserId).filter(Boolean).map(String));
  return db.users.where((u) => u.directUserId === String(userId))
    .map((u) => {
      const orders = db.orders.where((o) => o.userId === u.id && o.status !== 'pending_pay' && o.status !== 'cancelled');
      const shared = includeSharedProfile && u.status !== 'deleted' && teamProfileSharingStatus(db, u.id).enabled;
      const contact = includeSharedProfile && u.status !== 'deleted' ? teamContactSharingStatus(db, u.id) : { enabled: false };
      return {
        id: u.id,
        nickname: shared || !u.realnameName ? u.nickname : '',
        displayName: shared && u.realnameName ? String(u.realnameName) : displayNameOf(u),
        profileShared: shared,
        avatarUrl: shared ? shareableAvatar(u.avatarUrl) : '',
        ...(contact.enabled ? { contactPhone: contact.phone } : {}),
        isMerchant: merchantUserIds.has(String(u.id)),
        joinedAt: u.boundAt || u.createdAt, // 绑定时间（老数据无 boundAt 时回退注册时间）
        orderCount: orders.length,
        paidTotalYuan: fenToYuan(orders.reduce((s, o) => s + (o.paidFen || 0), 0)),
      };
    }).sort((a, b) => (a.joinedAt < b.joinedAt ? 1 : -1));
}

/** 推广收益明细：本人作为直推/间推角色的分佣记录 + 收益流水 */
function promotionEarnings(db, userId) {
  const uid = String(userId);
  try { financialAccounts.assertUnambiguous(db, uid); }
  catch (_) { return { commissions: [], flows: [], financialReview: true }; }
  const commissions = db.commissionRecords
    .where((c) => c.directUserId === uid || c.indirectUserId === uid)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
    .slice(0, 100)
    .map((c) => {
      const role = c.directUserId === uid ? 'direct' : 'indirect';
      const fen = (c.splitFen && c.splitFen[role]) || 0;
      return { orderId: c.orderId, role, fen, yuan: fenToYuan(fen), status: c.status, createdAt: c.createdAt };
    });
  const flows = db.earningFlows.where((f) => f.userId === uid)
    .sort((a, b) => (a.ts < b.ts ? 1 : -1)).slice(0, 100);
  return {
    commissions,
    flows: flows.map((f) => ({ ...f, yuan: fenToYuan(f.fen) })),
  };
}

// 小程序码已迁移到 domain/wxmp.js（统一配置源 + access_token/图片缓存 + 失败降级），此处不再重复实现。

/** 分享奖励记录：本人因成功邀请好友绑定而获得的贡献值流水（taskType='share'），倒序。
 *  inviteeUserId/inviteeName 为被邀请人（新绑定流水携带；历史流水无此字段时为 null）。 */
function shareRewardRecords(db, userId) {
  const uid = String(userId);
  return db.contributionFlows.where((f) => f.userId === uid && f.taskType === 'share')
    .sort((a, b) => (a.ts < b.ts ? 1 : -1))
    .map((f) => {
      const invitee = f.inviteeUserId ? db.users.get(String(f.inviteeUserId)) : null;
      return {
        id: f.id || null,
        reward: f.reward,
        date: f.date,
        ts: f.ts,
        inviteeUserId: f.inviteeUserId || null,
        inviteeName: invitee ? displayNameOf(invitee) : null,
      };
    });
}

module.exports = { TEAM_CONTACT_CONSENT_VERSION, teamContactSharingStatus, setTeamContactSharing, TEAM_PROFILE_CONSENT_VERSION, teamProfileSharingStatus, setTeamProfileSharing, bindReferral, referralProfile, teamMembers, promotionEarnings, shareRewardRecords, resolveInviter, displayNameOf, ensureInviteCode };
