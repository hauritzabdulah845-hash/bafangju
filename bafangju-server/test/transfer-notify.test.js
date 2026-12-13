'use strict';
/**
 * 转账结果回调验签回归（H3）：wechatTransferProvider.verifyTransferNotify
 * 复用 pay.verifySignedResource 的验签/防重放/解密链路；本文件夹具构造真实 RSA 报文。
 */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const transfer = require('../src/domain/transfer');

function fixture() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const apiV3Key = '0123456789abcdef0123456789abcdef';
  const cfg = {
    appid: 'a', mchid: 'm', serial: 's', privateKey: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
    platformCert: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    apiV3Key, platformSerial: 'PLAT01',
  };
  return { privateKey, apiV3Key, cfg };
}

function buildTransferNotify({ platformPrivateKey, apiV3Key, ts, serial, state = 'SUCCESS', outBillNo = 'TX_001', transferBillNo = 'WXBILL_001', eventType = 'TRANSFER.SUCCESS' }) {
  const nonce = 'transNonce12';
  const aad = 'transfer';
  const plain = JSON.stringify({ out_bill_no: outBillNo, transfer_bill_no: transferBillNo, state });
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(apiV3Key), Buffer.from(nonce));
  cipher.setAAD(Buffer.from(aad));
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const ciphertext = Buffer.concat([enc, cipher.getAuthTag()]).toString('base64');
  const rawBody = JSON.stringify({ event_type: eventType, resource: { ciphertext, nonce, associated_data: aad } });
  const headerNonce = 'hdrTransferNonce';
  const message = `${ts}\n${headerNonce}\n${rawBody}\n`;
  const signature = crypto.createSign('RSA-SHA256').update(message).sign(platformPrivateKey, 'base64');
  return {
    headers: {
      'wechatpay-timestamp': String(ts), 'wechatpay-nonce': headerNonce,
      'wechatpay-signature': signature, 'wechatpay-serial': serial,
    },
    rawBody,
  };
}

test('转账回调验签+解密：合法报文返回单号与状态', async () => {
  const { privateKey, apiV3Key, cfg } = fixture();
  const provider = transfer.wechatTransferProvider(cfg, async () => ({}));
  const ts = Math.floor(Date.now() / 1000);
  const notify = buildTransferNotify({ platformPrivateKey: privateKey, apiV3Key, ts, serial: 'PLAT01' });
  const r = await provider.verifyTransferNotify({ ...notify, now: ts * 1000 });
  assert.strictEqual(r.outBillNo, 'TX_001');
  assert.strictEqual(r.transferBillNo, 'WXBILL_001');
  assert.strictEqual(r.state, 'SUCCESS');
});

test('转账回调防重放：超出 5 分钟窗口拒绝', async () => {
  const { privateKey, apiV3Key, cfg } = fixture();
  const provider = transfer.wechatTransferProvider(cfg, async () => ({}));
  const ts = Math.floor(Date.now() / 1000) - 400;
  const notify = buildTransferNotify({ platformPrivateKey: privateKey, apiV3Key, ts, serial: 'PLAT01' });
  await assert.rejects(provider.verifyTransferNotify({ ...notify, now: ts * 1000 + 401000 }), /超出 5 分钟窗口|验签/);
});

test('转账回调序列号不匹配拒绝', async () => {
  const { privateKey, apiV3Key, cfg } = fixture();
  const provider = transfer.wechatTransferProvider(cfg, async () => ({}));
  const ts = Math.floor(Date.now() / 1000);
  const notify = buildTransferNotify({ platformPrivateKey: privateKey, apiV3Key, ts, serial: 'OTHER_SERIAL' });
  await assert.rejects(provider.verifyTransferNotify({ ...notify, now: ts * 1000 }), /序列号不匹配/);
});

test('非转账事件忽略（路由 ack，不触碰转账）', async () => {
  const { privateKey, apiV3Key, cfg } = fixture();
  const provider = transfer.wechatTransferProvider(cfg, async () => ({}));
  const ts = Math.floor(Date.now() / 1000);
  const notify = buildTransferNotify({ platformPrivateKey: privateKey, apiV3Key, ts, serial: 'PLAT01', eventType: 'TRANSACTION.SUCCESS' });
  const r = await provider.verifyTransferNotify({ ...notify, now: ts * 1000 });
  assert.strictEqual(r.ignored, true);
});

test('未配平台证书/密钥时明确拒绝（不作入账依据）', async () => {
  const cfg = { appid: 'a', mchid: 'm', serial: 's', privateKey: 'k', apiV3Key: 'x', platformCert: null };
  const provider = transfer.wechatTransferProvider(cfg, async () => ({}));
  await assert.rejects(provider.verifyTransferNotify({ headers: {}, rawBody: '{}' }), /验签尚未接入/);
});

test('中间态状态（ACCEPTED/WAIT_USER_CONFIRM/TRANSFERING）放行不拒绝', async () => {
  const { privateKey, apiV3Key, cfg } = fixture();
  const provider = transfer.wechatTransferProvider(cfg, async () => ({}));
  for (const state of ['ACCEPTED', 'WAIT_USER_CONFIRM', 'TRANSFERING']) {
    const ts = Math.floor(Date.now() / 1000);
    const notify = buildTransferNotify({ platformPrivateKey: privateKey, apiV3Key, ts, serial: 'PLAT01', state, eventType: `TRANSFER.${state}` });
    const r = await provider.verifyTransferNotify({ ...notify, now: ts * 1000 });
    assert.strictEqual(r.state, state);
  }
});

test('非法状态（白名单外）拒绝', async () => {
  const { privateKey, apiV3Key, cfg } = fixture();
  const provider = transfer.wechatTransferProvider(cfg, async () => ({}));
  const ts = Math.floor(Date.now() / 1000);
  const notify = buildTransferNotify({ platformPrivateKey: privateKey, apiV3Key, ts, serial: 'PLAT01', state: 'PENDING_X', eventType: 'TRANSFER.PENDING_X' });
  await assert.rejects(provider.verifyTransferNotify({ ...notify, now: ts * 1000 }), /非法|拒绝/);
});
