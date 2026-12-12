'use strict';
/**
 * 商家转账 live 通道就绪自检 + 通道状态通知就绪细节（第二轮运维补强）：
 * - checkLiveReadiness：wechat 模式下缺平台证书/HTTPS notify_url 时告警，非 wechat 不告警；
 * - transferChannelStatus 暴露 notifyUrlConfigured / platformCertReady / notifyVerificationReady。
 */
const test = require('node:test');
const assert = require('node:assert');
const transfer = require('../src/domain/transfer');

const VALID_ENV = {
  NODE_ENV: 'production',
  WX_APPID: 'wxa', WX_MCHID: 'm', WX_MERCHANT_SERIAL: 's',
  WX_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----',
  WX_APIV3_KEY: '0123456789abcdef0123456789abcdef',
  WX_PLATFORM_CERT: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----',
};

test('checkLiveReadiness：wechat 模式 + 完整回调材料 → ok', () => {
  const r = transfer.checkLiveReadiness({ ...VALID_ENV, WX_TRANSFER_NOTIFY_URL: 'https://bfjzs.com/api/payment/notify-transfer' });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.problems, []);
});

test('checkLiveReadiness：wechat 模式 + 缺平台证书 → 告警（回调无法验签）', () => {
  const env = { ...VALID_ENV };
  delete env.WX_PLATFORM_CERT;
  const r = transfer.checkLiveReadiness({ ...env, WX_TRANSFER_NOTIFY_URL: 'https://bfjzs.com/api/payment/notify-transfer' });
  assert.strictEqual(r.ok, false);
  assert.ok(r.problems.some((p) => p.includes('WX_PLATFORM_CERT')));
});

test('checkLiveReadiness：notify_url 非 HTTPS → 告警', () => {
  const r = transfer.checkLiveReadiness({ ...VALID_ENV, WX_TRANSFER_NOTIFY_URL: 'http://bfjzs.com/notify' });
  assert.strictEqual(r.ok, false);
  assert.ok(r.problems.some((p) => p.includes('HTTPS')));
});

test('checkLiveReadiness：未配置 notify_url 属于正常（查单兜底），不告警', () => {
  const r = transfer.checkLiveReadiness({ ...VALID_ENV });
  assert.strictEqual(r.ok, true);
});

test('checkLiveReadiness：mock/未配置模式不告警（守卫单独拦截）', () => {
  assert.strictEqual(transfer.checkLiveReadiness({ NODE_ENV: 'development', WX_TRANSFER_MOCK: '1' }).ok, true);
  const r = transfer.checkLiveReadiness({ NODE_ENV: 'production' });
  assert.strictEqual(r.ok, true); // unconfigured 不在 readiness 内要求（启动守卫已拦）
});

test('transferChannelStatus：回调就绪细节反映 notify_url / 平台证书是否就绪', () => {
  const withNotify = transfer.transferChannelStatus({ ...VALID_ENV, WX_TRANSFER_NOTIFY_URL: 'https://bfjzs.com/api/payment/notify-transfer' });
  assert.strictEqual(withNotify.mode, 'wechat');
  assert.strictEqual(withNotify.notifyUrlConfigured, true);
  assert.strictEqual(withNotify.platformCertReady, true);
  assert.strictEqual(withNotify.notifyVerificationReady, true);

  const noCert = transfer.transferChannelStatus((() => { const e = { ...VALID_ENV, WX_TRANSFER_NOTIFY_URL: 'https://a.b/notify-transfer' }; delete e.WX_PLATFORM_CERT; return e; })());
  assert.strictEqual(noCert.notifyUrlConfigured, true);
  assert.strictEqual(noCert.platformCertReady, false);
  assert.strictEqual(noCert.notifyVerificationReady, false);

  const noNotify = transfer.transferChannelStatus({ ...VALID_ENV });
  assert.strictEqual(noNotify.notifyUrlConfigured, false);
  assert.strictEqual(noNotify.notifyVerificationReady, true); // 材料齐备，验签能力就位（只是未投递）
});
