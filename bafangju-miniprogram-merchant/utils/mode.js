// 商家分包经营形态：公司单品牌自营时，关闭入驻与独立商家工作台。
// 与主包 utils/mode.js 的两个入口开关保持一致；用户端商品类目和顾客下单链路不受影响。
const MERCHANT_ENTRIES_ENABLED = false;
const MERCHANT_WORKBENCH_ENABLED = false;

module.exports = {
  MERCHANT_ENTRIES_ENABLED,
  MERCHANT_WORKBENCH_ENABLED,
  SELF_OPERATED_ONLY: !MERCHANT_ENTRIES_ENABLED,
};
