#!/usr/bin/env node
/**
 * 提现冻结存量修复（高-4）：旧口径下超时退回重复计冻结，产生幽灵 withdrawFrozenFen。
 * 按新口径（按笔释放）重算每位用户的应有冻结并与账面比对：
 *   应有冻结 = Σ提现单.remainingFen + Σ转账笔(transferred_pending_confirm|submit_failed).fen
 * 用法（服务器本地，默认只报告不写库）：
 *   node tools/repair-withdraw-frozen.js            # 干跑：打印差异
 *   node tools/repair-withdraw-frozen.js --apply    # 写回并留审计（建议停服或低峰执行）
 * 可选参数：--db=路径（默认 env BAFANGJU_DB_PATH，再退到 <项目>/data/bafangju.db）
 */
const fs = require('fs');
const path = require('path');

const APP = path.resolve(__dirname, '..');
const arg = (name) => {
  const hit = process.argv.slice(2).find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : '';
};
const apply = process.argv.slice(2).includes('--apply');

const dbPath = arg('db') || process.env.BAFANGJU_DB_PATH || path.join(APP, 'data', 'bafangju.db');
if (!fs.existsSync(dbPath)) {
  console.error(`找不到数据库：${dbPath}\n可用 --db=路径 指定。`);
  process.exit(1);
}

const { createStore, audit } = require(path.join(APP, 'src', 'store'));
const financialAccounts = require(path.join(APP, 'src', 'domain', 'financialAccounts'));
const db = createStore({ sqlitePath: dbPath });

let diffs = 0;
for (const acc of db.earnings.all()) {
  const userId = acc.id;
  const remaining = db.withdrawRequests.where((r) => r.userId === userId)
    .reduce((s, r) => s + (r.remainingFen || 0), 0);
  const pending = db.withdrawTransfers.where((t) => t.userId === userId &&
    ['transferred_pending_confirm', 'submit_failed'].includes(t.status))
    .reduce((s, t) => s + t.fen, 0);
  const expected = remaining + pending;
  const actual = acc.withdrawFrozenFen || 0;
  if (expected !== actual) {
    diffs++;
    console.log(`${userId}: 账面 ${actual} → 应有 ${expected}（差 ${actual - expected}）`);
    if (apply) {
      try { financialAccounts.assertUnambiguous(db, userId); }
      catch (_) { console.log(`  跳过 ${userId}：历史归属待核对`); continue; }
      acc.withdrawFrozenFen = expected;
      audit(db, 'cli', 'withdraw.frozen_repair', { userId, from: actual, to: expected });
    }
  }
}
console.log(diffs === 0 ? '全部账户冻结守恒，无需修复。' : `${diffs} 个账户存在差异${apply ? '，已对可确认归属账户写回并留审计，待核对账户已跳过' : '（干跑，未写库；加 --apply 执行）'}。`);
