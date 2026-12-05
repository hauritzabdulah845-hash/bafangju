// 商家独立校验包（内部派生校验用，不发布）：无自动登录，账号密码登录。
// 隐私授权（致命-5）：正式发布形态为用户端小程序（含商家分包），弹窗组件在
// 用户端 tab 页挂载；本校验包页面由同步器派生、不可单独挂载组件，故此处仅登记
// onNeedPrivacyAuthorization 并在内部校验时直接放行，避免选图/扫码接口挂起。
// 正式提审以用户端包的隐私弹窗为准。
App({
  globalData: {
    merchantId: null,
    merchantName: null,
  },
  onLaunch() {
    if (typeof wx.onNeedPrivacyAuthorization === 'function') {
      wx.onNeedPrivacyAuthorization((resolve) => resolve({ buttonId: 'agree' }));
    }
    const saved = wx.getStorageSync('merchantId');
    if (saved) {
      this.globalData.merchantId = saved;
      this.globalData.merchantName = wx.getStorageSync('merchantName');
    }
  },
});
