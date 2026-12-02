// 经营类目词表与图标（用户端唯一真源）
//
// 词表真源在服务端商品类目表：GET /api/merchant-categories（与商家入驻类目、商品类目同源）。
// 本模块只负责两件事：
//   ① 「类目名 → 本地定制红金图标」的映射（assets/icons/cat-*.png）；
//   ② 服务端不可用时的离线兜底类目名列表（入驻页在弱网 / 老版本后端下仍能提交）。
//
// 平台新增类目时：服务端加类目 → 这里补一行图标即可；
// 未补图标的新类目统一用 cat-shop.png 兜底，不会出现 emoji、空白或破图。
// 历史：首页 / 附近商家 / 商家详情各抄了一份 12 类目映射，且附近商家用 🏪 emoji 兜底，
// 三处一旦漏改就会「同一家店在不同页面图标不一样」——现收敛到这一处。

const CAT_ICON = {
  餐饮美食: '/assets/icons/cat-food.png',
  甜点饮品: '/assets/icons/cat-drink.png',
  生鲜果蔬: '/assets/icons/cat-veg.png',
  超市便利: '/assets/icons/cat-shop.png',
  休闲玩乐: '/assets/icons/cat-fun.png',
  丽人美发: '/assets/icons/cat-beauty.png',
  健康养生: '/assets/icons/cat-health.png',
  酒店旅行: '/assets/icons/cat-hotel.png',
  亲子乐园: '/assets/icons/cat-baby.png',
  家政服务: '/assets/icons/cat-clean.png',
  粮油食品: '/assets/icons/cat-grain.png',
  百货家居: '/assets/icons/cat-home.png',
};

const DEFAULT_ICON = '/assets/icons/cat-shop.png';
const CATEGORY_NAMES = Object.keys(CAT_ICON);

/** 类目名 → 门店头像图标；未知 / 空类目统一兜底 cat-shop */
function catIcon(name) {
  return CAT_ICON[name] || DEFAULT_ICON;
}

module.exports = { CAT_ICON, CATEGORY_NAMES, DEFAULT_ICON, catIcon };
