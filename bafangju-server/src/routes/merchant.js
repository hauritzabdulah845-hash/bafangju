'use strict';
/**
 * 商家端路由（异业联盟：券核销 / 广告位 / 收益提现 / 订单履约）。
 * 覆盖：商家登录、券与核销、广告位投放、收益与工作台、订单发货与核销、提现与收款人绑定。
 *
 * 合规要点：
 * - 鉴权中间件在本文件**第一个**注册（Express 按注册顺序匹配，注册在路由之后即被绕过 = P0-1 根因）；
 * - 豁免仅 /login；
 * - 水平越权防护：请求体/查询里的 merchantId、userId 必须与当前会话商家一致，否则 403；
 * - 初始 token / 初始口令仅在签发时返回一次，平台侧不长期明文留存。
 */
const fs = require('node:fs');
const path = require('node:path');

// 生产环境初始密码必须先更换：未改密前只允许改密与退出，避免默认/初始口令直接操作经营数据。
const PASSWORD_CHANGE_ALLOW = new Set(['/change-password', '/logout']);

module.exports = function register(app, ctx) {
  const { db, audit, auth, wxmp, coupon, ad, quarter, merchant, fulfillment, orderIndex, withdraw, catalog, fenToYuan,
    adCenter, adReward, upload, contentSecurity, UPLOAD_DIR, wxShipping, loginLimiter, transfer, promotion, userAccount, financialAccounts } = ctx;

  /** 商家公开文本（商品名/简介/广告标题）统一先过内容安全 */
  async function assertPublicTexts(fields, common = {}) {
    await contentSecurity.assertTexts(db, fields.filter((f) => f && f.content != null && String(f.content).trim()), common);
  }

  /** 商家公开素材：站内 /uploads 需有检测/复核记录；allowReview 用于广告计划（平台审计划时人工复核素材） */
  function assertPublicMedia(url, options = {}) {
    if (!url) return null;
    return contentSecurity.assertMediaUrl(db, { url, ...options });
  }

  // ---------- 商家端鉴权：除登录外全部接口需 Bearer token；越权访问他人数据 403 ----------
  app.use('/api/merchant', function merchantAuthGuard(req, res, next) {
    if (req.path === '/login') return next();
    const h = req.headers.authorization || '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : '';
    const m = merchant.merchantByToken(db, token);
    if (!m) return res.status(401).json({ error: '商家未登录或登录已失效' });
    if (m.status === 'disabled') return res.status(403).json({ error: '商家已被停用，请联系平台管理员' });
    const isProd = String(process.env.NODE_ENV || '').toLowerCase() === 'production';
    if (isProd && m.mustChangePassword && !PASSWORD_CHANGE_ALLOW.has(req.path)) {
      return res.status(403).json({
        error: '请先修改初始密码，再使用商家功能',
        code: 'PASSWORD_CHANGE_REQUIRED',
      });
    }
    req.merchant = m;
    const params = req.method === 'GET' ? req.query : (req.body || {});
    if (params.merchantId && String(params.merchantId) !== m.id) return res.status(403).json({ error: '无权操作其他商家数据' });
    if (params.userId && String(params.userId) !== m.id) return res.status(403).json({ error: '无权操作其他商家数据' });
    next();
  });

  // ---------- 登录（高-2：复用 loginLimiter 双维度限流，账号键加 merchant: 前缀与管理员隔离） ----------
  app.post('/api/merchant/login', (req, res) => {
    const ip = (req.ip || req.socket?.remoteAddress || 'unknown').replace(/^::ffff:/, '');
    const username = 'merchant:' + String(req.body?.username || '');
    const block = loginLimiter.checkAllowed({ ip, username });
    if (block) {
      audit(db, 'merchant', 'merchant.login_locked', {
        username: String(req.body?.username || '') || null, ip, reason: block.reason, retryAfterSec: block.retryAfterSec,
      });
      res.set('Retry-After', String(block.retryAfterSec));
      return res.status(429).json({ error: '账号或密码错误（尝试过于频繁）' });
    }
    try {
      const { merchant: m, replay } = merchant.merchantLogin(db, req.body || {});
      loginLimiter.recordSuccess({ ip, username });
      res.json({
        merchantId: m.id, name: m.name, username: m.username || m.name,
        token: m.token, mustChangePassword: !!m.mustChangePassword, replay,
      });
    } catch (e) {
      const { ipLocked, accountLocked } = loginLimiter.recordFailure({ ip, username });
      if (ipLocked || accountLocked) {
        audit(db, 'merchant', 'merchant.login_lock_triggered', {
          username: String(req.body?.username || '') || null, ip, ipLocked, accountLocked,
        });
      }
      res.status(400).json({ error: e.message });
    }
  });

  // ---------- 退出登录：服务端轮换 token，旧 token 立即失效 ----------
  app.post('/api/merchant/logout', (req, res) => {
    merchant.merchantLogout(db, req.merchant.token);
    res.json({ ok: true });
  });

  // ---------- 我的入驻资料（只读）：已入驻商家在「我的 → 入驻资料」查看 ----------
  // 证照原图存私有目录、仅管理后台可查看，这里只回传「是否已提交」，不下发证照 URL。
  // 仅返回 req.merchant 的白名单字段，不 spread 整行（含 passwordHash / token）。
  app.get('/api/merchant/profile', (req, res) => {
    const m = req.merchant;
    const apps = db.merchantApplications.all()
      .filter((a) => a.type !== 'profile_change'
        && (a.merchantId === m.id || (a.status === 'approved' && a.name === m.name)))
      .sort((x, y) => String(x.appliedAt || '').localeCompare(String(y.appliedAt || '')));
    const a = apps[apps.length - 1] || null;
    res.json({
      id: m.id, name: m.name, username: m.username || m.name,
      contact: m.contact || '', category: m.category || '', address: m.address || '',
      lat: m.lat == null ? null : m.lat, lng: m.lng == null ? null : m.lng,
      // 门店主页展示信息（V4.5 商家自助维护）
      coverUrl: m.coverUrl || '', galleryUrls: merchant.galleryOf(m),
      intro: m.intro || '', memberOffer: m.memberOffer || '', businessHours: m.businessHours || '',
      phone: m.phone || '', profileUpdatedAt: m.profileUpdatedAt || null,
      // 证照是否已提交（商家档案优先，历史商家回退入驻申请）；原图不下发
      licenseSubmitted: !!(m.licenseImgUrl || (a && a.licenseImgUrl)),
      shopSubmitted: !!(m.shopImgUrl || (a && a.shopImgUrl)),
      // 资质变更审核进度（待审/已通过/驳回原因），商家端入驻资料页展示
      profileChange: merchant.profileChangeView(merchant.latestProfileChange(db, m.id)),
      status: m.status, createdAt: m.createdAt || null,
      mustChangePassword: !!m.mustChangePassword,
      // 已绑定用户账号（商家必须先是用户）：绑定后商家介绍的用户进其推广团队，工作台「我的客户」可见
      boundUser: merchant.merchantBoundUserInfo(db, m),
      entry: a ? {
        status: a.status, appliedAt: a.appliedAt || null, reviewedAt: a.reviewedAt || null,
        reviewReason: a.reviewReason || '', contact: a.contact || '', phone: a.phone || '',
        licenseSubmitted: !!a.licenseImgUrl, shopSubmitted: !!a.shopImgUrl,
      } : null,
    });
  });

  // ---------- 绑定用户账号（商家必须先是用户）：商家端自助补绑 ----------
  // 凭「当前小程序已登录的用户会话 token」证明该用户账号归本人所有（同一小程序内用户端与商家端共用登录态存储），
  // 不接受任意邀请码/手机号冒绑他人账号。绑定后商家介绍的用户自动进其推广团队（见 /customers）。
  app.post('/api/merchant/bind-user', (req, res) => {
    try {
      const userToken = String((req.body || {}).userToken || '');
      const u = userToken ? userAccount.userByToken(db, userToken) : null;
      if (!u) return res.status(401).json({ error: '用户登录已失效，请先在小程序用户端登录后再绑定' });
      const r = merchant.bindMerchantUser(db, { merchantId: req.merchant.id, userId: u.id, operator: `merchant:${req.merchant.id}` });
      res.json({ ok: true, replay: r.replay, boundUser: merchant.merchantBoundUserInfo(db, r.merchant) });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  // ---------- 我的客户：绑定用户的直推团队（复用推广域口径，脱敏展示名与用户端一致） ----------
  app.get('/api/merchant/customers', (req, res) => {
    // 商家账号是独立身份；成员同意分享给邀请人不代表同意分享给商家工作台。
    res.set('Cache-Control', 'private, no-store');
    const info = merchant.merchantBoundUserInfo(db, req.merchant);
    if (!info.bound) return res.json({ bound: false, boundUser: info, members: [] });
    res.json({ bound: true, boundUser: info, members: promotion.teamMembers(db, info.userId) });
  });

  // ---------- 商家自助维护「门店主页」（V4.5）：门头照 / 营业时间 / 电话 / 地址 / 简介 ----------
  // 平台做本地展示与到店导流，门店信息由商家自己维护；名称与资质仍走后台/入驻审核。
  app.post('/api/merchant/shop', async (req, res) => {
    try {
      const b = req.body || {};
      if (b.intro !== undefined) {
        await assertPublicTexts([{ content: b.intro, scene: 2, targetType: 'merchant', targetId: req.merchant.id }]);
      }
      if (b.coverUrl !== undefined && String(b.coverUrl || '').trim() && b.coverUrl !== (req.merchant.coverUrl || '')) {
        assertPublicMedia(String(b.coverUrl).trim(), { kind: 'image', targetType: 'merchant', targetId: req.merchant.id });
      }
      if (Array.isArray(b.galleryUrls)) {
        const oldSet = new Set(merchant.galleryOf(req.merchant));
        for (const url of b.galleryUrls) {
          if (url && !oldSet.has(url)) {
            assertPublicMedia(String(url).trim(), { kind: 'image', targetType: 'merchant', targetId: req.merchant.id });
          }
        }
      }
      const { merchant: m, profileChange } = merchant.updateShopProfile(db, {
        merchantId: req.merchant.id,
        coverUrl: b.coverUrl,
        galleryUrls: b.galleryUrls,
        intro: b.intro,
        businessHours: b.businessHours,
        phone: b.phone,
        address: b.address,
        lat: b.lat,
        lng: b.lng,
        operator: `merchant:${req.merchant.id}`,
      });
      res.json({
        ok: true,
        // 地址/坐标变更已转资质审核时回传进度，旧地址继续展示
        profileChange,
        shop: {
          id: m.id, name: m.name, coverUrl: m.coverUrl || '', galleryUrls: merchant.galleryOf(m),
          intro: m.intro || '', memberOffer: m.memberOffer || '',
          businessHours: m.businessHours || '', phone: m.phone || '',
          address: m.address || '', lat: m.lat == null ? null : m.lat, lng: m.lng == null ? null : m.lng,
          profileUpdatedAt: m.profileUpdatedAt || null,
        },
      });
    } catch (e) { res.status(e.status || 400).json({ error: e.message, code: e.code }); }
  });

  // ---------- 资质变更申请（PR2）：名称/证照/类目/地址坐标/联系人，平台审核后生效 ----------
  // 证照走私有上传（purpose=entry 落私有目录），这里只收站内路径；审核期间旧资料继续展示。
  app.post('/api/merchant/profile/change', async (req, res) => {
    try {
      const b = req.body || {};
      const changes = (b.changes && typeof b.changes === 'object') ? b.changes : b;
      await assertPublicTexts([
        { content: changes.name, scene: 2, targetType: 'merchant', targetId: req.merchant.id },
        { content: changes.contact, scene: 2, targetType: 'merchant', targetId: req.merchant.id },
        { content: changes.category, scene: 2, targetType: 'merchant', targetId: req.merchant.id },
        { content: changes.address, scene: 2, targetType: 'merchant', targetId: req.merchant.id },
      ]);
      const appRow = merchant.submitProfileChange(db, {
        merchantId: req.merchant.id, changes, remark: b.remark,
        operator: `merchant:${req.merchant.id}`,
      });
      res.json({ ok: true, profileChange: merchant.profileChangeView(appRow) });
    } catch (e) { res.status(e.status || 400).json({ error: e.message, code: e.code }); }
  });

  // ---------- 商家自助改密（V3.22）：改密成功后旧 token 立即失效，需重新登录 ----------
  app.post('/api/merchant/change-password', (req, res) => {
    try {
      merchant.merchantChangePassword(db, {
        merchantId: req.merchant.id,
        oldPassword: req.body.oldPassword,
        newPassword: req.body.newPassword,
      });
      res.json({ ok: true, mustRelogin: true });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  // ---------- 券：列表 / 发券 / 核销 / 联盟服务单 ----------
  app.get('/api/merchant/coupons', (req, res) => {
    res.json(coupon.listMerchantCoupons(db, req.merchant.id)
      .map((c) => ({ ...c, amountOffYuan: fenToYuan(c.amountOffFen || 0), minSpendYuan: fenToYuan(c.minSpendFen || 0) })));
  });

  // 发券（满减 / 折扣 / 次卡，V3.6）
  app.post('/api/merchant/coupons/create', (req, res) => {
    try {
      const c = coupon.createCoupon(db, { ...req.body, merchantId: req.merchant.id });
      res.json({ ok: true, coupon: c });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  // 暂停/恢复发券（商家自助止损）：停发后用户端立即不可领，已领的券仍可正常核销
  app.post('/api/merchant/coupons/status', (req, res) => {
    try {
      const c = coupon.setCouponStatus(db, {
        merchantId: req.merchant.id,
        couponId: req.body.couponId,
        status: req.body.status,
        operator: `merchant:${req.merchant.id}`,
      });
      res.json({ ok: true, coupon: { id: c.id, status: c.status, statusUpdatedAt: c.statusUpdatedAt || null } });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  // 核销前查券（无副作用）：展示券面 + 可用性，供核销页在填金额前确认
  app.get('/api/merchant/coupons/lookup', (req, res) => {
    try {
      res.json({ ok: true, ...coupon.lookupCoupon(db, { code: req.query.code, merchantId: req.merchant.id }) });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  // 到店核销（核销码 + 券前消费总额）→ 计优惠/应付 + 服务费应收单 + 方案 B 分佣
  app.post('/api/merchant/coupons/redeem', (req, res) => {
    try {
      const r = coupon.redeemCoupon(db, {
        code: req.body.code,
        amountFen: req.body.amountFen,
        merchantId: req.merchant.id,
        operator: `merchant:${req.merchant.id}`,
      });
      res.json({ ok: true, ...r });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  // 服务费账单（只读）：应缴 / 已缴 / 明细，供商家对账缴款
  app.get('/api/merchant/fee-bills', (req, res) => {
    const month = req.query.month || undefined;
    // feeEnabled=false 时前端展示「平台不收取服务费」的说明，而不是让商家以为有欠费
    const couponRate = Number(db.switches.get('couponServiceFeeRate')) || 0;
    const verifyRate = Number(db.switches.get('verificationServiceFeeRate')) || 0;
    res.json({
      feeEnabled: couponRate > 0 || verifyRate > 0,
      rates: { couponRate, verifyRate },
      summary: coupon.feeBillSummary(db, { merchantId: req.merchant.id, month }),
      list: coupon.listFeeBills(db, { merchantId: req.merchant.id, month, limit: 100 })
        .map((b) => ({ ...b, grossFeeYuan: fenToYuan(b.grossFeeFen || 0), receivedYuan: fenToYuan(b.receivedFen || 0) })),
    });
  });

  // 联盟服务单（本店核销记录 + 服务费汇总）
  app.get('/api/merchant/alliance-orders', (req, res) => {
    const summary = coupon.serviceFeeSummary(db, { merchantId: req.merchant.id, month: req.query.month });
    res.json({
      summary,
      list: coupon.listAllianceOrders(db, { merchantId: req.merchant.id, month: req.query.month, limit: 100 }),
    });
  });

  app.post('/api/merchant/coupons/verify', (req, res) => {
    try {
      // merchantId 以会话为准（放在展开之后，忽略前端传值），域层会校验券归属，
      // 此前漏传导致该接口对任何券都报"券不属于当前商家"（死接口）。
      const { redemption, replay } = merchant.verifyCoupon(db, { ...req.body, merchantId: req.merchant.id });
      res.json({ ok: true, replay, redemption });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  // ---------- 广告位 ----------
  app.get('/api/merchant/adslots', (req, res) => {
    res.json(ad.listSlots(db).map((s) => ({ ...s, feePerCycleYuan: fenToYuan(s.feePerCycleFen || 0) })));
  });

  // 我的投放（含曝光/点击/CTR，V3.7）
  app.get('/api/merchant/adslots/mine', (req, res) => {
    res.json({
      summary: ad.adSummary(db, { merchantId: req.merchant.id }),
      list: ad.listMerchantBookings(db, req.merchant.id),
    });
  });

  // 轮播广告位自助预订已停用（V4.3 额度制）：改为「商家线下打款 → 平台发额度 → 平台代投」。
  // 路由保留并返回 410 + 白话提示，商家小程序旧版本提交时能看懂原因，而非 404。
  app.post('/api/merchant/adslots/book', (req, res) => {
    res.status(410).json({ error: '轮播广告已改为平台协助投放，请联系平台运营；您可以在「轮播广告」页面查看投放进度和效果。' });
  });

  // ---------- 我的商品（商家上传 → 平台审核 → 上架，V3.23） ----------
  // 可选类目（r 由平台定，商家只能选不能改，防虚报利润率）
  app.get('/api/merchant/categories', (req, res) => {
    res.json(catalog.adminListCategories(db).map((c) => ({ id: c.id, name: c.name, r: c.r, n: c.n })));
  });

  // 我的商品列表（含审核状态与驳回原因）
  app.get('/api/merchant/products', (req, res) => {
    res.json(catalog.listMerchantProducts(db, req.merchant.id)
      .map((p) => ({ ...p, priceYuan: fenToYuan(p.priceFen || 0), costYuan: fenToYuan(p.costFen || 0) })));
  });

  // 提交新商品（merchantId 以会话为准；提交后待平台审核，通过才上架）
  app.post('/api/merchant/products/create', async (req, res) => {
    try {
      const b = req.body || {};
      await assertPublicTexts([
        { content: b.name, scene: 3, targetType: 'product' },
        { content: b.sellingPoint, scene: 3, targetType: 'product' },
        { content: b.description, scene: 3, targetType: 'product' },
      ]);
      assertPublicMedia(b.imageUrl, { kind: 'image', targetType: 'product' });
      if (Array.isArray(b.detailImages)) {
        b.detailImages.forEach((url) => assertPublicMedia(url, { kind: 'image', targetType: 'product' }));
      }
      const p = catalog.submitProductByMerchant(db, { ...b, merchantId: req.merchant.id });
      res.json({ ok: true, product: p });
    } catch (e) { res.status(e.status || 400).json({ error: e.message, code: e.code }); }
  });

  // 修改我的商品（保存后回到待审核，审核通过才恢复上架）
  app.post('/api/merchant/products/update', async (req, res) => {
    try {
      const b = req.body || {};
      const old = db.products.get(String(b.productId || ''));
      if (!old) throw new Error('商品不存在');
      if (String(old.merchantId || '') !== req.merchant.id) throw new Error('无权修改其他商家的商品');
      const textFields = [];
      if (b.name !== undefined && String(b.name).trim()) textFields.push({ content: b.name, scene: 3, targetType: 'product', targetId: old.id });
      if (b.sellingPoint !== undefined && String(b.sellingPoint).trim()) textFields.push({ content: b.sellingPoint, scene: 3, targetType: 'product', targetId: old.id });
      if (b.description !== undefined && String(b.description).trim()) textFields.push({ content: b.description, scene: 3, targetType: 'product', targetId: old.id });
      if (textFields.length) await assertPublicTexts(textFields);
      if (b.imageUrl !== undefined && b.imageUrl !== (old.imageUrl || '')) {
        assertPublicMedia(b.imageUrl, { kind: 'image', targetType: 'product', targetId: old.id });
      }
      if (Array.isArray(b.detailImages)) {
        const oldSet = new Set(Array.isArray(old.detailImages) ? old.detailImages : []);
        b.detailImages.forEach((url) => {
          if (!oldSet.has(url)) assertPublicMedia(url, { kind: 'image', targetType: 'product', targetId: old.id });
        });
      }
      const p = catalog.merchantUpdateProduct(db, { ...b, merchantId: req.merchant.id });
      res.json({ ok: true, product: p });
    } catch (e) { res.status(e.status || 400).json({ error: e.message, code: e.code }); }
  });

  // ---------- 收益与工作台 ----------
  app.get('/api/merchant/earnings', (req, res) => {
    let id;
    try { id = financialAccounts.assertMerchantReady(db, req.merchant.id); }
    catch (e) { return res.status(409).json({ error: e.message, code: 'FINANCIAL_REVIEW' }); }
    const acc = db.earnings.get(id) || { balanceFen: 0, frozenFen: 0, withdrawFrozenFen: 0 };
    res.json({
      balanceFen: acc.balanceFen, frozenFen: acc.frozenFen, withdrawFrozenFen: acc.withdrawFrozenFen || 0,
      debtFen: acc.debtFen || 0, withdrawBlocked: !!acc.withdrawBlocked,
      flows: db.earningFlows.where((f) => f.userId === id).sort((a, b) => (a.ts < b.ts ? 1 : -1)).slice(0, 50),
    });
  });

  // 商家工作台总览（真实聚合：券 / 核销 / 广告预订 / 收益 + 近 7 日核销趋势）
  app.get('/api/merchant/overview', (req, res) => {
    const id = req.merchant.id;
    const coupons = db.coupons.where((c) => c.merchantId === id);
    const redemptions = db.couponRedemptions.where((r) => r.merchantId === id);
    const bookings = db.adBookings.where((b) => b.merchantId === id);
    const review = financialAccounts.ensureMerchantIsolation(db, id) !== 'isolated';
    const acc = review ? {} : (db.earnings.get(financialAccounts.merchantAccountId(id)) || {});
    const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const trend = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(Date.now() - i * 86400000);
      const key = dayKey(d);
      trend.push({
        date: key.slice(5).replace('-', '/'),
        count: redemptions.filter((r) => dayKey(new Date(r.ts)) === key).length,
      });
    }
    res.json({
      couponCount: coupons.length,
      couponValid: coupons.filter((c) => c.status === 'valid').length,
      redeemedCount: redemptions.length,
      adBookingCount: bookings.length,
      balanceFen: review ? null : (acc.balanceFen || 0),
      frozenFen: review ? null : (acc.frozenFen || 0),
      financialReview: review,
      // 履约待办（V3.5）：待发货 / 待核销 —— 走聚合索引，避免两遍全表扫描
      ...orderIndex.merchantPending(db, id),
      trend,
    });
  });

  // ---------- 订单履约（发货 / 到店核销，V3.5） ----------
  app.get('/api/merchant/orders', (req, res) => {
    const mid = req.merchant.id;
    const status = req.query.status;
    const list = db.orders
      .where((o) => o.merchantId === mid && (!status || o.status === status))
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .slice(0, 100)
      .map((o) => {
        const p = db.products.get(o.productId) || {};
        const { adminArchivedAt, adminArchivedBy, adminTestOrder, wxTradeNo, ...visible } = o;
        return { ...visible, productName: p.name || '', priceYuan: fenToYuan(o.priceFen), paidYuan: fenToYuan(o.paidFen) };
      });
    res.json(list);
  });

  app.post('/api/merchant/orders/ship', async (req, res) => {
    try {
      const operator = `merchant:${req.merchant.id}`;
      const order = fulfillment.shipOrder(db, {
        orderId: req.body.orderId,
        company: req.body.company,
        trackingNo: req.body.trackingNo,
        operator,
        merchantId: req.merchant.id,
      });
      const wxShippingRes = await wxShipping.reportOrderShipping(db, order, { operator });
      res.json({ ok: true, order: { id: order.id, status: order.status }, wxShipping: wxShippingRes });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  app.post('/api/merchant/orders/verify', async (req, res) => {
    try {
      const operator = `merchant:${req.merchant.id}`;
      const order = fulfillment.verifyStoreOrder(db, {
        orderId: req.body.orderId,
        verifyCode: req.body.verifyCode,
        operator,
        merchantId: req.merchant.id,
      });
      const wxShippingRes = await wxShipping.reportOrderShipping(db, order, { operator });
      res.json({ ok: true, order: { id: order.id, status: order.status }, wxShipping: wxShippingRes });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  // ---------- 提现 ----------
  app.post('/api/merchant/withdraw/apply', (req, res) => {
    try {
      // 高-3：提现需近期登录（24h 内登录过），防 token 泄漏后被直接提走
      const lastLogin = Date.parse(req.merchant.lastLoginAt || 0);
      if (!lastLogin || Date.now() - lastLogin > 24 * 3600 * 1000) {
        return res.status(401).json({ error: '登录已过期，请重新登录后重试', code: 'REAUTH_REQUIRED' });
      }
      // 拒审根因修复：未绑定收款微信时申请前拦截并引导绑定，不再受理后发放失败卡冻结
      const accountId = financialAccounts.assertMerchantReady(db, req.merchant.id);
      if (!withdraw.receiverOf(db, accountId).bound) {
        return res.status(400).json({ error: '请先绑定收款微信后再提现', code: 'RECEIVER_NOT_BOUND' });
      }
      const { request, replay } = withdraw.applyWithdraw(db, {
        userId: accountId, fen: req.body?.fen, idempotencyKey: req.body?.idempotencyKey,
      });
      // 商家申请只冻结余额，须由平台管理员人工审核后才发起付款。
      res.json({ ok: true, replay, request });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  app.get('/api/merchant/withdraw/status', (req, res) => {
    try { res.json({ ...withdraw.withdrawStatus(db, financialAccounts.assertMerchantReady(db, req.merchant.id)), transferJsapi: transfer.transferJsapiParams() }); }
    catch (e) { res.status(409).json({ error: e.message, code: 'FINANCIAL_REVIEW' }); }
  });

  app.post('/api/merchant/withdraw/confirm', async (req, res) => {
    try {
      // 高-8：真实通道下 confirm 仅作触发查单，以微信侧 SUCCESS 为准；mock/开发态保持本地确认
      const t = (db._transferProvider && db._transferProvider.name === 'wechat')
        ? await transfer.syncTransferState(db, { transferId: req.body?.transferId, userId: financialAccounts.assertMerchantReady(db, req.merchant.id) })
        : withdraw.confirmTransfer(db, { transferId: req.body?.transferId, userId: financialAccounts.assertMerchantReady(db, req.merchant.id) });
      res.json({ ok: true, transfer: t });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  // ---------- 提现收款人 openid 绑定（商家工作台，单小程序双角色） ----------
  app.post('/api/merchant/withdraw/bind-receiver', async (req, res) => {
    try {
      const isProd = String(process.env.NODE_ENV || '').toLowerCase() === 'production';
      // 生产环境收款 openid 只能由 wx.login code 在服务端换取，不接受客户端直传。
      if (isProd && !req.body.code) {
        return res.status(400).json({ error: '请通过微信授权绑定收款账号' });
      }
      let openid = isProd ? null : req.body.openid;
      let devMode = false;
      if (req.body.code) {
        // 生产主通道：wx.login code → code2session（openid 仅服务端持有）。
        // V4.0 合并：商家工作台并入用户端小程序（同一 AppID），直接用用户端配置换取 openid；
        // 历史上两端 appid 分离的 WX_MERCHANT_* 通道已废弃。
        const wx = wxmp.getConfig(db);
        if (isProd && (!wx.appid || !wx.secret)) {
          return res.status(503).json({ error: '微信登录配置不完整，暂时无法绑定收款微信' });
        }
        const session = await auth.code2session({ code: req.body.code, appid: wx.appid, secret: wx.secret });
        if (isProd && session.devMode) {
          return res.status(503).json({ error: '微信登录配置不完整，暂时无法绑定收款微信' });
        }
        openid = session.openid;
        devMode = session.devMode;
      }
      const r = withdraw.bindReceiver(db, {
        userId: financialAccounts.assertMerchantReady(db, req.merchant.id), openid, name: req.body.name, operator: `merchant:${req.merchant.id}`,
      });
      audit(db, `merchant:${req.merchant.id}`, 'withdraw.bind_receiver_via', devMode ? 'dev_code' : (req.body.code ? 'wx_code' : 'manual'));
      res.json({ ok: true, devMode, ...r });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  app.get('/api/merchant/withdraw/receiver', (req, res) => {
    try { res.json(withdraw.receiverOf(db, financialAccounts.assertMerchantReady(db, req.merchant.id))); }
    catch (e) { res.status(409).json({ error: e.message, code: 'FINANCIAL_REVIEW' }); }
  });

  // ---------- 广告中心 V4.2：商家自助投放（额度制，不接在线支付）----------
  app.post('/api/merchant/upload/video', (req, res) => {
    try {
      const buf = upload.decodeVideoPayload(req.body?.dataBase64);
      const type = upload.detectVideoType(buf);
      if (!type) throw new upload.UploadError('仅支持 MP4 / MOV 视频（按文件真实内容判定）');
      upload.assertMinuteRate(`min:merchant:${req.merchant.id}`, 10);
      fs.mkdirSync(UPLOAD_DIR, { recursive: true });
      const name = upload.randomFileName(type.ext);
      fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
      const url = `/uploads/${name}`;
      const security = contentSecurity.queueMediaReview(db, {
        mediaUrl: url, kind: 'video', targetType: 'merchant_upload', targetId: req.merchant.id,
        operator: `merchant:${req.merchant.id}`,
      });
      audit(db, `merchant:${req.merchant.id}`, 'merchant.upload_video', {
        tier: 'merchant', url, bytes: buf.length, securityStatus: security.status, reviewId: security.reviewId,
      });
      res.json({
        ok: true, url, bytes: buf.length, securityStatus: security.status,
        ...(security.status === 'review' ? { warning: '视频已进入安全待审，平台审核广告计划时一并复核' } : {}),
      });
    } catch (e) {
      res.status((e && e.status) || 400).json({ error: (e && e.message) || '上传失败' });
    }
  });

  /** 商家工作台：额度 + 自己的计划（含效果） + 结算单 + 计费预览所需配置 */
  app.get('/api/merchant/ad-center', (req, res) => {
    const mid = req.merchant.id;
    res.json({
      quota: adCenter.quotaOf(db, mid),
      videos: adCenter.listVideosForMerchant(db, mid),
      settlements: adCenter.listSettlements(db, { merchantId: mid }),
      shareRate: db.switches.get('adRewardShareRate'),
      chargePresetsFen: adReward.CHARGE_PRESETS_FEN,
    });
  });

  const mac = (fn) => async (req, res) => {
    try { res.json({ ok: true, ...(await fn(req)) }); }
    catch (e) { res.status(e.status || 400).json({ error: e.message, code: e.code }); }
  };
  /** 越权护栏：任何计划操作都必须属于当前会话商家 */
  const ownVideo = (req) => {
    const v = db.adVideos.get(String(req.body?.videoId || ''));
    if (!v || v.merchantId !== req.merchant.id) throw new Error('无权操作该计划');
    return v;
  };

  app.post('/api/merchant/ad-videos/create', mac((req) => ({
    video: adCenter.merchantCreateVideo(db, { ...req.body, merchantId: req.merchant.id }),
  })));
  app.post('/api/merchant/ad-videos/material', mac((req) => {
    ownVideo(req);
    return { video: adCenter.updateVideoMaterial(db, { ...req.body, operator: `merchant:${req.merchant.id}` }) };
  }));
  app.post('/api/merchant/ad-videos/append-budget', mac((req) => ({
    video: adCenter.merchantAppendBudget(db, { ...req.body, merchantId: req.merchant.id }),
  })));
  app.get('/api/merchant/quota-flows', (req, res) => {
    const mid = req.merchant.id;
    res.json({
      flows: db.adQuotaFlows.where((f) => f.merchantId === mid)
        .sort((a, b) => (a.ts < b.ts ? 1 : -1)).slice(0, 100),
    });
  });
};
