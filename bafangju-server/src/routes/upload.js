'use strict';
/**
 * 图片上传路由（P0-3）。
 * 合规要点：
 * - 必须注册在 attachUser 之后：需要解析上传者身份（商家 > 用户 > 游客）；
 * - 素材上传必须登录：游客只允许传入驻证照（避免匿名往公开目录写文件）；
 * - 文件类型按文件头 magic bytes 判定，不信任客户端 ext；
 * - 文件名用 UUID（不可预测、不含时间戳）；入驻证照落私有目录，**不挂静态路由**，仅管理后台鉴权后可查看；
 * - 频率限制（分钟级）+ 每日配额（主体 / 同源 IP / 全站），全部落库，跨重启有效。
 */
const fs = require('node:fs');
const path = require('node:path');

module.exports = function register(app, ctx) {
  const { db, audit, upload, contentSecurity, UPLOAD_DIR, PRIVATE_UPLOAD_DIR, userAccount } = ctx;

  // 用途 purpose：entry=入驻证照（落私有目录，仅管理后台可查看）；material=商品广告素材（落公开目录，必须登录）
  app.post('/api/upload', async (req, res) => {
    let identity = null;
    try {
      const body = req.body || {};
      const purpose = body.purpose === upload.PURPOSE.AVATAR ? upload.PURPOSE.AVATAR : (body.purpose === upload.PURPOSE.MATERIAL ? upload.PURPOSE.MATERIAL : upload.PURPOSE.ENTRY);
      identity = upload.resolveIdentity(req, db);
      // 素材/头像上传必须登录：游客只允许传入驻证照（避免匿名往公开目录写文件）
      if (purpose !== upload.PURPOSE.ENTRY && identity.tier === 'guest') {
        throw new upload.UploadError('请先登录后再上传', 401);
      }
      // 旧用户客户端的公开素材上传即旧头像通道：拒绝而不是将头像写入公开目录。
      if (purpose === upload.PURPOSE.MATERIAL && identity.tier === 'user') throw new upload.UploadError('请升级小程序后再上传头像', 403);
      if (purpose === upload.PURPOSE.AVATAR) {
        if (identity.tier !== 'user') throw new upload.UploadError('请先使用用户账号登录', 401);
        if (!body.expectedUserId || String(body.expectedUserId) !== String(identity.id)) throw new upload.UploadError('账号已变化，请重新选择头像', 409);
      }
      const ip = upload.clientIp(req);
      const scopes = upload.quotaScopes(identity, ip);
      // ① 分钟级频率限制（主体 + 同源 IP）
      for (const s of scopes) upload.assertMinuteRate(`min:${s.scope}`, s.limits.perMinute);
      // ② 解码 + 真实类型校验（读文件头 magic bytes，不信任客户端 ext）
      const buf = upload.decodeImagePayload(body.dataBase64);
      const type = upload.detectImageType(buf);
      if (!type) throw new upload.UploadError('仅支持 PNG/JPEG/WEBP 图片（按文件真实内容判定）');
      // ③ 每日配额（主体 + 同源 IP + 全站）
      for (const s of scopes) upload.assertDailyQuota(db, s.scope, s.limits, buf.length);
      // ④ 落盘：文件名用 UUID（不可预测、不含时间戳）
      const isAvatar = purpose === upload.PURPOSE.AVATAR;
      const priv = purpose === upload.PURPOSE.ENTRY || isAvatar;
      const dir = isAvatar ? path.join(PRIVATE_UPLOAD_DIR, 'avatars') : (priv ? PRIVATE_UPLOAD_DIR : UPLOAD_DIR);
      const name = upload.randomFileName(type.ext);
      const url = isAvatar ? `/private-avatars/${name}` : (priv ? `/uploads-private/${name}` : `/uploads/${name}`);
      // ⑤ 公开素材先过内容安全：通过才直接可用；待审素材虽留档供复核，但业务引用会被拦截。
      let security = { status: 'pass', provider: 'none' };
      if (!priv || isAvatar) {
        security = await contentSecurity.checkImage(db, {
          buffer: buf, mime: type.mime, mediaUrl: url,
          targetType: isAvatar ? 'user_avatar' : `${identity.tier}_upload`,
          targetId: identity.tier === 'user' || identity.tier === 'localMerchant' ? identity.id : '',
          fetchImpl: undefined, recordWhenTechnicalFail: !isAvatar,
        });
        // 头像待审（review）不拦截本人使用：检测异常/超时不能让用户头像永远改不了；
        // risky 仍拦截，后台复核驳回时自动清除头像。公开素材口径不变。
        if (security.status === 'risky') {
          audit(db, identity.actor, 'upload.content_rejected', { purpose, url, reviewId: security.reviewId });
          return res.status(422).json({ error: '图片未通过安全检测，请更换后重试', code: 'CONTENT_REJECTED', reviewId: security.reviewId });
        }
      }
      if (isAvatar) {
        const active = userAccount.userByToken(db, identity.token);
        if (!active || String(active.id) !== String(identity.id)) throw new upload.UploadError('登录已失效，请重新选择头像', 401);
      }
      fs.mkdirSync(dir, { recursive: true, mode: isAvatar ? 0o700 : 0o777 });
      fs.writeFileSync(path.join(dir, name), buf, { flag: 'wx', mode: isAvatar ? 0o600 : 0o666 });
      if (isAvatar) db.users.update(String(identity.id), { avatarPending: url });
      // ⑥ 记账 + 审计留痕
      for (const s of scopes) upload.consumeDailyQuota(db, s.scope, buf.length);
      audit(db, identity.actor, 'upload.image', {
        tier: identity.tier, purpose, url, bytes: buf.length, ext: type.ext,
        securityStatus: security.status, reviewId: security.reviewId || null,
      });
      res.json({
        ok: true, url, ext: type.ext, bytes: buf.length, scope: priv ? 'private' : 'public',
        securityStatus: security.status,
        // 待审时把服务端原因带给商家（如「超出微信检测上限且无法自动压缩，请改用 JPG/PNG」），
        // 而不是笼统一句「审核中」，否则商家只会反复重传同一张图
        ...(security.status === 'review' && !isAvatar
          ? { warning: security.error ? `素材需人工审核：${security.error}` : '素材正在安全审核，审核通过后才能发布' }
          : {}),
      });
    } catch (e) {
      const status = e.status || 400;
      if (status === 429 || status === 401 || status === 403) {
        audit(db, (identity && identity.actor) || 'unknown', 'upload.rejected', {
          reason: e.message, purpose: (req.body || {}).purpose || '',
        });
      }
      res.status(status).json({ error: e.message });
    }
  });
};
