'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const file = path.join(__dirname, '../../bafangju-miniprogram-user/subpkg-merchant/pages/shop/shop.js');
const source = fs.readFileSync(file, 'utf8');
const flush = () => new Promise((resolve) => setImmediate(resolve));

function setup({ profile, upload } = {}) {
  const app = { globalData: { merchantId: 'm1' } };
  const notifications = [];
  const calls = [];
  let page, chooser, location, reader;
  const api = {
    BASE_URL: 'https://example.test',
    get: (url) => { calls.push({ method: 'GET', url }); return profile ? profile() : Promise.resolve({ coverUrl: '/uploads/old.jpg', address: '旧地址', lat: 30, lng: 110 }); },
    post: (url, body) => { calls.push({ method: 'POST', url, body }); return url === '/api/upload' && upload ? upload() : Promise.resolve(url === '/api/upload' ? { url: '/uploads/new.jpg', securityStatus: 'pass' } : { ok: true }); },
  };
  const wx = {
    chooseMedia: (opts) => { chooser = opts; },
    chooseLocation: (opts) => { location = opts; },
    getFileSystemManager: () => ({ readFile: (opts) => { reader = opts; } }),
    showLoading() {}, hideLoading() {}, navigateBack() {}, reLaunch() {},
    showToast: (opts) => notifications.push(opts),
    showModal: (opts) => notifications.push(opts),
  };
  const ctx = { require: () => api, getApp: () => app, Page: (p) => { page = p; }, wx, console, setTimeout: () => {} };
  vm.runInNewContext(source, ctx);
  page.data = { ...page.data };
  page.setData = (patch) => Object.assign(page.data, patch);
  return { page, app, calls, notifications, chooser: () => chooser, location: () => location, reader: () => reader };
}

test('地图与相册返回触发 onShow 时，门头照和其他未保存表单不被重新加载覆盖', async () => {
  const s = setup();
  await s.page.onShow();
  s.page.data.intro = '尚未保存的简介';
  s.page.chooseCover();
  s.chooser().success({ tempFiles: [{ tempFilePath: 'wxfile://new.jpg' }] });
  assert.equal(s.page.data.uploading, true);
  s.page.save();
  assert.equal(s.calls.filter((c) => c.url === '/api/merchant/shop').length, 0);
  s.reader().success({ data: 'encoded' });
  await flush();
  assert.equal(s.page.data.coverUrl, '/uploads/new.jpg');
  s.page.chooseLocation();
  s.location().success({ latitude: 22.6, longitude: 113.9, address: '新门店地址' });
  await s.page.onShow();
  assert.equal(s.calls.filter((c) => c.method === 'GET').length, 1);
  assert.equal(s.page.data.coverUrl, '/uploads/new.jpg');
  assert.equal(s.page.data.intro, '尚未保存的简介');
  assert.equal(s.page.data.address, '新门店地址');
  s.page.save();
  await flush();
  const body = s.calls.find((c) => c.url === '/api/merchant/shop').body;
  assert.equal(body.coverUrl, '/uploads/new.jpg');
  assert.equal(body.intro, '尚未保存的简介');
  assert.equal(body.lat, 22.6);
  assert.equal(body.address, '新门店地址');
});

test('图片待人工审核时明确提示；读取失败解锁并恢复原预览', async () => {
  const s = setup({ upload: () => Promise.resolve({ url: '/uploads/pending.jpg', securityStatus: 'review', warning: '素材需人工审核' }) });
  await s.page.onShow();
  s.page.chooseCover();
  s.chooser().success({ tempFiles: [{ tempFilePath: 'wxfile://new.jpg' }] });
  s.reader().success({ data: 'encoded' });
  await flush();
  assert.equal(s.page.data.coverUrl, '/uploads/pending.jpg');
  assert.ok(s.notifications.some((x) => x.title === '门头照待审核' && x.content === '素材需人工审核'));
  s.page.chooseCover();
  s.chooser().success({ tempFiles: [{ tempFilePath: 'wxfile://bad.jpg' }] });
  s.reader().fail();
  assert.equal(s.page.data.uploading, false);
  assert.equal(s.page.data.coverPreview, 'https://example.test/uploads/pending.jpg');
});

test('切换商家时重新加载，旧商家的迟到响应不能覆盖新商家', async () => {
  let first, second, n = 0;
  const s = setup({ profile: () => new Promise((resolve) => { if (++n === 1) first = resolve; else second = resolve; }) });
  const old = s.page.onShow();
  s.app.globalData.merchantId = 'm2';
  const current = s.page.onShow();
  second({ address: '新商家地址' }); await current;
  first({ address: '旧商家地址' }); await old;
  assert.equal(s.page.data.address, '新商家地址');
});
