// 商家独立校验包（内部派生校验用，不发布）：无自动登录，账号密码登录。
// 内部校验包不代用户确认隐私授权；不注册回调，交由微信官方弹窗处理。
// 此包不是正式发布包；正式发布前须验收真实授权流程。
App({
  globalData: {
    merchantId: null,
    merchantName: null,
  },
  onLaunch() {
    const saved = wx.getStorageSync('merchantId');
    if (saved) {
      this.globalData.merchantId = saved;
      this.globalData.merchantName = wx.getStorageSync('merchantName');
    }
  },
});
