#!/usr/bin/env node
'use strict';
/**
 * earnings 串户对账脚本（安全批第 8 项，只读）。
 *
 * 背景：收益账户 earnings 以裸 id 为键，用户 id 与商家 id 共用同一命名空间
 * （用户分佣入 earnings[userId]，商家货款入 earnings[merchantId]，收款 openid
 * 也存同一行）。两套 id 序列独立自增、数值必然重叠，一旦某 id 同时落入商家
 * 货款流水与用户分佣流水，即疑似串户：余额混在一起、提现收款人可能错位。
 * 本脚本扫描存量数据，报告疑似串户账户与金额规模，供人工核对处置（不自动修复）。
 *
 * 判定项（均为可判定项，不做猜测性归因）：
 *   1. mixed_merchant_user_flows（高）：同一 earnings id 同时有商家货款流水
 *      （earningFlows.status=merchant_settle/merchant_rollback）与用户分佣流水
 *      （frozen/settle/balance/rollback/dividend_daily/dividend_quarter）；
 *   2. merchant_flow_order_mismatch（高）：商家货款流水 ref=order:<id>，但该订单
 *      merchantId 与流水 userId 不一致（货款记到了别的账户）；
 *   3. receiver_openid_*（高/中）：earnings.receiverOpenid 与本账户用户 openid /
 *      商家绑定用户（boundUserId）openid 不一致，或恰为另一个注册用户的登录 openid；
 *   4. transfer_receiver_other_user（中）：提现转账笔 receiverOpenid 为另一个
 *      注册用户的登录 openid（与账户本人/绑定用户均不一致）；
 *   5. commission_recipient_not_user（中）：commissionRecords 的直推/间推/团队长
 *      id 在 users 中不存在（只存在于 merchants 或两边都没有，分佣记给了非用户）；
 *   6. orphan_account（中）：earnings/流水 id 既不是用户也不是商家；
 *   7. id_namespace_overlap（低）：id 同时存在于 users 与 merchants 且已有收益
 *      账户/流水——流水暂单一未混，但命名空间已重叠，后续任一侧入账即串户。
 * 注：同一 receiverOpenid 被多个账户共用本身不判冲突（withdraw.bindReceiver
 * 明确允许），仅在账户因其他项被报告时附带列出共用情况。
 *
 * 只读保证：以 node:sqlite readOnly 模式直连 DB 文件并开启 PRAGMA query_only，
 * 不经 createStore（其建表/补开关/WAL 设置都会写库）；脚本不写任何表，
 * 唯一可选写出是 --out 指定的报告文件。openid 在报告中脱敏展示（首4…尾4）。
 *
 * 路径兼容：仓库内 bafangju-server/tools/ 与生产扁平化 /opt/bafangju/tools/
 * 两种布局下，脚本上级目录即服务根目录，默认 DB 为 <服务根>/data/bafangju.db，
 * 与 settle-merchant-done.js 等现有 tools 的解析方式一致；本脚本不 require src/，
 * 扁平化部署漏拷源码也不影响运行。
 *
 * 用法（服务器本地）：
 *   node tools/audit-earnings-collision.js                 # 控制台报告
 *   node tools/audit-earnings-collision.js --out=报告.txt   # 同时写报告文件
 *   node tools/audit-earnings-collision.js --db=/path.db --json
 *   node tools/audit-earnings-collision.js --strict         # 有高风险项时退出码 2
 * 可选参数：--db=路径（默认 env BAFANGJU_DB_PATH，再退到 <服务根>/data/bafangju.db）
 * 提示：生产库为 WAL 模式，服务运行中或对备份副本执行均可；勿对正在恢复的库执行。
 */
const fs = require('fs');
const path = require('path');

const APP = path.resolve(__dirname, '..');

// earningFlows.status 分类（与 src/domain/commission.js、earningLedger.js、
// dividend.js、quarter.js 的记账口径一致；withdraw_*/debt_* 为中性流水，不判归属）
const MERCHANT_FLOW_STATUSES = new Set(['merchant_settle', 'merchant_rollback']);
const USER_FLOW_STATUSES = new Set(['frozen', 'settle', 'balance', 'rollback', 'dividend_daily', 'dividend_quarter']);
const WANTED_TABLES = ['earnings', 'earningFlows', 'commissionRecords', 'users', 'merchants', 'orders', 'withdrawTransfers'];
const SEVERITY_RANK = { high: 3, medium: 2, low: 1 };
const SEVERITY_LABEL = { high: '高', medium: '中', low: '低' };

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const yuan = (fen) => `¥${(num(fen) / 100).toFixed(2)}`;
function maskOpenid(openid) {
  const s = String(openid || '');
  if (!s) return '(无)';
  return s.length <= 8 ? s.slice(0, 2) + '…' : `${s.slice(0, 4)}…${s.slice(-4)}`;
}

/**
 * 纯分析函数：输入各集合行数组（行含 id），输出疑似串户报告结构。不读文件、不写库。
 */
function analyze(collections = {}) {
  const rows = (name) => (Array.isArray(collections[name]) ? collections[name] : []);
  const earnings = rows('earnings');
  const flows = rows('earningFlows');
  const commissionRecords = rows('commissionRecords');
  const users = rows('users');
  const merchants = rows('merchants');
  const orders = rows('orders');
  const transfers = rows('withdrawTransfers');

  const userById = new Map(users.map((u) => [String(u.id), u]));
  const merchantById = new Map(merchants.map((m) => [String(m.id), m]));
  const orderById = new Map(orders.map((o) => [String(o.id), o]));
  const earningById = new Map(earnings.map((a) => [String(a.id), a]));
  // openid -> 注册用户 id 列表（登录 openid 是判定收款人归属的锚点）
  const userIdsByOpenid = new Map();
  for (const u of users) {
    if (!u.openid) continue;
    const k = String(u.openid);
    if (!userIdsByOpenid.has(k)) userIdsByOpenid.set(k, []);
    userIdsByOpenid.get(k).push(String(u.id));
  }
  // receiverOpenid -> 共用该收款人的 earnings 账户 id 列表
  const accountIdsByReceiver = new Map();
  for (const a of earnings) {
    if (!a.receiverOpenid) continue;
    const k = String(a.receiverOpenid);
    if (!accountIdsByReceiver.has(k)) accountIdsByReceiver.set(k, []);
    accountIdsByReceiver.get(k).push(String(a.id));
  }
  const flowsByAccount = new Map();
  for (const f of flows) {
    const k = String(f.userId);
    if (!flowsByAccount.has(k)) flowsByAccount.set(k, []);
    flowsByAccount.get(k).push(f);
  }
  const transfersByAccount = new Map();
  for (const t of transfers) {
    const k = String(t.userId);
    if (!transfersByAccount.has(k)) transfersByAccount.set(k, []);
    transfersByAccount.get(k).push(t);
  }
  // commissionRecords 受益人聚合：accountId -> {roles:Set, count, fen}
  const commissionByRecipient = new Map();
  for (const rec of commissionRecords) {
    const split = rec.splitFen || {};
    const roles = [
      ['direct', rec.directUserId, split.direct],
      ['indirect', rec.indirectUserId, split.indirect],
      ['leader', rec.leaderUserId, split.leader],
    ];
    for (const [role, uid, fen] of roles) {
      if (uid == null || uid === '') continue;
      const k = String(uid);
      if (!commissionByRecipient.has(k)) commissionByRecipient.set(k, { roles: new Set(), count: 0, fen: 0 });
      const agg = commissionByRecipient.get(k);
      agg.roles.add(role);
      agg.count += 1;
      agg.fen += num(fen);
    }
  }

  // 扫描范围：有收益账户/流水/转账/分佣受益记录的全部 id
  const accountIds = new Set([
    ...earningById.keys(), ...flowsByAccount.keys(),
    ...transfersByAccount.keys(), ...commissionByRecipient.keys(),
  ]);

  const accounts = [];
  for (const id of accountIds) {
    const acc = earningById.get(id) || null;
    const user = userById.get(id) || null;
    const merchant = merchantById.get(id) || null;
    const boundUserId = merchant && merchant.boundUserId ? String(merchant.boundUserId) : null;
    const boundUser = boundUserId ? userById.get(boundUserId) || null : null;
    const myFlows = flowsByAccount.get(id) || [];
    const merchantFlows = myFlows.filter((f) => MERCHANT_FLOW_STATUSES.has(f.status));
    const userFlows = myFlows.filter((f) => USER_FLOW_STATUSES.has(f.status));
    const sumFen = (list) => list.reduce((s, f) => s + num(f.fen), 0);
    const byStatus = {};
    for (const f of myFlows) {
      if (!byStatus[f.status]) byStatus[f.status] = { count: 0, fen: 0 };
      byStatus[f.status].count += 1;
      byStatus[f.status].fen += num(f.fen);
    }
    const amounts = {
      balanceFen: acc ? num(acc.balanceFen) : 0,
      frozenFen: acc ? num(acc.frozenFen) : 0,
      dividendBalanceFen: acc ? num(acc.dividendBalanceFen) : 0,
      withdrawFrozenFen: acc ? num(acc.withdrawFrozenFen) : 0,
      debtFen: acc ? num(acc.debtFen) : 0,
      merchantFlowFen: sumFen(merchantFlows),
      merchantFlowCount: merchantFlows.length,
      userFlowFen: sumFen(userFlows),
      userFlowCount: userFlows.length,
      totalFlowFen: sumFen(myFlows),
      totalFlowCount: myFlows.length,
    };
    const findings = [];
    const add = (type, severity, message) => findings.push({ type, severity, message });

    // 1) 同 id 商家货款 + 用户分佣流水并存
    if (merchantFlows.length > 0 && userFlows.length > 0) {
      add('mixed_merchant_user_flows', 'high',
        `同一账户同时有商家货款流水 ${merchantFlows.length} 笔/${amounts.merchantFlowFen} 分`
        + `与用户分佣流水 ${userFlows.length} 笔/${amounts.userFlowFen} 分，余额已混账`);
    }
    // 2) 商家货款流水与订单商家不一致
    const mismatched = merchantFlows.filter((f) => {
      const m = /^order:(.+)$/.exec(String(f.ref || ''));
      if (!m) return false;
      const order = orderById.get(m[1]);
      return order && String(order.merchantId) !== id;
    });
    if (mismatched.length > 0) {
      const examples = mismatched.slice(0, 5).map((f) => {
        const oid = String(f.ref).slice('order:'.length);
        return `订单 ${oid}(商家 ${orderById.get(oid).merchantId})`;
      }).join('、');
      add('merchant_flow_order_mismatch', 'high',
        `商家货款流水 ${mismatched.length} 笔/${sumFen(mismatched)} 分的订单商家与本账户不一致：${examples}`);
    }
    // 3) 收款 openid 冲突
    const receiverOpenid = acc && acc.receiverOpenid ? String(acc.receiverOpenid) : null;
    if (receiverOpenid) {
      const owners = (userIdsByOpenid.get(receiverOpenid) || [])
        .filter((uid) => uid !== id && uid !== boundUserId);
      if (owners.length > 0) {
        // 已绑定用户且收款人是第三人 = 强冲突；未绑定时可能是商家本人微信（尚未绑用户账号）
        add('receiver_openid_other_user', boundUserId ? 'high' : 'medium',
          `收款 openid ${maskOpenid(receiverOpenid)} 是注册用户 ${owners.join('/')} 的登录 openid，`
          + `与本账户${boundUserId ? `绑定用户 ${boundUserId}` : '身份'}不一致`
          + (boundUserId ? '' : '（未绑定用户账号时也可能是商家本人微信，请人工确认）'));
      } else if (user && user.openid && String(user.openid) !== receiverOpenid) {
        add('receiver_openid_mismatch_user', 'medium',
          `收款 openid ${maskOpenid(receiverOpenid)} 与用户本人登录 openid ${maskOpenid(user.openid)} 不一致`
          + '（登录自动绑定本应一致，后台补录他人微信也会出现此项，请人工确认）');
      } else if (boundUser && boundUser.openid && String(boundUser.openid) !== receiverOpenid) {
        add('receiver_openid_mismatch_bound_user', 'medium',
          `收款 openid ${maskOpenid(receiverOpenid)} 与商家绑定用户 ${boundUserId} 的登录 openid `
          + `${maskOpenid(boundUser.openid)} 不一致（请人工确认是否为商家本人另一微信）`);
      }
    }
    // 4) 转账笔收款人是另一个注册用户
    const badTransfers = (transfersByAccount.get(id) || []).filter((t) => {
      if (!t.receiverOpenid) return false;
      const owners = userIdsByOpenid.get(String(t.receiverOpenid)) || [];
      return owners.some((uid) => uid !== id && uid !== boundUserId);
    });
    if (badTransfers.length > 0) {
      add('transfer_receiver_other_user', 'medium',
        `提现转账 ${badTransfers.length} 笔/${sumFen(badTransfers)} 分的收款 openid 为其他注册用户的登录 openid`
        + `（转账笔 ${badTransfers.slice(0, 5).map((t) => t.id).join('/')}）`);
    }
    // 5) 分佣受益 id 不是注册用户
    const comm = commissionByRecipient.get(id);
    if (comm && !user) {
      add('commission_recipient_not_user', 'medium',
        `分佣记录受益人（${[...comm.roles].join('/')}）共 ${comm.count} 条/${comm.fen} 分，`
        + `但 id ${id} 在 users 中不存在${merchant ? '（是商家 id）' : '（用户/商家均无此 id）'}`);
    }
    // 6) 孤儿账户
    if (!user && !merchant && (acc || myFlows.length > 0)) {
      add('orphan_account', 'medium',
        `收益账户/流水 id ${id} 既不是注册用户也不是商家（余额 ${amounts.balanceFen} 分、流水 ${myFlows.length} 笔）`);
    }
    // 7) id 命名空间重叠（流水暂未混账时为低风险提示；已混账由第 1 项高风险覆盖）
    if (user && merchant && !(merchantFlows.length > 0 && userFlows.length > 0)) {
      add('id_namespace_overlap', 'low',
        `id ${id} 同时是用户「${user.nickname || ''}」与商家「${merchant.name || ''}」，`
        + '收益账户共用同一行，任一侧再入账即与另一侧混账');
    }

    if (findings.length === 0) continue;
    const sharedReceiverWith = receiverOpenid
      ? (accountIdsByReceiver.get(receiverOpenid) || []).filter((x) => x !== id)
      : [];
    accounts.push({
      id,
      identity: {
        isUser: !!user,
        userNickname: user ? user.nickname || null : null,
        isMerchant: !!merchant,
        merchantName: merchant ? merchant.name || null : null,
        boundUserId,
        hasEarningAccount: !!acc,
        receiverOpenidMasked: receiverOpenid ? maskOpenid(receiverOpenid) : null,
        sharedReceiverWith,
      },
      amounts,
      flowByStatus: byStatus,
      findings,
      maxSeverity: findings.reduce((m, f) => (SEVERITY_RANK[f.severity] > SEVERITY_RANK[m] ? f.severity : m), 'low'),
    });
  }

  accounts.sort((a, b) => (SEVERITY_RANK[b.maxSeverity] - SEVERITY_RANK[a.maxSeverity])
    || ((b.amounts.balanceFen + b.amounts.frozenFen + b.amounts.debtFen + b.amounts.totalFlowFen)
      - (a.amounts.balanceFen + a.amounts.frozenFen + a.amounts.debtFen + a.amounts.totalFlowFen)));

  const bySeverity = { high: 0, medium: 0, low: 0 };
  const byType = {};
  for (const a of accounts) {
    bySeverity[a.maxSeverity] += 1;
    for (const f of a.findings) byType[f.type] = (byType[f.type] || 0) + 1;
  }
  const overlapIds = [...userById.keys()].filter((id) => merchantById.has(id));
  const highAccounts = accounts.filter((a) => a.maxSeverity === 'high');
  const sumAmounts = (list, key) => list.reduce((s, a) => s + a.amounts[key], 0);
  return {
    summary: {
      scannedAccounts: accountIds.size,
      earningsAccounts: earnings.length,
      earningFlows: flows.length,
      commissionRecords: commissionRecords.length,
      users: users.length,
      merchants: merchants.length,
      flaggedAccounts: accounts.length,
      bySeverity,
      byType,
      idOverlapTotal: overlapIds.length,
      idOverlapWithAccount: overlapIds.filter((id) => accountIds.has(id)).length,
      highRiskAmounts: {
        balanceFen: sumAmounts(highAccounts, 'balanceFen'),
        frozenFen: sumAmounts(highAccounts, 'frozenFen'),
        dividendBalanceFen: sumAmounts(highAccounts, 'dividendBalanceFen'),
        debtFen: sumAmounts(highAccounts, 'debtFen'),
        merchantFlowFen: sumAmounts(highAccounts, 'merchantFlowFen'),
        userFlowFen: sumAmounts(highAccounts, 'userFlowFen'),
      },
    },
    accounts,
  };
}

function formatReport(result, { dbPath = '', generatedAt = new Date().toISOString(), missingTables = [] } = {}) {
  const s = result.summary;
  const lines = [];
  lines.push('=== earnings 串户对账报告（只读，未写库）===');
  lines.push(`生成时间：${generatedAt}`);
  if (dbPath) lines.push(`数据库：${dbPath}`);
  if (missingTables.length > 0) lines.push(`注意：库中缺少表 ${missingTables.join('/')}，已按空集合处理。`);
  lines.push(`扫描范围：收益账户 ${s.earningsAccounts} 个、收益流水 ${s.earningFlows} 笔、`
    + `分佣记录 ${s.commissionRecords} 条、用户 ${s.users}、商家 ${s.merchants}；`
    + `涉及账户 id ${s.scannedAccounts} 个。`);
  lines.push(`id 命名空间重叠：用户与商家同 id 共 ${s.idOverlapTotal} 个，其中已有收益账户/流水 ${s.idOverlapWithAccount} 个。`);
  lines.push(`疑似串户账户：${s.flaggedAccounts} 个（高 ${s.bySeverity.high} / 中 ${s.bySeverity.medium} / 低 ${s.bySeverity.low}）`);
  if (s.bySeverity.high > 0) {
    const h = s.highRiskAmounts;
    lines.push(`高风险账户金额规模：余额 ${h.balanceFen} 分（${yuan(h.balanceFen)}）、冻结 ${h.frozenFen} 分、`
      + `分红余额 ${h.dividendBalanceFen} 分、挂账 ${h.debtFen} 分；`
      + `商家货款流水合计 ${h.merchantFlowFen} 分、用户分佣流水合计 ${h.userFlowFen} 分。`);
  }
  if (result.accounts.length === 0) {
    lines.push('结论：未发现疑似串户账户。');
    return lines.join('\n');
  }
  for (const a of result.accounts) {
    const idn = a.identity;
    const who = [
      idn.isUser ? `用户「${idn.userNickname || ''}」` : null,
      idn.isMerchant ? `商家「${idn.merchantName || ''}」${idn.boundUserId ? `(绑定用户 ${idn.boundUserId})` : '(未绑定用户)'}` : null,
      !idn.isUser && !idn.isMerchant ? '身份不明（用户/商家均无此 id）' : null,
    ].filter(Boolean).join(' + ');
    const m = a.amounts;
    lines.push('');
    lines.push(`[${SEVERITY_LABEL[a.maxSeverity]}] 账户 id=${a.id}（${who}）`);
    lines.push(`  金额：余额 ${m.balanceFen} 分（${yuan(m.balanceFen)}）· 冻结 ${m.frozenFen} 分 · `
      + `分红余额 ${m.dividendBalanceFen} 分 · 提现冻结 ${m.withdrawFrozenFen} 分 · 挂账 ${m.debtFen} 分`);
    lines.push(`  流水：商家货款 ${m.merchantFlowCount} 笔/${m.merchantFlowFen} 分 · `
      + `用户分佣 ${m.userFlowCount} 笔/${m.userFlowFen} 分 · 全部 ${m.totalFlowCount} 笔/${m.totalFlowFen} 分`);
    const statusText = Object.entries(a.flowByStatus)
      .map(([st, v]) => `${st} ${v.count}笔/${v.fen}分`).join('、');
    if (statusText) lines.push(`  流水构成：${statusText}`);
    if (idn.receiverOpenidMasked) {
      lines.push(`  收款 openid：${idn.receiverOpenidMasked}`
        + (idn.sharedReceiverWith.length > 0 ? `（与账户 ${idn.sharedReceiverWith.join('/')} 共用同一收款人）` : ''));
    }
    for (const f of a.findings) lines.push(`  - [${SEVERITY_LABEL[f.severity]}][${f.type}] ${f.message}`);
  }
  lines.push('');
  lines.push('说明：本报告只做只读对账、不自动修复；高风险账户请先核对身份与流水归属，'
    + '再决定拆账/换绑收款人，处置前建议暂停相关账户提现。');
  return lines.join('\n');
}

/**
 * 以只读方式打开 SQLite 库并读取所需集合（行 JSON blob，id 以表主键为准）。
 * readOnly + query_only 双保险：不建表、不补开关、不改 journal 模式。
 */
function loadCollectionsReadOnly(dbPath) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA query_only = ON;');
    const existing = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    const collections = {};
    const missingTables = [];
    for (const table of WANTED_TABLES) {
      if (!existing.has(table)) { collections[table] = []; missingTables.push(table); continue; }
      collections[table] = db.prepare(`SELECT id, data FROM "${table}"`).all().map((r) => {
        let row = {};
        try { row = JSON.parse(r.data) || {}; } catch (_) { row = {}; }
        row.id = r.id;
        return row;
      });
    }
    return { collections, missingTables };
  } finally {
    db.close();
  }
}

function main(argv = process.argv.slice(2)) {
  const arg = (name) => {
    const hit = argv.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : '';
  };
  const dbPath = arg('db') || process.env.BAFANGJU_DB_PATH || path.join(APP, 'data', 'bafangju.db');
  if (!fs.existsSync(dbPath)) {
    console.error(`找不到数据库：${dbPath}\n可用 --db=路径 指定（生产扁平化布局默认 /opt/bafangju/data/bafangju.db）。`);
    return 1;
  }
  const { collections, missingTables } = loadCollectionsReadOnly(dbPath);
  const result = analyze(collections);
  const outPath = arg('out');
  if (argv.includes('--json')) {
    const text = JSON.stringify({ dbPath, missingTables, ...result }, null, 2);
    console.log(text);
    if (outPath) fs.writeFileSync(outPath, text + '\n');
  } else {
    const text = formatReport(result, { dbPath, missingTables });
    console.log(text);
    if (outPath) {
      fs.writeFileSync(outPath, text + '\n');
      console.log(`\n报告已写入：${outPath}（仅写报告文件，未写库）`);
    }
  }
  if (argv.includes('--strict') && result.summary.bySeverity.high > 0) return 2;
  return 0;
}

if (require.main === module) {
  try {
    process.exit(main());
  } catch (e) {
    console.error('对账脚本执行失败（未写库）：' + (e && e.stack ? e.stack : e));
    process.exit(1);
  }
}

module.exports = {
  analyze, formatReport, loadCollectionsReadOnly, maskOpenid,
  MERCHANT_FLOW_STATUSES, USER_FLOW_STATUSES, WANTED_TABLES,
};
