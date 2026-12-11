'use strict';
/**
 * 内容安全域：微信文本/图片安全检测 + 视频/异常结果人工待审。
 *
 * 原则：
 * - 生产环境微信检测异常时 fail-closed：结果为 review，公开内容暂不发布，不能把接口故障当通过；
 * - 开发/测试环境使用本地可配置违禁词，便于闭环，不依赖外网；
 * - 所有检测结果写入 contentReviews，后台可复核、通过或驳回；
 * - 公开素材必须来自 /img 静态可信资源、外链头像，或已通过/人工放行的站内上传文件。
 */
const { audit } = require('../store');
const wxmp = require('./wxmp');
const imageCheckCopy = require('./imageCheckCopy');

class ContentSecurityError extends Error {
  constructor(message, code = 'CONTENT_NOT_APPROVED') {
    super(message);
    this.name = 'ContentSecurityError';
    this.status = 422;
    this.code = code;
  }
}

function isProd(env = process.env) {
  return String(env.NODE_ENV || '').toLowerCase() === 'production';
}

function blockWords(db) {
  const raw = (db && db.switches && db.switches.get('contentSecurityBlockWords'))
    || process.env.CONTENT_SECURITY_BLOCK_WORDS || '';
  const list = Array.isArray(raw) ? raw : String(raw).split(/[,，\n]/);
  return list.map((x) => String(x).trim()).filter(Boolean);
}

function localTextHit(db, text) {
  const s = String(text || '');
  return blockWords(db).find((w) => s.includes(w)) || '';
}

function saveReview(db, row) {
  if (!db.contentReviews) return null;
  return db.contentReviews.insert({
    status: 'pass',
    provider: 'local',
    kind: 'text',
    targetType: '',
    targetId: '',
    content: '',
    mediaUrl: '',
    label: '',
    error: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...row,
  });
}

function latestMediaReview(db, mediaUrl) {
  if (!db.contentReviews || !mediaUrl) return null;
  const rows = db.contentReviews.where((r) => r.mediaUrl === mediaUrl);
  rows.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return rows[0] || null;
}

function normalizeSuggest(data) {
  const suggest = (data && data.result && data.result.suggest)
    || (data && data.suggest)
    || (Array.isArray(data && data.detail) && data.detail.some((d) => d.suggest === 'risky') ? 'risky' : '');
  if (suggest === 'pass') return 'pass';
  if (suggest === 'risky') return 'risky';
  return 'review';
}

/** 文本检测：生产走微信 msg_sec_check；开发走本地违禁词。异常进入人工待审。 */
async function checkText(db, {
  content, openid = '', scene = 2, targetType = 'text', targetId = '',
  fetchImpl = globalThis.fetch, forceProvider = '',
} = {}) {
  const text = String(content == null ? '' : content).trim();
  if (!text) return { status: 'pass', reviewId: null, provider: 'none' };
  let status = 'pass';
  let provider = 'local';
  let label = '';
  let error = '';
  const hit = localTextHit(db, text);
  if (hit) {
    status = 'risky';
    label = 'local_block_word';
  } else if (isProd() || forceProvider === 'wechat') {
    provider = 'wechat';
    try {
      const cfg = wxmp.getConfig(db);
      if (!cfg.appid || !cfg.secret) throw new Error('微信内容安全未配置 AppID/AppSecret');
      const token = await wxmp.getAccessToken(cfg, fetchImpl);
      const request = async (version, oid) => {
        const payload = version === 2
          ? {
            version: 2, openid: String(oid || ''), scene: Number(scene) || 2,
            content: text.slice(0, 2500),
          }
          : { version: 1, content: text.slice(0, 2500) };
        const res = await fetchImpl(`https://api.weixin.qq.com/wxa/msg_sec_check?access_token=${encodeURIComponent(token)}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        return res.json();
      };
      const apply = (data, version) => {
        if (data && data.errcode === 87014) return { status: 'risky', label: '87014' };
        if (data && data.errcode) throw new Error(`msg_sec_check 失败：${data.errcode} ${data.errmsg || ''}`.trim());
        // v1 以 errcode 判定通过/违规；v2 返回 result.suggest。
        if (version === 1) return { status: 'pass', label: '' };
        return {
          status: normalizeSuggest(data),
          label: String((data && data.result && data.result.label) || ''),
        };
      };
      // 有用户 openid 时优先 v2（更强）；openid 缺失或 v2 鉴权/时效失败时回退 v1，
      // 避免把“没有 openid”误当成“内容通过”，也避免正常商家资料因 openid 过期全被拦截。
      let version = String(openid || '').trim() ? 2 : 1;
      let result;
      try {
        result = apply(await request(version, openid), version);
      } catch (e) {
        if (version !== 2) throw e;
        version = 1;
        result = apply(await request(1, ''), 1);
      }
      status = result.status;
      label = result.label || '';
    } catch (e) {
      status = 'review';
      error = String((e && e.message) || e).slice(0, 300);
    }
  }
  const row = saveReview(db, {
    kind: 'text', targetType, targetId: String(targetId || ''),
    content: text.slice(0, 500), status, provider, label, error,
  });
  if (status !== 'pass') {
    audit(db, 'system', 'content.text_review', {
      reviewId: row && row.id, targetType, targetId, status, label, error,
    });
  }
  return { status, reviewId: row && row.id, provider, label, error };
}

/**
 * 图片检测：生产走微信 img_sec_check（同步）；开发直接通过。异常进入待审。
 *
 * 检测副本（2026-12-07 修复）：微信只收 ≤1MB、≤750×1334、PNG/JPG/GIF。
 * 原图超限时先降采样成合规 JPEG 副本再送检（**原图不因此降质，仍按原规格落盘**），
 * 避免手机直出照片被 45002/40006 判为「检测失败」而卡住上传与上架。
 *
 * recordWhenTechnicalFail=false：技术性失败（送检都没成功）不写待审记录。
 * 后台素材路径专用——那里检测不通过就直接 422 不落盘，写了只会留下指向空文件的脏记录。
 */
async function checkImage(db, {
  buffer, mime = 'image/jpeg', mediaUrl = '', targetType = 'upload', targetId = '',
  fetchImpl = globalThis.fetch, forceProvider = '', recordWhenTechnicalFail = true,
} = {}) {
  let status = 'pass';
  let provider = 'local';
  let error = '';
  let sentAs = '';
  if (isProd() || forceProvider === 'wechat') {
    provider = 'wechat';
    try {
      const cfg = wxmp.getConfig(db);
      if (!cfg.appid || !cfg.secret) throw new Error('微信内容安全未配置 AppID/AppSecret');
      const token = await wxmp.getAccessToken(cfg, fetchImpl);
      // 超限图先降采样出检测副本；无法解码（WEBP/GIF）时给出可执行的错误文案
      let sendBuf = Buffer.from(buffer);
      let sendMime = mime;
      const size = imageCheckCopy.parseImageSize(sendBuf);
      if (imageCheckCopy.exceedsCheckLimit(sendBuf, size)) {
        const copy = imageCheckCopy.makeCheckCopy(sendBuf);
        if (!copy) {
          throw new Error(
            `图片超出微信检测上限（≤1MB、≤${imageCheckCopy.CHECK_MAX_WIDTH}×${imageCheckCopy.CHECK_MAX_HEIGHT} 像素）`
            + `且无法自动压缩（${(size && size.format) || '未知格式'}），请改用 JPG/PNG 或压缩后重试`
          );
        }
        sendBuf = copy.buffer;
        sendMime = copy.mime;
        sentAs = `副本${copy.width}x${copy.height}/${Math.round(sendBuf.length / 1024)}KB`;
      }
      const form = new FormData();
      form.append('media', new Blob([sendBuf], { type: sendMime }), sendMime === 'image/png' ? 'upload.png' : 'upload.jpg');
      const res = await fetchImpl(`https://api.weixin.qq.com/wxa/img_sec_check?access_token=${encodeURIComponent(token)}`, {
        method: 'POST', body: form,
      });
      const data = await res.json();
      if (data.errcode === 0 || data.errcode === undefined) status = 'pass';
      else if (data.errcode === 87014) status = 'risky';
      else throw new Error(`img_sec_check 失败：${data.errcode} ${data.errmsg || ''}`.trim());
    } catch (e) {
      status = 'review';
      error = String((e && e.message) || e).slice(0, 300);
    }
  }
  const record = !(status === 'review' && recordWhenTechnicalFail === false);
  const row = record ? saveReview(db, {
    kind: 'image', targetType, targetId: String(targetId || ''), mediaUrl,
    status, provider, error,
  }) : null;
  if (status !== 'pass') {
    audit(db, 'system', 'content.image_review', {
      reviewId: row && row.id, targetType, targetId, mediaUrl, status, error, sentAs, recorded: record,
    });
  }
  return { status, reviewId: row && row.id, provider, error, sentAs };
}

/** 视频等暂不接同步检测的媒体：进入人工待审队列，后台放行后才可被业务引用。 */
function queueMediaReview(db, {
  mediaUrl, kind = 'video', targetType = 'upload', targetId = '', operator = 'system',
} = {}) {
  // 视频暂不接同步检测：生产进入人工待审，开发/测试保持本地直通。
  const status = isProd() ? 'review' : 'pass';
  const row = saveReview(db, {
    kind, targetType, targetId: String(targetId || ''), mediaUrl,
    status, provider: status === 'review' ? 'manual' : 'local',
  });
  if (status === 'review') {
    audit(db, operator, 'content.media_pending', {
      reviewId: row && row.id, kind, targetType, targetId, mediaUrl,
    });
  }
  return { status, reviewId: row && row.id, provider: row ? row.provider : 'local' };
}

/**
 * 业务引用素材前的校验：/img 静态资源和微信外链头像放行；
 * 站内上传素材必须有 pass/approved 审核记录。生产环境无记录或待审均拒绝。
 */
function assertMediaUrl(db, { url, kind = 'image', targetType = '', targetId = '', allowReview = false } = {}) {
  const mediaUrl = String(url || '').trim();
  if (!mediaUrl) return { status: 'pass', provider: 'none' };
  if (mediaUrl.startsWith('/img/')) return { status: 'pass', provider: 'static' };
  if (/^https:\/\//i.test(mediaUrl)) return { status: 'pass', provider: 'external' };
  const row = latestMediaReview(db, mediaUrl);
  if (row && ['pass', 'approved'].includes(row.status)) return { status: row.status, reviewId: row.id };
  if (row && ['risky', 'rejected'].includes(row.status) && !isProd()) {
    throw new ContentSecurityError('素材未通过内容安全检测，请更换后重试', 'CONTENT_REJECTED');
  }
  if (isProd()) {
    if (row && ['risky', 'rejected'].includes(row.status)) {
      throw new ContentSecurityError('素材未通过内容安全检测，请更换后重试', 'CONTENT_REJECTED');
    }
    if (allowReview && row && row.status === 'review') {
      return { status: 'review', reviewId: row.id };
    }
    throw new ContentSecurityError('素材正在安全审核，暂不可发布', 'CONTENT_REVIEW_PENDING');
  }
  return { status: row ? row.status : 'untracked', reviewId: row ? row.id : null };
}

/**
 * 广告计划审核通过前的素材兜底：
 * - 有 risky/rejected 记录直接拒绝；
 * - review 记录由管理员在计划审核时一并人工放行（写入 approved）；
 * - 生产环境无任何记录的陌生 /uploads 路径直接拒绝（防绕过上传检测）。
 */
function approveMediaForPublish(db, { urls = [], operator = 'admin', actorId = '' } = {}) {
  const out = [];
  for (const url of urls) {
    const mediaUrl = String(url || '').trim();
    if (!mediaUrl || mediaUrl.startsWith('/img/') || /^https:\/\//i.test(mediaUrl)) continue;
    const row = latestMediaReview(db, mediaUrl);
    if (row && ['risky', 'rejected'].includes(row.status)) {
      throw new ContentSecurityError('素材未通过安全检测，不能审核上架', 'CONTENT_REJECTED');
    }
    if (!row) {
      if (isProd()) throw new ContentSecurityError('素材缺少安全检测记录，不能审核上架', 'CONTENT_REVIEW_PENDING');
      continue;
    }
    if (row.status === 'review') {
      row.status = 'approved';
      row.reviewedAt = new Date().toISOString();
      row.updatedAt = row.reviewedAt;
      row.reviewedBy = operator;
      row.reviewedById = String(actorId || '');
      row.note = row.note || '随广告计划审核人工放行';
      audit(db, { id: actorId, name: operator }, 'content.review_approve', {
        reviewId: row.id, targetType: row.targetType, targetId: row.targetId,
        kind: row.kind, via: 'ad_video_review',
      });
    }
    out.push({ mediaUrl, reviewId: row.id, status: row.status });
  }
  return out;
}

/** 写接口统一文本校验：非 pass 即拒绝本次公开内容写入。 */
async function assertText(db, options = {}) {
  const r = await checkText(db, options);
  if (r.status === 'pass') return r;
  if (r.status === 'risky') throw new ContentSecurityError('内容未通过安全检测，请修改后重试', 'CONTENT_REJECTED');
  throw new ContentSecurityError('内容安全检测暂不可用，请稍后重试', 'CONTENT_REVIEW_PENDING');
}

/** 多个公开文本字段顺序校验；任一字段不通过即拒绝本次写入。 */
async function assertTexts(db, fields = [], common = {}) {
  const out = [];
  for (const f of fields) {
    if (!f || !String(f.content == null ? '' : f.content).trim()) continue;
    out.push(await assertText(db, { ...common, ...f }));
  }
  return out;
}

/**
 * 清理「无效待审」：mediaUrl 指向的本地文件已不存在，且不是风险/已处理状态的记录。
 * 成因：早期后台上传是「先检测、后落盘」，检测失败直接 422 不落盘，却已写入待审记录。
 * 这类记录无法放行（没有素材可放行），只会污染队列，故提供一次性清理入口。
 */
function purgeOrphanReviews(db, { uploadDir, operator = 'admin', fs = require('node:fs'), path = require('node:path') } = {}) {
  if (!uploadDir) throw new Error('缺少上传目录');
  let purged = 0;
  let kept = 0;
  for (const r of db.contentReviews.where((x) => x.status === 'review' && x.mediaUrl)) {
    const m = String(r.mediaUrl).match(/^\/uploads\/([0-9a-fA-F-]+\.(?:png|jpg|jpeg|webp))$/i);
    if (!m) { kept += 1; continue; } // 外链或非标准路径：不动
    if (fs.existsSync(path.join(uploadDir, m[1]))) { kept += 1; continue; } // 文件在：正常待审
    db.contentReviews.delete(r.id);
    purged += 1;
    audit(db, operator, 'content.review_purged_orphan', {
      reviewId: r.id, mediaUrl: r.mediaUrl, targetType: r.targetType, error: r.error,
    });
  }
  return { purged, kept };
}

/** 后台人工复核：通过/驳回；驳回时联动下架已关联业务对象。 */
function resolveReview(db, { id, approved, note = '', operator = 'admin', actorId = '' } = {}) {
  const row = db.contentReviews.get(String(id));
  if (!row) throw new Error('审核记录不存在');
  if (!['review', 'pass', 'risky'].includes(row.status)) throw new Error('该记录已处理');
  row.status = approved ? 'approved' : 'rejected';
  row.reviewedAt = new Date().toISOString();
  row.updatedAt = row.reviewedAt;
  row.reviewedBy = operator;
  row.reviewedById = String(actorId || '');
  row.note = String(note || '').slice(0, 300);

  if (row.targetType === 'product' && row.targetId && db.products.get(row.targetId)) {
    db.products.update(row.targetId, { securityStatus: row.status, ...(approved ? {} : { status: 'off_sale' }) });
  } else if (row.targetType === 'adVideo' && row.targetId && db.adVideos.get(row.targetId)) {
    db.adVideos.update(row.targetId, {
      securityStatus: row.status,
      ...(approved ? {} : { status: 'rejected', reviewStatus: 'rejected', reviewNote: row.note || '内容安全驳回' }),
    });
  } else if (row.targetType === 'adBooking' && row.targetId && db.adBookings.get(row.targetId)) {
    const b = db.adBookings.get(row.targetId);
    db.adBookings.update(row.targetId, {
      securityStatus: row.status,
      ...(approved ? {} : { status: 'rejected', reviewStatus: 'rejected', reviewNote: row.note || '内容安全驳回' }),
    });
    if (!approved && b.slotId) {
      const slot = db.adSlots.get(b.slotId);
      if (slot && slot.status === 'occupied') db.adSlots.update(b.slotId, { status: 'available' });
    }
  }

  // 素材审核记录常挂在上传动作上，不一定预先知道业务对象；
  // 驳回时按 URL 反查所有公开引用，避免“素材已驳回、页面仍在展示”。
  if (!approved && row.mediaUrl) {
    for (const p of db.products.where((x) => x.imageUrl === row.mediaUrl)) {
      db.products.update(p.id, { securityStatus: 'rejected', status: 'off_sale' });
    }
    for (const v of db.adVideos.where((x) => x.videoUrl === row.mediaUrl || x.coverUrl === row.mediaUrl)) {
      db.adVideos.update(v.id, {
        securityStatus: 'rejected', status: 'rejected', reviewStatus: 'rejected',
        reviewNote: row.note || '素材内容安全驳回',
      });
    }
    for (const b of db.adBookings.where((x) => x.imageUrl === row.mediaUrl)) {
      db.adBookings.update(b.id, {
        securityStatus: 'rejected', status: 'rejected', reviewStatus: 'rejected',
        reviewNote: row.note || '素材内容安全驳回',
      });
      const slot = b.slotId && db.adSlots.get(b.slotId);
      if (slot && slot.status === 'occupied') db.adSlots.update(b.slotId, { status: 'available' });
    }
    for (const u of db.users.where((x) => x.avatarUrl === row.mediaUrl)) {
      require('./avatarPrivacy').protectLegacy(db, u.avatarUrl);
      db.users.update(u.id, { avatarUrl: '' });
    }
    for (const m of db.merchants.where((x) => x.coverUrl === row.mediaUrl)) {
      db.merchants.update(m.id, { coverUrl: '' });
    }
    for (const m of db.merchants.where((x) => Array.isArray(x.galleryUrls) && x.galleryUrls.includes(row.mediaUrl))) {
      db.merchants.update(m.id, { galleryUrls: m.galleryUrls.filter((u) => u !== row.mediaUrl) });
    }
  }
  // 用户文本资料被人工驳回时，若页面仍展示原值则同步重置。
  if (!approved && row.kind === 'text' && row.targetType === 'user' && row.targetId) {
    const u = db.users.get(row.targetId);
    if (u && u.nickname === row.content) db.users.update(u.id, { nickname: '内容违规已重置' });
  }
  audit(db, { id: actorId, name: operator }, approved ? 'content.review_approve' : 'content.review_reject', {
    reviewId: row.id, targetType: row.targetType, targetId: row.targetId, kind: row.kind, note: row.note,
  });
  return row;
}

module.exports = {
  ContentSecurityError,
  checkText,
  assertText,
  assertTexts,
  checkImage,
  queueMediaReview,
  assertMediaUrl,
  approveMediaForPublish,
  latestMediaReview,
  resolveReview,
  purgeOrphanReviews,
  normalizeSuggest,
};
