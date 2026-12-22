'use strict';
/**
 * 公开接口路由（无需登录即可访问）。
 * 覆盖：首页、商品与阶梯、附近商家、广告位、公开统计、贡献分公示、可领券列表、商家入驻申请。
 *
 * 合规要点：
 * - 身份一律取会话（attachUser 已挂 req.user），公开接口**不接受**前端传入的 userId 作为身份依据；
 * - 贡献分参考价值只作透明公示，接口内不得出现兑付/保本承诺；
 * - 入驻申请为公开提交入口：只落"申请单"，建档与初始口令必须由管理员审核通过后签发；
 * - 已拼件数等销量类数据取自真实订单聚合索引，不允许出现虚构销量。
 */
module.exports = function register(app, ctx) {
  const { db, svc, ad, ladder, coupon, nearby, quarter, orderIndex, catalog, merchant, fenToYuan, ops, content, contentSecurity, config, requireUser } = ctx;
  const { publicCache } = ctx;
  // TTL 对齐各接口 Cache-Control 的 max-age（30s/30s/60s）
  const poolCache = publicCache(30 * 1000);
  const statsCache = publicCache(30 * 1000);
  const contributionCache = publicCache(60 * 1000);
  // 公开下发白名单（致命-1）：仅前端渲染所需的布尔功能开关；
  // wxmp（AppSecret）、分佣比例、限额等内部配置一律不下发，后台改读鉴权接口 GET /api/admin/switches。
  const PUBLIC_SWITCH_KEYS = Object.keys(config.DEFAULTS).filter((k) => typeof config.DEFAULTS[k] === 'boolean');

  // ---------- 健康检查探针（负载均衡/Nginx/PM2 探活；无需鉴权，不泄露敏感信息） ----------
  app.get('/api/health', (req, res) => {
    let dbOk = false;
    try { dbOk = Array.isArray(db.users.all()); } catch (e) { /* ignore */ }
    res.status(dbOk ? 200 : 503).json({
      ok: dbOk,
      ts: Date.now(),
      uptime: Math.floor(process.uptime()),
      version: require('../../package.json').version,
      // 不返回存储驱动等实现细节（防信息泄露）
    });
  });

  // ---------- 首页 / 商品 ----------
  app.get('/api/home', (req, res) => {
    const switches = {};
    for (const k of PUBLIC_SWITCH_KEYS) switches[k] = db.switches.get(k) === true;
    const stdOrder = catalog.DEFAULT_CATEGORIES.map((d) => d.name);
    const cats = [...db.categories.all()];
    // 排序：标准本地生活类目按预置顺序在前（供首页金刚区 5×2 宫格），其余类目排后（仅胶囊条展示）
    cats.sort((a, b) => {
      const ia = stdOrder.indexOf(a.name), ib = stdOrder.indexOf(b.name);
      return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
    });
    res.json({
      banner: ad.listAdsForPosition(db, 'home_banner'),
      categories: cats.map((c) => ({ id: c.id, name: c.name, r: c.r, n: ladder.stepCount(c.r), icon: c.icon || '', iconImage: c.iconImage || '' })),
      switches,
      downgrade: false, // 兼容旧客户端；不再按审核切换功能
      opsSlides: ops.listOpsSlides(db), // 首页轮播运营帧（后台可配；为空时前端用内置兜底）
      rulesVersion: svc.currentRules(db).version, // 规则版本（下单前确认用，V3.3 §5.2-1）
    });
  });

  // ---------- 规则版本（公开只读；确认留档需登录，见 routes/user.js） ----------
  app.get('/api/rules/version', (req, res) => res.json(svc.currentRules(db)));

  // ---------- 备案信息（公安联网备案 / ICP）：公开只读，号留空时对应项为 null ----------
  app.get('/api/filing', (req, res) => res.json(content.filingInfo(db)));

  // ---------- 文案配置（后台可编辑；留空的 key 由小程序内置文案兜底）----------
  app.get('/api/content', (req, res) => res.json(content.listContent(db)));

  // ---------- 广告位展示与曝光/点击（V3.7，公开接口） ----------
  app.get('/api/ads', (req, res) => {
    res.json(ad.listAdsForPosition(db, String(req.query.position || 'home_banner')));
  });
  app.post('/api/ads/impression', (req, res) => {
    // 身份一律取会话：匿名曝光不接受 body 传入 userId（防统计伪造 / 越权抬升广告数）
    res.json(ad.recordImpression(db, { bookingId: req.body.bookingId, userId: req.user ? req.user.id : null }));
  });
  app.post('/api/ads/click', (req, res) => {
    // 同上：匿名点击只记统计，不接受伪造的 userId
    res.json(ad.recordClick(db, { bookingId: req.body.bookingId, userId: req.user ? req.user.id : null }));
  });

  app.get('/api/products', (req, res) => {
    const { categoryId } = req.query;
    // 身份来自会话（attachUser 已解析），不再信任 query 里的 userId
    const userId = req.user ? req.user.id : null;
    const list = db.products.where((p) => p.status === 'on_sale' && (!categoryId || p.categoryId === categoryId));
    res.json(list.map((p) => {
      // 成本项（costFen/税费率/单均运营成本）与审核内部字段属商家/平台机密，不得下发到用户端
      const { costFen, taxFeeRate, opCostFen, submittedAt, reviewedAt, reviewNote, ...pubP } = p;
      const cat = db.categories.get(p.categoryId);
      const cur = userId ? svc.currentStep(db, userId, cat.id, p.id) : { step: 1, done: 0 };
      const n = cur.done > 0 && cur.n ? cur.n : ladder.stepCount(cat.r);
      const pricingReview = userId && svc.productPricingReview(db, userId, p);
      const step = cur.step;
      // 已拼件数：该商品有效支付订单数（真实数据，非虚构销量）—— 走聚合索引，避免逐商品全表扫描
      const sold = orderIndex.soldCount(db, p.id);
      const ladderEnabled = p.ladderEnabled !== false;
      return { ...pubP, ladderEnabled, priceYuan: fenToYuan(p.priceFen), n, total: n + ladder.REBATE_RATES.length, pricingReview: !!pricingReview, nextPayFen: pricingReview ? null : (ladderEnabled ? ladder.priceAtStep(p.priceFen, n, step) : p.priceFen), myStep: pricingReview ? null : step, soldCount: sold };
    }));
  });

  app.get('/api/products/:id', (req, res) => {
    const p = db.products.get(req.params.id);
    // 待审核 / 已驳回的商品尚未上架，对用户端一律视为不存在（防按 ID 直接探测未过审商品）
    if (!p || ['pending_review', 'rejected'].includes(p.status)) return res.status(404).json({ error: 'not found' });
    const { costFen, taxFeeRate, opCostFen, submittedAt, reviewedAt, reviewNote, ...pubP } = p;
    const cat = db.categories.get(p.categoryId);
    const userId = req.user ? req.user.id : null;
    const cur = userId ? svc.currentStep(db, userId, cat.id, p.id) : { step: 1, done: 0 };
    const n = cur.done > 0 && cur.n ? cur.n : ladder.stepCount(cat.r);
    const pricingReview = userId && svc.productPricingReview(db, userId, p);
    const step = cur.step;
    const ladderEnabled = p.ladderEnabled !== false;
    res.json({
      ...pubP, ladderEnabled, priceYuan: fenToYuan(p.priceFen), n, total: n + ladder.REBATE_RATES.length, pricingReview: !!pricingReview, myStep: pricingReview ? null : step,
      soldCount: orderIndex.soldCount(db, p.id),
      nextPayFen: pricingReview ? null : (ladderEnabled ? ladder.priceAtStep(p.priceFen, n, step) : p.priceFen),
      ladderExampleFen: pricingReview || !ladderEnabled ? [] : ladder.ladderTable(p.priceFen, n), // 示例阶梯；不参加复购时为空表，前端不展示阶梯
    });
  });

  // ---------- 只读合作商户名录：不含商品、券、订单、核销、支付或平台返利 ----------
  // 仅商家确认的 memberOffer 后才出现在名录；目录公开浏览，享受优惠须登录并展示服务端校验的会员凭证。
  app.get('/api/partners/member-pass', requireUser, (req, res) => {
    const user = db.users.get(String(req.user.id)) || {};
    res.set('Cache-Control', 'no-store');
    res.json({
      authenticated: true,
      memberCode: String(req.user.id).slice(-8).toUpperCase(),
      nickname: String(user.nickname || '').trim() || '八方聚用户',
      issuedAt: new Date().toISOString(),
    });
  });

  app.get('/api/partners', (req, res) => {
    res.set('Cache-Control', 'public, max-age=60');
    const items = db.merchants.where((m) => m.status === 'active' && String(m.memberOffer || '').trim())
      .map((m) => ({
        id: m.id,
        name: m.name || '',
        category: m.category || '',
        address: m.address || '',
        phone: m.phone || '',
        coverUrl: m.coverUrl || '',
        intro: m.intro || '',
        businessHours: m.businessHours || '',
        memberOffer: String(m.memberOffer || '').trim(),
        updatedAt: m.profileUpdatedAt || null,
      }))
      .sort((a, b) => a.category.localeCompare(b.category, 'zh-Hans') || a.name.localeCompare(b.name, 'zh-Hans'))
      .slice(0, 300);
    res.json({ items });
  });

  // ---------- 附近商家（异业联盟 · 本地生活，公开接口；登录态仅用于券领取状态） ----------
  // 注意：/api/merchants/nearby 必须先于 /api/merchants/:id 注册，否则会被通配路由吃掉
  app.get('/api/merchants/nearby', (req, res) => {
    const r = nearby.nearbyMerchants(db, {
      lat: req.query.lat, lng: req.query.lng,
      radiusM: req.query.radius, keyword: req.query.keyword, category: req.query.category,
      userId: req.user ? req.user.id : null,
    });
    res.json(r);
  });

  app.get('/api/merchants/:id', (req, res) => {
    const r = nearby.merchantDetail(db, {
      merchantId: req.params.id, lat: req.query.lat, lng: req.query.lng,
      userId: req.user ? req.user.id : null,
    });
    if (!r) return res.status(404).json({ error: '商家不存在或已停用' });
    res.json(r);
  });

  // ---------- 阶梯进度公示（公开只读，登录后返回本人步位） ----------
  app.get('/api/ladder', (req, res) => {
    const { categoryId } = req.query;
    const cat = db.categories.get(categoryId);
    if (!cat) return res.status(404).json({ error: 'category not found' });
    const userId = req.user ? req.user.id : null;
    const productId = req.query.productId ? String(req.query.productId) : null;
    const product = productId ? db.products.get(productId) : null;
    if (productId && (!product || String(product.categoryId) !== String(categoryId))) return res.status(400).json({ error: '商品与类目不匹配' });
    const cur = userId && productId ? svc.currentStep(db, userId, cat.id, productId) : { step: productId ? 1 : null, done: productId ? 0 : null };
    const n = cur.done > 0 && cur.n ? cur.n : ladder.stepCount(cat.r);
    res.json({ categoryId, productId, scope: 'product', r: cat.r, n, total: n + ladder.REBATE_RATES.length, myStep: cur.step, done: cur.done, ladderEnabled: product ? product.ladderEnabled !== false : true });
  });

  // ---------- 分红池余额公示（只读，不构成兑付承诺） ----------
  app.get('/api/dividend/pool', poolCache, (req, res) => {
    res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
    res.json({ balanceFen: svc.poolBalanceFen(db), balanceYuan: fenToYuan(svc.poolBalanceFen(db)) });
  });

  // ---------- 官网公开统计（真实聚合：在营商家 / 注册用户 / 累计为居民节省） ----------
  app.get('/api/stats/public', statsCache, (req, res) => {
    res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
    const merchants = db.merchants.where((m) => m.status === 'active').length;
    const users = db.users.all().length;
    let savedFen = 0;
    for (const o of db.orders.all()) {
      if (o.status !== 'refunded' && o.status !== 'cancelled' && o.status !== 'pending_pay') {
        savedFen += Math.max(0, (o.priceFen || 0) - (o.paidFen || 0));
      }
    }
    res.json({ merchants, users, savedFen, savedYuan: fenToYuan(savedFen) });
  });

  // ---------- 贡献分参考价值（只读公示，无兑付入口） ----------
  app.get('/api/contribution/value', contributionCache, (req, res) => {
    res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=120');
    const fen = quarter.contributionUnitValueFen(db);
    const totalWeight = db.contributions.all().reduce((s, c) => s + c.weight, 0);
    res.json({
      unitValueFen: fen,
      unitValueYuan: fen == null ? null : fenToYuan(fen),
      totalWeight,
      notice: '贡献分单位参考价值仅作透明公示，不构成任何兑换或兑付承诺；兑现唯一通道为季度分红；不承诺只涨不跌。',
    });
  });

  // ---------- 联盟券（用户端可领券列表，公开浏览；领券动作需登录，见 routes/user.js） ----------
  app.get('/api/coupons/available', (req, res) => {
    res.json(coupon.listAvailableCoupons(db, { userId: req.user ? req.user.id : null, merchantId: req.query.merchantId }));
  });

  // ---------- 商家入驻资质（公开提交 → 管理员审核 → 通过建档） ----------
  app.post('/api/merchant-entry/apply', async (req, res) => {
    try {
      const b = req.body || {};
      // 入驻资料会进入商家公开主页：名称、类目、地址、备注均先过内容安全。
      await contentSecurity.assertTexts(db, [
        { content: b.name, scene: 2, targetType: 'merchant_application' },
        { content: b.category, scene: 2, targetType: 'merchant_application' },
        { content: b.address, scene: 2, targetType: 'merchant_application' },
        { content: b.remark, scene: 2, targetType: 'merchant_application' },
      ]);
      res.json({ ok: true, application: merchant.submitEntryApplication(db, b) });
    } catch (e) { res.status(e.status || 400).json({ error: e.message, code: e.code }); }
  });

  // ---------- 入驻进度查询：名称 + 手机号双因子匹配，只回状态/时间/驳回原因 ----------
  // 申请人未注册、无登录态，提交后只能"干等平台通知"是断点；此接口让商家可自助查进度。
  // 信息暴露面刻意收窄：不返回证照、联系人、地址等任何申请内容，仅状态三态。
  // 按 IP 限速（每分钟 30 次，进程内滑动窗口），防名称+手机号枚举。
  const _statusHits = new Map(); // ip -> { count, resetAt }
  app.get('/api/merchant-entry/status', (req, res) => {
    const ip = String(req.ip || req.socket?.remoteAddress || 'unknown').replace(/^::ffff:/, '');
    const now = Date.now();
    let b = _statusHits.get(ip);
    if (!b || now > b.resetAt) { b = { count: 0, resetAt: now + 60000 }; _statusHits.set(ip, b); }
    b.count += 1;
    if (b.count > 30) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((b.resetAt - now) / 1000))));
      return res.status(429).json({ error: '请求过于频繁，请稍后再试' });
    }
    if (_statusHits.size > 5000) {
      for (const [k, v] of _statusHits) if (now > v.resetAt) _statusHits.delete(k);
    }
    const name = String(req.query.name || '').trim();
    const phone = String(req.query.phone || '').trim();
    if (!name || !phone) return res.status(400).json({ error: '请填写商家名称与申请时联系电话' });
    const list = db.merchantApplications.all()
      .filter((a) => a.name === name && a.phone === phone)
      .sort((x, y) => String(x.appliedAt || '').localeCompare(String(y.appliedAt || '')));
    const a = list[list.length - 1];
    if (!a) return res.json({ found: false });
    res.json({
      found: true,
      status: a.status, // pending_review | approved | rejected
      appliedAt: a.appliedAt,
      reviewedAt: a.reviewedAt || null,
      reviewReason: a.status === 'rejected' ? (a.reviewReason || '') : '',
    });
  });
};
