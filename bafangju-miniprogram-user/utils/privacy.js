// 微信隐私授权（致命-5）：未同意前不登录、不调隐私接口。
// 机制：app.json 开 __usePrivacyCheck__ 后，调用隐私接口（wx.login/chooseMedia/
// chooseLocation/saveImageToPhotosAlbum/scanCode 等）前若用户未同意，基础库会回调
// wx.onNeedPrivacyAuthorization，须由页面上的隐私弹窗组件调 resolve 完成授权。
// 本模块保存待决 resolve 并通知已挂载的 privacy-popup 组件展示。
const AGREED_KEY = 'privacyAgreedAt';

let pendingResolve = null;
const listeners = [];

function notify(show) {
  listeners.slice().forEach((fn) => { try { fn(show); } catch (e) { /* ignore */ } });
}

/** 基础库回调：保存 resolve 并弹出隐私弹窗 */
function onNeed(resolve) {
  pendingResolve = resolve;
  notify(true);
}

/** 用户点击「同意并继续」（组件内 open-type=agreePrivacyAuthorization 按钮触发） */
function agree() {
  try { wx.setStorageSync(AGREED_KEY, Date.now()); } catch (e) { /* ignore */ }
  if (pendingResolve) {
    const r = pendingResolve;
    pendingResolve = null;
    r({ buttonId: 'agree' });
  }
  notify(false);
}

/** 用户点击「不同意」：拒绝本次隐私接口调用，不登录 */
function disagree() {
  if (pendingResolve) {
    const r = pendingResolve;
    pendingResolve = null;
    r({ buttonId: 'disagree' });
  }
  notify(false);
}

function subscribe(fn) {
  listeners.push(fn);
  return () => {
    const i = listeners.indexOf(fn);
    if (i >= 0) listeners.splice(i, 1);
  };
}

function hasAgreed() {
  try { return !!wx.getStorageSync(AGREED_KEY); } catch (e) { return false; }
}

/**
 * 是否还需隐私授权：优先问基础库 getPrivacySetting（权威），
 * 不可用时回落本地同意标记。回调 need=true 时不得登录/调隐私接口。
 */
function needAuthorization(cb) {
  if (hasAgreed()) { cb(false); return; }
  if (typeof wx.getPrivacySetting === 'function') {
    wx.getPrivacySetting({
      success: (res) => cb(!!res.needAuthorization),
      fail: () => cb(!hasAgreed()),
    });
    return;
  }
  cb(!hasAgreed());
}

module.exports = { onNeed, agree, disagree, subscribe, hasAgreed, needAuthorization };
