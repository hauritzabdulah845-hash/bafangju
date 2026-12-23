'use strict';
/**
 * 商家转账适配层（提现发放通道）—— 可插拔设计：
 * - wechatTransferProvider：微信商家转账新版 API（2025-01-15 上线，旧 /v3/transfer/batches 已逐步下线）；
 *   接口 POST /v3/fund-app/mch-transfer/transfer-bills，用户确认收款模式：返回 package_info，
 *   小程序端 wx.requestMerchantTransfer 拉起微信官方确认页（24 小时内确认，逾期自动关单退款）；
 * - mockTransferProvider：开发/测试用（记账即视为受理，不动真钱），仅在非生产或 WX_TRANSFER_MOCK=1 时使用；
 * - unconfiguredTransferProvider：生产环境未配齐商户材料时使用，提交直接抛错（转账标 submit_failed），
 *   绝不假装发放成功——生产默认真实通道，mock 必须显式开启（WX_TRANSFER_MOCK=1）。
 *
 * 启用真实通道需 Niat 在商户平台完成（代码就绪，配置待填）：
 *  1) 商户平台开通「商家转账」产品，申请转账场景（佣金报酬），开通运营账户、IP 白名单、场景报备；
 *  2) 服务器 env 配齐 WX_MCHID / WX_APPID（或 WX_TRANSFER_APPID）/ WX_MERCHANT_SERIAL /
 *     WX_PRIVATE_KEY / WX_APIV3_KEY，可选 WX_TRANSFER_SCENE_ID（默认 1005 佣金报酬，以商户平台为准）、
 *     WX_TRANSFER_NOTIFY_URL、WX_TRANSFER_SCENE_REPORT_INFOS（JSON 数组，以场景报备要求为准）；
 *  3) 启动时 attachIfConfigured 自动挂接；可用 GET /api/admin/withdraw/channel-status 核对通道状态。
 * 合规：单笔/单日限额与拆笔仍在 withdraw.js 记账层执行；本模块不做任何资金拆分。
 */
const crypto = require('crypto');
const fs = require('fs');
const { audit } = require('../store');
const pay = require('./pay');
const withdraw = require('./withdraw');

const REQUIRED_ENV = ['WX_MCHID', 'WX_MERCHANT_SERIAL', 'WX_PRIVATE_KEY', 'WX_APIV3_KEY'];

/** 读取转账通道配置，未配置完整参数返回 null */
function wxTransferConfigFromEnv(env = process.env) {
  const appid = env.WX_TRANSFER_APPID || env.WX_APPID;
  const mchid = env.WX_MCHID;
  const serial = env.WX_MERCHANT_SERIAL;
  // 路径不存在时按未配置处理（证书未放好不应导致服务启动崩溃）
  const privateKey = env.WX_PRIVATE_KEY
    ? (env.WX_PRIVATE_KEY.includes('PRIVATE KEY')
        ? env.WX_PRIVATE_KEY
        : (fs.existsSync(env.WX_PRIVATE_KEY) ? fs.readFileSync(env.WX_PRIVATE_KEY, 'utf8') : null))
    : null;
  const apiV3Key = env.WX_APIV3_KEY;
  // 回调验签材料（与支付通道共用）：平台证书或公钥 PEM；缺配置时 verifyTransferNotify 明确拒绝。
  const platformCert = (() => {
    const v = env.WX_PLATFORM_CERT;
    if (!v) return null;
    const raw = String(v);
    if (raw.includes('-----BEGIN')) return raw;
    try { return fs.readFileSync(raw, 'utf8'); } catch (_) { return null; }
  })();
  const platformSerial = env.WX_PLATFORM_SERIAL || null;
  if (!appid || !mchid || !serial || !privateKey || !apiV3Key) return null;
  // 转账场景 ID：默认 1005（佣金报酬），以商户平台开通的场景为准，可用 WX_TRANSFER_SCENE_ID 覆盖。
  // 注意：1002 是行政补贴（报备信息固定传一组「补贴类型」），不是佣金报酬；
  // 2026-12-07 之前默认写成 1002 是错的，配着 1005 的两组报备信息（岗位类型/报酬说明）
  // 被微信拒收（PARAM_ERROR“未传入完整且对应的转账场景报备信息”）。
  const sceneId = env.WX_TRANSFER_SCENE_ID || '1005';
  // 场景报备信息：以商户平台场景报备要求为准，可用 WX_TRANSFER_SCENE_REPORT_INFOS（JSON 数组）覆盖
  let sceneReportInfos = [
    { info_type: '岗位类型', info_content: '推广服务' },
    { info_type: '报酬说明', info_content: '推广佣金' },
  ];
  if (env.WX_TRANSFER_SCENE_REPORT_INFOS) {
    try {
      const parsed = JSON.parse(env.WX_TRANSFER_SCENE_REPORT_INFOS);
      if (Array.isArray(parsed)) sceneReportInfos = parsed;
    } catch (_) { /* 配置非法时保留默认，提交时由微信侧报错提示 */ }
  }
  return {
    appid, mchid, serial, privateKey, apiV3Key, sceneId, sceneReportInfos,
    platformCert, platformSerial,
    notifyUrl: env.WX_TRANSFER_NOTIFY_URL || '',
  };
}

/** 小程序拉起官方确认页所需的公开参数（mchId/appId 不是密钥，可下发前端）。
 *  wx.requestMerchantTransfer 必须传 {mchId, appId, package} 三个参数；
 *  2026-12-07 实测：前端只传了 {packageInfo}，微信确认页报「商户号错误」。
 *  配置不完整时返回 null，前端据此不拉起确认页。 */
function transferJsapiParams(env = process.env) {
  const cfg = wxTransferConfigFromEnv(env);
  return cfg ? { mchId: cfg.mchid, appId: cfg.appid } : null;
}

/** 通道状态（后台核对用）：mode = wechat（真实）/ mock（显式或开发默认）/ unconfigured（生产未配齐） */
function transferChannelStatus(env = process.env) {
  const cfg = wxTransferConfigFromEnv(env);
  const isProd = String(env.NODE_ENV || '').toLowerCase() === 'production';
  const mockExplicit = env.WX_TRANSFER_MOCK === '1';
  const missing = [];
  if (!(env.WX_TRANSFER_APPID || env.WX_APPID)) missing.push('WX_APPID');
  for (const k of REQUIRED_ENV) if (!env[k]) missing.push(k);
  const mode = mockExplicit ? 'mock' : (cfg ? 'wechat' : (isProd ? 'unconfigured' : 'mock'));
  return {
    mode,
    configured: !!cfg,
    isProd,
    mockExplicit,
    missing: cfg ? [] : missing,
    sceneId: cfg ? cfg.sceneId : (env.WX_TRANSFER_SCENE_ID || '1005'),
    api: '/v3/fund-app/mch-transfer/transfer-bills',
    // 回调与验签就绪细节（运营/管理员核对用：notify_url 配置=回调生效，platformCert+apiV3Key 齐备=可验签）
    notifyUrlConfigured: !!(cfg && cfg.notifyUrl),
    platformCertReady: !!(cfg && cfg.platformCert),
    notifyVerificationReady: !!(cfg && cfg.platformCert && cfg.apiV3Key),
  };
}

/**
 * 转账通道 live 模式就绪检查（运营/启动自检用）：
 * - live 模式下缺平台证书/APIv3 密钥 → 回调验签必拒，确认收款只能靠查单兜底（告警，不阻断启动）；
 * - notify_url 配置但非公网 HTTPS → 告警；
 * - 未配置 notify_url 属于正常配置（确认收款以查单收口为准），不算问题。
 * 返回 { ok, mode, problems: string[] }；非 live 模式返回 ok（mock/unconfigured 由守卫单独拦截）。
 */
function checkLiveReadiness(env = process.env) {
  const mode = transferChannelStatus(env).mode;
  if (mode !== 'wechat') return { ok: true, mode, problems: [] };
  const cfg = wxTransferConfigFromEnv(env);
  const problems = [];
  if (!cfg.platformCert) {
    problems.push('WX_PLATFORM_CERT 未配置：转账回调无法验签（回调将被 400 拒绝；确认收款以定时查单收口为准）');
  }
  // apiV3Key 此时必填（未配置会整体降级 unconfigured，走守卫拦截，不会进来）
  if (cfg.notifyUrl && !/^https:\/\/[^/\s]+/i.test(String(cfg.notifyUrl))) {
    problems.push(`WX_TRANSFER_NOTIFY_URL 必须是公网 HTTPS 地址（当前：${cfg.notifyUrl}）`);
  }
  return { ok: problems.length === 0, mode, problems };
}

/** 微信商家转账新版 provider（fetchImpl 可注入用于测试） */
function wechatTransferProvider(cfg, fetchImpl) {
  const f = fetchImpl || fetch;
  const BASE = 'https://api.mch.weixin.qq.com';
  return {
    name: 'wechat',
    /**
     * 提交一笔转账（商家转账·用户确认收款模式）。
     * 返回 packageInfo 供小程序端 wx.requestMerchantTransfer 拉起微信官方确认页（24h 内确认）。
     * @returns {Promise<{provider:'wechat', transferBillNo, outBillNo, state, packageInfo}>}
     */
    async submitTransfer({ transferNo, openid, amountFen, remark, userName }) {
      if (!openid) throw new Error('缺少收款人 openid（商家需先绑定收款微信）');
      if (!Number.isInteger(amountFen) || amountFen <= 0) throw new Error('金额非法（整数分）');
      const urlPath = '/v3/fund-app/mch-transfer/transfer-bills';
      const bodyObj = {
        appid: cfg.appid,
        out_bill_no: String(transferNo), // 商户单号幂等
        transfer_scene_id: cfg.sceneId,
        openid,
        transfer_amount: amountFen,
        transfer_remark: (remark || '收益提现').slice(0, 32),
        // 不传 user_recv_perception：该字段可选，但场景会校验传入值，
        // 2026-12-07 实测传 '收益提现' 被微信拒收（INVALID_REQUEST
        // “暂不支持展示当前传入的用户收款感知”）；不传则走场景默认展示。
        transfer_scene_report_infos: cfg.sceneReportInfos,
      };
      // 单笔 ≥2000 元微信要求传加密收款人姓名；本系统单笔上限 1999 元自动拆笔，不触发
      if (userName) bodyObj.user_name = userName;
      if (cfg.notifyUrl) bodyObj.notify_url = cfg.notifyUrl;
      const body = JSON.stringify(bodyObj);
      const res = await f(BASE + urlPath, {
        method: 'POST',
        signal: AbortSignal.timeout(15000),
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: pay.buildAuthHeader(cfg, 'POST', urlPath, body),
          'User-Agent': 'bafangju-server/1.0',
        },
        body,
      });
      const data = await res.json();
      if (data.code) throw new Error(`微信转账提交失败：${data.code} ${data.message}`);
      return {
        provider: 'wechat',
        transferBillNo: data.transfer_bill_no,
        outBillNo: data.out_bill_no,
        state: data.state || 'ACCEPTED',
        packageInfo: data.package_info || null,
      };
    },
    /**
     * 转账结果通知验签 + 解密（微信 v3，与支付/退款回调同一验签口径）：
     * 回调证书序列号、5 分钟窗口防重放、AES-256-GCM 解密均由 pay.verifySignedResource 统一完成；
     * 本方法只映射事件语义：忽略非转账事件，状态白名单校验后返回结构化结果。
     * @returns {{outBillNo, transferBillNo, state, eventType, resource}|{ignored:true, eventType}}
     */
    async verifyTransferNotify(opts = {}) {
      const { report, resource } = pay.verifySignedResource(cfg, opts);
      const eventType = String(report.event_type || '');
      if (!eventType.toUpperCase().startsWith('TRANSFER.')) return { ignored: true, eventType };
      const state = String(resource.state || eventType.slice('TRANSFER.'.length)).toUpperCase();
      // 中间态（ACCEPTED/PROCESSING/WAIT_USER_CONFIRM/TRANSFERING）与终态（SUCCESS/FAIL/CANCELLED）
      // 均为合规状态（与发放链路/查单 syncTransferState 终态口径一致）；仅非法状态拒绝。
      const VALID_STATES = ['SUCCESS', 'FAIL', 'CANCELLED', 'PROCESSING', 'ACCEPTED', 'WAIT_USER_CONFIRM', 'TRANSFERING'];
      if (!VALID_STATES.includes(state)) {
        throw new Error(`转账回调状态非法（state=${state}），已拒绝`);
      }
      return {
        outBillNo: resource.out_bill_no,
        transferBillNo: resource.transfer_bill_no,
        state,
        eventType,
        resource,
      };
    },
    /** 按商户单号查单（回执驱动：确认收款/失败退回以此为准） */
    async queryBill({ outBillNo }) {
      const urlPath = `/v3/fund-app/mch-transfer/transfer-bills/out-bill-no/${encodeURIComponent(outBillNo)}`;
      const res = await f(BASE + urlPath, { signal: AbortSignal.timeout(15000), headers: { Authorization: pay.buildAuthHeader(cfg, 'GET', urlPath, '') } });
      return res.json();
    },
    /** 兼容旧调用名 */
    async queryBatch({ batchId }) { return this.queryBill({ outBillNo: batchId }); },
  };
}

/** 开发/测试 provider：不提交真实资金（流水号带 RTMOCK 前缀，广告提现侧会拒绝记为已打款） */
function mockTransferProvider(options = {}) {
  const provider = {
    name: 'mock',
    // 测试可注入查单状态：queryState 为字符串或 (outBillNo)=>状态/抛错函数（安全批5②三路径可测）
    queryState: options.queryState,
    async submitTransfer({ transferNo }) {
      return {
        provider: 'mock',
        transferBillNo: `RTMOCK${transferNo}`,
        outBillNo: String(transferNo),
        state: 'ACCEPTED',
        packageInfo: null,
      };
    },
    async queryBill({ outBillNo } = {}) {
      const st = typeof provider.queryState === 'function'
        ? await provider.queryState(outBillNo)
        : provider.queryState;
      return st ? { provider: 'mock', state: st, out_bill_no: outBillNo } : { provider: 'mock' };
    },
    async queryBatch() { return { provider: 'mock' }; },
  };
  return provider;
}

/** 生产未配置 provider：提交直接失败，绝不假装发放 */
function unconfiguredTransferProvider() {
  return {
    name: 'unconfigured',
    async submitTransfer() {
      throw new Error('商家转账未配置（缺少 WX_MCHID/WX_MERCHANT_SERIAL/WX_PRIVATE_KEY/WX_APIV3_KEY 等商户材料）');
    },
    async queryBill() { throw new Error('商家转账未配置'); },
    async queryBatch() { throw new Error('商家转账未配置'); },
  };
}

function getTransferProvider(env = process.env, fetchImpl) {
  const isProd = String(env.NODE_ENV || '').toLowerCase() === 'production';
  // 高-8：生产永不返回 mock（显式 WX_TRANSFER_MOCK=1 也一样，启动守卫会先拒绝启动）
  if (env.WX_TRANSFER_MOCK === '1' && !isProd) return mockTransferProvider();
  const cfg = wxTransferConfigFromEnv(env);
  if (cfg) return wechatTransferProvider(cfg, fetchImpl);
  return isProd ? unconfiguredTransferProvider() : mockTransferProvider();
}

/**
 * 生产环境转账通道守卫（高-8，与支付守卫对齐）：
 * mock 模式下提现记账即标已发放、用户自助 confirm 即完成——余额已扣、真钱未出、账面已付，
 * 属假发放。NODE_ENV=production 时显式 WX_TRANSFER_MOCK=1 直接拒绝启动。
 */
function assertProductionTransferConfig(env = process.env) {
  const isProd = String(env.NODE_ENV || '').toLowerCase() === 'production';
  if (!isProd) return;
  if (env.WX_TRANSFER_MOCK === '1') {
    throw new Error('生产环境禁止模拟转账通道（WX_TRANSFER_MOCK=1）：请配齐 WX_MCHID / WX_APPID / WX_MERCHANT_SERIAL / WX_PRIVATE_KEY / WX_APIV3_KEY 走真实商家转账');
  }
}

/**
 * 查单驱动确认（高-8）：以微信侧状态为准推进本地转账状态。
 * SUCCESS → confirmed（释放冻结）；FAIL/CANCELLED → 退回待重发（同超时口径）；
 * 其余中间态保持待确认。无真实通道时拒绝（不假装查单）。
 */
async function syncTransferState(db, { transferId, userId } = {}) {
  const provider = db._transferProvider;
  if (!provider || provider.name !== 'wechat') {
    throw new Error('未挂接真实转账通道，无法查单确认');
  }
  const t = db.withdrawTransfers.get(transferId);
  if (!t) throw new Error('转账记录不存在');
  if (userId && t.userId !== String(userId)) throw new Error('无权操作该转账');
  if (t.status !== 'transferred_pending_confirm' || t.dispatchState === 'queued') return t;
  const remote = await provider.queryBill({ outBillNo: t.transferNo });
  const state = String((remote && remote.state) || '');
  // await 查单期间状态可能已被超时跑批/确认处置：复查后再终结，防重复退回重发（安全批5）
  const cur = db.withdrawTransfers.get(t.id);
  if (!cur || cur.status !== 'transferred_pending_confirm') return cur;
  cur.remoteState = state || cur.remoteState;
  if (state === 'SUCCESS') {
    return withdraw.confirmTransfer(db, { transferId: cur.id, userId: cur.userId });
  }
  if (state === 'FAIL' || state === 'CANCELLED') {
    const { refundedToBalance, skipped, replay } = withdraw.expireOneTransfer(db, cur);
    if (!refundedToBalance && !skipped && !replay) {
      // 重发经 issueQueuedWithdrawals 复查开关/挂账/单笔与单日限额，受限时顺延跑批补发
      try { withdraw.issueQueuedWithdrawals(db, { requestId: cur.requestId }); } catch (_) { /* 重发受限额/状态约束，跑批兜底 */ }
    }
    return cur;
  }
  return cur; // ACCEPTED/PROCESSING/WAIT_USER_CONFIRM/TRANSFERING 等中间态：保持待确认
}

/** 仅查询微信，不修改转账、冻结或余额；供历史归属待核对单人工对账。 */
async function queryTransferForReview(db, transferId) {
  const t = db.withdrawTransfers.get(String(transferId || ''));
  if (!t) throw new Error('转账记录不存在');
  const provider = db._transferProvider;
  if (!provider || provider.name !== 'wechat') throw new Error('未挂接真实转账通道，无法查单确认');
  if (!t.transferNo) throw new Error('转账单号缺失，须人工联系微信核查');
  const remote = await provider.queryBill({ outBillNo: t.transferNo });
  return { transferId: t.id, localStatus: t.status, remoteState: String((remote && remote.state) || '') || null };
}

/**
 * 将 provider 挂接到存储层：发放记账后自动提交转账。
 * - wechat：真实提交，回填微信转账单号与 package_info（前端拉起官方确认页用）；
 * - unconfigured（生产未配齐）：挂接抛错 hook，转账标 submit_failed 可见，不假装发放；
 * - mock（开发/显式）：不挂接，保持记账即发放的开发行为。
 * 同时为广告奖励提现挂接 _rewardTransferHook（仅真实通道；mock 的 RTMOCK 流水号会被 adReward 拒绝）。
 */
// 只发送明确从未开始提交的持久化队列。submitting/unknown 均不自动重发。
function scheduleQueuedTransfer(db, transferId, transferNo) {
  setImmediate(() => { dispatchQueuedTransfer(db, transferId, transferNo).catch(() => {}); });
}
async function dispatchQueuedTransfer(db, transferId, expectedNo) {
  const provider = db._transferProvider;
  const t = db.withdrawTransfers.get(String(transferId));
  if (!provider || provider.name !== 'wechat' || !t || t.transferNo !== expectedNo ||
      t.status !== 'transferred_pending_confirm' || t.dispatchState !== 'queued') return false;
  if (db.switches.get('financialSafetyHold') === true) return false;
  const req = db.withdrawRequests.get(t.requestId);
  if (!req || req.status === 'rejected') return false;
  try {
    require('./financialAccounts').assertUnambiguous(db, t.userId);
    if (require('./financialAccounts').merchantIdOf(t.userId) !== null) {
      if (!req.merchantReviewedAt) return false;
      withdraw.assertMerchantPayable(db, req);
    }
  } catch (_) { return false; }
  // 此标记在网络请求前持久化：崩溃后只可查单，不得猜测未提交而重新出款。
  t.dispatchState = 'submitting';
  t.submitStartedAt = new Date().toISOString();
  try {
    const r = await provider.submitTransfer({ transferNo: t.transferNo, openid: t.receiverOpenid,
      amountFen: t.fen, remark: '收益提现', userName: t.receiverName || undefined });
    if (t.status !== 'transferred_pending_confirm') return true;
    t.remoteBillNo = r.transferBillNo;
    t.remoteState = r.state;
    t.packageInfo = r.packageInfo || null;
    t.dispatchState = 'submitted';
  } catch (e) {
    if (t.status === 'transferred_pending_confirm') {
      t.dispatchState = 'unknown';
      t.submitError = String(e.message || e).slice(0, 500);
    }
    // 包括超时、断线及不明确的接口错误：保留冻结，按原单号查单或人工核对。
  }
  return true;
}
function sweepQueuedTransfers(db) {
  if (!db._transferProvider || db._transferProvider.name !== 'wechat' || db.switches.get('financialSafetyHold') === true) return 0;
  const queued = db.withdrawTransfers.where(t => t.status === 'transferred_pending_confirm' && t.dispatchState === 'queued');
  for (const t of queued) scheduleQueuedTransfer(db, t.id, t.transferNo);
  return queued.length;
}

/**
 * 超时待确认转账的查单兜底（真实通道，每分钟跑批）：
 * expireStaleTransfers 在真实通道下只报 needsRemoteVerification、不自动退回（超时不能当失败）；
 * 这里按原单号查单一次，以微信侧状态为准收口（SUCCESS→确认 / FAIL·CANCELLED→退回·重发）。
 * 只查不提交、仅处理已超确认时限的在途单（dispatchState!=='queued' 排除尚未发出的队列单），每次最多 20 笔。
 * 每笔内部有状态守卫与事务，重复触发幂等；单笔查单失败只记审计，不阻断其余单。
 */
async function sweepStaleTransfers(db, now = Date.now()) {
  const provider = db._transferProvider;
  if (!provider || provider.name !== 'wechat') return { checked: 0, paused: false };
  if (db.switches.get('financialSafetyHold') === true) return { checked: 0, paused: true };
  const stale = db.withdrawTransfers.where((t) => t.status === 'transferred_pending_confirm'
    && t.dispatchState !== 'queued'
    && t.confirmDeadline != null && Number(t.confirmDeadline) < now)
    .slice(0, 20);
  let checked = 0;
  for (const t of stale) {
    try {
      await syncTransferState(db, { transferId: t.id });
      checked += 1;
    } catch (e) {
      try { audit(db, 'system:cron', 'transfer.stale_sweep_error', { transferId: t.id, transferNo: t.transferNo || '', error: e.message }); } catch (_) { /* 审计失败不阻断 */ }
    }
  }
  return { checked, paused: false };
}

function attachIfConfigured(db, env = process.env) {
  const provider = getTransferProvider(env);
  db._transferProvider = provider; // 路由层查单确认据此判断是否走真实通道（高-8）
  if (provider.name === 'mock') return provider; // 开发态不挂接，保持现行为
  if (provider.name === 'unconfigured') {
    // 拒审根因修复：未配置时同步抛错（转账确定未提交），withdraw 层据此自动退回冻结，
    // 不再异步标记 submit_failed 后卡钱；apply 层另有通道校验提前拦截
    db._transferHook = () => {
      throw new Error('商家转账未配置（缺少 WX_MCHID/WX_MERCHANT_SERIAL/WX_PRIVATE_KEY/WX_APIV3_KEY 等商户材料）');
    };
    return provider;
  }
  // 安排在同步事务的外层提交以后，再按持久化 ID 读取；回滚后找不到该笔则不提交。
  db._transferHook = (row) => scheduleQueuedTransfer(db, row.id, row.transferNo);
  if (provider.name === 'wechat') {
    db._rewardTransferHook = async (t) => {
      const u = db.users.get(t.userId) || {};
      const acc = db.earnings.get(t.userId) || {};
      const r = await provider.submitTransfer({
        transferNo: `RW${t.withdrawalId}`,
        openid: u.openid || acc.receiverOpenid,
        amountFen: t.fen,
        remark: '广告奖励提现',
        userName: t.receiverName || undefined,
      });
      return { transferNo: r.transferBillNo, packageInfo: r.packageInfo, state: r.state };
    };
  }
  return provider;
}

/**
 * 重试提交失败的转账跑批（补录 receiverOpenid 后调用；重试前刷新最新收款绑定）。
 * 安全批5②：重试即再次出款，逐笔复查——财务安全暂停、历史账目归属、提现开关、
 * 商家人工审核、账户挂账、所属单状态、单笔/单日限额（按重试当日计）；
 * 任一不满足只顺延不重试并说明原因。
 * 重试成功受理后刷新确认截止时间与发放日，避免旧截止已过被超时跑批立即退回重发。
 */
function retryFailedTransfers(db, { now = Date.now(), date } = {}) {
  if (db.switches.get('financialSafetyHold') === true) throw new Error('财务安全暂停中，暂不可重试转账');
  const bizdate = require('./bizdate');
  const issueDate = date || bizdate.today();
  const failed = db.withdrawTransfers.where((t) => t.status === 'submit_failed');
  const results = [];
  for (const t of failed) {
    // 已自动退回余额的失败笔不再重试（防重复出款），用户重新申请即可
    if (t.refundedAt) { results.push({ transferId: t.id, retried: false, reason: '已自动退回余额，请重新申请' }); continue; }
    if (db._transferProvider?.name === 'wechat') { results.push({ transferId: t.id, retried: false, reason: '历史提交结果不明，须先查微信并人工核对' }); continue; }
    if (!db._transferHook) { results.push({ transferId: t.id, retried: false, reason: '未挂接真实转账通道' }); continue; }
    // 历史重号且归属待核对的转账不得自动重发。
    try { require('./financialAccounts').assertUnambiguous(db, t.userId); }
    catch (_) { results.push({ transferId: t.id, retried: false, reason: '历史账目待核对' }); continue; }
    if (db.switches.get('withdrawEnabled') !== true) {
      results.push({ transferId: t.id, retried: false, reason: '提现通道维护中，顺延重试' }); continue;
    }
    const req = db.withdrawRequests.get(t.requestId);
    if (!req || req.status === 'rejected') {
      results.push({ transferId: t.id, retried: false, reason: '所属提现单已驳回，不再重试' }); continue;
    }
    const acc = db.earnings.get(t.userId);
    if (require('./financialAccounts').merchantIdOf(t.userId) !== null
      && (!req.merchantReviewedAt || !acc || acc.withdrawBlocked || (acc.debtFen || 0) > 0)) {
      results.push({ transferId: t.id, retried: false, reason: '商家申请待人工审核或存在挂账' }); continue;
    }
    if (acc && (acc.withdrawBlocked || (acc.debtFen || 0) > 0)) {
      results.push({ transferId: t.id, retried: false, reason: '账户存在挂账，暂不可提现' }); continue;
    }
    const perTxn = db.switches.get('withdrawPerTxnLimitFen');
    const dailyCap = db.switches.get('withdrawDailyLimitFen');
    if (!Number.isInteger(perTxn) || perTxn <= 0 || t.fen > perTxn) {
      results.push({ transferId: t.id, retried: false, reason: '超过单笔提现限额，不重试' }); continue;
    }
    if (!Number.isInteger(dailyCap) || dailyCap <= 0
      || withdraw.dailyIssuedFen(db, t.userId, issueDate) + t.fen > dailyCap) {
      results.push({ transferId: t.id, retried: false, reason: '当日提现额度不足，顺延重试' }); continue;
    }
    // 刷新收款绑定（补录后重试的关键步骤）
    t.receiverOpenid = (acc && acc.receiverOpenid) || null;
    t.receiverName = (acc && acc.receiverName) || null;
    if (!t.receiverOpenid) { results.push({ transferId: t.id, retried: false, reason: '缺收款人 openid' }); continue; }
    t.status = 'transferred_pending_confirm';
    t.submitError = null;
    t.issueDate = issueDate;
    t.retriedAt = new Date(now).toISOString();
    t.confirmDeadline = now + db.switches.get('transferConfirmTimeoutHours') * 3600 * 1000;
    try {
      db._transferHook(t);
    } catch (e) {
      // 同步抛错 = 确定未提交：恢复 submit_failed 可再重试，不卡待确认、不误退回
      t.status = 'submit_failed';
      t.submitError = String(e.message || e);
      results.push({ transferId: t.id, retried: false, reason: `提交失败：${t.submitError}` });
      continue;
    }
    results.push({ transferId: t.id, retried: true, confirmDeadline: t.confirmDeadline });
  }
  return results;
}

module.exports = {
  getTransferProvider, wechatTransferProvider, mockTransferProvider, unconfiguredTransferProvider,
  wxTransferConfigFromEnv, transferChannelStatus, transferJsapiParams, attachIfConfigured, retryFailedTransfers,
  assertProductionTransferConfig, syncTransferState, queryTransferForReview, dispatchQueuedTransfer, sweepQueuedTransfers,
  checkLiveReadiness, sweepStaleTransfers,
};
