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

/**
 * 收益流水展示口径（安全批6）：方向/正负号/状态文案由服务端统一下发，
 * 前端不再按 status 自行猜测（旧前端把 settle/rollback/withdraw_* 一律显示「待结算」且无正负号）。
 * direction: in 入账 / out 出账·扣减 / neutral 备忘（不改变余额，如提现已发起/已确认）；
 * signedFen 为带符号业务金额（neutral 为 0），旧 fen/yuan 保持无符号兼容。
 */
const FLOW_DISPLAY = {
  frozen: { direction: 'in', statusText: '待结算', displayStatus: 'pending_settle' },
  settle: { direction: 'in', statusText: '已结算到账', displayStatus: 'settled' },
  balance: { direction: 'in', statusText: '已到账', displayStatus: 'arrived' },
  dividend_daily: { direction: 'in', statusText: '分红到账', displayStatus: 'arrived' },
  dividend_quarter: { direction: 'in', statusText: '季度分红到账', displayStatus: 'arrived' },
  merchant_settle: { direction: 'in', statusText: '商家货款到账', displayStatus: 'arrived' },
  rollback: { direction: 'out', statusText: '退款扣回', displayStatus: 'rolled_back' },
  merchant_rollback: { direction: 'out', statusText: '退款扣回商家货款', displayStatus: 'rolled_back' },
  debt_offset: { direction: 'out', statusText: '挂账冲抵', displayStatus: 'debt_offset' },
  debt_writeoff: { direction: 'neutral', statusText: '挂账核销', displayStatus: 'debt_writeoff' },
  withdraw_freeze: { direction: 'out', statusText: '提现申请中', displayStatus: 'withdrawing' },
  withdraw_issue: { direction: 'neutral', statusText: '提现已发起', displayStatus: 'withdraw_issued' },
  withdraw_confirm: { direction: 'neutral', statusText: '已确认收款', displayStatus: 'withdraw_confirmed' },
  withdraw_done: { direction: 'neutral', statusText: '提现已全部发放', displayStatus: 'withdraw_done' },
  withdraw_reject_refund: { direction: 'in', statusText: '提现驳回退回', displayStatus: 'refunded' },
  withdraw_expire_refund: { direction: 'in', statusText: '超时退回', displayStatus: 'refunded' },
  withdraw_submit_fail_refund: { direction: 'in', statusText: '打款失败退回', displayStatus: 'refunded' },
};

function flowDisplay(f) {
  const d = FLOW_DISPLAY[f.status] || { direction: 'neutral', statusText: '收益变动', displayStatus: 'other' };
  const fen = Number.isInteger(f.fen) ? f.fen : 0;
  const signedFen = d.direction === 'in' ? fen : d.direction === 'out' ? -fen : 0;
  return {
    direction: d.direction,
    sign: d.direction === 'in' ? '+' : d.direction === 'out' ? '-' : '',
    signedFen,
    signedYuan: (signedFen / 100).toFixed(2),
    statusText: d.statusText,
    displayStatus: d.displayStatus,
  };
}

/**
 * 推广中心概览：邀请码、直推人数、推广收益汇总、绑卡状态。
 * 安全批6 聚合口径（按收益账户真值，不再按流水 status 猜）：
 * - 待结算 frozenFen = 账户 frozenFen（分佣记账 +、结算/回滚 −，正确增减；
 *   旧口径 Σ frozen 流水只增不减，结算后仍虚高）；
 * - 累计到账 earnedFen = 可提现余额 + 提现冻结 + 已确认提现 − 挂账
 *   （普通分佣 frozen→settle 入余额后全计入，团长分红直入余额同样计入；
 *   旧口径只 Σ balance 流水，普通分佣 settle 永远不计入累计）；
 * - 累计收益 totalEarnedFen = 累计到账 + 待结算（含尚未结算部分）。
 * 旧字段 earnedYuan/frozenYuan/balanceFen 保留并修正为真值，新增 *Fen 与 totalEarnedYuan。
 */
function referralProfile(db, userId) {
  const uid = String(userId);
  const directs = db.users.where((u) => u.directUserId === uid);
  let financialReview = false;
  try { financialAccounts.assertUnambiguous(db, uid); } catch (_) { financialReview = true; }
  const acc = db.earnings.get(uid) || {};
  const frozenFen = acc.frozenFen || 0;
  const confirmedFen = db.withdrawTransfers
    .where((t) => String(t.userId) === uid && t.status === 'confirmed')
    .reduce((sum, t) => sum + (t.fen || 0), 0);
  const earnedFen = Math.max(0,
    (acc.balanceFen || 0) + (acc.withdrawFrozenFen || 0) + confirmedFen - (acc.debtFen || 0));
  const totalEarnedFen = earnedFen + frozenFen;
  // 活跃直推：近 30 天有已支付订单
  const cutoff = Date.now() - 30 * 86400 * 1000;
  const activeDirects = new Set(
    db.orders.where((o) => directs.some((d) => d.id === o.userId) &&
      o.status !== 'pending_pay' && o.status !== 'cancelled' &&
      new Date(o.createdAt || o.paidAt || 0).getTime() >= cutoff).map((o) => o.userId)
  );
  const self = db.users.get(uid) || {};
  return {
    inviteCode: ensureInviteCode(db, userId),
    hasInviter: !!self.directUserId,
    directCount: directs.length,
    activeDirectCount: activeDirects.size,
    financialReview,
    earnedFen: financialReview ? null : earnedFen,
    earnedYuan: financialReview ? null : (earnedFen / 100).toFixed(2),
    frozenFen: financialReview ? null : frozenFen,
    frozenYuan: financialReview ? null : (frozenFen / 100).toFixed(2),
    totalEarnedFen: financialReview ? null : totalEarnedFen,
    totalEarnedYuan: financialReview ? null : (totalEarnedFen / 100).toFixed(2),
    balanceFen: financialReview ? null : (acc.balanceFen || 0),
    withdrawFrozenFen: financialReview ? null : (acc.withdrawFrozenFen || 0),
    dividendBalanceFen: financialReview ? null : (acc.dividendBalanceFen || 0),
    debtFen: financialReview ? null : (acc.debtFen || 0),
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
        avatarUrl: shared && require('./avatarPrivacy').hasLocalAvatar(u) ? `/api/user/team-avatar/${encodeURIComponent(u.id)}` : '',
        ...(contact.enabled ? { contactPhone: contact.phone } : {}),
        isMerchant: merchantUserIds.has(String(u.id)),
        directCount: db.users.where((x) => x.directUserId === String(u.id)).length,
        joinedAt: u.boundAt || u.createdAt, // 绑定时间（老数据无 boundAt 时回退注册时间）
        orderCount: orders.length,
        paidTotalYuan: fenToYuan(orders.reduce((s, o) => s + (o.paidFen || 0), 0)),
      };
    }).sort((a, b) => (a.joinedAt < b.joinedAt ? 1 : -1));
}

/**
 * 我的团队汇总（用户团队页）：直推/间推/全部下级人数与直推消费汇总。
 * 间推及更深层只给人数不给名单——成员的资料分享同意只对直接邀请人有效，
 * 不能因为是上上级就看到姓名/头像/手机号。环保护按已访集合判重。
 */
function teamSummary(db, userId) {
  const uid = String(userId);
  const children = new Map();
  for (const u of db.users.all()) {
    if (!u.directUserId) continue;
    const k = String(u.directUserId);
    if (!children.has(k)) children.set(k, []);
    children.get(k).push(u);
  }
  const directs = children.get(uid) || [];
  const indirects = directs.flatMap((d) => children.get(String(d.id)) || []);
  const seen = new Set([uid]);
  let frontier = directs;
  let totalTeam = 0;
  while (frontier.length) {
    const next = [];
    for (const u of frontier) {
      if (seen.has(String(u.id))) continue;
      seen.add(String(u.id));
      totalTeam += 1;
      next.push(...(children.get(String(u.id)) || []));
    }
    frontier = next;
  }
  const merchantUserIds = new Set(db.merchants.all().map((m) => m.boundUserId).filter(Boolean).map(String));
  const directIds = new Set(directs.map((d) => String(d.id)));
  let directOrderCount = 0;
  let directPaidFen = 0;
  for (const o of db.orders.all()) {
    if (!directIds.has(String(o.userId || ''))) continue;
    if (o.status === 'pending_pay' || o.status === 'cancelled') continue;
    directOrderCount += 1;
    directPaidFen += o.paidFen || 0;
  }
  return {
    directCount: directs.length,
    indirectCount: indirects.length,
    totalTeam,
    directMerchantCount: directs.filter((d) => merchantUserIds.has(String(d.id))).length,
    directOrderCount,
    directPaidFen,
    directPaidYuan: fenToYuan(directPaidFen),
  };
}

/** 推广收益明细：本人作为直推/间推角色的分佣记录 + 收益流水（带方向/正负号/状态映射，安全批6） */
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
      const disp = c.status === 'settled'
        ? { direction: 'in', sign: '+', statusText: '已结算到账', displayStatus: 'settled' }
        : c.status === 'rolled_back'
          ? { direction: 'out', sign: '-', statusText: '已回滚', displayStatus: 'rolled_back' }
          : { direction: 'in', sign: '+', statusText: '待结算', displayStatus: 'pending_settle' };
      const signedFen = disp.direction === 'out' ? -fen : fen;
      return {
        orderId: c.orderId, role, fen, yuan: fenToYuan(fen), status: c.status, createdAt: c.createdAt,
        ...disp, signedFen, signedYuan: (signedFen / 100).toFixed(2),
      };
    });
  const flows = db.earningFlows.where((f) => f.userId === uid)
    .sort((a, b) => (a.ts < b.ts ? 1 : -1)).slice(0, 100);
  return {
    commissions,
    flows: flows.map((f) => ({ ...f, yuan: fenToYuan(f.fen), ...flowDisplay(f) })),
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

module.exports = { TEAM_CONTACT_CONSENT_VERSION, teamContactSharingStatus, setTeamContactSharing, TEAM_PROFILE_CONSENT_VERSION, teamProfileSharingStatus, setTeamProfileSharing, bindReferral, referralProfile, teamMembers, teamSummary, promotionEarnings, shareRewardRecords, resolveInviter, displayNameOf, ensureInviteCode, maskRealName, flowDisplay, FLOW_DISPLAY };
