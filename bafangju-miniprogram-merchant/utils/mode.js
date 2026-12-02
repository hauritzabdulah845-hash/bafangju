// 经营形态开关：自营模式 / 多商家平台模式
//
// 当前为了通过微信小程序类目审核，关闭「商家入驻 + 附近商家/店铺街」入口，
// 小程序按「单商家自营商城」呈现。历史商家页面与后端接口均保留，
// 后续若补齐「电商平台-电商平台」类目资质，把 MERCHANT_ENTRIES_ENABLED 改为 true 即可恢复。
const MERCHANT_ENTRIES_ENABLED = false;

module.exports = {
  MERCHANT_ENTRIES_ENABLED,
  SELF_OPERATED_ONLY: !MERCHANT_ENTRIES_ENABLED,
};
