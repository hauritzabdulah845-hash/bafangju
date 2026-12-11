'use strict';
/**
 * 门店主页（shop）两份代码一致性防漂移。
 *
 * 背景：商家端唯一活跃真源是用户端分包 subpkg-merchant/pages/shop/，
 * bafangju-miniprogram-merchant/pages/shop/ 是 sync:merchant 派生的内部校验包。
 * PR #31 修过「地图选点返回冲掉未保存门头照」，这类修复若只改一份，
 * 另一份会静默留旧逻辑。merged-app.test.js 已用 checkSync() 全量防漂移，
 * 本文件再把 shop 四个文件显式钉住：同步器受管清单必须包含它们、
 * 且两份之间只允许已知的合理差异，防止将来同步范围缩小后 shop 被漏掉还全绿。
 *
 * 已知合理差异（同步器 transform 归一化）：
 *   - shop.js：未登录跳转路径分包为 /subpkg-merchant/pages/login/login，
 *     独立包为 /pages/login/login；
 *   - shop.wxss：分包版顶部多一行 @import '../../merchant-base.wxss';；
 *   - shop.wxml / shop.json：应逐字节一致。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '../..');
const SUBPKG_SHOP = path.join(ROOT, 'bafangju-miniprogram-user/subpkg-merchant/pages/shop');
const STANDALONE_SHOP = path.join(ROOT, 'bafangju-miniprogram-merchant/pages/shop');
const SHOP_FILES = ['shop.js', 'shop.wxml', 'shop.wxss', 'shop.json'];
const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');

test('shop 四个文件都在同步器受管清单内，且派生结果与独立包磁盘内容一致', () => {
  const { computeExpectedFiles, checkSync } = require('../tools/sync-merchant-standalone');
  const expected = computeExpectedFiles();
  for (const name of SHOP_FILES) {
    const rel = `pages/shop/${name}`;
    assert.ok(expected.has(rel), `同步器受管清单缺少 ${rel}，shop 页可能已被移出同步范围`);
    assert.strictEqual(
      read(STANDALONE_SHOP, name),
      expected.get(rel),
      `${rel} 与分包真源派生结果不一致，请运行 npm run sync:merchant`
    );
  }
  const shopDrifts = checkSync().drifts.filter((d) => d.file.startsWith('pages/shop/'));
  assert.deepStrictEqual(shopDrifts, [], 'shop 页存在漂移：' + JSON.stringify(shopDrifts));
});

test('shop.js 两份之间只允许登录跳转路径一处合理差异', () => {
  const subpkg = read(SUBPKG_SHOP, 'shop.js');
  const standalone = read(STANDALONE_SHOP, 'shop.js');
  assert.ok(subpkg.includes("'/subpkg-merchant/pages/login/login'"), '分包版未登录应跳分包登录页');
  assert.ok(standalone.includes("'/pages/login/login'"), '独立包版未登录应跳独立包登录页');
  assert.ok(!standalone.includes('/subpkg-merchant/'), '独立包版不得残留分包路径前缀');
  assert.strictEqual(
    subpkg.replace(/\/subpkg-merchant\/pages\//g, '/pages/'),
    standalone,
    '归一化登录路径后两份 shop.js 仍不一致，说明有一份漏改'
  );
});

test('shop.wxss 两份之间只允许 merchant-base 引入一处合理差异', () => {
  const subpkg = read(SUBPKG_SHOP, 'shop.wxss');
  const standalone = read(STANDALONE_SHOP, 'shop.wxss');
  assert.ok(
    subpkg.startsWith("@import '../../merchant-base.wxss';"),
    '分包版 shop.wxss 顶部应引入 merchant-base'
  );
  assert.ok(!standalone.includes('merchant-base'), '独立包版样式已合并入 app.wxss，不得再引入 merchant-base');
  assert.strictEqual(
    subpkg.replace(/^@import\s+['"]\.\.\/\.\.\/merchant-base\.wxss['"];\s*\n+/, ''),
    standalone,
    '去掉 merchant-base 引入后两份 shop.wxss 仍不一致，说明有一份漏改'
  );
});

test('shop.wxml 与 shop.json 两份逐字节一致', () => {
  for (const name of ['shop.wxml', 'shop.json']) {
    assert.strictEqual(
      read(SUBPKG_SHOP, name),
      read(STANDALONE_SHOP, name),
      `${name} 两份不一致，说明有一份漏改（改真源后请运行 npm run sync:merchant）`
    );
  }
});
