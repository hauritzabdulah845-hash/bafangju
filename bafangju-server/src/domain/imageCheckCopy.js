'use strict';
/**
 * 微信图片检测「检测副本」生成（纯 JS，无原生依赖）
 *
 * 背景（2026-12-07 生产事故）：
 *   微信同步图片检测 img_sec_check 只收 **≤1MB、像素 ≤750×1334、PNG/JPG/GIF**；
 *   而本站上传通道允许 4MB 且原图不压缩直接送检，手机直出照片必然被判超限
 *   （45002 content size out of limit / 40006 invalid media size），
 *   后台又把技术失败当成「待复核」写进队列，且因为先检测后落盘，
 *   队列里留下的是**指向不存在文件**的脏记录。
 *
 * 解法：
 *   检测只关心「内容有没有违规」，不需要原图画质。因此这里把原图降采样成
 *   一份满足微信限制的 JPEG 副本送检，**原图照旧按原规格落盘**（不损画质）。
 *
 * 注意：
 *   - 仅能解码 PNG / JPEG（jpeg-js、pngjs 均为纯 JS，Linux 无编译依赖）；
 *   - WEBP / GIF 无法解码：此时返回 null，由调用方给出明确错误文案（请转 JPG/PNG），
 *     而不是笼统的「检测暂不可用」；
 *   - 解码失败（损坏文件）同样返回 null。
 */
const jpeg = require('jpeg-js');
const { PNG } = require('pngjs');

/** 微信 img_sec_check 的硬限制 */
const CHECK_MAX_BYTES = 1024 * 1024;
const CHECK_MAX_WIDTH = 750;
const CHECK_MAX_HEIGHT = 1334;

/** 解码上限：超过这个像素数的图不降采样（防 40000×40000 之类撑爆内存），直接判为无法检测 */
const MAX_DECODE_PIXELS = 60 * 1000 * 1000;

/** 从文件头解析图片格式与像素尺寸（不解码像素，极快） */
function parseImageSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  // PNG：IHDR 紧跟在 8 字节签名 + 4 字节长度 + 4 字节类型 之后
  if (buf.length >= 24 && buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') {
    return { format: 'png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // WEBP：RIFF....WEBP，VP8/VP8L/VP8X 三种子格式
  if (buf.length >= 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8 ' && buf.length >= 30) {
      return { format: 'webp', width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
    if (chunk === 'VP8L' && buf.length >= 25) {
      const b = buf.readUInt32LE(21);
      return { format: 'webp', width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
    }
    if (chunk === 'VP8X' && buf.length >= 30) {
      return { format: 'webp', width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
    }
    return { format: 'webp', width: 0, height: 0 };
  }
  // GIF
  if (buf.toString('ascii', 0, 3) === 'GIF') {
    return { format: 'gif', width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  // JPEG：扫 SOFn 段取尺寸
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i += 1; continue; }
      const marker = buf[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      const len = buf.readUInt16BE(i + 2);
      if (len < 2) return null;
      // SOF0..SOF15（排除 DHT 0xC4 / JPG 0xC8 / DAC 0xCC）
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { format: 'jpeg', height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      i += 2 + len;
    }
    return { format: 'jpeg', width: 0, height: 0 };
  }
  return null;
}

/** 是否超出微信检测限制 */
function exceedsCheckLimit(buf, size = parseImageSize(buf)) {
  if (buf.length > CHECK_MAX_BYTES) return true;
  if (!size) return false;
  if (!size.width || !size.height) return false;
  return size.width > CHECK_MAX_WIDTH || size.height > CHECK_MAX_HEIGHT;
}

/** 按目标尺寸做面积平均降采样（比最近邻干净得多，成本仍然可接受） */
function downscale(rgba, width, height, targetW, targetH) {
  const out = Buffer.alloc(targetW * targetH * 4);
  const xRatio = width / targetW;
  const yRatio = height / targetH;
  for (let y = 0; y < targetH; y++) {
    const sy0 = Math.floor(y * yRatio);
    const sy1 = Math.min(height, Math.max(sy0 + 1, Math.floor((y + 1) * yRatio)));
    for (let x = 0; x < targetW; x++) {
      const sx0 = Math.floor(x * xRatio);
      const sx1 = Math.min(width, Math.max(sx0 + 1, Math.floor((x + 1) * xRatio)));
      let r = 0; let g = 0; let b = 0; let a = 0; let n = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        let p = (sy * width + sx0) * 4;
        for (let sx = sx0; sx < sx1; sx++) {
          r += rgba[p]; g += rgba[p + 1]; b += rgba[p + 2]; a += rgba[p + 3];
          p += 4; n += 1;
        }
      }
      const o = (y * targetW + x) * 4;
      out[o] = Math.round(r / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(b / n);
      out[o + 3] = Math.round(a / n);
    }
  }
  return out;
}

/** 把 RGBA 合成到白底（PNG 透明区域转 JPEG 后否则会变黑） */
function flattenToWhite(rgba) {
  const out = Buffer.alloc(rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3] / 255;
    out[i] = Math.round(255 - (255 - rgba[i]) * a);
    out[i + 1] = Math.round(255 - (255 - rgba[i + 1]) * a);
    out[i + 2] = Math.round(255 - (255 - rgba[i + 2]) * a);
    out[i + 3] = 255;
  }
  return out;
}

/**
 * 生成检测副本：返回 { buffer, mime, width, height } 或 null（无法解码）
 * 原图不超限时调用方应直接送原图，不必调用本函数。
 */
function makeCheckCopy(buf, {
  maxBytes = CHECK_MAX_BYTES, maxWidth = CHECK_MAX_WIDTH, maxHeight = CHECK_MAX_HEIGHT,
} = {}) {
  const size = parseImageSize(buf);
  if (!size || !size.width || !size.height) return null;
  if (size.width * size.height > MAX_DECODE_PIXELS) return null;

  let rgba;
  try {
    if (size.format === 'png') {
      const png = PNG.sync.read(buf);
      rgba = png.data;
    } else if (size.format === 'jpeg') {
      rgba = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 512 }).data;
    } else {
      return null; // webp / gif：微信检测本身也不收 webp，交由调用方提示转换格式
    }
  } catch (_) {
    return null;
  }

  let w = size.width;
  let h = size.height;
  let cur = rgba;
  // 先按长边比例缩到限制内，再按体积逐级减小（画质 85 → 70 → 55，仍超则再缩 0.8 倍）
  const fit = Math.min(1, maxWidth / w, maxHeight / h);
  if (fit < 1) {
    const tw = Math.max(1, Math.round(w * fit));
    const th = Math.max(1, Math.round(h * fit));
    cur = downscale(cur, w, h, tw, th);
    w = tw; h = th;
  }
  for (let attempt = 0; attempt < 6; attempt++) {
    for (const quality of [85, 70, 55]) {
      const encoded = jpeg.encode({ data: flattenToWhite(cur), width: w, height: h }, quality).data;
      if (encoded.length <= maxBytes) return { buffer: encoded, mime: 'image/jpeg', width: w, height: h };
    }
    const tw = Math.max(1, Math.round(w * 0.8));
    const th = Math.max(1, Math.round(h * 0.8));
    cur = downscale(cur, w, h, tw, th);
    w = tw; h = th;
  }
  return null;
}

module.exports = {
  CHECK_MAX_BYTES, CHECK_MAX_WIDTH, CHECK_MAX_HEIGHT,
  parseImageSize, exceedsCheckLimit, makeCheckCopy, downscale, flattenToWhite,
};
