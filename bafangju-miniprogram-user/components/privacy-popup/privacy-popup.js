// 隐私授权弹窗（致命-5）：挂载在 5 个 tab 页；未同意前 App 不登录。
// 同意按钮必须用 open-type="agreePrivacyAuthorization"，点击后由基础库触发
// bindagreeprivacyauthorization，再调 privacy.agree() resolve 待决授权并继续登录。
const privacy = require('../../utils/privacy');

Component({
  data: { show: false },
  lifetimes: {
    attached() {
      this._unsub = privacy.subscribe((show) => this.setData({ show: !!show }));
      // 冷启动未同意时 App 已置 privacyPending，组件挂载即展示
      const app = getApp();
      if (app && app.globalData && app.globalData.privacyPending) {
        this.setData({ show: true });
      }
    },
    detached() {
      if (this._unsub) this._unsub();
    },
  },
  methods: {
    onAgree() {
      privacy.agree();
      const app = getApp();
      if (app && app.globalData) { app.globalData.privacyPending = false; app._privacyChecked = true; }
      // 同意后补上被推迟的登录（已登录则 login 内部走缓存直接返回）
      if (app && typeof app.login === 'function') app.login();
    },
    onDisagree() {
      privacy.disagree();
      wx.showToast({ title: '需同意隐私政策后才能使用', icon: 'none' });
    },
    openPrivacy() {
      if (typeof wx.openPrivacyContract === 'function') {
        wx.openPrivacyContract({ fail: () => wx.navigateTo({ url: '/pages/agreement/agreement?type=privacy' }) });
      } else wx.navigateTo({ url: '/pages/agreement/agreement?type=privacy' });
    },
    openTerms() {
      wx.navigateTo({ url: '/pages/agreement/agreement?type=terms' });
    },
    noop() {},
  },
});
