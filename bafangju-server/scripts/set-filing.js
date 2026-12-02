#!/usr/bin/env node
'use strict';
/**
 * 在服务器本机填写/清空网站备案信息（不依赖管理后台登录态）。
 *
 * 用法：
 *   node scripts/set-filing.js --icp '湘ICP备2026055116号'
 *   node scripts/set-filing.js --icp '湘ICP备2026055116号' --police '湘公网安备 43090002001234号'
 *   node scripts/set-filing.js --icp ''          # 清空网站 ICP 备案号
 *   node scripts/set-filing.js --show            # 只查看当前结果
 *
 * 数据源与线上服务一致：BAFANGJU_DB_PATH，缺省为 server/data/bafangju.db。
 * 注意：这里只填“网站 ICP 备案号”，不要填小程序备案号。
 */
const path = require('node:path');
const { createStore } = require('../src/store');
const content = require('../src/domain/content');

const DB_PATH = process.env.BAFANGJU_DB_PATH || path.join(__dirname, '../data/bafangju.db');
const argv = process.argv.slice(2);

function take(flag) {
  const i = argv.indexOf(flag);
  if (i < 0) return undefined;
  if (i + 1 >= argv.length) throw new Error(`${flag} 缺少参数；如需清空请显式传空字符串`);
  return argv[i + 1];
}

function main() {
  const showOnly = argv.includes('--show');
  const icp = take('--icp');
  const police = take('--police');
  const policeLink = take('--police-link');
  if (!showOnly && icp === undefined && police === undefined && policeLink === undefined) {
    console.error('未指定要修改的字段。用法见脚本头部注释，或使用 --show 查看。');
    process.exit(2);
  }

  const db = createStore({ sqlitePath: DB_PATH });
  if (!showOnly) {
    if (icp !== undefined) content.setContent(db, { key: 'filing.icpNo', body: icp, operator: 'ops:set-filing' });
    if (police !== undefined) content.setContent(db, { key: 'filing.policeNo', body: police, operator: 'ops:set-filing' });
    if (policeLink !== undefined) content.setContent(db, { key: 'filing.policeLink', body: policeLink, operator: 'ops:set-filing' });
  }
  console.log(JSON.stringify({ dbPath: DB_PATH, filing: content.filingInfo(db) }, null, 2));
}

try {
  main();
} catch (e) {
  console.error('设置失败：' + e.message);
  process.exit(1);
}