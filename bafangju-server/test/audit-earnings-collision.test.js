'use strict';
/**
 * 安全批第 8 项：earnings 串户对账脚本（只读）。
 * 覆盖：同 id 商家货款+用户分佣流水混账检出、收款 openid 冲突、货款流水与
 * 订单商家不一致、分佣受益非用户、孤儿账户、纯净数据无误报、脚本运行不写库
 * （DB 文件哈希不变）、生产扁平化布局（tools/ 上级即服务根）路径解析。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const tool = require('../tools/audit-earnings-collision');

const OPENID_A = 'oUserA_1234567890abcd';
const OPENID_B = 'oUserB_1234567890abcd';
const OPENID_C = 'oUserC_1234567890abcd';

function collisionData() {
  return {
    users: [
      { id: '1', nickname: '用户甲', openid: OPENID_A },
      { id: '2', nickname: '用户乙', openid: OPENID_B },
      { id: '9', nickname: '商家绑定人', openid: OPENID_C },
    ],
    merchants: [
      { id: '1', name: '商家一', boundUserId: '9' }, // 与用户 1 同 id，且绑定的是用户 9
      { id: '5', name: '商家五', boundUserId: '2' },
    ],
    earnings: [
      // 账户 1：混账 + 收款人是用户乙（第三人）的 openid
      { id: '1', balanceFen: 1000, frozenFen: 200, dividendBalanceFen: 30, debtFen: 50, receiverOpenid: OPENID_B },
      { id: '5', balanceFen: 800, frozenFen: 0, receiverOpenid: OPENID_B }, // 商家五绑定用户乙，收款一致
      { id: '99', balanceFen: 123, frozenFen: 0 }, // 孤儿账户
    ],
    earningFlows: [
      { id: 'f1', userId: '1', fen: 500, status: 'merchant_settle', ref: 'order:100' },
      { id: 'f2', userId: '1', fen: 70, status: 'frozen', ref: 'order:101:direct' },
      { id: 'f3', userId: '1', fen: 70, status: 'settle', ref: 'order:101' },
      { id: 'f4', userId: '5', fen: 900, status: 'merchant_settle', ref: 'order:102' }, // 订单 102 商家是 6
      { id: 'f5', userId: '99', fen: 123, status: 'settle', ref: 'order:103' },
    ],
    orders: [
      { id: '100', merchantId: '1' },
      { id: '102', merchantId: '6' },
    ],
    commissionRecords: [
      { id: 'c1', orderId: '101', directUserId: '1', splitFen: { direct: 70 } },
      { id: 'c2', orderId: '104', directUserId: '5', splitFen: { direct: 88 } }, // 受益人是商家 id
    ],
    withdrawTransfers: [
      { id: 't1', userId: '1', fen: 300, receiverOpenid: OPENID_B, status: 'confirmed' },
    ],
  };
}

test('第8项：串户数据检出（混账/收款冲突/货款错户/受益非用户/孤儿）且金额规模正确', () => {
  const r = tool.analyze(collisionData());
  const byId = new Map(r.accounts.map((a) => [a.id, a]));
  assert.ok(byId.has('1') && byId.has('5') && byId.has('99'));

  const a1 = byId.get('1');
  assert.strictEqual(a1.maxSeverity, 'high');
  const types1 = a1.findings.map((f) => f.type);
  assert.ok(types1.includes('mixed_merchant_user_flows'), '同 id 商家+用户流水须判混账');
  assert.ok(types1.includes('receiver_openid_other_user'), '收款人是第三人 openid 须判冲突');
  assert.ok(types1.includes('transfer_receiver_other_user'));
  assert.strictEqual(a1.amounts.balanceFen, 1000);
  assert.strictEqual(a1.amounts.frozenFen, 200);
  assert.strictEqual(a1.amounts.debtFen, 50);
  assert.strictEqual(a1.amounts.merchantFlowFen, 500);
  assert.strictEqual(a1.amounts.userFlowFen, 140);
  assert.strictEqual(a1.identity.isUser, true);
  assert.strictEqual(a1.identity.isMerchant, true);
  assert.strictEqual(a1.identity.boundUserId, '9');

  const types5 = byId.get('5').findings.map((f) => f.type);
  assert.ok(types5.includes('merchant_flow_order_mismatch'), '货款流水订单商家不一致须检出');
  assert.ok(types5.includes('commission_recipient_not_user'), '分佣受益是商家 id 须检出');
  assert.ok(!types5.includes('receiver_openid_other_user'), '商家绑定用户本人 openid 不得误报');

  assert.ok(byId.get('99').findings.some((f) => f.type === 'orphan_account'));
  assert.strictEqual(r.summary.bySeverity.high, 2);
  assert.strictEqual(r.summary.highRiskAmounts.balanceFen, 1800);
  assert.strictEqual(r.summary.idOverlapTotal, 1);

  const text = tool.formatReport(r, { dbPath: '/x/bafangju.db' });
  assert.ok(text.includes('疑似串户账户'));
  assert.ok(text.includes('账户 id=1'));
  assert.ok(!text.includes(OPENID_B), '报告中 openid 须脱敏，不得出现明文');
});

test('第8项：纯净数据无误报（用户/商家 id 分离、收款人与绑定一致）', () => {
  const r = tool.analyze({
    users: [{ id: '101', nickname: '推广人', openid: OPENID_A }],
    merchants: [{ id: '202', name: '好店', boundUserId: '101' }],
    earnings: [
      { id: '101', balanceFen: 500, frozenFen: 70, receiverOpenid: OPENID_A },
      { id: '202', balanceFen: 900, frozenFen: 0, receiverOpenid: OPENID_A },
    ],
    earningFlows: [
      { id: 'f1', userId: '101', fen: 70, status: 'frozen', ref: 'order:1:direct' },
      { id: 'f2', userId: '101', fen: 70, status: 'settle', ref: 'order:1' },
      { id: 'f3', userId: '202', fen: 900, status: 'merchant_settle', ref: 'order:2' },
      { id: 'f4', userId: '101', fen: 100, status: 'withdraw_freeze', ref: 'withdraw:1' },
    ],
    orders: [{ id: '2', merchantId: '202' }],
    commissionRecords: [{ id: 'c1', orderId: '1', directUserId: '101', splitFen: { direct: 70 } }],
    withdrawTransfers: [{ id: 't1', userId: '202', fen: 900, receiverOpenid: OPENID_A, status: 'confirmed' }],
  });
  assert.strictEqual(r.summary.flaggedAccounts, 0, JSON.stringify(r.accounts));
  assert.ok(tool.formatReport(r).includes('未发现疑似串户账户'));
});

test('第8项：同 id 流水单一仅低风险提示，不误报为混账', () => {
  const r = tool.analyze({
    users: [{ id: '3', nickname: '用户丙', openid: OPENID_A }],
    merchants: [{ id: '3', name: '商家三', boundUserId: '3' }],
    earnings: [{ id: '3', balanceFen: 70, receiverOpenid: OPENID_A }],
    earningFlows: [{ id: 'f1', userId: '3', fen: 70, status: 'settle', ref: 'order:1' }],
    orders: [], commissionRecords: [], withdrawTransfers: [],
  });
  assert.strictEqual(r.accounts.length, 1);
  assert.strictEqual(r.accounts[0].maxSeverity, 'low');
  assert.deepStrictEqual(r.accounts[0].findings.map((f) => f.type), ['id_namespace_overlap']);
});

/** 按生产表结构（id + JSON blob）造一个临时 SQLite 库 */
function makeDbFile(dir, collections) {
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, 'bafangju.db');
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath);
  for (const table of tool.WANTED_TABLES) {
    db.exec(`CREATE TABLE "${table}" (id TEXT PRIMARY KEY, data TEXT NOT NULL)`);
    const ins = db.prepare(`INSERT INTO "${table}" (id, data) VALUES (?, ?)`);
    for (const row of collections[table] || []) ins.run(String(row.id), JSON.stringify(row));
  }
  db.close();
  return dbPath;
}
const sha256 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

test('第8项：脚本只读运行（DB 哈希不变、无 WAL 副产物），--out 写报告、--strict 退出码 2', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bfj-collision-'));
  try {
    const dbPath = makeDbFile(dir, collisionData());
    const before = sha256(dbPath);
    const outPath = path.join(dir, 'report.txt');
    const script = path.join(__dirname, '../tools/audit-earnings-collision.js');
    const run = spawnSync(process.execPath, [script, `--db=${dbPath}`, `--out=${outPath}`, '--strict'],
      { encoding: 'utf8' });
    assert.strictEqual(run.status, 2, '有高风险项且 --strict 时退出码须为 2：' + run.stdout + run.stderr);
    assert.ok(run.stdout.includes('mixed_merchant_user_flows'));
    assert.ok(fs.readFileSync(outPath, 'utf8').includes('账户 id=1'), '--out 报告文件须含明细');
    assert.strictEqual(sha256(dbPath), before, '脚本运行后 DB 文件必须逐字节不变（只读）');
    assert.ok(!fs.existsSync(dbPath + '-wal'), '只读打开不得产生 WAL 副产物');
    // 不带 --strict 时正常退出 0
    const run2 = spawnSync(process.execPath, [script, `--db=${dbPath}`], { encoding: 'utf8' });
    assert.strictEqual(run2.status, 0);
    assert.strictEqual(sha256(dbPath), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('第8项：生产扁平化布局路径解析（/opt/bafangju/tools/ 上级 data/ 为默认 DB）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bfj-flat-'));
  try {
    // 模拟扁平化：服务根下只有 tools/ 与 data/，无 src/、无 bafangju-server 层
    fs.mkdirSync(path.join(dir, 'tools'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, '../tools/audit-earnings-collision.js'),
      path.join(dir, 'tools', 'audit-earnings-collision.js'));
    makeDbFile(path.join(dir, 'data'), collisionData());
    const env = { ...process.env };
    delete env.BAFANGJU_DB_PATH;
    const run = spawnSync(process.execPath, [path.join(dir, 'tools', 'audit-earnings-collision.js')],
      { encoding: 'utf8', cwd: os.tmpdir(), env });
    assert.strictEqual(run.status, 0, run.stdout + run.stderr);
    assert.ok(run.stdout.includes(path.join(dir, 'data', 'bafangju.db')), '默认 DB 须解析到服务根 data/');
    assert.ok(run.stdout.includes('疑似串户账户'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
