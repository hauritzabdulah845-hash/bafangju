// 微信隐私授权（致命-5）：未同意前不登录、不调隐私接口。
// 机制：app.json 开 __usePrivacyCheck__ 后，调用隐私接口（wx.login/chooseMedia/
// chooseLocation/saveImageToPhotosAlbum/scanCode 等）前若用户未同意，基础库会回调
// wx.onNeedPrivacyAuthorization，须由页面上的隐私弹窗组件调 resolve 完成授权。
// 本模块保存待决 resolve 并通知已挂载的 privacy-popup 组件展示。
const AGREED_KEY = 'privacyAgreedAt';

let pendingResolves = [];
const listeners = [];
let consentRequested = false;
let officialPending = false;
let officialCallbacks = [];

function notify(show) {
  listeners.slice().forEach((fn) => { try { fn(show); } catch (e) { /* ignore */ } });
}

/**
 * 基础库回调：保存 resolve 并弹出隐私弹窗。
 * 必须在 app.js 注册 wx.onNeedPrivacyAuthorization(onNeed)：注册后基础库
 * 不再自动弹官方弹窗，未 resolve 的隐私接口（chooseAvatar/chooseMedia/
 * wx.login 等）会一直挂起，表现为「点了没反应」——每个分支都必须 resolve。
 */
function onNeed(resolve) {
  if (!listeners.length) {
    // 当前页无自定义弹窗（如商家分包）：走微信官方弹窗，同意/拒绝都回 resolve
    if (typeof wx.requirePrivacyAuthorize === 'function') {
      wx.requirePrivacyAuthorize({
        success: () => resolve({ event: 'agree' }),
        fail: () => resolve({ event: 'disagree' }),
      });
    } else {
      resolve({ event: 'disagree' });
    }
    return;
  }
  pendingResolves.push(resolve);
  requestConsent();
}

/** 用户点击「同意并继续」（组件内 open-type=agreePrivacyAuthorization 按钮触发） */
function agree() {
  try { wx.setStorageSync(AGREED_KEY, Date.now()); } catch (e) { /* ignore */ }
  const pending = pendingResolves;
  pendingResolves = [];
  pending.forEach((r) => r({ buttonId: 'privacy-agree', event: 'agree' }));
  consentRequested = false;
  notify(false);
}

/** 用户点击「不同意」：拒绝本次隐私接口调用，不登录 */
function disagree() {
  const pending = pendingResolves;
  pendingResolves = [];
  pending.forEach((r) => r({ event: 'disagree' }));
  consentRequested = false;
  notify(false);
}

function requestConsent(onOfficialAgreement) {
  // 冷启动落在非 tab 页时无自定义组件，主动触发微信官方弹窗。
  if (!listeners.length && typeof wx.requirePrivacyAuthorize === 'function') {
    if (typeof onOfficialAgreement === 'function') officialCallbacks.push(onOfficialAgreement);
    if (officialPending) return;
    officialPending = true;
    wx.requirePrivacyAuthorize({
      success: () => {
        officialPending = false;
        consentRequested = false;
        const callbacks = officialCallbacks;
        officialCallbacks = [];
        callbacks.forEach((cb) => cb());
      },
      fail: () => { officialPending = false; officialCallbacks = []; consentRequested = true; notify(true); },
    });
    return;
  }
  consentRequested = true;
  notify(true);
}

function subscribe(fn) {
  listeners.push(fn);
  if (consentRequested) fn(true);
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
  if (typeof wx.getPrivacySetting === 'function') {
    wx.getPrivacySetting({
      success: (res) => cb(!!res.needAuthorization),
      fail: () => cb(true),
    });
    return;
  }
  cb(!hasAgreed());
}

module.exports = { onNeed, agree, disagree, subscribe, requestConsent, hasAgreed, needAuthorization };
