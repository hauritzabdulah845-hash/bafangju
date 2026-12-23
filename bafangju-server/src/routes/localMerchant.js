'use strict';
/** 本地生活商户自助端：独立身份与门店资料 API；不包含电商商品、订单、券、核销、收费或结算。 */

// 入驻申请防刷：单 IP 每小时最多 10 次提交（进程内滑动窗口，重启清零；申请量低可接受）
const APPLY_LIMIT = { max: 10, windowMs: 60 * 60_000 };
const applyHits = new Map(); // ip -> [timestamps]
function applyRateLimited(ip) {
  const now = Date.now();
  const hits = (applyHits.get(ip) || []).filter((t) => now - t < APPLY_LIMIT.windowMs);
  hits.push(now);
  applyHits.set(ip, hits);
  return hits.length > APPLY_LIMIT.max;
}
const clientIp = (req) => (req.ip || req.socket?.remoteAddress || 'unknown').replace(/^::ffff:/, '');

module.exports = function register(app, ctx) {
  const { db, localMerchant, loginLimiter, audit, contentSecurity } = ctx;
  const path = '/api/local-merchant';

  // ---------- 自助入驻申请（未登录可达：限流 + 字段校验 + 内容安全检测） ----------
  app.post(`${path}/apply`, async (req, res) => {
    if (applyRateLimited(clientIp(req))) {
      return res.status(429).json({ error: '提交过于频繁，请稍后再试' });
    }
    try {
      const body = req.body || {};
      await contentSecurity.assertTexts(db, [
        { content: body.name, scene: 2, targetType: 'local_merchant_application' },
        { content: body.category, scene: 2, targetType: 'local_merchant_application' },
        { content: body.contact, scene: 2, targetType: 'local_merchant_application' },
        { content: body.address, scene: 2, targetType: 'local_merchant_application' },
        { content: body.intro, scene: 2, targetType: 'local_merchant_application' },
      ]);
      const row = localMerchant.submitApplication(db, body);
      res.json({
        ok: true, applicationId: row.id, status: row.status,
        message: '入驻申请已提交，平台审核通过后凭手机号和自设密码登录商户端',
      });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  // 申请状态查询：凭手机号+自设密码；失败走登录限流防枚举，错误文案统一
  app.post(`${path}/apply/status`, (req, res) => {
    const ip = clientIp(req);
    const username = `local-apply-status:${String(req.body?.phone || '')}`;
    const block = loginLimiter.checkAllowed({ ip, username });
    if (block) {
      res.set('Retry-After', String(block.retryAfterSec));
      return res.status(429).json({ error: '查询过于频繁，请稍后再试' });
    }
    try {
      const view = localMerchant.applicationStatus(db, req.body || {});
      loginLimiter.recordSuccess({ ip, username });
      res.json({ ok: true, application: view });
    } catch (e) {
      loginLimiter.recordFailure({ ip, username });
      res.status(400).json({ error: '手机号或密码不正确' });
    }
  });

  app.post(`${path}/login`, (req, res) => {
    const ip = (req.ip || req.socket?.remoteAddress || 'unknown').replace(/^::ffff:/, '');
    const username = `local-merchant:${String(req.body?.username || '')}`;
    const block = loginLimiter.checkAllowed({ ip, username });
    if (block) {
      res.set('Retry-After', String(block.retryAfterSec));
      return res.status(429).json({ error: '账号或密码错误（尝试过于频繁）' });
    }
    try {
      const result = localMerchant.login(db, req.body || {});
      loginLimiter.recordSuccess({ ip, username });
      res.json({ token: result.token, merchant: localMerchant.profile(result.merchant) });
    } catch (e) {
      loginLimiter.recordFailure({ ip, username });
      res.status(401).json({ error: '账号或密码错误' });
    }
  });

  app.use(path, (req, res, next) => {
    if (req.path === '/login' || req.path === '/apply' || req.path === '/apply/status') return next();
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    const row = localMerchant.byToken(db, token);
    if (!row) return res.status(401).json({ error: '本地生活商户未登录或会话已失效' });
    req.localMerchant = row;
    req.localMerchantToken = token;
    next();
  });

  app.get(`${path}/profile`, (req, res) => res.json(localMerchant.profile(req.localMerchant)));
  app.post(`${path}/profile`, async (req, res) => {
    try {
      const body = req.body || {};
      await contentSecurity.assertTexts(db, [
        { content: body.intro, scene: 2, targetType: 'local_merchant', targetId: req.localMerchant.id },
      ]);
      const mediaUrls = [body.coverUrl, ...(Array.isArray(body.galleryUrls) ? body.galleryUrls : [])].filter(Boolean);
      for (const url of mediaUrls) contentSecurity.assertMediaUrl(db, {
        url, kind: 'image', targetType: 'local_merchant', targetId: req.localMerchant.id,
      });
      const row = localMerchant.updateOwnProfile(db, req.localMerchant, body);
      res.json({ ok: true, profile: localMerchant.profile(row) });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
  app.post(`${path}/logout`, (req, res) => {
    localMerchant.logout(db, req.localMerchant);
    res.json({ ok: true });
  });
};
