// 我的 · 拼多多配色（规范板推断）
// 数据：/api/orders/list（订单角标真实计数）、/api/messages（未读数）
// 导航修正：tabBar 页（首页/订单/阶梯优惠/我的）必须 switchTab；跨 tab 传参走 globalData
const api = require('../../utils/api');
const content = require('../../utils/content');
const mode = require('../../utils/mode');
const app = getApp();

// 系统占位昵称（「用户」+4 位派生码，与服务端 auth.isPlaceholderNickname 同一规则）：
// 命中时在昵称下方显示填入微信昵称的引导
const PLACEHOLDER_NICK = /^用户[0-9A-Za-z]{4}$/;

const MENU_DEFAULTS = {
  returns: '阶梯优惠与进度',
  rebuy: '常买商品（一键再买）',
  coupons: '我的券（联盟优惠）',
  address: '收货地址',
  dividend: '我的分红',
  promotion: '推广中心（邀请好友）',
  withdraw: '提现',
  messages: '消息中心',
  tasks: '签到与任务',
  rules: '规则说明',
  privacy: '隐私政策',
  terms: '用户协议',
};

function parseMenu(raw) {
  let configured;
  try {
    configured = JSON.parse(raw);
  } catch (e) {
    return {};
  }
  if (!configured || typeof configured !== 'object' || Array.isArray(configured)) return {};

  const menu = {};
  Object.keys(configured).forEach((key) => {
    const value = configured[key];
    if (Object.prototype.hasOwnProperty.call(MENU_DEFAULTS, key)
      && typeof value === 'string'
      && value.trim()
      && Array.from(value).length <= 12) menu[key] = value;
  });
  return menu;
}

Page({
  data: {
    downgrade: false,
    userId: '',
    nickname: '',
    showNickGuide: false, // 占位昵称引导（点昵称填入微信昵称）
    avatarUrl: '',
    unread: 0,
    level: null,
    counts: { pending: 0, receiving: 0, done: 0 },
    ct: {},
    menu: {},
    isMerchant: false, // 商家工作台登录态（分包 subpkg-merchant，独立账号体系）
    // 自营工作台（商品上传/维护）是正常经营能力：自营模式下仍保留入口；
    // 只有「入驻申请 / 附近商家 / 店铺街」等平台化入口才受 MERCHANT_ENTRIES_ENABLED 控制。
    showMerchantServices: mode.MERCHANT_WORKBENCH_ENABLED,
    filing: { icp: null, police: null }, // 备案信息（公安联网备案 / ICP），未配置则隐藏
  },
  onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) this.getTabBar().setData({ selected: 3 });
    this.setData({
      downgrade: app.globalData.downgrade,
      userId: app.globalData.userId,
      nickname: app.globalData.nickname || '未登录',
      showNickGuide: !!app.globalData.userId && PLACEHOLDER_NICK.test(app.globalData.nickname || ''),
      avatarUrl: app.globalData.userId ? (app.globalData.avatarUrl || '') : '',
      isMerchant: !!(wx.getStorageSync('merchantId') && wx.getStorageSync('merchant_token')),
    });
    this.loadCounts();
    this.loadUnread();
    this.loadLevel();
    this.loadFiling();
    content.ready().then(() => this.applyContent());
  },
  // 登录或资料请求晚于页面显示时，及时同步头像与昵称。
  applyUserProfile() {
    const userId = app.globalData.userId || '';
    const nickname = app.globalData.nickname || '未登录';
    this.setData({ userId, nickname, showNickGuide: !!userId && PLACEHOLDER_NICK.test(nickname), avatarUrl: userId ? (app.globalData.avatarUrl || '') : '' });
  },
  // 备案信息：这里展示的是网站 ICP / 公安联网备案号，不是微信自动展示的小程序备案号。
  // 后台留空时必须同步清空页面数据，避免后台撤号后本次页面会话仍残留旧号。
  loadFiling() {
    api.get('/api/filing').then((d) => {
      this.setData({
        filing: {
          icp: (d && d.icp) || null,
          police: (d && d.police) || null,
        },
      });
    }).catch(() => {
      // 接口异常时也不继续展示可能已失效的旧备案号。
      this.setData({ filing: { icp: null, police: null } });
    });
  },
  // 点击备案号：复制到剪贴板（小程序无法直接打开外部 http 链接，合规展示以备案号文字为准）
  copyFiling(e) {
    const no = e.currentTarget.dataset.no;
    if (!no) return;
    wx.setClipboardData({ data: String(no) });
  },
  // 后台配置了就用后台文案，未配置保留内置文案
  applyContent() {
    this.setData({
      ct: content.pick(['profile.compliance']),
      menu: parseMenu(content.text('profile.menu')),
    });
  },
  loadLevel() {
    api.get('/api/user/level').then((level) => this.setData({ level })).catch(() => {});
  },
  loadCounts() {
    api.get('/api/orders/list?userId=' + app.globalData.userId)
      .then((list) => {
        const all = list || [];
        this.setData({
          counts: {
            pending: all.filter((o) => o.status === 'pending_pay').length,
            receiving: all.filter((o) => o.status === 'paid' || o.status === 'shipped').length,
            done: all.filter((o) => o.status === 'done').length,
          },
        });
      })
      .catch(() => {});
  },
  loadUnread() {
    api.get('/api/messages?userId=' + app.globalData.userId)
      .then((d) => this.setData({ unread: d.unread || 0 }))
      .catch(() => {});
  },
  // tabBar 页跳转（跨 tab 传参走 globalData.ordersTab）
  goTab(e) {
    const url = e.currentTarget.dataset.url;
    wx.switchTab({ url });
  },
  // 订单宫格：跳订单 tab 并预选状态
  goOrders(e) {
    app.globalData.ordersTab = e.currentTarget.dataset.tab || 'all';
    wx.switchTab({ url: '/pages/orders/orders' });
  },
  goPage(e) {
    const url = e.currentTarget.dataset.url || '';
    if (!mode.MERCHANT_WORKBENCH_ENABLED && url.indexOf('/subpkg-merchant/') === 0) return;
    wx.navigateTo({ url });
  },
  // 商家工作台：已登录商家直达工作台，未登录去商家登录页（分包）
  goMerchant() {
    if (!mode.MERCHANT_WORKBENCH_ENABLED) return;
    const url = this.data.isMerchant
      ? '/subpkg-merchant/pages/index/index'
      : '/subpkg-merchant/pages/login/login';
    wx.navigateTo({ url });
  },
  goAddress() { wx.navigateTo({ url: '/pages/address/address' }); },
  goMessages() { wx.navigateTo({ url: '/pages/messages/messages' }); },
  goDividend() {
    // 降级时入口已隐藏（高-14），此处兜底直接返回，不再弹「维护中」
    if (this.data.downgrade) return;
    wx.navigateTo({ url: '/pages/dividend/dividend' });
  },
  goCoupons() { wx.navigateTo({ url: '/pages/coupons/coupons' }); },
  goAgreement(e) {
    const type = (e.currentTarget.dataset.type === 'terms') ? 'terms' : 'privacy';
    wx.navigateTo({ url: '/pages/agreement/agreement?type=' + type });
  },
  // 微信头像选择（open-type=chooseAvatar）：本地临时文件 → 上传公开素材目录 → 写回个人资料
  onChooseAvatar(e) {
    const filePath = (e.detail && e.detail.avatarUrl) || '';
    const userId = app.globalData.userId;
    if (!filePath || !userId) { if (filePath) wx.showToast({ title: '请先登录', icon: 'none' }); return; }
    wx.getFileSystemManager().readFile({
      filePath,
      encoding: 'base64',
      success: (r) => {
        wx.showLoading({ title: '上传中', mask: true });
        api.post('/api/upload', { dataBase64: r.data, ext: 'png', purpose: 'material' })
          .then((u) => api.post('/api/user/profile', { avatarUrl: u.url }))
          .then((p) => {
            // 防止上传过程中账号切换；仅保存当前账号的响应。
            if (String(app.globalData.userId) !== String(userId) || String(p.userId) !== String(userId)) return;
            app.setUserProfile(p, userId);
            this.applyUserProfile();
          })
          .catch((err) => wx.showToast({ title: (err && err.message) || '头像上传失败', icon: 'none' }))
          .then(() => wx.hideLoading());
      },
      fail: () => wx.showToast({ title: '读取头像失败', icon: 'none' }),
    });
  },
  noop() {},
  // 微信昵称填写（type=nickname）：失焦或确认后保存到个人资料，键盘上方支持一键选用微信昵称
  onNicknameBlur(e) {
    const val = String((e.detail && e.detail.value) || '').trim();
    if (!val || val === this.data.nickname || val === '未登录') return;
    if (!this.data.userId) return;
    api.post('/api/user/profile', { nickname: val })
      .then((p) => {
        const next = (p && p.nickname) || val;
        app.globalData.nickname = next;
        try { wx.setStorageSync('nickname', next); } catch (err) { /* ignore */ }
        this.setData({ nickname: next, showNickGuide: PLACEHOLDER_NICK.test(next) });
        wx.showToast({ title: '昵称已更新', icon: 'success' });
      })
      .catch((err) => {
        wx.showToast({ title: (err && err.message) || '昵称更新失败', icon: 'none' });
        this.setData({ nickname: app.globalData.nickname || this.data.nickname });
      });
  },
  copyId() {
    if (!this.data.userId) return;
    wx.setClipboardData({ data: String(this.data.userId) });
  },
  /** 只清本地用户会话；商家工作台是独立身份，不在这里退出 */
  clearUserSession() {
    try {
      wx.removeStorageSync('userToken');
      wx.removeStorageSync('userId');
      wx.removeStorageSync('avatarUrl');
      wx.removeStorageSync('avatarUserId');
    } catch (e) { /* ignore */ }
    app.globalData.userId = '';
    app.globalData.nickname = '';
    app.globalData.avatarUrl = '';
    app.globalData.token = '';
    this.setData({ userId: '', nickname: '未登录', showNickGuide: false, avatarUrl: '' });
  },
  logout() {
    wx.showModal({
      title: '退出登录',
      content: '退出后将清除本机用户登录状态；商家工作台登录态不受影响。',
      success: (r) => {
        if (!r.confirm) return;
        api.logout().then(() => {
          this.clearUserSession();
          wx.reLaunch({ url: '/pages/index/index' });
        });
      },
    });
  },
  /** 账号注销：先预检进行中订单/资金/提现，再二次确认；成功后旧 token 立即失效 */
  cancelAccount() {
    api.get('/api/user/account/cancellation-check').then((check) => {
      if (!check || !check.canCancel) {
        const list = ((check && check.blockers) || []).map((b) => '· ' + b.message).join('\n');
        wx.showModal({
          title: '暂不能注销',
          content: list || '账号状态暂不允许自助注销，请联系客服处理。',
          showCancel: false,
        });
        return;
      }
      wx.showModal({
        title: '确认注销账号',
        content: '注销后账号无法恢复，地址、消息和登录会话将被删除，头像昵称等资料将匿名化。订单、支付、退款等依法需留痕的记录会在匿名账号下保留。',
        confirmText: '确认注销',
        confirmColor: '#B02A30',
        success: (r) => {
          if (!r.confirm) return;
          api.post('/api/user/account/cancel', { confirm: true, reasonCode: 'privacy' })
            .then(() => {
              this.clearUserSession();
              wx.showModal({
                title: '账号已注销',
                content: '本机登录状态已清除。若需再次使用，可重新注册新账号。',
                showCancel: false,
                success: () => wx.reLaunch({ url: '/pages/index/index' }),
              });
            })
            .catch((err) => wx.showModal({
              title: '注销未完成',
              content: (err && err.message) || '请稍后重试或联系客服',
              showCancel: false,
            }));
        },
      });
    }).catch(() => wx.showToast({ title: '暂时无法检查注销条件', icon: 'none' }));
  },
});
