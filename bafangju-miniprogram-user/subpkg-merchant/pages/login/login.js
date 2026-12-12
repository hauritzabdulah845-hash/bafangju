// 商家登录（V3.8）：账号 + 密码；不再"输入名称即登录"，也不自动注册
const api = require('../../utils/api');
const mode = require('../../utils/mode');

Page({
  data: { username: '', password: '', showPwd: false, loading: false },
  onUsername(e) { this.setData({ username: e.detail.value }); },
  onPassword(e) { this.setData({ password: e.detail.value }); },
  togglePwd() { this.setData({ showPwd: !this.data.showPwd }); },
  async doLogin() {
    const { username, password, loading } = this.data;
    if (loading) return;
    if (!username || !password) {
      wx.showToast({ title: '请输入账号与密码', icon: 'none' });
      return;
    }
    this.setData({ loading: true });
    try {
      const r = await api.post('/api/merchant/login', { username, password });
      api.saveToken(r.token); // 签发 token，后续请求自动携带
      wx.setStorageSync('merchantId', r.merchantId);
      wx.setStorageSync('merchantName', r.name);
      getApp().globalData.merchantId = r.merchantId;
      getApp().globalData.merchantName = r.name;
      if (r.mustChangePassword) {
        // 生产服务端会拦截未改密账号的经营接口；直接进入强制改密页，避免先进工作台再撞 403。
        wx.redirectTo({ url: '/subpkg-merchant/pages/password/password?force=1' });
        return;
      }
      wx.redirectTo({ url: '/subpkg-merchant/pages/index/index' });
    } catch (e) {
      wx.showToast({ title: e.message, icon: 'none' });
    } finally {
      this.setData({ loading: false });
    }
  },
  onShow() {
    if (!mode.MERCHANT_WORKBENCH_ENABLED) {
      api.clearMerchantSession();
      wx.showToast({ title: '商家工作台已关闭，由公司统一运营', icon: 'none' });
      wx.reLaunch({ url: '/' + ['pages', 'profile', 'profile'].join('/') });
      return;
    }
    // 自动跳回工作台必须同时具备 merchantId 与 token：
    // 只看 merchantId 会与 401 兜底形成互跳死循环（token 已被服务端轮换/重置时）
    const token = wx.getStorageSync('merchant_token');
    if (getApp().globalData.merchantId && token) {
      wx.redirectTo({ url: '/subpkg-merchant/pages/index/index' });
    }
  },
});
