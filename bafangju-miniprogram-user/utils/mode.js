// 经营形态开关：公司单品牌自营 / 多商家平台。
// 自营模式下保留商品类目、下单、订单与售后顾客链路；关闭商家入驻、店铺街和商家独立工作台。
// 商品、订单、履约与售后由公司通过管理后台统一运营。原商家页面、接口和历史数据暂不删除，
// 避免影响存量订单；如未来取得平台资质，再评估恢复多商家模式。
const MERCHANT_ENTRIES_ENABLED = false;
const MERCHANT_WORKBENCH_ENABLED = false;

module.exports = {
  MERCHANT_ENTRIES_ENABLED,
  MERCHANT_WORKBENCH_ENABLED,
  SELF_OPERATED_ONLY: !MERCHANT_ENTRIES_ENABLED,
};