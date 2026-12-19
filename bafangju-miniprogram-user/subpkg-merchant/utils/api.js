// 请求封装：商家分包经营接口。当前公司统一运营模式关闭该工作台。
const { BASE_URL } = require('../config');
const mode = require('./mode');
let _workbenchRedirecting = false;

function leaveDisabledWorkbench() {
  clearMerchantSession();
  if (_workbenchRedirecting) return;
  _workbenchRedirecting = true;
  wx.showToast({ title: '商品与订单由八方聚统一运营', icon: 'none', duration: 1800 });
  setTimeout(() => {
    const userProfile = '/' + ['pages', 'profile', 'profile'].join('/');
    wx.reLaunch({ url: userProfile, complete: () => { _workbenchRedirecting = false; } });
  }, 300);
}

function getToken() {
  try { return wx.getStorageSync('merchant_token') || ''; } catch (e) { return ''; }
}

/**
 * 彻底清除商家登录态（token + merchantId/merchantName + globalData）。
 * 401 时必须整组清除：若只清 token，login 页 onShow 仍会因 globalData.merchantId
 * 自动跳回工作台 → 工作台守卫也只查 merchantId → 放行 → 请求又 401 → 无限互跳。
 * 触发场景：后台重置 token / 商家在另一设备改密码（token 轮换）。
 */
function clearMerchantSession() {
  try {
    wx.removeStorageSync('merchant_token');
    wx.removeStorageSync('merchantId');
    wx.removeStorageSync('merchantName');
  } catch (e) { /* ignore */ }
  try {
    const g = getApp().globalData;
    if (g) { g.merchantId = null; g.merchantName = null; }
  } catch (e) { /* ignore */ }
}

function request(method, path, data) {
  if (!mode.MERCHANT_WORKBENCH_ENABLED) {
    leaveDisabledWorkbench();
    return Promise.reject(new Error('商家工作台已关闭，请通过公司管理后台统一运营'));
  }
  return new Promise((resolve, reject) => {
    wx.request({
      url: BASE_URL + path,
      method,
      data,
      header: { Authorization: 'Bearer ' + getToken() }, // 商家端鉴权（登录后签发）
      success: (res) => {
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(res.data);
        else if (res.statusCode === 401) {
          // 登录失效/近期登录校验：先明确提示原因再回登录页（拒审根因修复：不再无声踢回）
          const reauth = res.data && res.data.code === 'REAUTH_REQUIRED';
          wx.showToast({ title: reauth ? '为保障资金安全，请重新登录后提现' : '登录已过期，请重新登录', icon: 'none', duration: 1500 });
          clearMerchantSession();
          setTimeout(() => wx.redirectTo({ url: '/subpkg-merchant/pages/login/login' }), 900);
          reject(new Error(reauth ? '登录已过期，请重新登录后重试' : '登录已失效，请重新登录'));
        } else if (res.statusCode === 403 && res.data && res.data.code === 'PASSWORD_CHANGE_REQUIRED') {
          // 初始密码未改：服务端已拒绝经营接口，统一送到强制改密页（避免重复跳转）。
          let route = '';
          try {
            const pages = getCurrentPages();
            route = pages.length ? pages[pages.length - 1].route : '';
          } catch (e) { /* ignore */ }
          // 同一份源码会派生到独立商家包；用后缀判断，避免两套路径写死后再次漂移。
          if (!/(^|\/)pages\/password\/password$/.test(route)) {
            wx.redirectTo({ url: '/subpkg-merchant/pages/password/password?force=1' });
          }
          reject(new Error(res.data.error || '请先修改初始密码'));
        } else reject(new Error((res.data && res.data.error) || ('HTTP ' + res.statusCode)));
      },
      fail: (err) => {
        // 原始 errMsg 与目标地址只写控制台，界面只显示统一文案（不泄露内网地址）
        console.error('[api] 请求失败 ' + path + ' → ' + String((err && err.errMsg) || '网络错误') + ' | 目标：' + BASE_URL + path);
        const e = new Error('网络连接失败，请稍后重试');
        e.code = 'NETWORK'; // 供页面区分「网络不可达」与「业务错误」，决定展示文案
        reject(e);
      },
    });
  });
}

module.exports = {
  get: (path, data) => request('GET', path, data),
  post: (path, data) => request('POST', path, data),
  saveToken: (token) => { try { wx.setStorageSync('merchant_token', token); } catch (e) { /* ignore */ } },
  clearMerchantSession,
  fen2yuan: (fen) => ((fen || 0) / 100).toFixed(2),
  BASE_URL,
};
