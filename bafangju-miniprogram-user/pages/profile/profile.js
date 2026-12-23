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
    userId: '',
    nickname: '',
    showNickGuide: false, // 占位昵称引导（点昵称填入微信昵称）
    avatarUrl: '',
    teamSharing: null, teamSharingBusy: false, teamSharingError: '',
    teamPhone: null, teamPhoneInput: '', teamPhoneBusy: false, teamPhoneError: '',
    unread: 0,
    level: null,
    counts: { pending: 0, receiving: 0, done: 0 },
    ct: {},
    menu: {},
    isMerchant: false, // 电商商家工作台登录态
    isLocalMerchant: false, // 本地生活商户登录态，使用 localMerchantToken 独立存储
    // 自营工作台（商品上传/维护）是正常经营能力：自营模式下仍保留入口；
    // 只有「入驻申请 / 附近商家 / 店铺街」等平台化入口才受 MERCHANT_ENTRIES_ENABLED 控制。
    showMerchantServices: mode.MERCHANT_WORKBENCH_ENABLED,
    filing: { icp: null, police: null }, // 备案信息（公安联网备案 / ICP），未配置则隐藏
  },
  onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) this.getTabBar().setData({ selected: 3 });
    this.setData({
      userId: app.globalData.userId,
      nickname: app.globalData.nickname || '未登录',
      showNickGuide: !!app.globalData.userId && PLACEHOLDER_NICK.test(app.globalData.nickname || ''),
      avatarUrl: app.globalData.userId ? (app.globalData.avatarUrl || '') : '',
      isMerchant: !!(wx.getStorageSync('merchantId') && wx.getStorageSync('merchant_token')),
      isLocalMerchant: !!(wx.getStorageSync('localMerchantId') && wx.getStorageSync('localMerchantToken')),
    });
    this.loadTeamSharing();
    this.loadTeamPhone();
    // 每次进「我的」以服务端资料为准同步昵称/头像（私有头像由 app 带会话下载并防账号切换）
    if (app.loadProfile) app.loadProfile();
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
    const previousUserId = this.data.userId;
    this.setData({ userId, nickname, showNickGuide: !!userId && PLACEHOLDER_NICK.test(nickname), avatarUrl: userId ? (app.globalData.avatarUrl || '') : '' });
    if (String(previousUserId || '') !== String(userId)) { this.setData({ teamSharing: null, teamPhone: null, teamPhoneInput: '' }); this.loadTeamSharing(); this.loadTeamPhone(); }
  },
  // 单独授权：只向当前确认的直接邀请人分享，可随时撤回。
  loadTeamSharing() {
    const version = this._teamSharingVersion = (this._teamSharingVersion || 0) + 1;
    this.setData({ teamSharing: null });
    const uid = app.globalData.userId;
    if (!uid) { this.setData({ teamSharing: null, teamSharingError: '', teamPhone: null, teamPhoneInput: '', teamPhoneError: '' }); return; }
    api.get('/api/user/team-profile-sharing').then((info) => {
      if (String(app.globalData.userId) === String(uid) && this._teamSharingVersion === version) this.setData({ teamSharing: info, teamSharingError: '' });
    }).catch(() => {
      if (String(app.globalData.userId) === String(uid) && this._teamSharingVersion === version) this.setData({ teamSharing: null, teamSharingError: '分享设置加载失败，请重新进入页面' });
    });
  },
  changeTeamSharing() {
    const info = this.data.teamSharing;
    const uid = app.globalData.userId;
    if (!uid || !info || this.data.teamSharingBusy) return;
    if (info.enabled) { this.saveTeamSharing(false, info.inviterId, info.bindingAt, uid); return; }
    if (!info.inviterId) { wx.showModal({ title: '暂不能开启', content: '尚未绑定直接邀请人，绑定后可自主选择是否分享。', showCancel: false }); return; }
    wx.showModal({
      title: '确认向直接邀请人分享资料？',
      content: `开启后，直接邀请人 ${info.inviterName || '用户'}（ID：${info.inviterId}）可在团队列表看到你现在及以后填写的姓名、头像和昵称，用于识别团队成员；此项授权不包括手机号，手机号需另行选择分享。不会展示证件号或地址。你可随时关闭，关闭后不再向邀请人提供资料；已保存的内容无法收回，历史公开链接或外部缓存可能仍存在。不开启不影响其他功能。`,
      confirmText: '同意分享', cancelText: '暂不分享',
      success: (r) => { if (r.confirm && String(app.globalData.userId) === String(uid)) this.saveTeamSharing(true, info.inviterId, info.bindingAt, uid); },
    });
  },
  saveTeamSharing(enabled, inviterId, bindingAt, uid) {
    this._teamSharingVersion = (this._teamSharingVersion || 0) + 1;
    this.setData({ teamSharingBusy: true });
    api.post('/api/user/team-profile-sharing', { enabled, inviterId, bindingAt, expectedUserId: String(uid), consentVersion: 'team-profile-share-1' }).then((info) => {
      if (String(app.globalData.userId) !== String(uid)) return;
      this.setData({ teamSharing: info, teamSharingError: '' });
      wx.showToast({ title: enabled ? '已开启分享' : '已关闭分享', icon: 'success' });
    }).catch((e) => {
      if (String(app.globalData.userId) !== String(uid)) return;
      wx.showModal({ title: '设置未完成', content: (e && e.message) || '请稍后重试', showCancel: false });
      this.loadTeamSharing();
    }).then(() => this.setData({ teamSharingBusy: false }));
  },
  // 手机号必须由本人独立填写并单独同意；不从其他资料自动读取。
  loadTeamPhone() {
    const version = this._teamPhoneVersion = (this._teamPhoneVersion || 0) + 1;
    this.setData({ teamPhone: null, teamPhoneInput: '' });
    const uid = app.globalData.userId;
    if (!uid) { this.setData({ teamPhoneError: '' }); return; }
    api.get('/api/user/team-contact-sharing').then((info) => {
      if (String(app.globalData.userId) === String(uid) && this._teamPhoneVersion === version) {
        this.setData({ teamPhone: info, teamPhoneInput: info.phone || '', teamPhoneError: '' });
      }
    }).catch(() => {
      if (String(app.globalData.userId) === String(uid) && this._teamPhoneVersion === version) this.setData({ teamPhone: null, teamPhoneError: '手机号设置加载失败，请重新进入页面' });
    });
  },
  onTeamPhoneInput(e) { this.setData({ teamPhoneInput: String((e.detail && e.detail.value) || '').trim() }); },
  confirmTeamPhone() {
    const info = this.data.teamPhone;
    const uid = app.globalData.userId;
    const phone = String(this.data.teamPhoneInput || '').trim();
    if (!uid || !info || this.data.teamPhoneBusy) return;
    if (!info.inviterId) { wx.showModal({ title: '暂不能开启', content: '尚未绑定直接邀请人，绑定后可自主选择是否分享。', showCancel: false }); return; }
    if (!/^1[3-9]\d{9}$/.test(phone)) { wx.showModal({ title: '手机号格式不正确', content: '请填写中国大陆 11 位手机号；本功能不验证号码归属。', showCancel: false }); return; }
    wx.showModal({
      title: '确认单独分享手机号？',
      content: `同意后，直接邀请人 ${info.inviterName || '用户'}（ID：${info.inviterId}）可在团队列表看到你填写的手机号 ${phone}，用于联系你。号码未验证；你可随时关闭并删除平台保存的该号码，但无法收回对方已保存的信息。不同意不影响其他功能。`,
      confirmText: '同意分享', cancelText: '暂不分享',
      success: (r) => { if (r.confirm && String(app.globalData.userId) === String(uid)) this.saveTeamPhone(true, info, uid, phone); },
    });
  },
  revokeTeamPhone() {
    const info = this.data.teamPhone; const uid = app.globalData.userId;
    if (!uid || !info || (!info.enabled && !info.hasStoredPhone) || this.data.teamPhoneBusy) return;
    this.saveTeamPhone(false, info, uid, '');
  },
  saveTeamPhone(enabled, info, uid, phone) {
    this._teamPhoneVersion = (this._teamPhoneVersion || 0) + 1;
    this.setData({ teamPhoneBusy: true });
    api.post('/api/user/team-contact-sharing', {
      enabled, inviterId: info.inviterId, bindingAt: info.bindingAt, expectedUserId: String(uid),
      consentVersion: 'team-contact-share-1', ...(enabled ? { phone } : {}),
    }).then((result) => {
      if (String(app.globalData.userId) !== String(uid)) return;
      this.setData({ teamPhone: result, teamPhoneInput: result.phone || '', teamPhoneError: '' });
      wx.showToast({ title: enabled ? '已开启分享' : '已关闭并删除', icon: 'success' });
    }).catch((e) => {
      if (String(app.globalData.userId) !== String(uid)) return;
      wx.showModal({ title: '设置未完成', content: (e && e.message) || '请稍后重试', showCancel: false });
      this.loadTeamPhone();
    }).then(() => this.setData({ teamPhoneBusy: false }));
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
  goLocalMerchant() {
    wx.navigateTo({ url: this.data.isLocalMerchant
      ? '/subpkg-local/pages/profile/profile'
      : '/subpkg-local/pages/login/login' });
  },
  goAddress() { wx.navigateTo({ url: '/pages/address/address' }); },
  goMessages() { wx.navigateTo({ url: '/pages/messages/messages' }); },
  goDividend() {
    wx.navigateTo({ url: '/pages/dividend/dividend' });
  },
  goCoupons() { wx.navigateTo({ url: '/pages/coupons/coupons' }); },
  goAgreement(e) {
    const type = (e.currentTarget.dataset.type === 'terms') ? 'terms' : 'privacy';
    wx.navigateTo({ url: '/pages/agreement/agreement?type=' + type });
  },
  // 选择头像后先压缩，再上传私有目录；账号变化时不得提交或覆盖其他账号。
  // 必须先压缩：chooseAvatar 原图常超过微信图片安全检测 1MB 上限，未压缩易进待审导致头像改不了。
  onChooseAvatar(e) {
    const filePath = (e.detail && e.detail.avatarUrl) || '';
    if (!filePath) { this.offerAlbumFallback('没有拿到头像图片'); return; }
    this.uploadAvatarFile(filePath);
  },
  // chooseAvatar 被微信拦截（如隐私指引未声明收集头像）时 open-type 失败走这里，
  // 不许静默：说明原因并给相册选图兜底
  onChooseAvatarError(e) {
    const msg = (e && e.detail && e.detail.errMsg) || '';
    this.offerAlbumFallback(/privacy|authorize|auth/i.test(msg) ? '微信未放行头像选择' : '头像选择未能打开');
  },
  offerAlbumFallback(reason) {
    if (!app.globalData.userId) { wx.showToast({ title: '请先登录', icon: 'none' }); return; }
    wx.showModal({
      title: '换头像',
      content: `${reason}，可以改从相册选一张图片作头像。`,
      confirmText: '从相册选图',
      cancelText: '取消',
      success: (r) => { if (r.confirm) this.chooseAvatarFromAlbum(); },
    });
  },
  // 兜底选图：与 chooseAvatar 同一压缩上传链路；失败一律中文提示不静默
  chooseAvatarFromAlbum() {
    if (!app.globalData.userId) { wx.showToast({ title: '请先登录', icon: 'none' }); return; }
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      success: (r) => {
        const file = r.tempFiles && r.tempFiles[0];
        if (file && file.tempFilePath) this.uploadAvatarFile(file.tempFilePath);
        else wx.showToast({ title: '未选择图片，请重试', icon: 'none' });
      },
      fail: (err) => {
        const msg = (err && err.errMsg) || '';
        if (/cancel/i.test(msg)) return; // 用户主动取消不打扰
        wx.showToast({
          title: /privacy|authorize|auth/i.test(msg) ? '需同意隐私政策后才能选图' : '选图失败，请重试',
          icon: 'none',
        });
      },
    });
  },
  uploadAvatarFile(filePath) {
    const userId = app.globalData.userId;
    if (!userId) { wx.showToast({ title: '请先登录', icon: 'none' }); return; }
    const upload = (path) => {
      wx.getFileSystemManager().readFile({
        filePath: path,
        encoding: 'base64',
        success: (r) => {
          wx.showLoading({ title: '上传中', mask: true });
          api.post('/api/upload', { dataBase64: r.data, ext: 'jpg', purpose: 'avatar', expectedUserId: String(userId) })
            .then((u) => {
              if (String(app.globalData.userId) !== String(userId)) throw new Error('账号已变化，请重新选择头像');
              return api.post('/api/user/profile', { avatarUrl: u.url, expectedUserId: String(userId) });
            })
            .then((p) => {
              if (String(app.globalData.userId) !== String(userId) || String(p.userId) !== String(userId)) return;
              app.setUserProfile(p, userId);
              this.applyUserProfile();
              wx.showToast({ title: '头像已更新', icon: 'success' });
            })
            .catch((err) => wx.showToast({ title: (err && err.message) || '头像上传失败', icon: 'none' }))
            .then(() => wx.hideLoading());
        },
        fail: () => wx.showToast({ title: '读取头像失败', icon: 'none' }),
      });
    };
    wx.compressImage({
      src: filePath,
      quality: 80,
      compressedWidth: 400,
      success: (r) => upload(r.tempFilePath || filePath),
      fail: () => upload(filePath),
    });
  },
  // 头像加载失败（文件被清理/网络异常）：回落默认图标，不留破图
  onAvatarError() {
    if (this.data.avatarUrl) this.setData({ avatarUrl: '' });
  },
  noop() {},
  // 微信昵称填写（type=nickname）：失焦或确认后保存到个人资料，键盘上方支持一键选用微信昵称
  onNicknameBlur(e) {
    const val = String((e.detail && e.detail.value) || '').trim();
    if (!val || val === this.data.nickname || val === '未登录') return;
    if (!this.data.userId) return;
    const userId = String(this.data.userId);
    api.post('/api/user/profile', { nickname: val, expectedUserId: userId })
      .then((p) => {
        if (String(app.globalData.userId) !== userId || String(p.userId) !== userId) return;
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
    this.setData({ userId: '', nickname: '未登录', showNickGuide: false, avatarUrl: '', teamSharing: null, teamSharingError: '', teamPhone: null, teamPhoneInput: '', teamPhoneError: '' });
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
