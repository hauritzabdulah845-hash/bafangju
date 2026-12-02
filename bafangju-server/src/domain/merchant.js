'use strict';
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
const adminUsers = require('./adminUsers');
const merchantStores = require('./merchantStores');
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

// ---------- 商家运营档案字段（区域 / 标签 / 负责人 / 资质 / 风险） ----------
const MERCHANT_RISK_LEVELS = ['normal', 'watch', 'rectification'];
const LICENSE_WARN_DAYS = 30;
const DAY_MS = 24 * 3600 * 1000;

function cleanText(v, max = 40) {
  return String(v == null ? '' : v).trim().slice(0, max);
}

/** 标签兼容数组或 CSV；去重、限长、限量，禁止把对象/超长文本塞进档案 */
function normalizeTags(input) {
  const arr = Array.isArray(input) ? input : String(input || '').split(/[,，、\n]/);
  const out = [];
  for (const raw of arr) {
    const s = cleanText(raw, 16);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= 8) break;
  }
  return out;
}

/** 只接受 YYYY-MM-DD，且必须是真实日期；空串表示未登记 */
function normalizeDateOnly(v, fieldName = '日期') {
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error(`${fieldName}格式应为 YYYY-MM-DD`);
  const t = Date.parse(s + 'T00:00:00Z');
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== s) {
    throw new Error(`${fieldName}不是有效日期`);
  }
  return s;
}

function normalizeRiskLevel(v) {
  const s = String(v || 'normal');
  if (!MERCHANT_RISK_LEVELS.includes(s)) throw new Error('riskLevel 只能为 normal/watch/rectification');
  return s;
}

function todayUtcDate() {
  return new Date().toISOString().slice(0, 10);
}

function licenseStateOf(m, now = Date.now()) {
  const d = m.licenseExpireAt || '';
  if (!d) return 'missing';
  const end = Date.parse(d + 'T23:59:59Z');
  if (!Number.isFinite(end)) return 'missing';
  if (end < now) return 'expired';
  if (end - now <= LICENSE_WARN_DAYS * DAY_MS) return 'expiring';
  return 'valid';
}

/** 运营分组：风险商家优先；其次为重点商家（标签「重点」）；其余为普通商家 */
function merchantGroupOf(m) {
  if ((m.riskLevel || 'normal') !== 'normal') return 'risk';
  const tags = Array.isArray(m.tags) ? m.tags : [];
  return tags.includes('重点') ? 'key' : 'normal';
}

/**
 * 商家健康度（Phase 2）：只用于运营排序与提醒，不进入资金/分佣/审核规则。
 * 满分 100：资质 25 + 门店资料 20 + 活跃 20 + 风险 20 + 合作状态 10 + 账号安全 5。
 */
function merchantHealth(m, now = Date.now()) {
  const factors = [];
  const add = (key, label, score, max, note) => {
    factors.push({ key, label, score, max, note });
    return score;
  };
  let score = 0;
  const ls = licenseStateOf(m, now);
  const licenseScore = ls === 'valid' ? 25 : ls === 'expiring' ? 15 : ls === 'missing' ? 8 : 0;
  const licenseNote = ls === 'valid' ? `资质有效，到期日 ${m.licenseExpireAt}`
    : ls === 'expiring' ? `资质将于 ${m.licenseExpireAt} 到期`
      : ls === 'expired' ? `资质已于 ${m.licenseExpireAt} 到期` : '尚未登记资质到期日';
  score += add('license', '资质', licenseScore, 25, licenseNote);

  const hasLocation = m.lat != null && m.lng != null;
  score += add('location', '门店坐标', hasLocation ? 8 : 0, 8, hasLocation ? '已选点，可进入附近商家' : '缺少坐标，不进附近商家');
  score += add('address', '门店地址', m.address ? 4 : 0, 4, m.address ? '已填写地址' : '缺少门店地址');
  score += add('contact', '联系人', m.contact ? 4 : 0, 4, m.contact ? '已填写联系人' : '缺少联系人');
  score += add('category', '经营类目', m.category ? 4 : 0, 4, m.category ? '已填写类目' : '缺少经营类目');

  const last = m.lastLoginAt ? Date.parse(m.lastLoginAt) : 0;
  const created = m.createdAt ? Date.parse(m.createdAt) : 0;
  let activeScore = 0;
  let activeNote = '尚未登录';
  if (last && Number.isFinite(last)) {
    const days = Math.floor((now - last) / DAY_MS);
    activeScore = days <= 30 ? 20 : days <= 90 ? 12 : 0;
    activeNote = `最近登录 ${m.lastLoginAt}`;
  } else if (created && Number.isFinite(created)) {
    const days = Math.floor((now - created) / DAY_MS);
    activeScore = days <= 30 ? 12 : 0;
    activeNote = '尚未登录商家端';
  }
  score += add('activity', '活跃', activeScore, 20, activeNote);

  const risk = m.riskLevel || 'normal';
  score += add('risk', '风险', risk === 'normal' ? 20 : risk === 'watch' ? 10 : 0, 20,
    risk === 'normal' ? '正常' : risk === 'watch' ? '关注' : '限期整改');
  score += add('status', '合作状态', m.status === 'active' ? 10 : 0, 10,
    m.status === 'active' ? '正常合作' : '已停用');
  score += add('password', '账号安全', m.mustChangePassword ? 0 : 5, 5,
    m.mustChangePassword ? '尚未完成首次改密' : '已完成改密');

  const grade = score >= 85 ? 'A' : score >= 70 ? 'B' : score >= 55 ? 'C' : 'D';
  return { score, grade, factors };
}

function ownerSnapshot(db, ownerAdminId) {
  const id = cleanText(ownerAdminId, 64);
  if (!id || id === '__none') return { ownerAdminId: '', ownerName: '' };
  // ownerAdminId 统一存不可变 uid；兼容按登录账号传入，避免同名账号删除重建后串权
  let u = db.adminUsers.where((x) => x.uid === id)[0];
  if (!u) u = db.adminUsers.get(id);
  if (!u) throw new Error('负责人不存在，请先在「账号与权限」中创建子管理员');
  if (u.enabled === false) throw new Error('负责人账号已停用，不能分配商家');
  if (!(u.permissions || []).includes('merchants')) throw new Error('负责人缺少「商家管理」权限');
  adminUsers.ensureUid(db, u);
  return { ownerAdminId: u.uid, ownerName: u.note || u.username || u.uid };
}

/** 运营字段白名单：名称/账号/余额/token/passwordHash 永不通过通用更新入口修改 */
function merchantOpsPatch(input, { partial = true } = {}) {
  const src = input || {};
  const has = (k) => Object.prototype.hasOwnProperty.call(src, k);
  const out = {};
  if (!partial || has('contact')) out.contact = cleanText(src.contact, 60);
  if (!partial || has('category')) out.category = cleanText(src.category, 40);
  if (!partial || has('address')) out.address = cleanText(src.address, 200);
  if (!partial || has('region')) out.region = cleanText(src.region, 40);
  if (!partial || has('tags')) out.tags = normalizeTags(src.tags);
  if (!partial || has('riskLevel')) out.riskLevel = normalizeRiskLevel(src.riskLevel);
  if (!partial || has('licenseExpireAt')) out.licenseExpireAt = normalizeDateOnly(src.licenseExpireAt, '资质到期日');
  if (!partial || has('lat')) out.lat = toCoord(src.lat, -90, 90);
  if (!partial || has('lng')) out.lng = toCoord(src.lng, -180, 180);
  return out;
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

/**
 * 管理员建档商家（V3.8）：同时创建登录账号（默认=商家名称）与密码（scrypt 摘要）。
 * 初始密码仅在本次返回，请管理员转交商家并提示登录后修改。
 * lat/lng：门店坐标（附近商家功能数据源），缺省不写。
 * @returns {{merchant:object, initialPassword:string}}
 */
function adminCreateMerchant(db, {
  name, contact, username, password, category, address, lat, lng, operator = 'admin',
  region, tags, riskLevel, licenseExpireAt, ownerAdminId, source,
}) {
  if (!name) throw new Error('商家名称必填');
  const cleanName = cleanText(name, 80);
  if (!cleanName) throw new Error('商家名称必填');
  if (db.merchants.where((m) => m.name === cleanName).length > 0) throw new Error('商家名称已存在');
  const uname = cleanText(username || cleanName, 80);
  if (!uname) throw new Error('商家账号必填');
  if (db.merchants.where((m) => m.username === uname).length > 0) throw new Error('商家账号已存在');
  const ops = merchantOpsPatch({
    contact, category, address, region, tags, riskLevel,
    licenseExpireAt, lat, lng,
  }, { partial: false });
  const owner = ownerSnapshot(db, ownerAdminId);
  const initial = resolveInitialPassword(password);
  const token = crypto.randomBytes(24).toString('hex');
  const now = new Date().toISOString();
  const m = db.merchants.insert({
    name: cleanName, contact: ops.contact, status: 'active', token,
    username: uname,
    category: ops.category,
    address: ops.address,
    region: ops.region,
    tags: ops.tags,
    riskLevel: ops.riskLevel || 'normal',
    licenseExpireAt: ops.licenseExpireAt,
    lat: ops.lat,
    lng: ops.lng,
    ownerAdminId: owner.ownerAdminId,
    ownerName: owner.ownerName,
    source: cleanText(source, 20),
    passwordHash: adminAuth.hashPassword(initial.pwd),
    mustChangePassword: true,
    createdAt: now, createdBy: operator,
  });
  merchantStores.ensureDefaultStore(db, m);
  audit(db, operator, 'merchant.create', {
    merchantId: m.id, name: cleanName, username: uname, generatedPassword: initial.generated,
    region: m.region, ownerAdminId: m.ownerAdminId || null, source: m.source || null,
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

/** 审核入驻申请：通过自动建档（返回初始 token，仅展示一次）；驳回须给原因 */
function reviewEntryApplication(db, { applicationId, approved, reason, operator }) {
  const a = db.merchantApplications.get(String(applicationId));
  if (!a) throw new Error('申请不存在');
  if (a.status !== 'pending_review') throw new Error('该申请已处理');
  if (!approved && !reason) throw new Error('驳回必须填写原因');
  if (approved && db.merchants.where((m) => m.name === a.name).length > 0) throw new Error('商家名称已存在，无法通过');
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

function listEntryApplications(db, status) {
  const list = [...db.merchantApplications.all()]
    .sort((x, y) => (x.appliedAt < y.appliedAt ? 1 : -1));
  return status ? list.filter((a) => a.status === status) : list;
}

/** 启用/停用商家：停用后登录与既有 token 全部失效（接口层拦截） */function adminSetMerchantStatus(db, { merchantId, status, reason = '', operator = 'admin' }) {
  const m = db.merchants.get(merchantId);
  if (!m) throw new Error('商家不存在');
  if (!['active', 'disabled'].includes(status)) throw new Error('status 只能为 active/disabled');
  const note = cleanText(reason, 200);
  const now = new Date().toISOString();
  m.status = status;
  m.statusReason = status === 'disabled' ? note : '';
  m.statusUpdatedAt = now;
  m.statusUpdatedBy = operator;
  merchantStores.syncDefaultStoreFromMerchant(db, m);
  audit(db, operator, 'merchant.status', {
    merchantId, name: m.name, to: status, reason: m.statusReason || null,
  });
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

/** 商家管理视图（含收益余额、收款绑定状态与运营档案；绝不返回 token/passwordHash） */
function adminMerchantView(db, m) {
  const acc = db.earnings.get(m.id) || {};
  const owner = m.ownerAdminId
    ? (db.adminUsers.where((u) => u.uid === m.ownerAdminId)[0] || db.adminUsers.get(m.ownerAdminId))
    : null;
  const health = merchantHealth(m);
  const store = merchantStores.getDefaultStore(db, m.id);
  return {
    id: m.id, name: m.name, contact: m.contact, status: m.status,
    username: m.username || m.name,
    mustChangePassword: !!m.mustChangePassword,
    category: m.category || '', address: m.address || '',
    region: m.region || '',
    tags: Array.isArray(m.tags) ? m.tags.slice() : [],
    group: merchantGroupOf(m),
    riskLevel: MERCHANT_RISK_LEVELS.includes(m.riskLevel) ? m.riskLevel : 'normal',
    licenseExpireAt: m.licenseExpireAt || '',
    licenseState: licenseStateOf(m),
    health,
    healthScore: health.score,
    healthGrade: health.grade,
    ownerAdminId: m.ownerAdminId || '',
    ownerName: (owner && (owner.note || owner.username)) || m.ownerName || '',
    ownerUsername: (owner && owner.username) || '',
    statusReason: m.statusReason || '',
    statusUpdatedAt: m.statusUpdatedAt || null,
    statusUpdatedBy: m.statusUpdatedBy || '',
    lat: m.lat == null ? null : m.lat, lng: m.lng == null ? null : m.lng,
    storeId: store ? store.id : '',
    storeCount: db.merchantStores
      ? db.merchantStores.where((s) => String(s.merchantId) === String(m.id)).length : 0,
    createdAt: m.createdAt, lastLoginAt: m.lastLoginAt || null,
    balanceFen: acc.balanceFen || 0,
    withdrawFrozenFen: acc.withdrawFrozenFen || 0,
    debtFen: acc.debtFen || 0,
    receiverBound: !!acc.receiverOpenid,
    receiverName: acc.receiverName || null,
    couponCount: db.coupons.where((c) => c.merchantId === m.id).length,
    adBookings: db.adBookings.where((b) => b.merchantId === m.id).length,
  };
}

/** 兼容旧调用：无参数返回全量数组；传 scope 时按行级数据权限过滤 */
function adminListMerchants(db, options = {}) {
  const scope = options && options.scope;
  return db.merchants.all()
    .filter((m) => !scope || adminUsers.canAccessMerchant(scope, m))
    .map((m) => adminMerchantView(db, m));
}

function inScope(scope, m) {
  return !scope || adminUsers.canAccessMerchant(scope, m);
}

function normalizePage(v, fallback, max) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(n, max);
}

/**
 * 分页检索：服务端过滤/排序/分页，避免商家增多后后台一次性拉全量。
 * 返回 list/total/page/pageSize/summary；旧调用方仍可用 adminListMerchants()。
 */
function adminQueryMerchants(db, query = {}, scope = null, internal = {}) {
  const q = String(query.q || '').trim().toLowerCase();
  const status = String(query.status || '');
  const region = String(query.region || '');
  const category = String(query.category || '');
  const owner = String(query.owner || '');
  const tag = String(query.tag || '');
  const risk = String(query.risk || '');
  const license = String(query.license || '');
  const group = String(query.group || '');
  const health = String(query.health || '').toUpperCase();
  const sort = String(query.sort || 'createdAt_desc');
  const page = normalizePage(query.page, 1, 100000);
  const pageSize = normalizePage(query.pageSize, 20, internal.exportAll ? 100000 : 100);
  const now = Date.now();

  let rows = db.merchants.all().filter((m) => inScope(scope, m));
  const healthRows = rows.map((m) => merchantHealth(m, now));
  const summary = {
    total: rows.length,
    active: rows.filter((m) => m.status === 'active').length,
    disabled: rows.filter((m) => m.status === 'disabled').length,
    unassigned: rows.filter((m) => !m.ownerAdminId).length,
    key: rows.filter((m) => merchantGroupOf(m) === 'key').length,
    licenseExpiring: rows.filter((m) => licenseStateOf(m, now) === 'expiring').length,
    licenseExpired: rows.filter((m) => licenseStateOf(m, now) === 'expired').length,
    licenseMissing: rows.filter((m) => licenseStateOf(m, now) === 'missing').length,
    risk: rows.filter((m) => (m.riskLevel || 'normal') !== 'normal').length,
    healthAvg: healthRows.length
      ? Math.round(healthRows.reduce((s, h) => s + h.score, 0) / healthRows.length) : 0,
    healthA: healthRows.filter((h) => h.grade === 'A').length,
    healthB: healthRows.filter((h) => h.grade === 'B').length,
    healthC: healthRows.filter((h) => h.grade === 'C').length,
    healthD: healthRows.filter((h) => h.grade === 'D').length,
  };

  rows = rows.filter((m) => {
    if (status && m.status !== status) return false;
    if (region && (m.region || '') !== region) return false;
    if (category && (m.category || '') !== category) return false;
    if (owner === '__none' ? !!m.ownerAdminId : (owner && (m.ownerAdminId || '') !== owner)) return false;
    if (risk && (m.riskLevel || 'normal') !== risk) return false;
    if (license && licenseStateOf(m, now) !== license) return false;
    if (group && merchantGroupOf(m) !== group) return false;
    if (health && merchantHealth(m, now).grade !== health) return false;
    if (tag && !(Array.isArray(m.tags) ? m.tags : []).includes(tag)) return false;
    if (q) {
      const hay = [m.id, m.name, m.username, m.contact, m.phone, m.address, m.region,
        ...(Array.isArray(m.tags) ? m.tags : [])].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const cmpText = (a, b) => String(a || '').localeCompare(String(b || ''), 'zh-CN');
  rows = rows.slice().sort((a, b) => {
    if (sort === 'name_asc') return cmpText(a.name, b.name);
    if (sort === 'lastLogin_desc') return String(b.lastLoginAt || '').localeCompare(String(a.lastLoginAt || ''));
    if (sort === 'license_asc') return String(a.licenseExpireAt || '9999-12-31').localeCompare(String(b.licenseExpireAt || '9999-12-31'));
    if (sort === 'health_asc') return merchantHealth(a, now).score - merchantHealth(b, now).score;
    if (sort === 'health_desc') return merchantHealth(b, now).score - merchantHealth(a, now).score;
    return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
  });
  const total = rows.length;
  const start = (page - 1) * pageSize;
  return {
    list: rows.slice(start, start + pageSize).map((m) => adminMerchantView(db, m)),
    total, page, pageSize, summary,
  };
}

/** 筛选项与负责人候选；负责人候选仅总账号返回完整列表，子管理员只见自己范围内出现的负责人 */
function adminMerchantMeta(db, scope = null) {
  const rows = db.merchants.all().filter((m) => inScope(scope, m));
  const uniq = (arr) => [...new Set(arr.filter(Boolean))].sort((a, b) => String(a).localeCompare(String(b), 'zh-CN'));
  const owners = [];
  if (scope && scope.role === 'super') {
    for (const u of db.adminUsers.all()) {
      if (u.enabled === false || !(u.permissions || []).includes('merchants')) continue;
      adminUsers.ensureUid(db, u);
      owners.push({ id: u.uid, username: u.username, name: u.note || u.username });
    }
  } else {
    const seen = new Set();
    for (const m of rows) {
      if (!m.ownerAdminId || seen.has(m.ownerAdminId)) continue;
      seen.add(m.ownerAdminId);
      const u = db.adminUsers.where((x) => x.uid === m.ownerAdminId)[0] || db.adminUsers.get(m.ownerAdminId);
      owners.push({
        id: m.ownerAdminId,
        username: (u && u.username) || '',
        name: (u && (u.note || u.username)) || m.ownerName || m.ownerAdminId,
      });
    }
  }
  return {
    regions: uniq(rows.map((m) => m.region)),
    categories: uniq(rows.map((m) => m.category)),
    tags: uniq(rows.flatMap((m) => (Array.isArray(m.tags) ? m.tags : []))),
    owners,
    riskLevels: MERCHANT_RISK_LEVELS.slice(),
  };
}

/** 运营异常队列：只做提醒与筛选，不自动改资金/不自动处罚商家 */
function adminMerchantExceptions(db, { scope = null, type = '', now = Date.now(), limit = 200 } = {}) {
  const rows = db.merchants.all().filter((m) => inScope(scope, m));
  // 同商家同类型已有未结工单时，前端显示「已有工单」，避免重复派单
  const openWorkOrders = new Map();
  if (db.merchantWorkOrders) {
    for (const w of db.merchantWorkOrders.all()) {
      if (!['open', 'in_progress'].includes(w.status)) continue;
      const key = `${w.merchantId}|${w.kind}`;
      if (!openWorkOrders.has(key)) openWorkOrders.set(key, w);
    }
  }
  const items = [];
  const add = (m, kind, level, message) => {
    const owner = m.ownerAdminId
      ? (db.adminUsers.where((u) => u.uid === m.ownerAdminId)[0] || db.adminUsers.get(m.ownerAdminId))
      : null;
    const wo = openWorkOrders.get(`${m.id}|${kind}`);
    items.push({
      merchantId: m.id, name: m.name, region: m.region || '',
      ownerAdminId: m.ownerAdminId || '',
      ownerName: (owner && (owner.note || owner.username)) || m.ownerName || '',
      status: m.status, kind, level, message,
      workOrderId: wo ? wo.id : '',
      workOrderStatus: wo ? wo.status : '',
    });
  };
  for (const m of rows) {
    const active = m.status === 'active';
    const ls = licenseStateOf(m, now);
    if (active && ls === 'expired') add(m, 'licenseExpired', 'danger', `资质已于 ${m.licenseExpireAt} 到期`);
    else if (active && ls === 'expiring') add(m, 'licenseExpiring', 'warn', `资质将于 ${m.licenseExpireAt} 到期`);
    else if (active && ls === 'missing') add(m, 'licenseMissing', 'warn', '尚未登记资质到期日');
    if (active && (m.lat == null || m.lng == null)) add(m, 'noLocation', 'warn', '缺少门店坐标，不进附近商家');
    if (active && !m.ownerAdminId) {
      add(m, 'unassigned', 'warn', '尚未分配运营负责人');
    } else if (active && m.ownerAdminId) {
      const owner = db.adminUsers.where((u) => u.uid === m.ownerAdminId)[0] || db.adminUsers.get(m.ownerAdminId);
      if (!owner) add(m, 'ownerInvalid', 'danger', '负责人账号已删除，请重新分配');
      else if (owner.enabled === false) add(m, 'ownerInvalid', 'warn', '负责人账号已停用，请重新分配');
      else if (!(owner.permissions || []).includes('merchants')) add(m, 'ownerInvalid', 'warn', '负责人已无商家管理权限，请重新分配');
    }
    if (active && m.mustChangePassword) add(m, 'initialPassword', 'warn', '商家尚未完成首次改密');
    const last = m.lastLoginAt ? Date.parse(m.lastLoginAt) : (m.createdAt ? Date.parse(m.createdAt) : 0);
    if (active && last && now - last > 30 * DAY_MS) add(m, 'inactive30d', 'info', '连续 30 天未登录');
    if ((m.riskLevel || 'normal') === 'watch') add(m, 'riskWatch', 'warn', '风险等级：关注');
    if ((m.riskLevel || 'normal') === 'rectification') add(m, 'riskRectification', 'danger', '风险等级：限期整改');
    const health = merchantHealth(m, now);
    if (active && health.grade === 'D') add(m, 'healthLow', 'warn', `健康度 ${health.score}（D），建议生成整改工单`);
    if (m.status === 'disabled') add(m, 'disabled', 'info', m.statusReason ? `已停用：${m.statusReason}` : '已停用');
  }
  // 计数始终基于当前数据范围的全量异常；type 只过滤明细，避免点一个分类后其它分类按钮消失
  const counts = {};
  for (const it of items) counts[it.kind] = (counts[it.kind] || 0) + 1;
  const filtered = type ? items.filter((x) => x.kind === type) : items;
  const weight = { danger: 0, warn: 1, info: 2 };
  filtered.sort((a, b) => (weight[a.level] - weight[b.level]) || a.name.localeCompare(b.name, 'zh-CN'));
  return {
    counts,
    total: filtered.length,
    list: filtered.slice(0, Math.max(1, Math.min(Number(limit) || 200, 500))),
  };
}

/** 更新运营档案（白名单字段；名称/账号/余额/token/口令均不可改） */
function adminUpdateMerchant(db, { merchantId, patch, operator = 'admin' }) {
  const m = db.merchants.get(String(merchantId));
  if (!m) throw new Error('商家不存在');
  const clean = merchantOpsPatch(patch || {}, { partial: true });
  if (!Object.keys(clean).length) throw new Error('没有需要更新的字段');
  clean.opsUpdatedAt = new Date().toISOString();
  clean.opsUpdatedBy = operator;
  db.merchants.update(m.id, clean);
  const updated = db.merchants.get(m.id);
  merchantStores.syncDefaultStoreFromMerchant(db, updated);
  audit(db, operator, 'merchant.update', {
    merchantId: m.id, name: m.name, fields: Object.keys(clean).filter((k) => !k.startsWith('opsUpdated')),
  });
  return adminMerchantView(db, updated);
}

/** 批量分配负责人/区域/标签（仅总账号路由可调用） */
function adminAssignMerchants(db, {
  merchantIds, ownerAdminId, region, tags, tagMode = 'add', operator = 'admin',
}) {
  const ids = [...new Set((Array.isArray(merchantIds) ? merchantIds : []).map((x) => String(x)))];
  if (!ids.length) throw new Error('请选择商家');
  if (ids.length > 200) throw new Error('单次最多操作 200 家商家');
  const patch = {};
  if (ownerAdminId !== undefined) Object.assign(patch, ownerSnapshot(db, ownerAdminId));
  if (region !== undefined) patch.region = cleanText(region, 40);
  const cleanTags = tags !== undefined ? normalizeTags(tags) : null;
  if (cleanTags && !['add', 'remove', 'replace'].includes(tagMode)) throw new Error('tagMode 非法');
  // add/remove 空标签视为不调整；replace 空标签表示清空
  const tagRequested = cleanTags !== null && (tagMode === 'replace' || cleanTags.length > 0);
  if (!Object.keys(patch).length && !tagRequested) throw new Error('没有需要更新的内容');

  let updated = 0;
  for (const id of ids) {
    const m = db.merchants.get(id);
    if (!m) continue;
    const one = { ...patch };
    if (tagRequested) {
      const cur = Array.isArray(m.tags) ? m.tags : [];
      one.tags = tagMode === 'replace' ? cleanTags
        : tagMode === 'remove' ? cur.filter((t) => !cleanTags.includes(t))
          : [...new Set([...cur, ...cleanTags])].slice(0, 8);
    }
    one.opsUpdatedAt = new Date().toISOString();
    one.opsUpdatedBy = operator;
    db.merchants.update(id, one);
    updated += 1;
  }
  audit(db, operator, 'merchant.assign', {
    merchantIds: ids, count: updated,
    ownerAdminId: patch.ownerAdminId !== undefined ? patch.ownerAdminId : undefined,
    region: patch.region !== undefined ? patch.region : undefined,
    tags: cleanTags || undefined, tagMode: cleanTags ? tagMode : undefined,
  });
  return { updated };
}

/**
 * 批量导入（仅总账号）：每行独立校验，成功行生成独立随机初始密码，仅本次响应返回。
 * 不使用统一默认口令；失败行不写入商家表，已成功行不因后续失败回滚。
 */
function adminImportMerchants(db, { rows, operator = 'admin' }) {
  if (!Array.isArray(rows) || !rows.length) throw new Error('导入内容为空');
  if (rows.length > 200) throw new Error('单次最多导入 200 家商家');
  const results = [];
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i] || {};
    try {
      const created = adminCreateMerchant(db, {
        name: r.name,
        contact: r.contact,
        username: r.username,
        category: r.category,
        address: r.address,
        region: r.region,
        tags: r.tags,
        licenseExpireAt: r.licenseExpireAt,
        lat: r.lat,
        lng: r.lng,
        ownerAdminId: r.ownerAdminId,
        source: 'import',
        operator,
      });
      results.push({
        row: i + 1, ok: true, merchantId: created.merchant.id,
        name: created.merchant.name, username: created.merchant.username,
        initialPassword: created.initialPassword,
      });
    } catch (e) {
      results.push({ row: i + 1, ok: false, name: cleanText(r.name, 80), error: e.message });
    }
  }
  const ok = results.filter((r) => r.ok).length;
  audit(db, operator, 'merchant.import', {
    total: rows.length, success: ok, failed: rows.length - ok,
  });
  return { total: rows.length, success: ok, failed: rows.length - ok, results };
}

/** 导出范围与列表一致；调用方负责 CSV 编码与公式注入防护 */
function adminExportMerchants(db, query = {}, scope = null, operator = 'admin') {
  const all = adminQueryMerchants(
    db,
    { ...query, page: 1, pageSize: 100000 },
    scope,
    { exportAll: true },
  );
  audit(db, operator, 'merchant.export', {
    count: all.total,
    filters: {
      q: query.q || '', status: query.status || '', region: query.region || '',
      category: query.category || '', owner: query.owner || '', tag: query.tag || '',
      risk: query.risk || '', license: query.license || '', group: query.group || '',
      health: query.health || '',
    },
  });
  return all.list;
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
  merchantId, coverUrl, intro, businessHours, phone, address, lat, lng, operator = 'merchant',
}) {
  const m = db.merchants.get(String(merchantId));
  if (!m) throw new Error('商家不存在');
  if (m.status === 'disabled') throw new Error('商家已被停用，请联系平台管理员');

  const patch = {};

  if (coverUrl !== undefined) {
    const u = String(coverUrl || '').trim();
    if (u && !/^\/uploads\/[A-Za-z0-9._-]+$/.test(u)) throw new Error('门头照地址不合法，请重新上传');
    patch.coverUrl = u;
  }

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

  if (address !== undefined) {
    const s = String(address || '').trim();
    if (s.length > 100) throw new Error('门店地址最多 100 字');
    patch.address = s;
  }

  if (lat !== undefined || lng !== undefined) {
    const la = toCoord(lat, -90, 90);
    const ln = toCoord(lng, -180, 180);
    if (la == null || ln == null) throw new Error('门店坐标不合法，请在地图上重新选点');
    patch.lat = la;
    patch.lng = ln;
  }

  if (!Object.keys(patch).length) throw new Error('没有需要更新的内容');
  patch.profileUpdatedAt = new Date().toISOString();
  db.merchants.update(m.id, patch);
  const updated = db.merchants.get(m.id);
  merchantStores.syncDefaultStoreFromMerchant(db, updated);
  audit(db, operator, 'merchant.shop_update', {
    merchantId: m.id, fields: Object.keys(patch).filter((k) => k !== 'profileUpdatedAt'),
  });
  return updated;
}

module.exports = {
  merchantLogin, merchantLogout, merchantByToken, merchantChangePassword, updateShopProfile,
  issueCoupon, verifyCoupon, bookAdSlot, releaseExpiredAdSlots,
  adminCreateMerchant, adminResetMerchantPassword, adminSetMerchantStatus, adminResetMerchantToken,
  adminListMerchants, adminMerchantView, adminQueryMerchants, adminMerchantMeta,
  adminMerchantExceptions, adminUpdateMerchant, adminAssignMerchants,
  adminImportMerchants, adminExportMerchants,
  submitEntryApplication, reviewEntryApplication, listEntryApplications,
  MERCHANT_RISK_LEVELS, LICENSE_WARN_DAYS, normalizeTags, normalizeDateOnly, licenseStateOf,
  merchantGroupOf, merchantHealth,
};
