'use strict';
/**
 * 存储层：内存驱动（开发/测试）与 SQLite 驱动（开发持久化/小规模生产）双实现。
 * 两种驱动对外接口完全一致，域逻辑不感知存储实现；生产可平滑替换为 MySQL（表结构对照 Table 定义）。
 * 所有幂等键唯一约束；审计日志 append-only（持久化驱动下落盘，重启不丢）。
 */
const fs = require('fs');
const path = require('path');

class Table {
  constructor(name, idKey = 'id') {
    this.name = name;
    this.idKey = idKey;
    this.rows = new Map();
    this._seq = 0;
    this._ver = 0; // 写入版本号：insert/update/delete 自增，供上层做聚合缓存失效判定（P3-1）
  }
  /** 从既有行恢复自增序列（持久化重启后避免主键冲突） */
  _recoverSeq() {
    let max = 0;
    for (const id of this.rows.keys()) {
      const n = /^\d+$/.test(id) ? parseInt(id, 10) : parseInt(String(id).split('_').pop(), 10);
      if (Number.isFinite(n) && n > max) max = n;
    }
    this._seq = max;
  }
  nextId(prefix) {
    this._seq += 1;
    return prefix ? `${prefix}_${this._seq}` : this._seq;
  }
  insert(row) {
    if (row[this.idKey] == null) row[this.idKey] = this.nextId();
    row[this.idKey] = String(row[this.idKey]); // ID 统一为字符串，避免 JSON 传输后类型不匹配
    if (this.rows.has(row[this.idKey])) throw new Error(`dup id ${row[this.idKey]} in ${this.name}`);
    this.rows.set(row[this.idKey], row);
    this._ver++;
    return row;
  }
  get(id) { return this.rows.get(String(id)) || null; }
  /** 全部行快照（按写入版本号缓存，避免每次 where() 都重建数组；行对象本身是同一引用，字段变更实时可见）
   *  返回的是**只读视图**：数组本身被冻结，调用方需排序/截取时先自行复制（[...arr] / arr.slice()） */
  all() {
    if (this._allCache && this._allCacheVer === this._ver) return this._allCache;
    const rows = Object.freeze([...this.rows.values()]);
    this._allCache = rows; this._allCacheVer = this._ver;
    return rows;
  }
  where(fn) { return this.all().filter(fn); }
  update(id, patch) {
    const row = this.rows.get(id);
    if (!row) throw new Error(`not found ${id} in ${this.name}`);
    Object.assign(row, patch);
    this._ver++;
    return row;
  }
  delete(id) { const ok = this.rows.delete(String(id)); this._ver++; return ok; }
}

/** SQLite 持久化表：与 Table 同接口，行以 JSON blob 落盘。
 *  行对象经 Proxy 包装：任何属性变更自动落盘（域代码大量直接改行字段，如 p.done += 1）。
 *  仅拦截顶层属性变更（与现有域代码的写入方式一致）；嵌套对象变更请改用 update()。 */
class SqliteTable extends Table {
  constructor(db, name, idKey = 'id') {
    super(name, idKey);
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS "${name}" (id TEXT PRIMARY KEY, data TEXT NOT NULL)`);
    const load = db.prepare(`SELECT id, data FROM "${name}"`);
    this._raw = new Map(); // id -> 原始行
    this._proxies = new Map(); // id -> Proxy（保持对象身份稳定）
    for (const r of load.iterate()) {
      const row = JSON.parse(r.data);
      row[this.idKey] = r.id;
      this._raw.set(r.id, row);
    }
    this._recoverSeq();
    this._ins = db.prepare(`INSERT INTO "${name}" (id, data) VALUES (?, ?)`);
    this._upd = db.prepare(`UPDATE "${name}" SET data = ? WHERE id = ?`);
    this._del = db.prepare(`DELETE FROM "${name}" WHERE id = ?`);
  }
  _recoverSeq() {
    let max = 0;
    for (const id of this._raw.keys()) {
      const n = /^\d+$/.test(id) ? parseInt(id, 10) : parseInt(String(id).split('_').pop(), 10);
      if (Number.isFinite(n) && n > max) max = n;
    }
    this._seq = max;
  }
  _persist(id) {
    this._upd.run(JSON.stringify(this._raw.get(id)), id);
  }
  _wrap(id) {
    if (this._proxies.has(id)) return this._proxies.get(id);
    const self = this;
    const proxy = new Proxy(this._raw.get(id), {
      set(target, prop, value) {
        target[prop] = value;
        self._persist(id);
        self._ver++; // 直接改行字段也算写入：聚合缓存（P3-1）需随之失效
        return true;
      },
      deleteProperty(target, prop) {
        delete target[prop];
        self._persist(id);
        self._ver++;
        return true;
      },
    });
    this._proxies.set(id, proxy);
    return proxy;
  }
  delete(id) {
    const key = String(id);
    this._proxies.delete(key);
    if (this._raw.has(key)) {
      this._raw.delete(key);
      if (this._del) this._del.run(key);
    }
    this._ver++;
    return this.rows.delete(key);
  }
  insert(row) {
    if (row[this.idKey] == null) row[this.idKey] = this.nextId();
    row[this.idKey] = String(row[this.idKey]);
    if (this._raw.has(row[this.idKey])) throw new Error(`dup id ${row[this.idKey]} in ${this.name}`);
    this._ins.run(row[this.idKey], JSON.stringify(row));
    this._raw.set(row[this.idKey], row);
    this.rows.set(row[this.idKey], this._wrap(row[this.idKey]));
    this._ver++;
    return this.rows.get(row[this.idKey]);
  }
  get(id) {
    const key = String(id);
    if (!this._raw.has(key)) return null;
    if (!this.rows.has(key)) this.rows.set(key, this._wrap(key));
    return this.rows.get(key);
  }
  /** 全部行快照（按写入版本号缓存；行对象为稳定 Proxy，字段变更实时可见） */
  all() {
    if (this._allCache && this._allCacheVer === this._ver) return this._allCache;
    const rows = Object.freeze([...this._raw.keys()].map((k) => this.get(k)));
    this._allCache = rows; this._allCacheVer = this._ver;
    return rows;
  }
  where(fn) { return this.all().filter(fn); }
  update(id, patch) {
    const key = String(id);
    if (!this._raw.has(key)) throw new Error(`not found ${id} in ${this.name}`);
    Object.assign(this._raw.get(key), patch);
    this._persist(key);
    this._ver++;
    return this.get(key);
  }
}

/**
 * 事务快照/恢复（高-6）：双驱动共用。
 * - SQLite 驱动：事务边界由 BEGIN/COMMIT/ROLLBACK（嵌套 SAVEPOINT）保证落盘原子性，
 *   但行对象是内存 Proxy，ROLLBACK 只回滚磁盘，内存对象必须同步恢复，否则内存与磁盘不一致；
 * - 内存驱动：无落盘，靠快照恢复实现等价语义（执行前快照、抛错恢复）。
 * 恢复时对仍存在的行做原地字段覆写（保留对象/Proxy 身份，调用方已持有的引用不失效），
 * 事务内新增行删除、被删行补回。开关/审计/幂等键一并快照（SQLite 侧磁盘已回滚，
 * 内存侧用 Map 原型方法绕过落盘写入，避免恢复动作本身再写库）。
 */
function cloneData(v) {
  return v === undefined ? undefined : structuredClone(v);
}

function snapshotTable(t) {
  if (t instanceof SqliteTable) {
    const raw = new Map();
    for (const [id, row] of t._raw) raw.set(id, cloneData(row));
    return { sqlite: true, raw, seq: t._seq, ver: t._ver };
  }
  const rows = new Map();
  for (const [id, row] of t.rows) rows.set(id, cloneData(row));
  return { sqlite: false, rows, seq: t._seq, ver: t._ver };
}

function restoreRowInPlace(cur, saved) {
  for (const k of Object.keys(cur)) if (!(k in saved)) delete cur[k];
  Object.assign(cur, cloneData(saved));
}

function restoreTable(t, snap) {
  if (snap.sqlite) {
    for (const id of [...t._raw.keys()]) {
      if (!snap.raw.has(id)) { t._raw.delete(id); t._proxies.delete(id); t.rows.delete(id); }
    }
    for (const [id, saved] of snap.raw) {
      const cur = t._raw.get(id);
      if (cur) restoreRowInPlace(cur, saved);
      else { t._raw.set(id, cloneData(saved)); t._proxies.delete(id); t.rows.delete(id); }
    }
  } else {
    for (const id of [...t.rows.keys()]) if (!snap.rows.has(id)) t.rows.delete(id);
    for (const [id, saved] of snap.rows) {
      const cur = t.rows.get(id);
      if (cur) restoreRowInPlace(cur, saved);
      else t.rows.set(id, cloneData(saved));
    }
  }
  t._seq = snap.seq;
  t._ver = snap.ver + 1; // 推进版本号并清缓存，确保聚合缓存失效
  t._allCache = null;
  t._allCacheVer = -1;
}

function snapshotDb(db) {
  const tables = new Map();
  for (const [name, v] of Object.entries(db)) {
    if (v instanceof Table) tables.set(name, snapshotTable(v));
  }
  return {
    tables,
    switches: new Map([...db.switches.entries()].map(([k, v]) => [k, cloneData(v)])),
    auditItems: db.auditLogs.items.slice(),
    // 幂等值可能是活行对象（如下单回放的订单行）：浅拷贝 Map 即可，行本身由表恢复原地覆写
    idemKeys: new Map(db.idempotency.keys),
  };
}

function restoreDb(db, snap) {
  for (const [name, s] of snap.tables) restoreTable(db[name], s);
  const sw = db.switches;
  for (const k of [...sw.keys()]) if (!snap.switches.has(k)) Map.prototype.delete.call(sw, k);
  for (const [k, v] of snap.switches) Map.prototype.set.call(sw, k, cloneData(v));
  db.auditLogs.items.length = 0;
  db.auditLogs.items.push(...snap.auditItems);
  db.idempotency.keys.clear();
  for (const [k, v] of snap.idemKeys) db.idempotency.keys.set(k, v);
}

/**
 * db.transaction(fn)：多表写原子化（高-6）。
 * 外层 BEGIN/COMMIT/ROLLBACK，嵌套用 SAVEPOINT（内层失败只回滚内层，外层可捕获后继续）；
 * 内存驱动无落盘事务，靠同一套快照恢复实现等价语义。fn 必须同步执行（全仓域逻辑均为同步）。
 */
function makeTransaction(db, sqlite) {
  let depth = 0;
  let spSeq = 0;
  return function transaction(fn) {
    const snap = snapshotDb(db);
    const isOuter = depth === 0;
    const sp = isOuter ? null : `sp_${++spSeq}`;
    if (sqlite) sqlite.exec(isOuter ? 'BEGIN' : `SAVEPOINT ${sp}`);
    depth += 1;
    let result;
    try {
      result = fn();
    } catch (e) {
      depth -= 1;
      if (sqlite) {
        try {
          sqlite.exec(isOuter ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT ${sp}`);
          if (!isOuter) sqlite.exec(`RELEASE SAVEPOINT ${sp}`);
        } catch (_) { /* 连接已回滚等极端情况：内存恢复仍要执行 */ }
      }
      restoreDb(db, snap);
      throw e;
    }
    depth -= 1;
    if (sqlite) {
      try {
        sqlite.exec(isOuter ? 'COMMIT' : `RELEASE SAVEPOINT ${sp}`);
      } catch (e) {
        try { sqlite.exec(isOuter ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT ${sp}`); } catch (_) { /* 同上 */ }
        restoreDb(db, snap);
        throw e;
      }
    }
    return result;
  };
}

/** 开关持久化：Map 行为一致，set/delete 同步落盘 */
class SwitchMap extends Map {
  constructor(db) {
    super();
    this._db = db;
    db.exec('CREATE TABLE IF NOT EXISTS switches (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    this._ins = db.prepare('INSERT OR REPLACE INTO switches (key, value) VALUES (?, ?)');
    this._del = db.prepare('DELETE FROM switches WHERE key = ?');
    // 用 all() 一次性取回：iterate() 期间临时 statement 可能被 GC 回收导致 ERR_INVALID_STATE
    for (const r of db.prepare('SELECT key, value FROM switches').all()) {
      super.set(r.key, JSON.parse(r.value));
    }
  }
  set(key, value) {
    this._ins.run(key, JSON.stringify(value));
    return super.set(key, value);
  }
  delete(key) {
    this._del.run(key);
    return super.delete(key);
  }
}

/** 审计日志：append-only，持久化驱动下落盘 */
class AuditLog {
  constructor(db) {
    this.items = [];
    this._db = db;
    if (db) {
      db.exec('CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL)');
      this._ins = db.prepare('INSERT INTO audit (data) VALUES (?)');
      for (const r of db.prepare('SELECT data FROM audit ORDER BY seq').all()) this.items.push(JSON.parse(r.data));
    }
  }
  push(entry) {
    if (this._ins) this._ins.run(JSON.stringify(entry));
    this.items.push(entry);
    return this;
  }
  slice(start, end) { return this.items.slice(start, end); }
  get length() { return this.items.length; }
}

/**
 * 幂等键（高-6 先占位语义）：持久化驱动下落盘（重启后回调重放仍幂等）。
 * - 先占位 processing（事务外落盘）→ 业务 fn 在 db.transaction 内执行 → done 标记与业务写同事务提交：
 *   崩溃要么业务+done 全有（重放），要么全无（processing 残留，重启/访问时回收重跑），不再有
 *   「业务写一半、键未落、重试整段重跑」的重复记账窗口；
 * - fn 抛错：事务回滚业务写，占位清除，调用方可立即重试；
 * - 单进程同步执行下，processing 残留只可能来自进程崩溃：启动时清除落盘残留并计数
 *   （recoveredProcessing），访问时遇非本进程在途的 processing 同样回收重跑；
 * - 本进程内同键重入（fn 内再 run 同键）直接抛错，拒绝并发重复执行。
 * 旧落盘格式 {v: value}（无 state）按 done 兼容读取。
 */
class Idempotency {
  constructor(db) {
    this.keys = new Map(); // key -> { state: 'processing'|'done', v, ts }
    this._inflight = new Set();
    this._db = db;
    this._transaction = null; // createStore 注入 db.transaction（独立构造时退化为直接执行）
    this.recoveredProcessing = 0;
    if (db) {
      db.exec('CREATE TABLE IF NOT EXISTS idempotency (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      this._ins = db.prepare('INSERT OR REPLACE INTO idempotency (key, value) VALUES (?, ?)');
      this._del = db.prepare('DELETE FROM idempotency WHERE key = ?');
      for (const r of db.prepare('SELECT key, value FROM idempotency').all()) {
        const parsed = JSON.parse(r.value);
        if (parsed && parsed.state === 'processing') {
          // 上一进程崩溃残留：业务事务随进程消亡已回滚，清除占位视为可重试
          this._del.run(r.key);
          this.recoveredProcessing += 1;
          continue;
        }
        this.keys.set(r.key, { state: 'done', v: parsed ? parsed.v : undefined, ts: parsed && parsed.ts });
      }
    }
  }
  _persist(key, entry) {
    if (!this._ins) return;
    try {
      const payload = entry.state === 'done'
        ? { state: 'done', v: entry.v, ts: entry.ts }
        : { state: 'processing', ts: entry.ts };
      this._ins.run(key, JSON.stringify(payload));
    } catch (e) { /* 不可序列化的返回值仅保留在内存 */ }
  }
  _remove(key) {
    this.keys.delete(key);
    if (this._del) { try { this._del.run(key); } catch (e) { /* 内存已清，落盘残留重启时回收 */ } }
  }
  run(key, fn) {
    const existing = this.keys.get(key);
    if (existing && existing.state === 'done') return { replay: true, value: existing.v };
    if (this._inflight.has(key)) throw new Error(`幂等键处理中，拒绝重复执行：${key}`);
    if (existing && existing.state === 'processing') {
      // 非本进程在途的 processing = 崩溃残留：业务已随事务回滚，回收后重跑
      this._remove(key);
      this.recoveredProcessing += 1;
    }
    const entry = { state: 'processing', ts: Date.now() };
    this.keys.set(key, entry);
    this._persist(key, entry); // 先占位（事务外）：崩溃后重启可见残留并回收
    this._inflight.add(key);
    const exec = () => {
      const value = fn();
      const done = { state: 'done', v: value, ts: Date.now() };
      this.keys.set(key, done);
      this._persist(key, done); // 与业务写同事务提交
      return value;
    };
    try {
      const value = this._transaction ? this._transaction(exec) : exec();
      this._inflight.delete(key);
      return { replay: false, value };
    } catch (e) {
      this._inflight.delete(key);
      this._remove(key); // 业务已回滚，清占位允许立即重试
      throw e;
    }
  }
}

const TABLE_DEFS = [
  ['users'], ['protectedAvatarFiles'], ['categories'], ['products'], ['orders'], ['snapshots'], ['progress'],
  ['commissionRecords'], ['earnings'], ['earningFlows'], ['dividendPoolFlows'], ['platformFlows'], ['queueSlots'],
  ['dividendPayouts'], ['activitySnapshots'], ['reserveFlows'], ['quarterEligibility'],
  ['quarterAssessments'], ['contributions'], ['contributionFlows'], ['messages'], ['taskRecords'],
  ['withdrawRequests'], ['withdrawTransfers'], ['merchants'], ['localMerchants'], ['coupons'], ['couponClaims'], ['allianceOrders'], ['couponRedemptions'],
  ['adSlots'], ['adBookings'], ['adEvents'], ['leaderPoolFlows'], ['quarterPayouts'],
  ['merchantApplications'], // 商家入驻申请（资质审核：pending_review -> approved/rejected）
  ['localMerchantApplications'], // 本地生活商户自助入驻申请（pending_review -> approved/rejected；与电商商家申请分表）
  ['adminAccounts'], ['adminSessions'], // 管理后台账号（scrypt 摘要）与登录会话
  ['adminUsers'], ['adminUserSessions'], // 子管理员账号（总账号创建/授权）与会话（V4.1）
  ['blacklist'], ['appeals'], ['riskAlerts'],
  ['userSessions'], ['addressBook'], ['userCancellations'], ['contentReviews'], // 用户会话、地址簿、账号注销、内容安全审核
  ['ruleConfirmations'], // 规则版本确认留档（V3.17 §5.2-1：用户确认过的规则版本 + 时间）
  ['uploadQuota'], // 上传每日配额计数（P0-3：按主体/IP/全局落库，重启不重置）
  ['opsSlides'],   // 首页运营轮播帧（后台可配：标题/副标题/按钮/跳转/图/排序/上下线）
  ['content'],     // 文案配置（key → 正文，前端拉取 + 本地兜底；改文案不用发版）
  ['adVideos'], ['adRewardRecords'], ['cashLedger'], ['rewardWithdrawals'], // 广告激励 V4.0（视频广告+完播奖励+提现）
  // 广告中心 V4.2：效果埋点 / 结算单 / 商家广告额度 / 额度流水
  ['adVideoEvents'], ['adVideoSettlements'], ['merchantAdQuota'], ['adQuotaFlows'],
  ['merchantFeeBills'], // 联盟服务费应收台账（核销即挂账，后台收款后才算平台实收）
];

function createStore(options = {}) {
  const useSqlite = !!options.sqlitePath;
  let sqlite = null;
  if (useSqlite) {
    fs.mkdirSync(path.dirname(options.sqlitePath), { recursive: true });
    const { DatabaseSync } = require('node:sqlite');
    sqlite = new DatabaseSync(options.sqlitePath);
    sqlite.exec('PRAGMA journal_mode = WAL;');
  }
  const mk = (name, idKey) => (useSqlite ? new SqliteTable(sqlite, name, idKey) : new Table(name, idKey));
  const db = {
    _driver: useSqlite ? 'sqlite' : 'memory',
    users: mk('users'),
    protectedAvatarFiles: mk('protectedAvatarFiles'), // 已识别的公开头像旧链接永久拒绝匿名访问
    categories: mk('categories'), // 含 r/n/步长配置
    products: mk('products'),
    orders: mk('orders'),          // pay_type: WX_PAY | FREE
    snapshots: mk('snapshots'),    // 阶梯价快照
    progress: mk('progress'),      // 复购进度（按 user+category）
    commissionRecords: mk('commissionRecords'), // 分佣记录（冻结/结算/回滚）
    earnings: mk('earnings'),      // 收益账户（余额/冻结）
    earningFlows: mk('earningFlows'),
    dividendPoolFlows: mk('dividendPoolFlows'), // 分红池流水
    platformFlows: mk('platformFlows'), // 平台留存流水（未归属分佣份额 / 周期留存），只增不改，供对账
    queueSlots: mk('queueSlots'),  // 排队队位
    dividendPayouts: mk('dividendPayouts'),
    activitySnapshots: mk('activitySnapshots'), // 用户活跃 T-1 快照
    reserveFlows: mk('reserveFlows'),  // 储备专户流水
    quarterEligibility: mk('quarterEligibility'), // 季度分红资格快照
    quarterAssessments: mk('quarterAssessments'), // 完整核算批次（含零候选）
    contributions: mk('contributions'), // 贡献值账户（只记权重，无兑付）
    contributionFlows: mk('contributionFlows'),
    messages: mk('messages'),
    taskRecords: mk('taskRecords'),
    withdrawRequests: mk('withdrawRequests'),  // 提现申请（审核→拆笔发放）
    withdrawTransfers: mk('withdrawTransfers'), // 商家转账批次（单笔≤500、日≤2000、待确认收款/超时退回）
    merchants: mk('merchants'),                // 电商商家（商品/订单/联盟经营）
    localMerchants: mk('localMerchants'),      // 本地生活商户（门店资料/到店优惠；独立账号，不参与电商交易）
    coupons: mk('coupons'),                    // 商家券模板（满减/折扣/次卡）
    couponClaims: mk('couponClaims'),          // 用户领取的券（一券一码，核销码）
    allianceOrders: mk('allianceOrders'),      // 联盟服务单（券核销/次卡核销，计服务费 + 方案 B 分佣）
    couponRedemptions: mk('couponRedemptions'), // 历史券核销记录（旧链路兼容）
    adSlots: mk('adSlots'),                    // 商家广告位
    adBookings: mk('adBookings'),              // 广告位投放（素材 + 审核 + 曝光/点击计数）
    adEvents: mk('adEvents'),                  // 广告事件明细（曝光/点击，按天去重）
    leaderPoolFlows: mk('leaderPoolFlows'),    // 团队长辅导分红池流水（in/out，按团队长归属）
    quarterPayouts: mk('quarterPayouts'),      // 季度分红发放批次（幂等，每季度一次）
    adminAccounts: mk('adminAccounts'),        // 管理后台账号（username + scrypt 摘要，永不存明文）
    adminSessions: mk('adminSessions'),        // 管理后台登录会话（token）
    adminUsers: mk('adminUsers'),              // 子管理员账号（总账号创建；权限按模块勾选；可停用）
    adminUserSessions: mk('adminUserSessions'), // 子管理员登录会话（token → username）
    blacklist: mk('blacklist'),                // 风控黑名单（登录/下单拦截）
    appeals: mk('appeals'),                    // 用户申诉
    riskAlerts: mk('riskAlerts'),              // 循环免单等风险预警（不自动处置）
    userSessions: mk('userSessions'),          // 用户登录会话（token → userId，下单强制登录态）
    addressBook: mk('addressBook'),            // 收货地址簿（下单需选择，订单快照收货信息）
    userCancellations: mk('userCancellations'), // 账号注销完成记录（只存处理摘要，不存敏感资料）
    contentReviews: mk('contentReviews'),       // 内容安全检测/人工复核记录
    merchantApplications: mk('merchantApplications'), // 商家入驻资质申请
    localMerchantApplications: mk('localMerchantApplications'), // 本地生活商户自助入驻申请（手机号为登录账号，密码只存哈希）
    ruleConfirmations: mk('ruleConfirmations'), // 规则版本确认留档（V3.17 §5.2-1：用户确认过的规则版本 + 时间）
    uploadQuota: mk('uploadQuota'),         // 上传每日配额计数（P0-3：id = 日期|作用域）
    opsSlides: mk('opsSlides'),            // 首页运营轮播帧（后台可配，替代前端写死的 OPS_SLIDES）
    content: mk('content'),                // 文案配置（key → 正文；规则/协议/合规声明等）
    adVideos: mk('adVideos'),              // 广告激励：视频广告计划（计费参数联动 + IP 进度）
    adRewardRecords: mk('adRewardRecords'),// 广告激励：完播发放流水（用户/IP 双去重）
    cashLedger: mk('cashLedger'),          // 广告激励：用户现金余额账本（发放/冻结/回退）
    rewardWithdrawals: mk('rewardWithdrawals'), // 广告激励：用户奖励提现单（审核→打款）
    adVideoEvents: mk('adVideoEvents'),         // 广告中心：曝光/点击/开始/完播/跳商品 埋点
    adVideoSettlements: mk('adVideoSettlements'), // 广告中心：计划结算单（剩余预算退商家）
    merchantAdQuota: mk('merchantAdQuota'),     // 广告中心：商家广告额度（总后台审批发放）
    adQuotaFlows: mk('adQuotaFlows'),           // 广告中心：额度增减流水（不可篡改账本）
    merchantFeeBills: mk('merchantFeeBills'),   // 联盟服务费应收单（due -> paid；收款后才划储备专户）
    refundAnomalies: mk('refundAnomalies'),     // 退款异常队列（失败/关闭/长期处理中；后台可见并重试）
    switches: useSqlite ? new SwitchMap(sqlite) : new Map(Object.entries(require('./domain/config').DEFAULTS)),
    auditLogs: new AuditLog(useSqlite ? sqlite : null), // append-only
    idempotency: new Idempotency(useSqlite ? sqlite : null),
  };
  if (useSqlite) {
    // 开关：库内已有值优先，缺省项补默认值（新增开关自动生效）
    for (const [k, v] of Object.entries(require('./domain/config').DEFAULTS)) {
      if (!db.switches.has(k)) db.switches.set(k, v);
    }
  }
  // 事务 API（高-6）：双驱动同语义，见 makeTransaction 注释
  db.transaction = makeTransaction(db, sqlite);
  db.idempotency._transaction = db.transaction; // 幂等先占位：业务与 done 标记同事务
  return db;
}

/**
 * 审计敏感值脱敏（安全批）：所有 audit() 写入点共用同一函数，调用方无需各自记得脱敏。
 * 口径：
 * - 凭据类键（secret/password/token/apiKey/privateKey/credential 等）的字符串值整段打码；
 *   布尔标记（如 generatedPassword: true 表示"是否生成"）不是凭据本身，保留原值；
 * - openid/appid 保留首尾各 4 位（便于对账辨认，不可还原）；手机号保留前 3 后 4；
 *   身份证保留前 2 后 2；实名/收款人姓名只留首字；
 * - 普通键名 name 不一律打码（商品/类目/商家名是审计必需信息），仅在实名/绑定收款人
 *   动作上下文中把 name 视为实名打码；已含 * 的预脱敏值（如 realnameMasked）原样保留；
 * - 字符串值内嵌的手机号/身份证号模式一并打码（防 detail 拼进自由文本时漏网）。
 * 历史审计不改数据：下发时用 maskAuditEntry 再脱敏一遍（见 GET /api/admin/audit）。
 */
const AUDIT_CREDENTIAL_KEY = /(secret|password|passwd|pwd|token|apikey|privatekey|credential|sessionkey)/;
const AUDIT_OPENID_KEY = /openid/;
const AUDIT_APPID_KEY = /appid/;
const AUDIT_PHONE_KEY = /(phone|mobile|tel)/;
const AUDIT_IDCARD_KEY = /(idcard|identitycard|certno)/;
const AUDIT_REALNAME_KEY = /(realname|receivername|idcardname|legalname)/;

function maskHeadTail(s, head, tail) {
  const str = String(s);
  if (str.length <= head + tail) return '***';
  return str.slice(0, head) + '****' + str.slice(-tail);
}
function maskPersonName(s) {
  const chars = Array.from(String(s).trim());
  if (!chars.length) return s;
  return chars[0] + '*'.repeat(Math.max(1, chars.length - 1));
}
function maskAuditStringPatterns(s) {
  return String(s)
    .replace(/\b\d{17}[\dXx]\b/g, (m) => maskHeadTail(m, 2, 2))
    .replace(/\b1[3-9]\d{9}\b/g, (m) => m.slice(0, 3) + '****' + m.slice(-4));
}

/** 递归脱敏 detail（返回新对象，不改调用方入参）；action 用于判定 name 是否实名上下文 */
function maskAuditDetail(value, action = '', key = '', seen = new WeakSet()) {
  const k = String(key || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (typeof value === 'string') {
    if (value.includes('*')) return value; // 已预脱敏（如 realnameMasked / secretMasked）
    if (AUDIT_CREDENTIAL_KEY.test(k)) return value ? '***' : value;
    if (AUDIT_OPENID_KEY.test(k) || AUDIT_APPID_KEY.test(k)) return maskHeadTail(value, 4, 4);
    if (AUDIT_PHONE_KEY.test(k)) return maskAuditStringPatterns(value);
    if (AUDIT_IDCARD_KEY.test(k)) return maskHeadTail(value, 2, 2);
    if (AUDIT_REALNAME_KEY.test(k)) return maskPersonName(value);
    if (k === 'name' && /realname|bind_receiver/.test(String(action))) return maskPersonName(value);
    return maskAuditStringPatterns(value);
  }
  if (Array.isArray(value)) return value.map((v) => maskAuditDetail(v, action, key, seen));
  if (value && typeof value === 'object') {
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    const out = {};
    for (const [kk, vv] of Object.entries(value)) out[kk] = maskAuditDetail(vv, action, kk, seen);
    seen.delete(value);
    return out;
  }
  return value;
}

/** 历史审计下发脱敏：detail 是 JSON 字符串时解析后脱敏再序列化；非 JSON 做模式打码。不改库内数据。 */
function maskAuditEntry(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  let detail = entry.detail;
  if (typeof detail === 'string') {
    try {
      detail = JSON.stringify(maskAuditDetail(JSON.parse(detail), entry.action));
    } catch (e) {
      detail = maskAuditStringPatterns(detail);
    }
  } else if (detail != null) {
    detail = maskAuditDetail(detail, entry.action);
  }
  return { ...entry, detail };
}

/**
 * 审计日志（append-only，永不覆盖/删除）。
 * actor 支持两种形态：
 * - 字符串：兼容既有调用（actor 即展示名，actorId 留空）；
 * - { id, name }：管理员操作建议传此形态，actor 存用户名、actorId 存不可变账号 ID，
 *   避免「删除后重建同名账号」导致审计无法区分操作人。
 * detail 写入前统一脱敏（maskAuditDetail）：secret/openid/实名/手机号/身份证不得明文落审计。
 */
function audit(db, actor, action, detail) {
  const isObj = actor && typeof actor === 'object';
  const actorId = isObj && actor.id != null ? String(actor.id) : '';
  const actorName = isObj ? String(actor.name != null ? actor.name : actor.id ?? '') : String(actor);
  db.auditLogs.push({
    ts: new Date().toISOString(),
    actor: actorName,
    actorId,
    action,
    detail: JSON.stringify(maskAuditDetail(detail, action)),
  });
}

module.exports = { createStore, Table, Idempotency, audit, maskAuditDetail, maskAuditEntry };
