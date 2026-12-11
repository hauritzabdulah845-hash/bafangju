'use strict';
/**
 * 存量数据迁移（幂等）：每次启动对历史数据补齐缺失字段，不改动已有运营配置。
 * 合规要点：
 * - 只补"缺失"字段，绝不回填/覆盖运营已配置的值（如类目 r、商品改价后的成交快照）；
 * - 补"成本项"（税费+通道费率、运营成本）属合规必需：漏配会让分佣基数虚高、平台实际亏损（V3.4 修正）；
 * - 商家初始口令只存 scrypt 摘要并标记 mustChangePassword，须管理员尽快重置。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEMO_MERCHANT_IDS = new Set([
  'm_demo',
  'm_nb_tea', 'm_nb_fruit', 'm_nb_hair',
  'm_nb_game', 'm_nb_mart', 'm_nb_foot',
]);

function rotateMerchantCredential(m, adminAuth, now) {
  m.token = crypto.randomBytes(24).toString('hex');
  m.passwordHash = adminAuth.hashPassword(crypto.randomBytes(18).toString('base64url'));
  m.mustChangePassword = true;
  m.credentialRotatedAt = now;
}

/**
 * 一次性轮换仍在使用公开默认口令 demo123456 的商家（含非演示商家）。
 * 历史版本曾给所有缺密码商家统一回填该口令；只停用演示商家并不能消除真实商家被接管的风险。
 * 扫描结果写入 switches 标记，后续重启不重复做 scrypt 全量校验；新建/重置口令由 merchant 域强校验兜底。
 */
function rotatePublicDefaultPasswords(db, { adminAuth, audit, now }) {
  const key = 'security.publicDefaultMerchantScanV1';
  if (db.switches.get(key)) return 0;
  const ids = [];
  for (const m of db.merchants.all()) {
    if (!m.passwordHash || !adminAuth.verifyPassword('demo123456', m.passwordHash)) continue;
    rotateMerchantCredential(m, adminAuth, now);
    ids.push(m.id);
  }
  db.switches.set(key, { doneAt: now, rotated: ids.length });
  if (ids.length) {
    audit(db, 'system', 'security.default_merchant_password_rotated', { merchantIds: ids, count: ids.length });
  }
  return ids.length;
}

/**
 * 生产环境一次性安全收口（幂等）。
 * - 不删除商家/商品/券，避免破坏历史订单、核销和资金流水；
 * - 演示商家停用并轮换 token、随机化密码，前台商品下架、优惠券暂停；
 * - 非演示商家若仍使用公开默认口令，也只轮换凭据，不误伤正常经营数据；
 * - 写入标记，后续重启不重复处理，也不覆盖运营之后的主动调整。
 */
function disableDemoData(db, { adminAuth, audit, now = new Date().toISOString() } = {}) {
  const targets = db.merchants.where((m) => (
    !m.demoDataDisabledAt && (m.seedTag === 'nearby_demo' || DEMO_MERCHANT_IDS.has(String(m.id)))
  ));
  const ids = new Set(targets.map((m) => String(m.id)));
  for (const m of targets) {
    m.status = 'disabled';
    rotateMerchantCredential(m, adminAuth, now);
    m.demoDataDisabledAt = now;
  }

  let offlinedProducts = 0;
  let pausedCoupons = 0;
  if (targets.length) {
    for (const p of db.products.all()) {
      if (!ids.has(String(p.merchantId)) || p.status === 'off_sale') continue;
      p.status = 'off_sale';
      offlinedProducts += 1;
    }
    for (const c of db.coupons.all()) {
      if (!ids.has(String(c.merchantId)) || c.status !== 'valid') continue;
      c.status = 'paused';
      c.statusUpdatedAt = now;
      pausedCoupons += 1;
    }
    audit(db, 'system', 'security.demo_data_disabled', {
      merchantIds: [...ids],
      disabledMerchants: targets.length,
      offlinedProducts,
      pausedCoupons,
    });
  }

  // 演示商家之外，仍可能有历史真实商家使用公开默认口令；只轮换凭据，不停用店铺。
  const rotatedDefaultPasswords = rotatePublicDefaultPasswords(db, { adminAuth, audit, now });
  return {
    disabledMerchants: targets.length,
    offlinedProducts,
    pausedCoupons,
    rotatedDefaultPasswords,
  };
}

/**
 * 历史商家证照回填（PR3）：PR1 之前入驻审核通过建档时没把营业执照/门店照片/电话带入商家档案，
 * 证照只留在入驻申请表。部署后每次启动自动跑：按 merchantId（优先）或同名匹配已通过的入驻申请，
 * 只回填空缺字段、绝不覆盖商家档案已有值；重复跑结果不变（幂等），无需人工触发。
 * @returns {{merchants:number, fields:number}} 本次回填的商家数与字段数
 */
function backfillMerchantLicenses(db, { audit } = {}) {
  const approved = db.merchantApplications.all()
    .filter((a) => a.status === 'approved' && a.type !== 'profile_change');
  let merchants = 0; let fields = 0;
  for (const m of db.merchants.all()) {
    if (m.licenseImgUrl && m.shopImgUrl && m.phone) continue;
    const app = approved.find((a) => a.merchantId && String(a.merchantId) === String(m.id))
      || approved.find((a) => a.name === m.name);
    if (!app) continue;
    const filled = [];
    for (const k of ['licenseImgUrl', 'shopImgUrl', 'phone']) {
      if (!m[k] && app[k]) { m[k] = app[k]; filled.push(k); }
    }
    if (filled.length) {
      merchants += 1; fields += filled.length;
      if (audit) audit(db, 'system', 'merchant.license_backfill', { merchantId: m.id, name: m.name, fields: filled, applicationId: app.id });
    }
  }
  return { merchants, fields };
}

/** 幂等数据迁移；db 为已建好的存储句柄 */
function runMigrations(db, { adminAuth, audit, disableDemoData: shouldDisableDemo = false } = {}) {
  const demoData = shouldDisableDemo ? disableDemoData(db, { adminAuth, audit }) : null;
  // 历史商品补默认配送方式（快递到家，下单需收货地址）
  for (const p of db.products.all()) { if (!p.deliveryType) p.deliveryType = 'express'; }
  // 历史商品补"税费+通道费率"与"运营成本"，避免漏配导致分佣基数虚高（V3.4）
  for (const p of db.products.all()) {
    if (!Number.isFinite(p.taxFeeRate)) p.taxFeeRate = Number(db.switches.get('defaultTaxFeeRate') || 0.06);
    if (!Number.isInteger(p.opCostFen)) p.opCostFen = Number(db.switches.get('defaultOpCostFen') || 0);
  }
  // 历史广告位补 position；历史投放补审核状态/计数/素材字段（V3.7）
  {
    const posMap = { ad_home_banner: 'home_banner', ad_cat_grain: 'category' };
    for (const s of db.adSlots.all()) {
      if (!s.position) s.position = posMap[s.id] || 'home_banner';
    }
    for (const b of db.adBookings.all()) {
      if (!b.reviewStatus) b.reviewStatus = b.status === 'active' ? 'approved' : 'rejected';
      if (!Number.isInteger(b.impressionCount)) b.impressionCount = 0;
      if (!Number.isInteger(b.clickCount)) b.clickCount = 0;
      if (!b.createdAt) b.createdAt = b.startAt || new Date().toISOString();
      if (!b.title) b.title = (db.adSlots.get(b.slotId) || {}).name || '平台广告';
    }
  }
  // 历史商家补登录账号与初始密码（scrypt 摘要），并标记需改密（V3.8）
  // 安全修正：不得再回填公开已知的 demo123456；随机密码不落日志，账号须由管理员重置后交付。
  for (const m of db.merchants.all()) {
    if (!m.username) m.username = m.name;
    if (!m.passwordHash) {
      m.passwordHash = adminAuth.hashPassword(crypto.randomBytes(18).toString('base64url'));
      m.mustChangePassword = true;
      m.token = crypto.randomBytes(24).toString('hex');
      audit(db, 'system', 'merchant.password_backfill', {
        merchantId: m.id, username: m.username, note: '已设置随机初始密码且不可找回，请管理员重置后交付',
      });
    }
  }
  // 联盟服务单补"券前总额/优惠/应付/服务费收款状态"（V4.4）：历史单无优惠快照，按未减免处理
  for (const a of db.allianceOrders.all()) {
    if (!Number.isInteger(a.discountFen)) a.discountFen = 0;
    if (!Number.isInteger(a.payableFen)) a.payableFen = a.amountFen || 0;
    if (!a.feeStatus) a.feeStatus = 'legacy'; // 历史单不生成应收单，分佣按旧口径结算
  }
  // 商品图自动绑定约定路径 public/img/products/{id}.png|jpg（未显式配置 imageUrl 时生效）
  {
    const imgDir = path.join(__dirname, '../public/img/products');
    for (const p of db.products.all()) {
      if (p.imageUrl) continue;
      for (const ext of ['.png', '.jpg', '.jpeg', '.webp']) {
        if (fs.existsSync(path.join(imgDir, p.id + ext))) { p.imageUrl = '/img/products/' + p.id + ext; break; }
      }
    }
  }
  const licenseBackfill = backfillMerchantLicenses(db, { audit });
  return { demoData, licenseBackfill };
}

module.exports = { runMigrations, disableDemoData, backfillMerchantLicenses, DEMO_MERCHANT_IDS };
