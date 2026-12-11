// 推广中心：邀请码 / 分享 / 推广收益（合规：仅展示方案A记账结算收益，无"躺赚/返利"话术）
const api = require('../../utils/api');
const time = require('../../utils/time');
const content = require('../../utils/content');
const app = getApp();

Page({
  data: {
    profile: null,
    earnings: [],
    downgrade: false, // 降级审核模式：分享不带邀请参数（合规），此模式下分享不会产生邀请绑定
    shareRewards: [], // 分享奖励记录（好友绑定成功 +N 贡献值）
    withdrawYuan: '0.00',
    withdrawEnabled: false,
    limits: null,
    qrcode: null,
    qrLoading: true,
    ct: {},
  },
  onShow() {
    if (!app.globalData.userId) { setTimeout(() => this.onShow(), 600); return; }
    this.load();
    content.ready().then(() => this.applyContent());
  },
  // 后台配置了就用后台文案，未配置保留内置文案
  applyContent() {
    this.setData({ ct: content.pick(['promotion.note']) });
  },
  load() {
    const userId = app.globalData.userId;
    this.setData({ downgrade: !!app.globalData.downgrade });
    api.get('/api/user/promotion/profile?userId=' + userId).then((p) => this.setData({
      profile: p,
      withdrawYuan: api.fen2yuan(p.balanceFen),
      withdrawEnabled: p.withdrawEnabled,
    }));
    // 提现限额读服务端开关（拒审根因修复：不再写死金额，后台改开关后文案不失实）
    this.setData({ limits: null });
    api.get('/api/user/withdraw/status?userId=' + userId).then((s) => this.setData({
      limits: s.limits ? { perTxn: api.fen2yuan(s.limits.perTxnFen), daily: api.fen2yuan(s.limits.dailyFen), min: api.fen2yuan(s.limits.minFen) } : null,
    })).catch(() => {});
    api.get('/api/user/promotion/earnings?userId=' + userId).then((d) => this.setData({
      // timeText 为本地可读时间；原始 ts 字段保持服务端原值不动
      earnings: (d.flows || []).map((f) => ({ ...f, yuan: f.yuan, text: f.status === 'balance' ? '已到账' : '待结算', timeText: time.formatTime(f.ts) })),
    }));
    // 分享奖励记录：好友点开分享并绑定成功后，这里会出现一条 +N 贡献值记录
    api.get('/api/user/promotion/share-rewards?userId=' + userId).then((list) => this.setData({
      shareRewards: (list || []).map((f) => ({ ...f, timeText: time.formatTime(f.ts) })),
    })).catch(() => {});
    // 小程序码：服务端已配置 AppID/Secret 时返回真实码（url + base64），否则 devMode 占位
    this.setData({ qrLoading: true });
    api.get('/api/user/promotion/qrcode?userId=' + userId)
      .then((q) => this.setData({
        qrcode: { ...q, fullUrl: q.url ? api.BASE_URL + q.url : '' },
        qrLoading: false,
      }))
      .catch(() => this.setData({ qrLoading: false }));
  },
  // 预览小程序码（可长按保存/转发）
  previewQr() {
    const q = this.data.qrcode;
    if (!q || q.devMode) return;
    wx.previewImage({ urls: [q.fullUrl || ('data:image/png;base64,' + q.base64)] });
  },
  // 保存小程序码到相册：base64 写本地文件 → saveImageToPhotosAlbum（首次需授权）
  saveQr() {
    const q = this.data.qrcode;
    if (!q || q.devMode) {
      return wx.showToast({ title: '小程序码暂未生成，可复制邀请码分享', icon: 'none', duration: 2500 });
    }
    const write = () => {
      const filePath = `${wx.env.USER_DATA_PATH}/invite_qr_${Date.now()}.png`;
      wx.getFileSystemManager().writeFile({
        filePath, data: q.base64, encoding: 'base64',
        success: () => wx.saveImageToPhotosAlbum({
          filePath,
          success: () => wx.showToast({ title: '已保存到相册', icon: 'success' }),
          fail: (e) => wx.showToast({ title: '保存失败：' + (e.errMsg || ''), icon: 'none' }),
        }),
        fail: (e) => wx.showToast({ title: '图片生成失败：' + (e.errMsg || ''), icon: 'none' }),
      });
    };
    wx.getSetting({
      success: (s) => {
        if (s.authSetting['scope.writePhotosAlbum'] === false) {
          // 曾拒绝过：引导到设置页开启，而不是反复弹授权
          wx.showModal({
            title: '需要相册权限', content: '保存小程序码需允许保存到相册，是否去设置开启？',
            success: (r) => { if (r.confirm) wx.openSetting(); },
          });
          return;
        }
        write();
      },
      fail: write,
    });
  },
  // 降级模式分享不带推广参数（auditDowngrade 生效时不推广）
  onShareAppMessage() {
    if (app.globalData.downgrade || !app.globalData.userId) return { title: '八方聚共享平台', path: '/pages/index/index' };
    return {
      title: '八方聚共享平台 · 阶梯优惠商城',
      path: '/pages/index/index?inviter=' + app.globalData.userId,
    };
  },
  copyCode() {
    const code = this.data.profile && this.data.profile.inviteCode;
    if (!code) {
      wx.showToast({ title: '邀请码加载中，请稍候', icon: 'none' });
      return;
    }
    wx.setClipboardData({ data: code });
  },
  onBindCodeInput(e) { this.setData({ bindCodeInput: e.detail.value }); },
  submitBindCode() {
    if (this.data.bindingCode) return;
    const code = String(this.data.bindCodeInput || '').trim();
    if (!code) return wx.showToast({ title: '请输入好友邀请码', icon: 'none' });
    this.setData({ bindingCode: true });
    api.post('/api/user/bind-referral', { userId: app.globalData.userId, inviterCode: code })
      .then(() => {
        wx.showToast({ title: '绑定成功', icon: 'success' });
        this.setData({ bindCodeInput: '', 'profile.hasInviter': true });
      })
      .catch((e) => wx.showToast({ title: (e && e.message) || '绑定失败', icon: 'none' }))
      .finally(() => this.setData({ bindingCode: false }));
  },
  goTeam() { wx.navigateTo({ url: '/pages/team/team' }); },
  goWithdraw() {
    wx.navigateTo({ url: '/pages/withdraw/withdraw' });
  },
});
