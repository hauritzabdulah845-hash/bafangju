'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const wxmp = require('../src/domain/wxmp');

test('微信手机号接口使用一次性 code，仅接受有效响应', async () => {
  const calls = [];
  const fakeFetch = async (url, opts) => {
    calls.push({ url, opts });
    if (url.includes('/cgi-bin/token')) return { json: async () => ({ access_token: 'test-access', expires_in: 7200 }) };
    return { ok: true, json: async () => ({ errcode: 0, phone_info: { purePhoneNumber: '13800138000', countryCode: '86' } }) };
  };
  const cfg = { appid: 'phone-test-app', secret: 'secret' };
  assert.deepEqual(await wxmp.exchangePhoneCode(cfg, 'one-time-code', fakeFetch), { phone: '13800138000', countryCode: '86' });
  assert.equal(JSON.parse(calls[1].opts.body).code, 'one-time-code');
  assert.match(calls[1].url, /wxa\/business\/getuserphonenumber/);
  await assert.rejects(wxmp.exchangePhoneCode(cfg, '', fakeFetch), /凭证/);
  await assert.rejects(wxmp.exchangePhoneCode(cfg, 'invalid', async () => ({ ok: true, json: async () => ({ errcode: 40029 }) })), /授权失败/);
});

test('手机号绑定使用服务端会话隔离、仅返回脱敏号码且拒绝伪造号码', async () => {
  process.env.BAFANGJU_DB_DRIVER = 'memory';
  const { app, db } = require('../src/server');
  const userAccount = require('../src/domain/userAccount');
  const a = db.users.insert({ nickname: 'a' });
  const b = db.users.insert({ nickname: 'b' });
  const ta = userAccount.createSession(db, a.id);
  const tb = userAccount.createSession(db, b.id);
  const original = wxmp.exchangePhoneCode;
  let called = 0;
  wxmp.exchangePhoneCode = async (_, code) => { called++; if (code !== 'valid') throw Error('invalid'); return { phone: '13800138000', countryCode: '86' }; };
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, token, body) => fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  try {
    assert.equal((await request('/api/user/phone-status')).status, 401);
    assert.equal((await request('/api/user/phone-authorize', ta, { phone: '13800138000' })).status, 400);
    assert.equal(called, 0);
    assert.equal((await request('/api/user/phone-authorize', ta, { code: 'bad' })).status, 503);
    assert.equal((await (await request('/api/user/phone-status', ta)).json()).authorized, false);
    const response = await request('/api/user/phone-authorize', ta, { code: 'valid', userId: b.id });
    assert.deepEqual(await response.json(), { authorized: true, maskedPhone: '138****8000' });
    assert.match(response.headers.get('cache-control'), /no-store/);
    assert.equal(db.userPhoneBindings.get(a.id).phone, '13800138000');
    assert.equal(db.userPhoneBindings.get(b.id), null);
    assert.deepEqual(await (await request('/api/user/phone-status', tb)).json(), { authorized: false, maskedPhone: '' });
    assert.ok(!JSON.stringify(db.auditLogs.slice(0)).includes('13800138000'));
  } finally {
    wxmp.exchangePhoneCode = original;
    await new Promise((resolve) => server.close(resolve));
  }
});
