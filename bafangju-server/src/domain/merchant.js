'use strict';
const financialAccounts = require('./financialAccounts');
/**
 * 商家（异业联盟）域逻辑（V3.3 §5 商家端 / §8 广告体系）—— 合规要点：
 * - 商家券核销幂等（一券一核销，重复核销报错并返回原记录）；
 * - 广告位投放费用属平台真实广告收益：划入储备专户（source=ad_revenue），计入商家广告贡献；
 * - 广告费用与用户货款、分佣资金严格分账。
 */
const crypto = require('crypto');
const quarter = require('./quarter');
const ad = require('./ad');
const adminAuth = require('./adminAuth');
const promotion = require('./promotion');
const { audit } = require('../store');
const bizdate = require('./bizdate');

/**
 * 门店坐标归一化：小程序未选点时 JSON 里显式传 null / ''，
 * Number(null) === 0 会被误判成合法坐标 (0,0)，进而让后台审核列表显示「已选点 0.0000,0.0000」、
 * 建档商家带着几内亚湾坐标。先判空再转数值，并做经纬度范围校验。
 */
function toCoord(v, min, max) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

/**
 * 商家登录（V3.8）：账号 + 密码（scrypt 摘要，永不存明文）。
 * - 不再"输入名称即登录"，也不自动注册（必须经入驻审核 / 后台建档）；
 * - 密码错误统一提示"账号或密码错误"，不暴露账号是否存在；
 * - 停用商家直接拒绝；每次登录签发新 token，旧 token 立即失效。
 */
function merchantLogin(db, { username, password }) {
  const key = String(username || '').trim();
  if (!key || !password) throw new Error('请输入商家账号与密码');
  const exist = db.merchants.where((m) => m.username === key || m.name === key)[0];
  if (!exist) throw new Error('账号或密码错误');
  if (exist.status === 'disabled') throw new Error('商家已被停用，请联系平台管理员');
  const ok = !!exist.passwordHash && adminAuth.verifyPassword(password, exist.passwordHash);
  if (!ok) {
    audit(db, `merchant:${exist.id}`, 'merchant.login_failed', { username: key });
    throw new Error('账号或密码错误');
  }
  const token = crypto.randomBytes(24).toString('hex');
  db.merchants.update(exist.id, { token, lastLoginAt: new Date().toISOString() });
  audit(db, exist.id, 'merchant.login', { username: exist.username || exist.name });
  return { merchant: db.merchants.get(exist.id), replay: true };
}

/** token -> 商家（鉴权中间件用） */
function merchantByToken(db, token) {
  if (!token) return null;
  return db.merchants.where((m) => m.token === token)[0] || null;
}

/** 商家退出：轮换 token，当前及复用该 token 的会话立即失效（不依赖客户端清 storage） */
function merchantLogout(db, token) {
  const m = merchantByToken(db, token);
  if (!m) return false;
  m.token = crypto.randomBytes(24).toString('hex');
  audit(db, m.id, 'merchant.logout', {});
  return true;
}

/** 发放商家券（平台/商家操作）；券码唯一 */
function issueCoupon(db, { merchantId, title, amountOffFen, minSpendFen, code, validUntil }) {
  if (db.coupons.where((c) => c.code === code).length > 0) throw new Error('券码已存在');
  return db.coupons.insert({
    merchantId, title, amountOffFen, minSpendFen: minSpendFen || 0, code,
    status: 'valid', // valid -> used | expired
    validUntil: validUntil || null,
    createdAt: new Date().toISOString(),
  });
}

/** 核销商家券：幂等（同券重复核销返回首次结果）；核销须校验有效期与最低消费 */
function verifyCoupon(db, { code, merchantId, orderId, minSpendFen = 0 }) {
  const coupon = db.coupons.where((c) => c.code === code)[0];
  if (!coupon) throw new Error('券不存在');
  if (coupon.merchantId !== merchantId) throw new Error('券不属于当前商家');
  const dup = db.couponRedemptions.where((r) => r.code === code)[0];
  if (dup) return { redemption: dup, replay: true };
  if (coupon.status !== 'valid') throw new Error('券状态不可核销');
  if (coupon.validUntil && Date.now() > new Date(coupon.validUntil).getTime()) throw new Error('券已过期');
  if (minSpendFen < coupon.minSpendFen) throw new Error(`未满足最低消费 ${coupon.minSpendFen} 分`);
  const redemption = db.couponRedemptions.insert({
    couponId: coupon.id, code, merchantId, orderId: orderId || null,
    amountOffFen: coupon.amountOffFen, ts: new Date().toISOString(),
  });
  db.coupons.update(coupon.id, { status: 'used' });
  audit(db, merchantId, 'coupon.verify', { code, orderId });
  return { redemption, replay: false };
}

/**
 * 商家广告位投放（V3.7）：提交素材 → 待平台审核 → 通过后开始计算档期并展示。
 * 费用在下单时确认（划入储备专户 + 计入平台留存 + 广告贡献），审核只影响展示。
 */
function bookAdSlot(db, {
  slotId, merchantId, days, title, imageUrl, targetType = 'none', targetId, feeFen, ref,
}) {
  const slot = db.adSlots.get(slotId);
  if (!slot || slot.status !== 'available') throw new Error('广告位不可投放');
  if (!title || String(title).trim().length < 2) throw new Error('请填写广告标题（至少 2 字）');
  const d = Number(days);
  if (!Number.isInteger(d) || d <= 0) throw new Error('投放天数非法');
  const minDays = Number(slot.minDays) || 1;
  if (d % minDays !== 0) throw new Error(`投放天数须为 ${minDays} 的整数倍`);
  // 价格由服务端按档期计算，不信任前端传入的 feeFen（V3.4 修正 D9：原先前端可把 3000 元改成 1 分）
  const fee = Math.round(Number(slot.feePerCycleFen) * (d / minDays));
  if (!Number.isInteger(fee) || fee <= 0) throw new Error('广告位尚未定价，请联系平台运营');
  // targetType: none | product | merchant（V3.22：补齐 merchant，用户端首页已有该跳转分支，
  // 但此前服务端会强制降级为 none，导致"点击广告跳商家详情页"永远不生效）。
  const tType = ['product', 'merchant', 'none'].includes(targetType) ? targetType : 'none';
  let tId = '';
  if (tType === 'product') {
    tId = String(targetId || '').trim().slice(0, 40);
    if (!tId) throw new Error('请选择要跳转的商品');
    if (!db.products.get(tId)) throw new Error('跳转商品不存在');
  } else if (tType === 'merchant') {
    // 只允许跳转到当前投放商家自己的主页，忽略前端传入的 targetId，防止给他人店铺引流
    tId = String(merchantId);
    const m = db.merchants.get(tId);
    if (!m || m.status !== 'active') throw new Error('跳转商家不存在或已停用');
  }
  const booking = db.adBookings.insert({
    slotId, merchantId, days: d, feeFen: fee, ref: ref || null,
    status: 'active',
    reviewStatus: 'pending', // pending | approved | rejected；通过后才开始计算档期
    title: String(title).trim().slice(0, 40),
    imageUrl: ad.sanitizeImage(imageUrl),
    targetType: tType,
    targetId: tId,
    impressionCount: 0,
    clickCount: 0,
    createdAt: new Date().toISOString(),
    startAt: null,
    endAt: null,
    clientFeeFen: Number.isInteger(feeFen) ? feeFen : null, // 留痕前端报价，便于核对篡改
  });
  db.adSlots.update(slotId, { status: 'occupied' });
  // 广告收益划入储备专户（白名单来源 ad_revenue）
  quarter.reserveDeposit(db, { source: 'ad_revenue', fen: fee, ref: `ad_booking:${booking.id}` });
  // 平台留存台账：广告收益计入平台真实收益（储备专户是其中"专用于季度分红"的子账）
  db.platformFlows.insert({ direction: 'in', type: 'ad_revenue', orderId: booking.id, fen: fee, ts: new Date().toISOString() });
  // 广告贡献记录（季度分红"广告贡献门槛"核算数据源）
  db.contributionFlows.insert({ userId: merchantId, taskType: 'ad_booking', reward: 0, fen: fee, date: bizdate.today(), ts: new Date().toISOString() });
  audit(db, merchantId, 'ad.book', {
    slotId, days: d, feeFen: fee, title: booking.title, imageUrl: booking.imageUrl,
    targetType: tType, targetId: tId, clientFeeFen: booking.clientFeeFen,
  });
  return booking;
}

/**
 * 广告档期到期释放（V3.4 修正 D8）+ 待审核超时释放（V3.7）：
 * 到期未续投、或提交后长期未审核的投放，把广告位放回"可投放"。
 */
function releaseExpiredAdSlots(db, { now = Date.now(), pendingHours = 72 } = {}) {
  const released = [];
  for (const b of db.adBookings.where((x) => x.status === 'active')) {
    // 待审核超时：自动驳回并释放，避免占位不投放
    if ((b.reviewStatus || 'approved') === 'pending') {
      const created = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      if (created && created + Math.max(1, Number(pendingHours) || 72) * 3600000 <= now) {
        db.adBookings.update(b.id, { status: 'rejected', reviewStatus: 'rejected', reviewNote: '超时未审核，系统自动释放' });
        const slot = db.adSlots.get(b.slotId);
        if (slot && slot.status === 'occupied') db.adSlots.update(b.slotId, { status: 'available' });
        released.push(b.id);
      }
      continue;
    }
    if (!b.endAt) continue;
    if (new Date(b.endAt).getTime() > now) continue;
    db.adBookings.update(b.id, { status: 'expired' });
    // 额度制轮播（V4.3）：到期把冻结额度结转为已消耗（幂等；旧商家自助订单无 billingMode，不受影响）
    require('./adCenter').settleSlotQuota(db, b.id);
    const slot = db.adSlots.get(b.slotId);
    if (slot && slot.status === 'occupied') db.adSlots.update(b.slotId, { status: 'available' });
    released.push(b.id);
  }
  if (released.length > 0) audit(db, 'system', 'ad.release_expired', { count: released.length });
  return released;
}

// ---------- 商家绑定用户账号（商家必须先是用户：商家介绍的用户进其推广团队可见） ----------

/**
 * 解析「用户标识」→ 用户行：支持 6 位邀请码 / 用户 ID（复用推广域解析），
 * 或 11 位手机号（匹配用户 phone / mobile 字段）。找不到返回 null。
 */
function resolveUserRef(db, ref) {
  const raw = String(ref || '').trim();
  if (!raw) return null;
  const byCodeOrId = promotion.resolveInviter(db, raw);
  if (byCodeOrId) return byCodeOrId;
  if (/^1\d{10}$/.test(raw)) {
    return db.users.where((u) => String(u.phone || '') === raw || String(u.mobile || '') === raw)[0] || null;
  }
  return null;
}

/** 绑定前的双向唯一性校验：一个用户最多绑一个商家，一个商家最多绑一个用户 */
function assertBindable(db, merchantId, userId) {
  const m = db.merchants.get(String(merchantId));
  if (!m) throw new Error('商家不存在');
  const u = db.users.get(String(userId));
  if (!u || u.status === 'deleted') throw new Error('用户不存在或已注销');
  if (m.boundUserId && String(m.boundUserId) !== String(userId)) {
    throw new Error('该商家已绑定其他用户账号，不能重复绑定');
  }
  const other = db.merchants.where((x) => String(x.boundUserId || '') === String(userId) && x.id !== m.id)[0];
  if (other) throw new Error('该用户账号已绑定其他商家，不能重复绑定');
  return { merchant: m, user: u };
}

/**
 * 商家绑定用户账号：只写 boundUserId 关联字段，不动任何资金/分佣逻辑。
 * 同一对（商家,用户）重复绑定视为幂等成功；绑到不同用户/不同商家直接报错拦截。
 */
function bindMerchantUser(db, { merchantId, userId, operator = 'merchant' }) {
  const { merchant: m, user: u } = assertBindable(db, merchantId, userId);
  if (String(m.boundUserId || '') === String(u.id)) return { merchant: m, user: u, replay: true };
  db.merchants.update(m.id, { boundUserId: String(u.id), boundUserAt: new Date().toISOString() });
  audit(db, operator, 'merchant.bind_user', { merchantId: m.id, userId: String(u.id) });
  return { merchant: db.merchants.get(m.id), user: u, replay: false };
}

/**
 * 超管解绑商家绑定用户（推广关系升级第一批，仅总账号经路由层拦截）：
 * 只清 boundUserId 关联字段，不转移商家余额/冻结/挂账，不动任何资金与分佣；
 * 解绑后商家可绑新用户、原用户可绑其他商家（换绑 = 解绑 + bindMerchantUser）。
 * reason 必填，写审计 merchant.admin_unbind_user。
 */
function adminUnbindMerchantUser(db, { merchantId, reason, operator = 'admin', operatorId } = {}) {
  const r = String(reason || '').trim();
  if (!r) throw new Error('改动原因必填');
  const m = db.merchants.get(String(merchantId || ''));
  if (!m) throw new Error('商家不存在');
  if (!m.boundUserId) throw new Error('该商家当前未绑定用户，无需解绑');
  const oldUserId = String(m.boundUserId);
  db.merchants.update(m.id, { boundUserId: null, boundUserAt: null });
  const actor = operatorId != null && String(operatorId) !== ''
    ? { id: String(operatorId), name: String(operator || '') }
    : String(operator || 'admin');
  audit(db, actor, 'merchant.admin_unbind_user', {
    merchantId: m.id, userId: oldUserId, reason: r.slice(0, 200),
    operator: String(operator || ''),
    impact: '仅解除商家与用户账号的关联；不转移商家余额/冻结/挂账，不影响已产生订单与佣金',
  });
  return { merchant: db.merchants.get(m.id), oldUserId };
}

/** 商家已绑定用户的安全展示信息（脱敏展示名口径与用户端团队一致，不下发实名全名） */
function merchantBoundUserInfo(db, merchantRow) {
  const uid = merchantRow && merchantRow.boundUserId ? String(merchantRow.boundUserId) : '';
  if (!uid) return { bound: false, userId: null, displayName: null, inviteCode: null };
  const u = db.users.get(uid);
  if (!u) return { bound: false, userId: uid, displayName: null, inviteCode: null };
  return {
    bound: true,
    userId: uid,
    displayName: promotion.displayNameOf(u),
    inviteCode: promotion.ensureInviteCode(db, uid),
  };
}

// ---------- 管理后台商家管理（建档 / 启停 / 重置 token） ----------

/**
 * 解析管理员交付给商家的初始密码。
 * - 未指定：生成随机密码，仅本次返回；
 * - 显式指定：非生产至少 8 位，生产执行强口令策略，禁止 6 位弱口令绕过首次改密；
 * - 无论是否自动生成，都标记 mustChangePassword，生产下改密前不得经营。
 */
function resolveInitialPassword(password) {
  const supplied = password !== undefined && password !== null && String(password).length > 0;
  if (!supplied) {
    return { pwd: crypto.randomBytes(6).toString('base64url'), generated: true };
  }
  const pwd = String(password);
  if (String(process.env.NODE_ENV || '').toLowerCase() === 'production') {
    adminAuth.assertPasswordPolicy(pwd);
  } else if (pwd.length < 8) {
    throw new Error('初始密码至少 8 位');
  }
  return { pwd, generated: false };
}


// ---------- 平台后台商家完整编辑（PR1：对齐商品管理，弹窗新增/编辑共用一套字段） ----------

/** 后台可编辑白名单：普通资料 + 资质字段。账户/资金字段（username/password/token/status/
 * boundUserId/收款微信/余额）不在此列，继续走各自专用接口与权限分级，update 传入一律忽略。 */
const ADMIN_MERCHANT_EDITABLE = ['name', 'contact', 'category', 'address', 'lat', 'lng',
  'phone', 'intro', 'businessHours', 'coverUrl', 'galleryUrls', 'licenseImgUrl', 'shopImgUrl'];

/** 门店相册归一化：最多 9 张、只接受站内公开上传路径、去重保序（顺序即展示顺序，可排序移除） */
const GALLERY_MAX = 9;
function sanitizeGalleryUrls(v) {
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) throw new Error('门店相册格式不正确');
  const out = [];
  for (const item of v) {
    const u = String(item || '').trim();
    if (!u) continue;
    if (!/^\/uploads\/[A-Za-z0-9._-]+$/.test(u)) throw new Error('相册图片地址不合法，请重新上传');
    if (!out.includes(u)) out.push(u);
  }
  if (out.length > GALLERY_MAX) throw new Error(`门店相册最多 ${GALLERY_MAX} 张`);
  return out;
}
function galleryOf(m) {
  return Array.isArray(m && m.galleryUrls) ? m.galleryUrls.filter((u) => typeof u === 'string' && u) : [];
}

/**
 * 归一化 + 校验后台商家字段（建档与编辑共用，口径与商家自助 updateShopProfile 一致）。
 * 只处理 input 中实际出现的键（undefined 跳过），返回可直接落库的 patch。
 * 坐标：lat/lng 成对处理——两者都空 = 清除选点；只给一个或越界直接报错，避免半个坐标。
 * 证照：只接受站内上传路径（公开或私有目录），杜绝外链混入；门头照只接受公开目录。
 */
function sanitizeAdminMerchantFields(input) {
  const patch = {};
  const has = (k) => input[k] !== undefined;
  if (has('name')) {
    const v = String(input.name || '').trim();
    if (v.length < 2) throw new Error('商家名称必填（至少 2 字）');
    patch.name = v.slice(0, 60);
  }
  if (has('contact')) patch.contact = String(input.contact || '').trim().slice(0, 60);
  if (has('category')) patch.category = String(input.category || '').trim().slice(0, 30);
  if (has('address')) {
    const v = String(input.address || '').trim();
    if (v.length > 100) throw new Error('门店地址最多 100 字');
    patch.address = v;
  }
  if (has('lat') || has('lng')) {
    const la = toCoord(input.lat, -90, 90);
    const ln = toCoord(input.lng, -180, 180);
    const empty = (v) => v === null || v === undefined || v === '';
    if (empty(input.lat) && empty(input.lng)) { patch.lat = null; patch.lng = null; }
    else if (la == null || ln == null) throw new Error('门店坐标不合法，请填写完整经纬度或两者留空');
    else { patch.lat = la; patch.lng = ln; }
  }
  if (has('phone')) {
    const v = String(input.phone || '').trim();
    if (v && !/^[0-9+\-\s()]{6,20}$/.test(v)) throw new Error('联系电话格式不正确');
    patch.phone = v;
  }
  if (has('intro')) {
    const v = String(input.intro || '').trim();
    if (v.length > 120) throw new Error('门店简介最多 120 字');
    patch.intro = v;
  }
  if (has('businessHours')) {
    const v = String(input.businessHours || '').trim();
    if (v && !/^([01]\d|2[0-3]):[0-5]\d\s*-\s*([01]\d|2[0-3]):[0-5]\d$/.test(v)) {
      throw new Error('营业时间格式应为 09:00-21:00');
    }
    if (v) {
      const [a, b] = v.split('-').map((x) => x.trim());
      if (a === b) throw new Error('营业开始与结束时间不能相同');
    }
    patch.businessHours = v;
  }
  if (has('coverUrl')) {
    const v = String(input.coverUrl || '').trim();
    if (v && !/^\/uploads\/[A-Za-z0-9._-]+$/.test(v)) throw new Error('门头照地址不合法，请重新上传');
    patch.coverUrl = v;
  }
  if (has('galleryUrls')) patch.galleryUrls = sanitizeGalleryUrls(input.galleryUrls);
  for (const k of ['licenseImgUrl', 'shopImgUrl']) {
    if (!has(k)) continue;
    const v = String(input[k] || '').trim();
    if (v && !/^\/(uploads|uploads-private)\/[\w\-.]+$/.test(v)) {
      throw new Error('证照照片地址非法（须为站内上传路径）');
    }
    patch[k] = v;
  }
  return patch;
}

/**
 * 平台后台编辑商家全部资料（名称/联系人/类目/地址坐标/电话/简介/营业时间/门头照/证照）。
 * - 白名单外字段（账号、状态、绑定、资金等）忽略，不在此接口变更；
 * - 名称唯一性校验（排除自身）；改名同步入驻申请表关联行，避免「入驻资料」按旧名失联；
 * - 审计记录每个变更字段的旧→新值。
 */
function adminUpdateMerchant(db, input = {}) {
  const m = db.merchants.get(String(input.merchantId || input.id || ''));
  if (!m) throw new Error('商家不存在');
  const patch = sanitizeAdminMerchantFields(input);
  if (!Object.keys(patch).length) throw new Error('没有需要更新的内容');
  if (patch.name && patch.name !== m.name
    && db.merchants.where((x) => x.name === patch.name && x.id !== m.id).length > 0) {
    throw new Error('商家名称已存在');
  }
  const changes = {};
  for (const [k, v] of Object.entries(patch)) {
    const old = k === 'galleryUrls' ? galleryOf(m)
      : m[k] == null ? (k === 'lat' || k === 'lng' ? null : '') : m[k];
    const same = Array.isArray(v) ? JSON.stringify(old) === JSON.stringify(v) : old === v;
    if (!same) changes[k] = { from: old, to: v };
  }
  if (!Object.keys(changes).length) return { merchant: m, changed: [] };
  const oldName = m.name;
  patch.profileUpdatedAt = new Date().toISOString();
  db.merchants.update(m.id, patch);
  if (changes.name) {
    for (const a of db.merchantApplications.all()) {
      if (a.merchantId === m.id || (a.status === 'approved' && a.name === oldName)) {
        db.merchantApplications.update(a.id, { name: patch.name });
      }
    }
  }
  audit(db, input.operator || 'admin', 'merchant.update', {
    merchantId: m.id, name: patch.name || oldName, changes,
  });
  return { merchant: db.merchants.get(m.id), changed: Object.keys(changes) };
}

/**
 * 管理员建档商家（V3.8）：同时创建登录账号（默认=商家名称）与密码（scrypt 摘要）。
 * 初始密码仅在本次返回，请管理员转交商家并提示登录后修改。
 * lat/lng：门店坐标（附近商家功能数据源），缺省不写。
 * @returns {{merchant:object, initialPassword:string}}
 */
function adminCreateMerchant(db, { name, contact, username, password, category, address, lat, lng, phone, intro, businessHours, coverUrl, galleryUrls, licenseImgUrl, shopImgUrl, boundUserRef, operator = 'admin' }) {
  // 电商商家资料共用同一套校验；本地生活优惠不属于本账户域。
  const fields = sanitizeAdminMerchantFields({ name, contact, category, address, lat, lng, phone, intro, businessHours, coverUrl, galleryUrls, licenseImgUrl, shopImgUrl });
  name = fields.name;
  if (db.merchants.where((m) => m.name === name).length > 0) throw new Error('商家名称已存在');
  const uname = String(username || name).trim();
  if (!uname) throw new Error('商家账号必填');
  if (db.merchants.where((m) => m.username === uname).length > 0) throw new Error('商家账号已存在');
  // 可选绑定用户账号（邀请码/用户ID/手机号）：先解析并校验唯一性，标识无效则整单失败、不建档
  let boundUser = null;
  if (boundUserRef !== undefined && boundUserRef !== null && String(boundUserRef).trim()) {
    boundUser = resolveUserRef(db, boundUserRef);
    if (!boundUser) throw new Error('绑定用户不存在（请核对邀请码/用户ID/手机号）');
    if (boundUser.status === 'deleted') throw new Error('绑定用户已注销');
    if (db.merchants.where((x) => String(x.boundUserId || '') === String(boundUser.id)).length > 0) {
      throw new Error('该用户账号已绑定其他商家，不能重复绑定');
    }
  }
  const initial = resolveInitialPassword(password);
  const token = crypto.randomBytes(24).toString('hex');
  const m = db.merchants.insert({
    name, contact: fields.contact || '', status: 'active', token,
    username: uname,
    category: fields.category || '',
    address: fields.address || '',
    lat: fields.lat == null ? null : fields.lat,
    lng: fields.lng == null ? null : fields.lng,
    phone: fields.phone || '',
    intro: fields.intro || '',
    businessHours: fields.businessHours || '',
    coverUrl: fields.coverUrl || '',
    galleryUrls: fields.galleryUrls || [],
    licenseImgUrl: fields.licenseImgUrl || '',
    shopImgUrl: fields.shopImgUrl || '',
    passwordHash: adminAuth.hashPassword(initial.pwd),
    mustChangePassword: true,
    boundUserId: boundUser ? String(boundUser.id) : null,
    boundUserAt: boundUser ? new Date().toISOString() : null,
    createdAt: new Date().toISOString(), createdBy: operator,
  });
  audit(db, operator, 'merchant.create', {
    merchantId: m.id, name, username: uname, generatedPassword: initial.generated,
    boundUserId: boundUser ? String(boundUser.id) : null,
  });
  return { merchant: m, initialPassword: initial.pwd };
}

/** 重置商家密码（V3.8）：旧 token 立即失效，需重新登录；返回新密码仅本次展示 */
function adminResetMerchantPassword(db, { merchantId, password, operator = 'admin' }) {
  const m = db.merchants.get(String(merchantId));
  if (!m) throw new Error('商家不存在');
  const initial = resolveInitialPassword(password);
  m.passwordHash = adminAuth.hashPassword(initial.pwd);
  m.mustChangePassword = true;
  m.token = crypto.randomBytes(24).toString('hex'); // 改密即踢下线
  audit(db, operator, 'merchant.reset_password', { merchantId: m.id, name: m.name, generatedPassword: initial.generated });
  return { merchant: m, initialPassword: initial.pwd };
}

/**
 * 商家自助改密（V3.22）：校验旧口令 → 写新摘要 → 清除"须改初始密码"标记 → 轮换 token 强制重新登录。
 * 此前登录页提示"请联系平台管理员重置为个人密码"，但商家端没有任何自助改密接口，
 * 提示与能力不一致、初始密码无法自行更换；补齐该闭环。
 */
function merchantChangePassword(db, { merchantId, oldPassword, newPassword }) {
  const m = db.merchants.get(String(merchantId));
  if (!m) throw new Error('商家不存在');
  if (!m.passwordHash || !adminAuth.verifyPassword(oldPassword, m.passwordHash)) throw new Error('原密码错误');
  const pwd = String(newPassword || '');
  if (pwd.length < 8) throw new Error('新密码至少 8 位');
  // 生产环境沿用管理员口令强度基线（长度大于 10 位且含字母与数字）
  if (String(process.env.NODE_ENV || '').toLowerCase() === 'production') adminAuth.assertPasswordPolicy(pwd);
  m.passwordHash = adminAuth.hashPassword(pwd);
  m.mustChangePassword = false;
  m.token = crypto.randomBytes(24).toString('hex'); // 旧 token 立即失效，需重新登录
  audit(db, m.id, 'merchant.change_password', { merchantId: m.id });
  return m;
}

/**
 * 商家入驻申请（V3.3 §5 人工审核入驻）：提交资质材料，pending_review -> approved | rejected。
 * 审核通过自动建档发初始 token；同名称待审/在营不可重复提交。
 * lat/lng：门店地图选点坐标（附近商家功能用），选填但强烈建议（附近列表只展示已选点商家）。
 */
function submitEntryApplication(db, {
  name, contact, phone, category, address, licenseImgUrl, shopImgUrl, remark, lat, lng,
}) {
  if (!name || String(name).trim().length < 2) throw new Error('商家名称必填（至少 2 字）');
  if (!contact) throw new Error('联系人必填');
  if (!phone || !/^1\d{10}$/.test(String(phone))) throw new Error('手机号格式不正确');
  if (!category) throw new Error('经营类目必填');
  if (!address) throw new Error('门店地址必填');
  if (!licenseImgUrl) throw new Error('营业执照照片必传');
  // 证照地址必须是站内上传路径（P0-3）：杜绝外站图片/任意 URL 混入审核页
  if (!/^\/(uploads|uploads-private)\/[\w\-.]+$/.test(String(licenseImgUrl))) throw new Error('营业执照照片地址非法（须为站内上传路径）');
  if (shopImgUrl && !/^\/(uploads|uploads-private)\/[\w\-.]+$/.test(String(shopImgUrl))) throw new Error('门店照片地址非法（须为站内上传路径）');
  name = String(name).trim();
  if (db.merchants.where((m) => m.name === name).length > 0) throw new Error('该名称已入驻，请更换名称');
  if (db.merchantApplications.where((a) => a.name === name && a.status === 'pending_review').length > 0) {
    throw new Error('该名称已有审核中的申请，请勿重复提交');
  }
  const app = db.merchantApplications.insert({
    name, contact, phone, category,
    address: String(address).slice(0, 200),
    licenseImgUrl, shopImgUrl: shopImgUrl || '',
    lat: toCoord(lat, -90, 90),
    lng: toCoord(lng, -180, 180),
    remark: String(remark || '').slice(0, 300),
    status: 'pending_review', // -> approved | rejected
    appliedAt: new Date().toISOString(),
  });
  audit(db, `merchant-apply:${name}`, 'merchant.entry_apply', { applicationId: app.id, category });
  return app;
}

/** 审核入驻申请：通过自动建档（返回初始 token，仅展示一次）；驳回须给原因。
 * boundUserRef 可选：审核通过时一并绑定用户账号（邀请码/用户ID/手机号）。 */
function reviewEntryApplication(db, { applicationId, approved, reason, boundUserRef, operator }) {
  const a = db.merchantApplications.get(String(applicationId));
  if (!a) throw new Error('申请不存在');
  if (a.status !== 'pending_review') throw new Error('该申请已处理');
  if (!approved && !reason) throw new Error('驳回必须填写原因');
  // 资质变更申请（PR2）：与入驻申请共用审核区，通过才落库到商家档案，驳回旧资料继续展示
  if (a.type === 'profile_change') return reviewProfileChange(db, a, { approved, reason, operator });
  if (approved && db.merchants.where((m) => m.name === a.name).length > 0) throw new Error('商家名称已存在，无法通过');
  // 绑定用户标识先校验再改申请状态：标识无效时申请保持待审，不被卡在 approved 无商家状态
  if (approved && boundUserRef !== undefined && boundUserRef !== null && String(boundUserRef).trim()) {
    const bu = resolveUserRef(db, boundUserRef);
    if (!bu) throw new Error('绑定用户不存在（请核对邀请码/用户ID/手机号）');
    if (bu.status === 'deleted') throw new Error('绑定用户已注销');
    if (db.merchants.where((x) => String(x.boundUserId || '') === String(bu.id)).length > 0) {
      throw new Error('该用户账号已绑定其他商家，不能重复绑定');
    }
  }
  a.status = approved ? 'approved' : 'rejected';
  a.reviewReason = reason || '';
  a.reviewedAt = new Date().toISOString();
  a.reviewedBy = operator || 'admin';
  let merchantRow = null;
  let initialPassword = null;
  if (approved) {
    // 建档时透传门店坐标与类目（附近商家功能数据源）
    const created = adminCreateMerchant(db, {
      name: a.name, contact: `${a.contact} ${a.phone}`,
      category: a.category, address: a.address, lat: a.lat, lng: a.lng,
      phone: a.phone || '', licenseImgUrl: a.licenseImgUrl || '', shopImgUrl: a.shopImgUrl || '',
      boundUserRef,
      operator: operator || 'admin',
    });
    merchantRow = created.merchant;
    initialPassword = created.initialPassword;
    a.merchantId = merchantRow.id;
  }
  audit(db, operator || 'admin', approved ? 'merchant.entry_approved' : 'merchant.entry_rejected', {
    applicationId: a.id, name: a.name, reason: a.reviewReason, merchantId: a.merchantId || null,
  });
  return { application: a, merchant: merchantRow, initialPassword };
}


// ---------- 商家资质变更申请（PR2：名称/证照/类目/地址坐标/联系人，平台审核后生效） ----------

/** 资质字段：商家不能自助即时改，必须提交变更申请、平台审核通过才落库 */
const PROFILE_CHANGE_FIELDS = ['name', 'contact', 'category', 'address', 'lat', 'lng', 'licenseImgUrl', 'shopImgUrl'];

/** 商家当前待审的资质变更（同一商家同时只允许一单待审，避免审核口径打架） */
function pendingProfileChange(db, merchantId) {
  return db.merchantApplications.where((a) => a.type === 'profile_change'
    && String(a.merchantId) === String(merchantId) && a.status === 'pending_review')[0] || null;
}

/** 商家最近一单资质变更（供商家端看审核进度/驳回原因） */
function latestProfileChange(db, merchantId) {
  const list = db.merchantApplications.where((a) => a.type === 'profile_change'
    && String(a.merchantId) === String(merchantId))
    .sort((x, y) => String(x.appliedAt || '').localeCompare(String(y.appliedAt || '')));
  return list[list.length - 1] || null;
}

/** 商家端安全视图：只回状态与变更字段名，证照原图 URL 不下发 */
function profileChangeView(a) {
  if (!a) return null;
  return {
    id: a.id, status: a.status, appliedAt: a.appliedAt || null,
    reviewedAt: a.reviewedAt || null, reviewReason: a.reviewReason || '',
    fields: Object.keys(a.changes || {}),
    licenseSubmitted: !!(a.changes && a.changes.licenseImgUrl),
    shopSubmitted: !!(a.changes && a.changes.shopImgUrl),
  };
}

/**
 * 商家提交资质变更：只收白名单字段、只存与现值不同的项；
 * 名称唯一性提交时先查（审核通过时再查一次，防期间被占用）；
 * 审核期间商家档案不动，用户端继续展示旧资料。
 */
function submitProfileChange(db, { merchantId, changes = {}, remark, operator } = {}) {
  const m = db.merchants.get(String(merchantId));
  if (!m) throw new Error('商家不存在');
  if (m.status === 'disabled') throw new Error('商家已被停用，请联系平台管理员');
  if (pendingProfileChange(db, m.id)) throw new Error('已有待审核的资料变更，请等平台处理后再提交');
  const input = {};
  for (const k of PROFILE_CHANGE_FIELDS) if (changes[k] !== undefined) input[k] = changes[k];
  const patch = sanitizeAdminMerchantFields(input);
  const diff = {};
  for (const [k, v] of Object.entries(patch)) {
    const old = m[k] == null ? (k === 'lat' || k === 'lng' ? null : '') : m[k];
    if (old !== v) diff[k] = v;
  }
  if (!Object.keys(diff).length) throw new Error('没有需要变更的资质内容');
  if (diff.name && db.merchants.where((x) => x.name === diff.name && x.id !== m.id).length > 0) {
    throw new Error('商家名称已存在');
  }
  if (diff.name && db.merchantApplications.where((x) => x.type !== 'profile_change'
    && x.name === diff.name && x.status === 'pending_review').length > 0) {
    throw new Error('该名称已有审核中的入驻申请');
  }
  const app = db.merchantApplications.insert({
    type: 'profile_change',
    merchantId: m.id,
    name: m.name, // 审核区按现名展示；拟改名在 changes.name
    contact: m.contact || '', phone: m.phone || '', category: m.category || '',
    address: m.address || '', lat: m.lat == null ? null : m.lat, lng: m.lng == null ? null : m.lng,
    licenseImgUrl: diff.licenseImgUrl || '', shopImgUrl: diff.shopImgUrl || '',
    changes: diff,
    remark: String(remark || '').slice(0, 300),
    status: 'pending_review',
    appliedAt: new Date().toISOString(),
  });
  audit(db, operator || `merchant:${m.id}`, 'merchant.profile_change_apply', {
    applicationId: app.id, merchantId: m.id, fields: Object.keys(diff),
  });
  return app;
}

/** 审核资质变更：通过走后台编辑同口径落库（白名单/唯一性/改名同步/审计），驳回须给原因 */
function reviewProfileChange(db, a, { approved, reason, operator }) {
  const m = db.merchants.get(String(a.merchantId));
  if (!m) throw new Error('商家不存在');
  let changed = [];
  if (approved) {
    // 先落库再改申请状态：名称被占用等校验失败时申请保持待审，可驳回或等商家重提
    const r = adminUpdateMerchant(db, {
      merchantId: m.id, ...(a.changes || {}), operator: operator || 'admin',
    });
    changed = r.changed;
  }
  a.status = approved ? 'approved' : 'rejected';
  a.reviewReason = reason || '';
  a.reviewedAt = new Date().toISOString();
  a.reviewedBy = operator || 'admin';
  if (approved && a.changes && a.changes.name) a.name = a.changes.name;
  audit(db, operator || 'admin', approved ? 'merchant.profile_change_approved' : 'merchant.profile_change_rejected', {
    applicationId: a.id, merchantId: m.id, reason: a.reviewReason, changed,
  });
  return { application: a, merchant: db.merchants.get(m.id), initialPassword: null, changed };
}

function listEntryApplications(db, status) {
  const list = [...db.merchantApplications.all()]
    .sort((x, y) => (x.appliedAt < y.appliedAt ? 1 : -1));
  return status ? list.filter((a) => a.status === status) : list;
}

/** 启用/停用商家：停用后登录与既有 token 全部失效（接口层拦截） */function adminSetMerchantStatus(db, { merchantId, status, operator = 'admin' }) {
  const m = db.merchants.get(merchantId);
  if (!m) throw new Error('商家不存在');
  if (!['active', 'disabled'].includes(status)) throw new Error('status 只能为 active/disabled');
  m.status = status;
  audit(db, operator, 'merchant.status', { merchantId, name: m.name, to: status });
  return m;
}

/** 重置商家 token：旧 token 立即失效，返回新 token（仅本次展示） */
function adminResetMerchantToken(db, { merchantId, operator = 'admin' }) {
  const m = db.merchants.get(merchantId);
  if (!m) throw new Error('商家不存在');
  m.token = crypto.randomBytes(24).toString('hex');
  audit(db, operator, 'merchant.reset_token', { merchantId, name: m.name });
  return m;
}

/** 商家管理列表（含收益余额与收款绑定状态）。filters（PR3）：q 名称/账号/联系人/电话/ID 模糊搜；
 * status 状态；category 类目；unlocated=1 只看未选点；unbound=1 只看未绑定用户。无 filters 返回全部。 */
function adminListMerchants(db, filters = {}) {
  const q = String(filters.q || '').trim().toLowerCase();
  const truthy = (v) => v === true || v === 1 || v === '1' || v === 'true';
  return db.merchants.all().filter((m) => {
    if (q && ![m.name, m.username, m.contact, m.phone, m.id]
      .some((v) => String(v || '').toLowerCase().includes(q))) return false;
    if (filters.status && m.status !== filters.status) return false;
    if (filters.category && (m.category || '') !== filters.category) return false;
    if (truthy(filters.unlocated) && m.lat != null && m.lng != null) return false;
    if (truthy(filters.unbound) && m.boundUserId) return false;
    return true;
  }).map((m) => {
    const review = financialAccounts.ensureMerchantIsolation(db, m.id) !== 'isolated';
    const acc = review ? {} : (db.earnings.get(financialAccounts.merchantAccountId(m.id)) || {});
    return {
      id: m.id, name: m.name, contact: m.contact, status: m.status,
      username: m.username || m.name,
      mustChangePassword: !!m.mustChangePassword,
      category: m.category || '', address: m.address || '',
      lat: m.lat == null ? null : m.lat, lng: m.lng == null ? null : m.lng,
      phone: m.phone || '', intro: m.intro || '', businessHours: m.businessHours || '',
      coverUrl: m.coverUrl || '', galleryUrls: galleryOf(m), licenseImgUrl: m.licenseImgUrl || '', shopImgUrl: m.shopImgUrl || '',
      profileUpdatedAt: m.profileUpdatedAt || null,
      createdAt: m.createdAt, lastLoginAt: m.lastLoginAt || null,
      financialReview: review,
      balanceFen: review ? null : (acc.balanceFen || 0),
      withdrawFrozenFen: review ? null : (acc.withdrawFrozenFen || 0),
      debtFen: review ? null : (acc.debtFen || 0),
      receiverBound: review ? null : !!acc.receiverOpenid,
      receiverName: acc.receiverName || null,
      boundUserId: m.boundUserId || null,
      boundUserName: m.boundUserId ? merchantBoundUserInfo(db, m).displayName : null,
      couponCount: db.coupons.where((c) => c.merchantId === m.id).length,
      adBookings: db.adBookings.where((b) => b.merchantId === m.id).length,
    };
  });
}


/** 商家相关审计查询（PR3）：该商家的 merchant.* 动作（建档/编辑/启停/重置/绑定/回填等），新→旧。
 * detail 落库为 JSON 字符串，解析失败按空处理；limit 默认 50、上限 200。 */
function merchantAuditLogs(db, { merchantId, limit = 50 } = {}) {
  const id = String(merchantId || '');
  if (!id) throw new Error('请指定商家');
  const n = Math.min(200, Math.max(1, Number(limit) || 50));
  const out = [];
  const items = db.auditLogs.items || db.auditLogs.slice();
  for (let i = items.length - 1; i >= 0 && out.length < n; i -= 1) {
    const e = items[i];
    if (!String(e.action || '').startsWith('merchant.')) continue;
    let d = {};
    try { d = JSON.parse(e.detail || '{}'); } catch { d = {}; }
    if (String(d.merchantId || '') === id || e.actor === id || e.actor === `merchant:${id}`) {
      out.push({ ts: e.ts, actor: e.actor, action: e.action, detail: d });
    }
  }
  return out;
}

/** 商家详情（后台弹窗编辑回填）：与列表同口径的完整资料行；不存在返回 null */
function adminMerchantDetail(db, merchantId) {
  return adminListMerchants(db).find((x) => String(x.id) === String(merchantId)) || null;
}

/**
 * 商家自助维护「门店主页」信息（V4.5）：门头照 / 营业时间 / 电话 / 地址坐标 / 一句话简介。
 *
 * 定位：平台做本地商家展示 + 到店导流，门店信息是用户"敢不敢来"的关键，
 * 因此必须由商家自己维护，而不是只能由平台后台代填。
 * 约束：
 * - 名称不可改（券归属、账单归属均按 merchantId，改名会引发对账与用户认知混乱，需后台改）；
 * - 门头照只接受本站已上传的公开图片路径，禁止外链（防挂马/防盗链/防私有目录泄露）；
 * - 坐标与地址同时更新（只改地址不改坐标会让"距离/导航"失真）。
 */
function updateShopProfile(db, {
  merchantId, coverUrl, galleryUrls, intro, businessHours, phone, address, lat, lng, operator = 'merchant',
}) {
  const m = db.merchants.get(String(merchantId));
  if (!m) throw new Error('商家不存在');
  if (m.status === 'disabled') throw new Error('商家已被停用，请联系平台管理员');

  // 普通资料即时生效；地址/坐标属资质字段，变更走审核（见 submitProfileChange），不在此直改
  const patch = {};
  if (coverUrl !== undefined) {
    const u = String(coverUrl || '').trim();
    if (u && !/^\/uploads\/[A-Za-z0-9._-]+$/.test(u)) throw new Error('门头照地址不合法，请重新上传');
    patch.coverUrl = u;
  }
  if (galleryUrls !== undefined) patch.galleryUrls = sanitizeGalleryUrls(galleryUrls);
  if (intro !== undefined) {
    const s = String(intro || '').trim();
    if (s.length > 120) throw new Error('门店简介最多 120 字');
    patch.intro = s;
  }
  if (businessHours !== undefined) {
    const s = String(businessHours || '').trim();
    if (s && !/^([01]\d|2[0-3]):[0-5]\d\s*-\s*([01]\d|2[0-3]):[0-5]\d$/.test(s)) {
      throw new Error('营业时间格式应为 09:00-21:00');
    }
    if (s) {
      const [a, b] = s.split('-').map((x) => x.trim());
      if (a === b) throw new Error('营业开始与结束时间不能相同');
    }
    patch.businessHours = s;
  }
  if (phone !== undefined) {
    const s = String(phone || '').trim();
    if (s && !/^[0-9+\-\s()]{6,20}$/.test(s)) throw new Error('联系电话格式不正确');
    patch.phone = s;
  }

  // 地址/坐标与现值不同 → 生成资质变更申请（已有待审时复用提示，不重复建单）
  let profileChange = null;
  const qual = {};
  if (address !== undefined) qual.address = address;
  if (lat !== undefined || lng !== undefined) { qual.lat = lat; qual.lng = lng; }
  if (Object.keys(qual).length) {
    const qp = sanitizeAdminMerchantFields(qual);
    const differs = Object.entries(qp).some(([k, v]) => {
      const old = m[k] == null ? (k === 'lat' || k === 'lng' ? null : '') : m[k];
      return old !== v;
    });
    if (differs) {
      const pending = pendingProfileChange(db, m.id);
      if (pending) {
        const pendFields = Object.keys(pending.changes || {});
        const sameAsPending = Object.entries(qp).every(([k, v]) => pending.changes[k] === v);
        if (!sameAsPending || pendFields.some((k) => !(k in qp))) {
          throw new Error('已有待审核的资料变更，地址/位置请等平台处理后再改');
        }
        profileChange = pending;
      } else {
        profileChange = submitProfileChange(db, { merchantId: m.id, changes: qp, operator });
      }
    }
  }

  if (!Object.keys(patch).length && !profileChange) throw new Error('没有需要更新的内容');
  if (Object.keys(patch).length) {
    patch.profileUpdatedAt = new Date().toISOString();
    db.merchants.update(m.id, patch);
    audit(db, operator, 'merchant.shop_update', {
      merchantId: m.id, fields: Object.keys(patch).filter((k) => k !== 'profileUpdatedAt'),
    });
  }
  return {
    merchant: db.merchants.get(m.id),
    profileChange: profileChange ? profileChangeView(profileChange) : null,
  };
}

module.exports = { merchantLogin, merchantLogout, merchantByToken, merchantChangePassword, updateShopProfile, issueCoupon, verifyCoupon, bookAdSlot, releaseExpiredAdSlots, adminCreateMerchant, adminUpdateMerchant, adminMerchantDetail, sanitizeAdminMerchantFields, ADMIN_MERCHANT_EDITABLE, adminResetMerchantPassword, adminSetMerchantStatus, adminResetMerchantToken, adminListMerchants, merchantAuditLogs, submitEntryApplication, reviewEntryApplication, listEntryApplications, submitProfileChange, pendingProfileChange, latestProfileChange, profileChangeView, PROFILE_CHANGE_FIELDS, sanitizeGalleryUrls, galleryOf, GALLERY_MAX, resolveUserRef, bindMerchantUser, adminUnbindMerchantUser, merchantBoundUserInfo };
