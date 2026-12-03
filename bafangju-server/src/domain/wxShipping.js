'use strict';
// 微信小程序发货信息录入（/wxa/sec/order/upload_shipping_info）
// 快递发货（logistics_type=1）与到店自提核销（logistics_type=4）后自动异步上报微信，
// 保障微信支付货款正常结算；模拟支付单或未配置微信凭据时自动跳过，不阻塞本地履约。
const wxmp = require('./wxmp');
const { audit } = require('../audit');

const EXPRESS_CODE_MAP = {
  顺丰: 'SF', 顺丰速运: 'SF', SF: 'SF',
  中通: 'ZTO', 中通快递: 'ZTO', ZTO: 'ZTO',
  圆通: 'YTO', 圆通速递: 'YTO', YTO: 'YTO',
  申通: 'STO', 申通快递: 'STO', STO: 'STO',
  韵达: 'YD', 韵达快递: 'YD', YD: 'YD',
  极兔: 'JTSD', 极兔速递: 'JTSD', JTSD: 'JTSD',
  邮政: 'YZPY', 中国邮政: 'YZPY', 邮政快递包裹: 'YZPY', YZPY: 'YZPY',
  EMS: 'EMS', ems: 'EMS',
  京东: 'JD', 京东物流: 'JD', JD: 'JD',
  德邦: 'DBL', 德邦快递: 'DBL', DBL: 'DBL',
  百世: 'HTKY', 百世快递: 'HTKY', HTKY: 'HTKY',
  菜鸟: 'CNSD', 菜鸟速递: 'CNSD', CNSD: 'CNSD',
};

function resolveExpressCode(company) {
  const raw = String(company || '').trim();
  if (!raw) return '';
  if (EXPRESS_CODE_MAP[raw]) return EXPRESS_CODE_MAP[raw];
  for (const [k, v] of Object.entries(EXPRESS_CODE_MAP)) {
    if (raw.includes(k)) return v;
  }
  return '';
}

function rfc3339China(date = new Date()) {
  const d = new Date(date.getTime() + 8 * 3600 * 1000);
  return d.toISOString().replace('Z', '+08:00');
}

function maskPhone(phone) {
  const s = String(phone || '').replace(/\D/g, '');
  if (s.length >= 7) return s.slice(0, 3) + '****' + s.slice(-4);
  return '';
}

/**
 * 上报单笔订单的发货信息到微信小程序「订单管理-发货信息录入」。
 * 仅对真实微信支付订单（payProvider === 'wxpay'）生效；失败只记审计与状态，不抛错阻塞业务。
 */
async function reportOrderShipping(db, order, { operator = 'system', fetchImpl = global.fetch } = {}) {
  if (!order || order.payProvider !== 'wxpay') return { skipped: true, reason: 'non_wxpay' };
  const user = db.users.get(String(order.userId || ''));
  const openid = user && user.openid ? String(user.openid) : '';
  if (!openid || openid.startsWith('dev_')) return { skipped: true, reason: 'no_real_openid' };

  const cfg = wxmp.getConfig(db);
  if (!cfg.configured) return { skipped: true, reason: 'wxmp_not_configured' };

  const isStore = order.deliveryType === 'store';
  const product = db.products.get(String(order.productId || ''));
  const itemDesc = String((product && product.name) || '八方聚商品订单').slice(0, 120);

  const orderKey = order.wxTransactionId
    ? { order_number_type: 2, transaction_id: String(order.wxTransactionId) }
    : {
        order_number_type: 1,
        mchid: String(process.env.WXPAY_MCHID || ''),
        out_trade_no: String(order.wxTradeNo || order.id),
      };

  const shippingItem = isStore
    ? { item_desc: itemDesc }
    : {
        tracking_no: String(order.expressNo || ''),
        express_company: resolveExpressCode(order.expressCompany),
        item_desc: itemDesc,
      };
  if (!isStore && order.addressSnapshot && order.addressSnapshot.phone) {
    const masked = maskPhone(order.addressSnapshot.phone);
    if (masked) shippingItem.contact = { receiver_contact: masked };
  }

  const payload = {
    order_key: orderKey,
    logistics_type: isStore ? 4 : 1, // 1=实体物流配送，4=用户自提
    delivery_mode: 1,                // 1=统一发货
    shipping_list: [shippingItem],
    upload_time: rfc3339China(),
    payer: { openid },
  };

  try {
    const token = await wxmp.getAccessToken(cfg);
    const res = await fetchImpl(
      `https://api.weixin.qq.com/wxa/sec/order/upload_shipping_info?access_token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    );
    const data = await res.json();
    if (data && data.errcode === 0) {
      db.orders.update(order.id, { wxShippingStatus: 'ok', wxShippingAt: new Date().toISOString(), wxShippingError: '' });
      audit(db, operator, 'order.wx_shipping_ok', { orderId: order.id, logisticsType: payload.logistics_type });
      return { ok: true };
    }
    const errMsg = `${data && data.errcode != null ? data.errcode : 'ERR'}: ${(data && data.errmsg) || '上报失败'}`;
    db.orders.update(order.id, { wxShippingStatus: 'failed', wxShippingError: errMsg });
    audit(db, operator, 'order.wx_shipping_fail', { orderId: order.id, error: errMsg });
    return { ok: false, error: errMsg };
  } catch (e) {
    const errMsg = String((e && e.message) || '网络异常').slice(0, 200);
    db.orders.update(order.id, { wxShippingStatus: 'failed', wxShippingError: errMsg });
    audit(db, operator, 'order.wx_shipping_fail', { orderId: order.id, error: errMsg });
    return { ok: false, error: errMsg };
  }
}

module.exports = { reportOrderShipping, resolveExpressCode };
