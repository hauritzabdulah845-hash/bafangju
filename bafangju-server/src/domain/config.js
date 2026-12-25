'use strict';
/**
 * 合规配置中心 —— 所有合规开关集中管理，默认值即合规默认（V3.3 §12.5/§15）。
 * 变更必须经 audit.log 留痕（services 层调用 setSwitch 时自动记录）。
 */
const DEFAULTS = {
  // 间推奖励：默认关闭（待确认事项 6），关闭期间份额转入排队分红池
  indirectReferralEnabled: false,
  // 排队分红发放开关（审核风险预案：可暂停发放，池内资金留存、队位保留）
  queueDividendEnabled: true,
  // 财务应急暂停：仅由管理员主动开启。阻止新提现、待发补发与分红发放；在途转账仍需查单对账。
  financialSafetyHold: false,
  // 免单订单特殊退款通道（默认关闭；开启后退款则周期作废、进度清零、队位收回）
  freeOrderRefundEnabled: false,
  // 季度分红：贡献分单位参考价值公示开关（只读公示，无任何兑付入口）
  contributionValuePublishEnabled: true,
  // 等级佣金与季度分红总开关（Niat 2026-12-25 决策）：默认关。
  // 平台盈利前等级（团队长）佣金与季度分红都不发：关闭期间团队长份额并入平台、
  // 不入辅导池、不记应计，季度分红发放入口直接拦截；开启后只发开启后的，
  // 关闭期间的不补发。直推佣金与排队分红不受此开关影响。
  levelQuarterRewardEnabled: false,
  // 储备专户季度可分配比例（安全系数 0.6）
  reserveDistributableRatio: 0.6,
  // 排队分红参数（默认值，后台可配置）
  queueDividendDailyRatio: 0.05,
  queueDividendDailySeats: 100,
  // 分佣比例（方案 A，V3.3 §4.5）
  // 提审前合规决策（2026-12-05）：团队长池按链上 V2+ 分配属微信「团队计酬」风险且文案未披露，
  // 默认关闭——leader 改 0、差额并入 platform（平台 10% / 直推 70% / 间推 20% / 团队长 0%，和=1）。
  // ⚠️ 生产 DB 已有旧开关值时代码默认不生效（库内值优先）：部署后须调 GET /api/admin/switches
  // 核对 commissionPlanA，仍为旧值则 POST /api/admin/switches 改为此口径。
  commissionPlanA: { platform: 0.10, leader: 0, direct: 0.70, indirect: 0.20 },
  // 方案 B：异业联盟商家服务分佣（V3.6，券核销/次卡服务）
  commissionPlanB: { platform: 0.10, leader: 0.10, direct: 0.70, indirect: 0.10 },
  // 联盟券计费（V4.5 改为默认免费）：
  // 平台定位为「本地商家展示 + 自助发券 + 到店导流」，消费者货款与商家费用全部线下结算，
  // 平台线上不收取任何费用。以下费率默认 0 = 纯导流模式（核销不产生服务费、不挂应收单、不产生分佣）。
  // 将来若需收费，由后台把费率改为 0.03 / 0.05 即恢复原计费链路（代码路径完整保留）。
  couponServiceFeeRate: 0,
  verificationServiceFeeRate: 0,
  allianceOpCostFen: 0,             // 联盟服务单运营成本（分/单），从服务费中扣除后再分佣
  couponDefaultValidDays: 30,       // 领券后默认有效天数
  couponPerUserLimit: 1,            // 默认每人限领张数
  // ===== 财务修正（2026-10-25）：把"按单负单记 0"导致的分佣超发堵住 =====
  // 原口径：分佣基数 = 每单 max(0, 可分配收益) 之和 → 10 元/r=20% 时 12.32 元，
  // 而周期真实可分配只有 7.20 元，分佣 100% 即每周期超发 5.12 元（文档 §4.4 自证）。
  // 新口径：每单基数 = 该单可分配收益 × 周期系数 factor，且不超过周期累计可分配收益余额。
  // factor = 周期可分配收益合计 ÷ 各正单可分配收益合计（按商品与 r 动态推演，见 ladder.cycleEconomics）
  commissionPlatformRetainRate: 0.10, // 平台留存率；0 = 商品线打平（利润全部来自广告/服务费），建议 0~0.15
  // 商品成本项默认值（商品未单独配置时生效）
  defaultTaxFeeRate: 0.06, // 税费 + 支付通道费，按实付比例计
  defaultOpCostFen: 50,    // 平台基础运营成本（分/单）
  // 售后期：支付成功满 N 小时后分佣解冻入余额（生产应对接真实售后到期日）
  settleAfterHours: 168,
  // 履约（V3.5）：确认收货 / 售后窗口
  autoReceiveDays: 7,        // 发货后 N 天未确认收货 → 自动收货
  afterSaleWindowDays: 7,    // 确认收货/核销后 N 天内可申请售后
  storeVerifyExpireDays: 30, // 到店核销有效期（界面提醒用，不自动作废）
  // 活跃门槛：当月签到天数（月初按当月进度等比放宽，避免月初全员不达标）
  activityRequireMonthSignDays: 22,
  activitySignDaysRamp: true,
  // 分成权重（季度分红，V3.3 §4.8-7）
  quarterWeights: { performance: 0.60, activity: 0.25, adContribution: 0.15 },
  // 平台规模系数阶梯（V3.3 §4.8-10）：按有效消费用户数取档，封顶 3 倍
  scaleCoefficientLadder: [
    { users: 1000, coefficient: 1 },
    { users: 10000, coefficient: 1.5 },
    { users: 100000, coefficient: 2 },
    { users: 1000000, coefficient: 3 },
  ],
  scaleCoefficients: {}, // 可选：按 userId 覆盖规模系数（人工调整，留审计）
  // 提现（商家转账）总开关：默认开启（申请后自动打款）；关闭时前端显示「提现通道维护中」
  withdrawEnabled: true,
  // 提现额度与微信商家转账通道对齐（2026-12-11）：起提 ¥0.10（须在微信商户平台把单笔最低调到 0.10），
  // 单笔 ¥1999 自动拆笔同日发放（避开单笔 ≥¥2000 须传加密收款人姓名的通道要求），单日单用户 ¥20000（通道上限）。
  // ⚠️ 生产 DB 已有旧开关值时代码默认不生效（库内值优先）：部署后须在后台逐项核对改齐（见 PR 说明清单）。
  // 资金安全底线不放宽：financialSafetyHold、挂账拦截、实名/收款绑定、幂等与审计全部保留。
  withdrawMinFen: 10,
  withdrawPerTxnLimitFen: 199900,
  withdrawDailyLimitFen: 2000000,
  // 转账"待用户确认收款"超时时长（小时）：微信商家转账新规官方确认时效 24 小时，超时自动退回并重发
  transferConfirmTimeoutHours: 24,
  // 团队长辅导分红池：辅导贡献系数（V3.3 §4.8-11，默认 1.0，后台可配置）
  leaderPoolCoefficient: 1.0,
  // 任务体系（V3.3 §8.2 / §4.8-3）：奖励值后台可配（贡献值，只记权重、不兑付）
  taskRewards: { sign_in: 10, browse: 5, ad: 15, share: 10 },
  // 连续完成奖励：30 天完成奖励 80 贡献值（后台可配）
  taskStreakBonus: { days: 30, reward: 80 },
  // 广告任务开关：微信流量主开通后再打开；未开通时仅站内任务
  adTaskEnabled: false,
  // ===== 广告激励（V4.0 §方案稿 V1.2：视频广告 + 完播奖励 + 余额提现）=====
  adRewardEnabled: true,            // 总开关：默认开启，现金余额提现申请后自动打款（存量人工复核通道保留）
  adRewardShareRate: 0.4,           // 用户奖励 = 单 IP 费用 × 分成比例
  adRewardWithdrawMinFen: 10,       // 起提 ¥0.10，与微信商家转账通道单笔最低对齐（商户平台须调到 0.10）
  adRewardWithdrawMaxFen: 199900,   // 单次上限 ¥1999（<¥2000，避开通道加密收款人姓名要求）
  adRewardWithdrawMonthlyLimit: 0,  // 每自然月提现次数上限（0 = 不限次数，防刷靠单次上限 + 风控）
  adRewardDailyLimit: 10,           // 每用户每日领取次数上限（全站合计）
  adRewardIpDailyTotal: 5,          // 同 IP 全站每日领取总数上限（防 IP 池轮换）
  adRewardNewUserCooldownHours: 24, // 新注册用户冷却期（24h 后才可领奖）
  adRewardTPlus1Hours: 0,           // 奖励入账即可即时提现（0 = 无 T+1 冻结延迟）
  // 退款闭环（S4 后续）：处理中订单主动查单间隔 / 滞留判定 / 异常队列告警阈值
  refundQueryIntervalMinutes: 5,
  refundProcessingTimeoutHours: 24,
  refundAnomalyAlertCount: 3,
  // 规则版本（V3.3 §5.2-1 / §15-11）：用户首次下单前确认，留档确认版本；改版后需重新确认
  rulesVersion: '2026-10-24',
  rulesUpdatedAt: '2026-10-24',
  // 等级门槛（V3.3 §4.9，后台可配）：有效人数达到即解锁对应等级（只作权益资格，不计酬）
  levelThresholds: { V1: 10, V2: 100, V3: 1000, V4: 10000, V5: 100000, V6: 1000000 },
  // 季度分红资格三门槛（V3.3 §4.8-5；V4-V6 数值待确认 21/22，先给 V1-V3 建议值）
  quarterThresholds: {
    consumptionFenByLevel: { V1: 500000, V2: 3000000, V3: 15000000 },
    activeRatio: 0.15,
    adSpendFenByLevel: { V1: 0, V2: 0, V3: 0 },
  },
};

/**
 * 开关写入校验表（高-5：后台开关零校验时误配即可超发资金/挂死进程）。
 * 规则：比例 ∈[0,1]；分佣方案四项各 ∈[0,1] 且和=1；金额为正整数分；次数/天数为非负整数；
 * 布尔开关必须为布尔；未列出的 key 按默认值的类型做基础校验（数字须有限、字符串须为字符串）。
 * 校验失败抛 Error（路由层转 400），且不得落库。
 */
const RATIO_KEYS = new Set([
  'reserveDistributableRatio', 'queueDividendDailyRatio', 'commissionPlatformRetainRate',
  'defaultTaxFeeRate', 'adRewardShareRate', 'couponServiceFeeRate', 'verificationServiceFeeRate',
]);
const POSITIVE_FEN_KEYS = new Set([
  'withdrawMinFen', 'withdrawPerTxnLimitFen', 'withdrawDailyLimitFen',
  'adRewardWithdrawMinFen', 'adRewardWithdrawMaxFen',
]);
const NONNEG_INT_KEYS = new Set([
  'defaultOpCostFen', 'allianceOpCostFen', 'couponDefaultValidDays', 'couponPerUserLimit',
  'settleAfterHours', 'autoReceiveDays', 'afterSaleWindowDays', 'storeVerifyExpireDays',
  'activityRequireMonthSignDays', 'transferConfirmTimeoutHours', 'queueDividendDailySeats',
  'adRewardWithdrawMonthlyLimit', 'adRewardDailyLimit', 'adRewardIpDailyTotal',
  'adRewardNewUserCooldownHours', 'adRewardTPlus1Hours',
  'refundQueryIntervalMinutes', 'refundProcessingTimeoutHours', 'refundAnomalyAlertCount',
]);
const PLAN_KEYS = new Set(['commissionPlanA', 'commissionPlanB']);

/**
 * 通用开关接口白名单（安全批）：仅 DEFAULTS 内的运营开关可经 POST /api/admin/switches 写。
 * switches 表里还有非运营键，一律禁止经通用接口写（总账号也不行，各走专用通道）：
 * - wxmp：小程序 AppID/AppSecret，走「系统设置 → 小程序码配置」专用接口（且仅总账号）；
 * - security.publicDefaultMerchantScanV1 等内部标记：迁移程序自管，人工改写会重跑/跳过安全扫描；
 * - contentSecurityBlockWords：内容安全词表，不在 DEFAULTS 内，未开放后台编辑入口。
 * GET /api/admin/switches 同样只下发白名单键，内部键不外泄给任何登录者。
 */
const WRITABLE_SWITCH_KEYS = new Set(Object.keys(DEFAULTS));
function isWritableSwitchKey(key) {
  return typeof key === 'string' && WRITABLE_SWITCH_KEYS.has(key);
}

function validateSwitchValue(key, value) {
  const fail = (msg) => { throw new Error(`开关 ${key} 校验失败：${msg}`); };
  if (PLAN_KEYS.has(key)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('须为 {platform,leader,direct,indirect} 对象');
    let sum = 0;
    for (const role of ['platform', 'leader', 'direct', 'indirect']) {
      const v = value[role];
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) fail(`${role} 比例须在 [0,1]`);
      sum += v;
    }
    if (Math.abs(sum - 1) > 1e-9) fail(`四项比例之和须为 1（当前 ${sum}）`);
    return;
  }
  if (key === 'quarterWeights') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('须为权重对象');
    for (const k of ['performance', 'activity', 'adContribution']) {
      const v = value[k];
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) fail(`${k} 权重须在 [0,1]`);
    }
    return;
  }
  if (RATIO_KEYS.has(key)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) fail('比例须在 [0,1]');
    return;
  }
  if (POSITIVE_FEN_KEYS.has(key)) {
    if (!Number.isInteger(value) || value <= 0) fail('须为正整数分');
    return;
  }
  if (NONNEG_INT_KEYS.has(key)) {
    if (!Number.isInteger(value) || value < 0) fail('须为非负整数');
    return;
  }
  if (key === 'leaderPoolCoefficient') {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) fail('系数须为非负数');
    return;
  }
  // 以下键另有专用配置接口（带各自校验）；通用接口可写，但校验口径与专用接口对齐，
  // 防止绕过专用接口把等级门槛写成非递增、规则版本写成任意字符串等。
  if (key === 'levelThresholds') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('须为 {V1..V6} 对象');
    let prev = 0;
    for (const lv of ['V1', 'V2', 'V3', 'V4', 'V5', 'V6']) {
      const v = value[lv];
      if (!Number.isInteger(v) || v <= prev || v > 1e9) fail(`${lv} 门槛须为递增正整数`);
      prev = v;
    }
    return;
  }
  if (key === 'rulesVersion') {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) fail('版本号格式应为 YYYY-MM-DD');
    return;
  }
  if (key === 'taskRewards') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('须为奖励值对象');
    for (const k of ['sign_in', 'browse', 'ad', 'share']) {
      if (value[k] === undefined) continue;
      if (typeof value[k] !== 'number' || !Number.isFinite(value[k]) || value[k] < 0 || value[k] > 10000) fail(`${k} 奖励值需为 0-10000`);
    }
    return;
  }
  if (key === 'taskStreakBonus') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('须为 {days,reward} 对象');
    if (!Number.isInteger(value.days) || value.days < 1 || value.days > 365) fail('连击天数需为 1-365 的整数');
    if (typeof value.reward !== 'number' || !Number.isFinite(value.reward) || value.reward < 0 || value.reward > 10000) fail('连击奖励需为 0-10000');
    return;
  }
  // 其余 key 按默认值的类型做基础校验
  const dft = DEFAULTS[key];
  if (typeof dft === 'boolean' && typeof value !== 'boolean') fail('须为布尔值');
  else if (typeof dft === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) fail('须为有限数值');
  else if (typeof dft === 'string' && typeof value !== 'string') fail('须为字符串');
  else if (dft && typeof dft === 'object' && (value === null || typeof value !== 'object')) fail('须为对象/数组');
}

/**
 * 合规基线（安全批第 7 项）：启动断言与后台只读展示共用的「合规默认」口径。
 * - 方案 A：平台 10% / 直推 70% / 间推 20% / 团队长 0%（2026-12-05 提审决策）；
 * - 间推奖励关闭（indirectReferralEnabled=false，份额转排队分红池）；
 * - 方案 B 不生效：联盟线纯导流免费模式（couponServiceFeeRate 与
 *   verificationServiceFeeRate 均为 0 时核销 baseFen=0，方案 B 不产生任何分佣；
 *   任一费率 >0 即视为方案 B 生效，偏离合规默认）。
 * 注意：断言必须基于**生效值**（db.switches，库内值优先于代码 DEFAULTS），
 * 生产 DB 存量旧值正是本断言要抓的对象，只看代码默认等于没查。
 */
const COMPLIANCE_BASELINE = {
  commissionPlanA: { platform: 0.10, leader: 0, direct: 0.70, indirect: 0.20 },
  indirectReferralEnabled: false,
  commissionPlanBEffective: false,
};
const PLAN_ROLES = ['platform', 'leader', 'direct', 'indirect'];
const PLAN_ROLE_LABELS = { platform: '平台', leader: '团队长', direct: '直推', indirect: '间推' };

/** switches 可为 Map/SwitchMap（.get）或普通对象，统一读取生效值 */
function switchGet(switches, key) {
  if (!switches) return undefined;
  if (typeof switches.get === 'function') return switches.get(key);
  return switches[key];
}

function normalizePlan(plan) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return null;
  const out = {};
  for (const role of PLAN_ROLES) {
    const v = plan[role];
    out[role] = (typeof v === 'number' && Number.isFinite(v)) ? v : null;
  }
  return out;
}

/**
 * 评估当前生效开关与合规基线的偏离（纯函数，不写库、不抛错）。
 * @returns {{ok:boolean, baseline:object, effective:object, deviations:Array}}
 *   deviations 每项 {key,label,expected,actual,message}，供审计落账与后台展示共用。
 */
function evaluateCompliance(switches) {
  const planA = normalizePlan(switchGet(switches, 'commissionPlanA'));
  const planB = normalizePlan(switchGet(switches, 'commissionPlanB'));
  const indirectEnabled = switchGet(switches, 'indirectReferralEnabled') === true;
  const couponFeeRate = Number(switchGet(switches, 'couponServiceFeeRate')) || 0;
  const verifyFeeRate = Number(switchGet(switches, 'verificationServiceFeeRate')) || 0;
  const planBEffective = couponFeeRate > 0 || verifyFeeRate > 0;
  const effective = {
    commissionPlanA: planA,
    commissionPlanB: planB,
    indirectReferralEnabled: indirectEnabled,
    couponServiceFeeRate: couponFeeRate,
    verificationServiceFeeRate: verifyFeeRate,
    commissionPlanBEffective: planBEffective,
  };
  const deviations = [];
  // 方案 A 四项比例逐项比对（缺失/非法同样算偏离，actual 原样带出供排查）
  const baseA = COMPLIANCE_BASELINE.commissionPlanA;
  const badRoles = PLAN_ROLES.filter((role) => !planA || planA[role] === null
    || Math.abs(planA[role] - baseA[role]) > 1e-9);
  if (badRoles.length > 0) {
    deviations.push({
      key: 'commissionPlanA',
      label: '分佣方案 A 比例',
      expected: { ...baseA },
      actual: planA || switchGet(switches, 'commissionPlanA') || null,
      message: '方案 A ' + badRoles.map((role) => `${PLAN_ROLE_LABELS[role]}应为 ${baseA[role]}、实际 ${planA ? planA[role] : '缺失'}`).join('；'),
    });
  }
  if (indirectEnabled !== COMPLIANCE_BASELINE.indirectReferralEnabled) {
    deviations.push({
      key: 'indirectReferralEnabled',
      label: '间推奖励开关',
      expected: false,
      actual: true,
      message: '间推奖励已开启（合规默认关闭，关闭期间间推份额转排队分红池）',
    });
  }
  if (planBEffective !== COMPLIANCE_BASELINE.commissionPlanBEffective) {
    deviations.push({
      key: 'commissionPlanBEffective',
      label: '分佣方案 B（联盟线）',
      expected: false,
      actual: true,
      message: `方案 B 已生效：联盟费率 couponServiceFeeRate=${couponFeeRate}、verificationServiceFeeRate=${verifyFeeRate}`
        + '（合规默认双费率为 0、纯导流不分佣；费率 >0 后核销将按方案 B 记账分佣）',
    });
  }
  return { ok: deviations.length === 0, baseline: COMPLIANCE_BASELINE, effective, deviations };
}

/**
 * 启动合规断言（安全批第 7 项）：基于生效值校验，偏离即写审计告警 + 控制台警告，
 * **不阻断启动**（存量配置可能有意为之，先告警留痕、由运营经后台开关修正）。
 * 合规时静默（不写审计、不刷屏）。审计/日志本身失败也不得拖垮启动。
 * @param {object} db createStore 返回的 db（读 db.switches 生效值）
 * @param {object} [opts] { audit: (db,actor,action,detail)=>void, logger: console 兼容对象 }
 * @returns evaluateCompliance 的结果
 */
function assertComplianceAtStartup(db, opts = {}) {
  const logger = opts.logger || console;
  let result;
  try {
    result = evaluateCompliance(db && db.switches);
  } catch (e) {
    try { logger.error('[bafangju-server] ⚠️ 合规断言执行失败（不阻断启动）：' + e.message); } catch (_) { /* 日志失败忽略 */ }
    return { ok: false, baseline: COMPLIANCE_BASELINE, effective: null, deviations: [], error: e.message };
  }
  if (result.ok) return result;
  try {
    logger.error('[bafangju-server] ⚠️ 合规配置偏离合规默认（不阻断启动，请经后台开关核对修正）：');
    for (const d of result.deviations) logger.error(`  - [${d.key}] ${d.message}`);
  } catch (_) { /* 日志失败忽略 */ }
  try {
    const auditFn = opts.audit || require('../store').audit;
    auditFn(db, 'system', 'compliance.switch_deviation', {
      deviations: result.deviations,
      effective: result.effective,
      baseline: result.baseline,
    });
  } catch (e) {
    try { logger.error('[bafangju-server] ⚠️ 合规偏离审计落账失败：' + e.message); } catch (_) { /* 日志失败忽略 */ }
  }
  return result;
}

/** 等级佣金与季度分红总开关是否开启（缺失/非 true 一律视为关，默认关口径） */
function levelQuarterRewardEnabled(switches) {
  return switchGet(switches, 'levelQuarterRewardEnabled') === true;
}

module.exports = {
  DEFAULTS, validateSwitchValue, WRITABLE_SWITCH_KEYS, isWritableSwitchKey,
  levelQuarterRewardEnabled,
  COMPLIANCE_BASELINE, PLAN_ROLES, PLAN_ROLE_LABELS,
  evaluateCompliance, assertComplianceAtStartup,
};
