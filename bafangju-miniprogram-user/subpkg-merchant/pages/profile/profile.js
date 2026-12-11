// 商家端 · 我的（tabBar 页）
// 数据：GET /api/merchant/earnings（真实余额）、/api/merchant/withdraw/status（提现开关）
const api = require('../../utils/api');
const mode = require('../../utils/mode');
const app = getApp();

Page({
  data: {
    merchantName: '',
    merchantId: '',
    balanceYuan: '0.00',
    frozenYuan: '0.00',
    withdrawEnabled: false,
    boundUser: { bound: false },
    binding: false,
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
      .catch(() => this.setData({ balanceYuan: '暂不可用', frozenYuan: '暂不可用' }));
    api.get('/api/merchant/withdraw/status', { merchantId })
      .then((w) => this.setData({ withdrawEnabled: !!w.withdrawEnabled }))
      .catch(() => {});
    api.get('/api/merchant/profile', { merchantId })
      .then((p) => this.setData({ boundUser: (p && p.boundUser) || { bound: false } }))
      .catch(() => {});
  },
  // 绑定用户账号（商家必须先是用户）：用当前小程序已登录的用户会话证明账号归本人所有
  bindUser() {
    if (this.data.binding || (this.data.boundUser && this.data.boundUser.bound)) return;
    const userToken = wx.getStorageSync('userToken') || '';
    if (!userToken) {
      wx.showToast({ title: '请先在小程序用户端登录', icon: 'none' });
      return;
    }
    wx.showModal({
      title: '绑定用户账号',
      content: '将把你当前登录的用户账号绑定到本商家。绑定后，你介绍的用户会进入你的推广团队，可在「我的客户」中查看。绑定后不可更换，确认绑定吗？',
      success: (r) => {
        if (!r.confirm) return;
        this.setData({ binding: true });
        api.post('/api/merchant/bind-user', { userToken })
          .then((res) => {
            this.setData({ boundUser: (res && res.boundUser) || { bound: true } });
            wx.showToast({ title: '绑定成功', icon: 'success' });
          })
          .catch((e) => wx.showToast({ title: (e && e.message) || '绑定失败，请重试', icon: 'none' }))
          .finally(() => this.setData({ binding: false }));
      },
    });
  },
  goCustomers() { wx.navigateTo({ url: '/subpkg-merchant/pages/customers/customers' }); },
  go(e) {
    const url = e.currentTarget.dataset.url || '';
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
