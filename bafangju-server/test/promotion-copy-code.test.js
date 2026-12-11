'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const pagePath = path.join(__dirname, '../../bafangju-miniprogram-user/pages/promotion/promotion.js');
const source = fs.readFileSync(pagePath, 'utf8');

function setup() {
  let page;
  const calls = { clipboard: [], toast: [] };
  const deps = {
    '../../utils/api': {},
    '../../utils/time': {},
    '../../utils/content': {},
  };
  vm.runInNewContext(source, {
    require: (id) => deps[id],
    getApp: () => ({ globalData: { userId: '12345' } }),
    Page: (x) => { page = x; },
    wx: {
      setClipboardData: (opts) => calls.clipboard.push(opts),
      showToast: (opts) => calls.toast.push(opts),
    },
    setTimeout,
  });
  page.data = { ...page.data };
  page.setData = (data) => Object.assign(page.data, data);
  return { page, calls };
}

test('profile 未就绪时不复制用户 ID 当邀请码', () => {
  const { page, calls } = setup();
  page.data.profile = null;
  page.copyCode();
  assert.equal(calls.clipboard.length, 0);
  assert.equal(calls.toast.length, 1);
  assert.match(calls.toast[0].title, /稍候/);
});

test('profile 就绪时复制真实邀请码', () => {
  const { page, calls } = setup();
  page.data.profile = { inviteCode: 'ABC123' };
  page.copyCode();
  assert.equal(calls.clipboard.length, 1);
  assert.equal(calls.clipboard[0].data, 'ABC123');
  assert.equal(calls.toast.length, 0);
});
