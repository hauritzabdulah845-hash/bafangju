// 八方聚共享平台 - 用户端小程序（V3.9）
// 合规要点：
// 1. 阶梯价内嵌于售价，页面表述为"阶梯优惠/尾段让利"，禁用"返利/保本/全额返/排队返利"话术；
// 3. 贡献分单位参考价值仅作公示展示，无任何兑付/兑换入口。
// 4. 单小程序双角色（V4.0）：商家端以分包 subpkg-merchant 并入本小程序，
//    商家身份为独立账号体系（merchant_token），与用户微信身份互不干扰、可并存。
// 5. 隐私授权（致命-5）：app.json 开 __usePrivacyCheck__，未同意隐私政策前
//    不 wx.login、不调隐私接口；同意由 privacy-popup 组件显式点击完成。
const api = require('./utils/api');
const privacy = require('./utils/privacy');
const referral = require('./utils/referral');
const avatar = require('./utils/avatar');

/** 头像展示地址：本站相对路径拼 BASE_URL，微信 CDN 外链原样使用（防双重拼接破图） */
function fullAvatar(url) {
  if (!url) return '';
  return /^https?:\/\//.test(url) ? url : api.BASE_URL + url;
}

App({
  globalData: {
    userId: '',
    nickname: '',
    avatarUrl: '',
    switches: {},
    rulesVersion: '', // 规则版本（下单前确认用，V3.3 §5.2-1）
    // 商家工作台（分包 subpkg-merchant）：登录态存 storage，App 层只做启动恢复
    merchantId: null,
    merchantName: null,
    privacyPending: false, // 隐私未同意：tab 页弹窗组件据此展示，登录推迟到同意后
  },
  onLaunch() {
    // 注册隐私授权回调（此前从未注册，privacy.onNeed 是死代码）：未同意时调用
    // 隐私接口（chooseAvatar/chooseMedia/wx.login 等）由基础库回调这里，
    // tab 页弹自定义隐私弹窗、非 tab 页走官方弹窗，每条路径都 resolve，
    // 避免接口挂起表现为「点了没反应」。
    if (typeof wx.onNeedPrivacyAuthorization === 'function') {
      wx.onNeedPrivacyAuthorization(privacy.onNeed);
    }
    // 启动时仍主动请求用户在本应用弹窗中同意后再登录。
    // 商家身份恢复：老板既是顾客也是商家，两套登录态并存互不覆盖
    const savedMerchantId = wx.getStorageSync('merchantId');
    if (savedMerchantId) {
      this.globalData.merchantId = savedMerchantId;
      this.globalData.merchantName = wx.getStorageSync('merchantName');
    }
    // 未同意隐私政策前不登录：等用户在弹窗点「同意并继续」后由组件补调 login()
    privacy.needAuthorization((need) => {
      if (need) {
        this.globalData.privacyPending = true;
        privacy.requestConsent(() => {
          this.globalData.privacyPending = false;
          this._privacyChecked = true;
          this.login();
        });
        return;
      }
      this._privacyChecked = true;
      this.login();
    });
  },
  // 分享链接可在小程序已运行时再次打开；此时首页 onLoad 不一定重新执行。
  onShow(options) {
    if (!options || String(options.path || '').replace(/^\//, '') !== 'pages/index/index') return;
    if (!this.captureReferral(options.query)) return;
    try {
      const pages = getCurrentPages();
      const page = pages && pages[pages.length - 1];
      if (page && page.route === 'pages/index/index' && typeof page.tryBind === 'function') page.tryBind();
    } catch (_) { /* 首页随后显示时也会处理 */ }
  },
  captureReferral(query) {
    const id = referral.inviterIdFromQuery(query);
    if (!id) return false;
    // 同一次冷启动的 App.onShow 和首页 onLoad 会收到同一个参数，不要制造两次请求。
    if (!this._pendingReferral || this._pendingReferral.id !== id) this._pendingReferral = { id };
    return true;
  },

  login() {
    // 双保险：隐私未同意时绝不走 wx.login；组件同意后会再调进来。
    // need=false（如基础库判定无需授权）时直接放行，避免 hasAgreed 标记缺失时递归。
    if (this.globalData.privacyPending) return;
    if (!this._privacyChecked) {
      privacy.needAuthorization((need) => {
        if (need) {
          this.globalData.privacyPending = true;
          privacy.requestConsent(() => { this.globalData.privacyPending = false; this._privacyChecked = true; this.login(); });
          return;
        }
        this._privacyChecked = true;
        this.login();
      });
      return;
    }
    const cached = wx.getStorageSync('userId');
    const cachedToken = wx.getStorageSync('userToken');
    if (cached && cachedToken) {
      if (String(this.globalData.userId || '') !== String(cached)) this.clearAccountView();
      this.globalData.userId = cached;
      this.globalData.token = cachedToken;
      const cachedAvatar = String(wx.getStorageSync('avatarUserId') || '') === String(cached)
        ? wx.getStorageSync('avatarUrl') : '';
      this.setUserProfile({ avatarUrl: cachedAvatar }, cached);
      this.loadConfig();
      this.loadProfile();
      return;
    }
    this.doLogin();
  },
  /**
   * 登录（V3.9）：
   * - 生产：wx.login code → 服务端 code2session，按 openid 幂等建档；
   * - 开发态（未配 WX_APPID）：服务端按 deviceId 派生稳定 openid，同一设备重复登录不重复建号；
   * - wx.login 失败时降级为 deviceId 登录（生产会被服务端拒绝并提示失败）。
   */
  doLogin(cb) {
    const finish = (data) => {
      if (String(this.globalData.userId || '') !== String(data.userId || '')) this.clearAccountView();
      this.globalData.userId = data.userId;
      this.globalData.token = data.token;
      wx.setStorageSync('userId', data.userId);
      wx.setStorageSync('userToken', data.token);
      this.setUserProfile(data, data.userId);
      this.loadConfig();
      cb && cb(true);
    };
    const fail = () => {
      wx.showToast({ title: '登录失败，请稍后重试', icon: 'none' });
      cb && cb(false);
    };
    api.wxLogin()
      .then((code) => api.post('/api/user/login', {
        code,
        // 不传 nickname：昵称由服务端按 openid 派生，避免登录时覆盖用户已有昵称（P1-4）
        deviceId: api.deviceId(),
      }))
      .catch(() => api.post('/api/user/login', { deviceId: api.deviceId() }))
      .then(finish)
      .catch(fail);
  },
  /** 未登录/会话失效时静默重新登录（下单前调用，成功后执行回调） */
  ensureLogin(cb) {
    if (this.globalData.userId && this.globalData.token) { cb && cb(true); return; }
    // 隐私未同意时不调 wx.login：等弹窗同意后由组件补调 login()
    if (this.globalData.privacyPending || !this._privacyChecked) { cb && cb(false); return; }
    this.doLogin(cb);
  },
  loadConfig() {
    api.get('/api/home').then((data) => {
      this.globalData.switches = data.switches || {};
      this.globalData.rulesVersion = data.rulesVersion || '';
    }).catch(() => {});
  },
  // 静默重登可能对应另一个微信账号，立即清空旧账号资料及团队列表。
  clearAccountView() {
    this._profileRevision = (this._profileRevision || 0) + 1;
    this.globalData.avatarUrl = '';
    this.globalData.nickname = '';
    try {
      const pages = getCurrentPages();
      for (const page of pages || []) {
        if (page.route === 'pages/team/team') {
          page._teamLoadVersion = (page._teamLoadVersion || 0) + 1;
          if (page.setData) page.setData({ members: [], level: null });
        }
        if (page.route === 'pages/profile/profile' && page.applyUserProfile) page.applyUserProfile();
      }
    } catch (_) { /* 页面未就绪 */ }
  },
  /** 私有头像不能直接作为 image URL；下载时携带用户会话并防账号切换。 */
  setUserProfile(profile, userId) {
    if (!profile || !userId || String(this.globalData.userId) !== String(userId)) return;
    const revision = this._profileRevision = (this._profileRevision || 0) + 1;
    if (typeof profile.nickname === 'string') this.globalData.nickname = profile.nickname;
    const refreshPage = () => {
      try {
        const pages = getCurrentPages();
        const page = pages && pages[pages.length - 1];
        if (page && page.route === 'pages/profile/profile' && typeof page.applyUserProfile === 'function') page.applyUserProfile();
      } catch (_) { /* 页面未显示 */ }
    };
    if (Object.prototype.hasOwnProperty.call(profile, 'avatarUrl')) {
      this.globalData.avatarUrl = '';
      const ref = profile.avatarUrl === '/api/user/avatar' ? profile.avatarUrl : '';
      try { wx.setStorageSync('avatarUrl', ref); wx.setStorageSync('avatarUserId', String(userId)); } catch (_) {}
      if (ref) avatar.download(ref, String(userId)).then((file) => {
        if (String(this.globalData.userId) !== String(userId) || this._profileRevision !== revision) return;
        this.globalData.avatarUrl = file || '';
        refreshPage();
      }).catch(() => {});
    }
    refreshPage();
  },
  /** 过期请求不能覆盖切换账号或用户刚选择的新头像。 */
  loadProfile() {
    const userId = this.globalData.userId;
    const revision = this._profileRevision || 0;
    if (!userId) return;
    api.get('/api/user/profile').then((p) => {
      if (!p || String(p.userId) !== String(userId) || (this._profileRevision || 0) !== revision) return;
      this.setUserProfile(p, userId);
    }).catch(() => {});
  },
});
