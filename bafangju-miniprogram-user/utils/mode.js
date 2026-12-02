// 经营形态开关：自营模式 / 多商家平台模式
//
// 当前为了通过微信小程序类目审核，关闭「商家入驻 + 附近商家/店铺街」入口，
// 小程序按「单商家自营商城」呈现。历史商家页面与后端接口均保留，
// 后续若补齐「电商平台-电商平台」类目资质，把 MERCHANT_ENTRIES_ENABLED 改为 true 即可恢复。
const MERCHANT_ENTRIES_ENABLED = false;

// 自营工作台（商品上传/修改、订单履约、核销、收益）属于「单商家自营」的正常经营能力，
// 不等同于「商家入驻/店铺街」：自营模式下仍需保留，否则自营商家无法上传与维护商品。
// 如需彻底下线商家侧经营入口，可单独关闭此开关（通常只在审核演示期临时使用）。
const MERCHANT_WORKBENCH_ENABLED = true;

module.exports = {
  MERCHANT_ENTRIES_ENABLED,
  MERCHANT_WORKBENCH_ENABLED,
  SELF_OPERATED_ONLY: !MERCHANT_ENTRIES_ENABLED,
};