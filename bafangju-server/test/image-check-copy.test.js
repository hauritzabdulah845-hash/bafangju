'use strict';
/**
 * 微信图片检测「超限」修复回归（2026-12-07 生产事故）：
 * ① 图片头解析：JPEG/PNG/WEBP 的宽高与格式识别（不解码像素）；
 * ② 超限判定：>1MB 或 >750×1334 视为超限；
 * ③ 检测副本：超限图自动降采样为 ≤1MB、≤750×1334 的 JPEG，原图不受影响；
 *    PNG 透明区合成白底，WEBP/GIF 无法解码时返回 null（由调用方给出可执行文案）；
 * ④ checkImage：超限图送检的是副本而不是原图；无法压缩时错误文案明确指出「超出检测上限」；
 *    recordWhenTechnicalFail=false 时技术性失败不再写待审记录（避免指向空文件的脏记录）；
 * ⑤ purgeOrphanReviews：素材文件已不存在的待审记录会被清理，文件存在的保留。
 */
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.ADMIN_PASSWORD = 'ImgCheckCopy2026x';
process.env.NODE_ENV = 'development';

const test = require('node:test');
const assert = require('node:assert');
const jpeg = require('jpeg-js');
const { PNG } = require('pngjs');
const { createStore } = require('../src/store');
const imageCheckCopy = require('../src/domain/imageCheckCopy');
const contentSecurity = require('../src/domain/contentSecurity');

/** 造一张 W×H 的 JPEG（连通渐变，模拟照片而不是纯色，压缩后体积类似真实照片） */
function makeJpeg(w, h, quality = 92) {
  const data = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      data[o] = x % 256;
      data[o + 1] = y % 256;
      data[o + 2] = (x + y) % 256;
      data[o + 3] = 255;
    }
  }
  return Buffer.from(jpeg.encode({ data, width: w, height: h }, quality).data);
}

function makePng(w, h, alpha = 255) {
  const png = new PNG({ width: w, height: h });
  for (let i = 0; i < w * h; i++) {
    png.data[i * 4] = 200;
    png.data[i * 4 + 1] = 60;
    png.data[i * 4 + 2] = 60;
    png.data[i * 4 + 3] = alpha;
  }
  return PNG.sync.write(png);
}

/* ---------------- ①② 头解析与超限判定 ---------------- */

test('图片头解析与超限判定：JPEG/PNG 尺寸正确、1MB 与 750×1334 双阈值', () => {
  const big = makeJpeg(2000, 3000);
  assert.deepStrictEqual(imageCheckCopy.parseImageSize(big), { format: 'jpeg', width: 2000, height: 3000 });
  assert.strictEqual(imageCheckCopy.exceedsCheckLimit(big), true);

  const png = makePng(800, 1400);
  const s = imageCheckCopy.parseImageSize(png);
  assert.strictEqual(s.format, 'png');
  assert.strictEqual(s.width, 800);
  assert.strictEqual(s.height, 1400);
  assert.strictEqual(imageCheckCopy.exceedsCheckLimit(png), true, '像素超 750×1334 即超限');

  const small = makeJpeg(400, 400);
  assert.strictEqual(imageCheckCopy.exceedsCheckLimit(small), false);

  // WEBP 头识别（不需要真图）：RIFF + VP8X + 24 位宽高
  const webp = Buffer.alloc(30);
  webp.write('RIFF', 0, 'ascii');
  webp.writeUInt32LE(22, 4);
  webp.write('WEBP', 8, 'ascii');
  webp.write('VP8X', 12, 'ascii');
  webp.writeUInt32LE(10, 16);
  webp.writeUIntLE(749, 24, 3);
  webp.writeUIntLE(1333, 27, 3);
  const ws = imageCheckCopy.parseImageSize(webp);
  assert.strictEqual(ws.format, 'webp');
  assert.strictEqual(ws.width, 750);
  assert.strictEqual(ws.height, 1334);
});

/* ---------------- ③ 检测副本 ---------------- */

test('检测副本：2000×3000 照片降采样到 ≤750×1334 且 ≤1MB，原图字节不变', () => {
  const original = makeJpeg(2000, 3000);
  const before = original.length;
  const copy = imageCheckCopy.makeCheckCopy(original);
  assert.ok(copy, '应能生成副本');
  assert.strictEqual(original.length, before, '原图不得被修改');
  assert.strictEqual(copy.mime, 'image/jpeg');
  assert.ok(copy.buffer.length <= imageCheckCopy.CHECK_MAX_BYTES, '副本应 ≤1MB');
  const size = imageCheckCopy.parseImageSize(copy.buffer);
  assert.strictEqual(size.format, 'jpeg');
  assert.ok(size.width <= 750 && size.height <= 1334, `副本尺寸 ${size.width}x${size.height} 应在限制内`);
  assert.strictEqual(imageCheckCopy.exceedsCheckLimit(copy.buffer), false);
  // 副本必须是可解码的真 JPEG（不是被截断的垃圾）
  const decoded = jpeg.decode(copy.buffer, { useTArray: true });
  assert.strictEqual(decoded.width, size.width);
});

test('检测副本：PNG 透明背景合成白底，WEBP/GIF 返回 null', () => {
  const png = imageCheckCopy.makeCheckCopy(makePng(900, 1600, 0));
  assert.ok(png, 'PNG 应能生成检测副本');
  const decoded = jpeg.decode(png.buffer, { useTArray: true, formatAsRGBA: true });
  // 全透明像素合成到白底后应接近 (255,255,255)
  assert.ok(decoded.data[0] > 240 && decoded.data[1] > 240 && decoded.data[2] > 240, '透明区应为白色而非黑色');

  const fakeWebp = Buffer.alloc(30);
  fakeWebp.write('RIFF', 0, 'ascii');
  fakeWebp.write('WEBP', 8, 'ascii');
  fakeWebp.write('VP8 ', 12, 'ascii');
  assert.strictEqual(imageCheckCopy.makeCheckCopy(fakeWebp), null, '无法解码的格式返回 null');
});

/* ---------------- ④ checkImage 接线 ---------------- */

function mockWechat({ onImage }) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/cgi-bin/token')) return Response.json({ access_token: 'img-token', expires_in: 7200 });
    if (u.includes('/wxa/img_sec_check')) {
      if (onImage) onImage(opts);
      return Response.json({ errcode: 0, errmsg: 'ok' });
    }
    return real(url, opts);
  };
  return () => { globalThis.fetch = real; };
}

test('checkImage：超限图送检的是降采样副本；无法压缩时报「超出检测上限」且不写脏记录', async () => {
  const db = createStore();
  db.switches.set('wxmp', { appid: 'wx-imgcheck', secret: 'img-secret' });

  // ① 超限图 → 实际送检的媒体体积应远小于原图
  let sentBytes = 0;
  let restore = mockWechat({ onImage: (opts) => { sentBytes = opts.body.get('media').size; } });
  try {
    const big = makeJpeg(2000, 3000);
    const r = await contentSecurity.checkImage(db, {
      buffer: big, mime: 'image/jpeg', mediaUrl: '/uploads/big.jpg', forceProvider: 'wechat',
    });
    assert.strictEqual(r.status, 'pass');
    assert.ok(sentBytes > 0 && sentBytes <= imageCheckCopy.CHECK_MAX_BYTES, `送检体积 ${sentBytes} 应 ≤1MB`);
    assert.ok(sentBytes < big.length, '送检的应是压缩副本而不是原图');
    assert.match(r.sentAs, /^副本\d+x\d+\/\d+KB$/);
  } finally { restore(); }

  // ② 无法解码（WEBP 超限）→ 明确报错，且 recordWhenTechnicalFail=false 不留待审记录
  const fakeWebp = Buffer.alloc(30);
  fakeWebp.write('RIFF', 0, 'ascii');
  fakeWebp.writeUInt32LE(22, 4);
  fakeWebp.write('WEBP', 8, 'ascii');
  fakeWebp.write('VP8X', 12, 'ascii');
  fakeWebp.writeUInt32LE(10, 16);
  fakeWebp.writeUIntLE(1200, 24, 3); // 宽超 750
  fakeWebp.writeUIntLE(1600, 27, 3); // 高超 1334
  const before = db.contentReviews.all().length;
  restore = mockWechat({});
  try {
    const r = await contentSecurity.checkImage(db, {
      db, buffer: fakeWebp, mime: 'image/webp', mediaUrl: '/uploads/x.webp',
      forceProvider: 'wechat', recordWhenTechnicalFail: false,
    });
    assert.strictEqual(r.status, 'review');
    assert.match(r.error, /超出微信检测上限/);
    assert.match(r.error, /JPG\/PNG/);
    assert.strictEqual(db.contentReviews.all().length, before, '技术性失败不应写入待审记录');
    assert.strictEqual(r.reviewId, null);
  } finally { restore(); }
});

/* ---------------- ⑤ 清理无效记录 ---------------- */

test('purgeOrphanReviews：文件不存在的待审记录被清理，存在的与外链保留', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bfj-uploads-'));
  const db = createStore();
  fs.writeFileSync(path.join(dir, 'aa11bb22-1111-2222-3333-444455556666.jpg'), 'x'); // 真文件
  db.contentReviews.insert({ id: 'r1', status: 'review', mediaUrl: '/uploads/aa11bb22-1111-2222-3333-444455556666.jpg', targetType: 'admin_upload' });
  db.contentReviews.insert({ id: 'r2', status: 'review', mediaUrl: '/uploads/deadbeef-0000-0000-0000-000000000000.png', targetType: 'admin_upload' });
  db.contentReviews.insert({ id: 'r3', status: 'review', mediaUrl: 'https://example.com/a.jpg', targetType: 'product' });
  db.contentReviews.insert({ id: 'r4', status: 'risky', mediaUrl: '/uploads/gone.jpg', targetType: 'admin_upload' });

  const r = contentSecurity.purgeOrphanReviews(db, { uploadDir: dir, operator: 'admin' });
  assert.strictEqual(r.purged, 1, '只清理「文件不存在的待审」');
  assert.strictEqual(r.kept, 2, '文件存在的待审与外链记录保留，非待审状态不参与');
  assert.ok(db.contentReviews.get('r1') && db.contentReviews.get('r3') && db.contentReviews.get('r4'));
  assert.ok(!db.contentReviews.get('r2'), '脏记录已删除');
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ---------------- ⑥ 后台接口：清理入口 + 上传失败码 ---------------- */

test('POST /api/admin/content-security/purge-orphans：清理无文件待审记录并留审计', async () => {
  const { app, db } = require('../src/server');
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    const login = await fetch(base + '/api/admin/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: process.env.ADMIN_PASSWORD }),
    }).then((r) => r.json());
    const token = login.token;

    // 未登录一律拒绝
    const anon = await fetch(base + '/api/admin/content-security/purge-orphans', { method: 'POST' });
    assert.strictEqual(anon.status, 401);

    const orphan = db.contentReviews.insert({
      status: 'review', kind: 'image', targetType: 'admin_upload',
      mediaUrl: '/uploads/ffffffff-0000-0000-0000-000000000000.png', error: 'img_sec_check 失败：45002',
    });
    const res = await fetch(base + '/api/admin/content-security/purge-orphans', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({}),
    });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.ok(body.purged >= 1, '应清理掉至少 1 条指向空文件的待审记录');
    assert.ok(!db.contentReviews.get(orphan.id), '记录已删除');
    const audited = db.auditLogs.items.filter((a) => a.action === 'content.review_purged_orphan');
    assert.ok(audited.length >= 1, '清理动作必须留审计');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
