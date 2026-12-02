// 商家端 · 我的（tabBar 页）
// 数据：GET /api/merchant/earnings（真实余额）、/api/merchant/withdraw/status（提现开关）
const api = require('../../utils/api');
const mode = require('../../utils/mode');
const app = getApp();

Page({
  data: {
    showEntry: mode.MERCHANT_ENTRIES_ENABLED,
    merchantName: '',
    merchantId: '',
    balanceYuan: '0.00',
    frozenYuan: '0.00',
    withdrawEnabled: false,
  },
  onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) this.getTabBar().setData({ selected: 3 });
    const merchantId = app.globalData.merchantId;
    if (!merchantId) { wx.reLaunch({ url: '/subpkg-merchant/pages/login/login' }); return; }
    this.setData({
      merchantName: app.globalData.merchantName || '',
      merchantId,
    });
    api.get('/api/merchant/earnings', { merchantId })
      .then((e) => this.setData({
        balanceYuan: api.fen2yuan(e.balanceFen),
        frozenYuan: api.fen2yuan(e.frozenFen),
      }))
      .catch(() => {});
    api.get('/api/merchant/withdraw/status', { merchantId })
      .then((w) => this.setData({ withdrawEnabled: !!w.withdrawEnabled }))
      .catch(() => {});
  },
  go(e) {
    const url = e.currentTarget.dataset.url || '';
    if (!mode.MERCHANT_ENTRIES_ENABLED && url.indexOf('entry/entry') >= 0) return;
    wx.navigateTo({ url });
  },
  goAgreement(e) {
    const type = (e.currentTarget.dataset.type === 'terms') ? 'terms' : 'privacy';
    wx.navigateTo({ url: '/subpkg-merchant/pages/agreement/agreement?type=' + type });
  },
  goWithdraw() { wx.navigateTo({ url: '/subpkg-merchant/pages/withdraw/withdraw' }); },
  logout() {
    const clear = () => {
      wx.removeStorageSync('merchantId');
      wx.removeStorageSync('merchantName');
      wx.removeStorageSync('merchant_token'); // 登录凭据必须一并清除，避免退出后 token 残留
      app.globalData.merchantId = null;
      app.globalData.merchantName = null;
      wx.reLaunch({ url: '/subpkg-merchant/pages/login/login' });
    };
    // 先通知服务端轮换 token，再清本地；网络失败也允许本机退出，但旧 token 仍应尽快由后台重置。
    api.post('/api/merchant/logout', {}).then(clear, clear);
  },
});
