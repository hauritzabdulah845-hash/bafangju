'use strict';
// 仅展示明确定义的布尔开关，严禁返回 wxmp 等私有配置或把数值配置当开关修改。
const DEFINITIONS = [
  { key:'indirectReferralEnabled', label:'间接邀请奖励', description:'控制间接邀请分佣；开启前需完成合规评审。', editable:true },
  { key:'queueDividendEnabled', label:'排队分红发放', description:'关闭后保留队位和池余额；生产发放目前另有安全暂停。', editable:true, productionPause:'生产分红暂停，须先完成对账与审核改造。' },
  { key:'auditDowngrade', label:'审核期降级', description:'隐藏用户端分红和团队入口，不停止后台记账。', editable:true },
  { key:'freeOrderRefundEnabled', label:'历史免单退款通道', description:'仅针对历史免单；退款影响周期、队位和分红，请先对账。', editable:true },
  { key:'contributionValuePublishEnabled', label:'贡献值参考价值公示', description:'仅控制参考价值展示，不提供兑付。', editable:true },
  { key:'withdrawEnabled', label:'普通提现申请', description:'控制普通提现申请，不等于通道连接或打款成功。', editable:true, productionPause:'生产提现暂停，须先完成真实转账结果对账。' },
  { key:'adTaskEnabled', label:'微信广告任务', description:'在广告中心的任务奖励配置修改；尚无可信完播凭证。', editable:false, productionPause:'生产广告任务暂停，尚未接入可信完成凭证。' },
  { key:'adRewardEnabled', label:'历史广告奖励提现', description:'历史现金提现的开关，不控制视频广告播放或贡献值奖励；线下复核独立。', editable:false, productionPause:'生产新增提现与线上打款暂停；历史线下流程独立。' },
  { key:'activitySignDaysRamp', label:'月初签到门槛按进度放宽', description:'活跃资格计算参数，仅展示；不直接修改以免影响分红口径。', editable:false },
];
function isProduction() { return String(process.env.NODE_ENV || '').toLowerCase() === 'production'; }
function state(db) {
  const production = isProduction();
  return DEFINITIONS.map(({productionPause, ...item}) => {
    const configured = db.switches.get(item.key) === true;
    const blocked = production && !!productionPause;
    return { ...item, configured, effective: configured && !blocked, blocked, reason: blocked ? productionPause : '' };
  });
}
module.exports = { DEFINITIONS, isProduction, state };
