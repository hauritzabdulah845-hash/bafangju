'use strict';
/**
 * 内容安全回归（P0-4）：
 * - 文本：生产走微信 msg_sec_check，风险/异常分别拦截；开发可用本地违禁词闭环；
 * - 图片：生产走微信 img_sec_check，87014 判风险，接口异常不放行；
 * - 素材引用：生产必须有通过/人工放行记录，待审素材仅在业务允许的复核链路放行；
 * - 写接口：用户昵称、商家商品等公开 UGC 必须服务端拦截，不能只靠前端。
 */
process.env.BAFANGJU_DB_DRIVER = 'memory';
process.env.ADMIN_PASSWORD = 'ContentSec2026x';
process.env.NODE_ENV = 'development';

const test = require('node:test');
const assert = require('node:assert');
const { app, db } = require('../src/server');
const contentSecurity = require('../src/domain/contentSecurity');
const merchantDomain = require('../src/domain/merchant');
const catalog = require('../src/domain/catalog');

const realFetch = globalThis.fetch;

function mockWechat({ textSuggest = 'pass', imageErrcode = 0 } = {}) {
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/cgi-bin/token')) {
      return Response.json({ access_token: 'content-token', expires_in: 7200 });
    }
    if (u.includes('/wxa/msg_sec_check')) {
      return Response.json({ errcode: 0, errmsg: 'ok', result: { suggest: textSuggest, label: textSuggest === 'risky' ? 20001 : 100 } });
    }
    if (u.includes('/wxa/img_sec_check')) {
      return Response.json(imageErrcode ? { errcode: imageErrcode, errmsg: 'risky content' } : { errcode: 0, errmsg: 'ok' });
    }
    return realFetch(url, opts);
  };
}

async function withServer(fn) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body, token) => {
    const r = await fetch(base + path, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: 'Bearer ' + token } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json().catch(() => ({})) };
  };
  try { await fn({ call }); } finally { await new Promise((resolve) => server.close(resolve)); }
}

function useWechatConfig(appid) {
  db.switches.set('wxmp', { appid, secret: 'content-secret' });
}

test('文本安全：开发环境本地违禁词命中即拒绝，并留审核记录', async () => {
  const old = process.env.CONTENT_SECURITY_BLOCK_WORDS;
  try {
    process.env.NODE_ENV = 'development';
    db.switches.set('contentSecurityBlockWords', '违禁词,垃圾广告');
    await assert.rejects(
      () => contentSecurity.assertText(db, { content: '这里有违禁词内容', targetType: 'test' }),
      (e) => e.code === 'CONTENT_REJECTED',
    );
    const row = db.contentReviews.where((r) => r.targetType === 'test').slice(-1)[0];
    assert.ok(row, '应写入内容安全审核记录');
    assert.strictEqual(row.status, 'risky');
    assert.strictEqual(row.provider, 'local');
  } finally {
    db.switches.delete('contentSecurityBlockWords');
    if (old === undefined) delete process.env.CONTENT_SECURITY_BLOCK_WORDS;
    else process.env.CONTENT_SECURITY_BLOCK_WORDS = old;
  }
});

test('文本安全：生产微信 msg_sec_check risky 拦截，接口异常进入待审不放行', async () => {
  const oldEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    useWechatConfig('wx-content-text-risky');
    mockWechat({ textSuggest: 'risky' });
    const risky = await contentSecurity.checkText(db, { content: '疑似违规文本', scene: 2, openid: 'openid-risky' });
    assert.strictEqual(risky.status, 'risky');
    assert.strictEqual(risky.provider, 'wechat');

    useWechatConfig('wx-content-text-error');
    globalThis.fetch = async () => { throw new Error('network down'); };
    const pending = await contentSecurity.checkText(db, { content: '接口异常文本', scene: 2, openid: 'openid-error' });
    assert.strictEqual(pending.status, 'review');
    assert.match(pending.error, /network down/);
    await assert.rejects(
      () => contentSecurity.assertText(db, { content: '接口异常文本', scene: 2 }),
      (e) => e.code === 'CONTENT_REVIEW_PENDING',
    );
  } finally {
    globalThis.fetch = realFetch;
    process.env.NODE_ENV = oldEnv;
  }
});

test('图片安全：img_sec_check 87014 判风险，errcode=0 才放行', async () => {
  const oldEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'development';
    useWechatConfig('wx-content-image-risky');
    mockWechat({ imageErrcode: 87014 });
    const risky = await contentSecurity.checkImage(db, {
      buffer: Buffer.alloc(256, 1), mime: 'image/png', mediaUrl: '/uploads/risky.png',
      forceProvider: 'wechat',
    });
    assert.strictEqual(risky.status, 'risky');

    useWechatConfig('wx-content-image-pass');
    mockWechat({ imageErrcode: 0 });
    const pass = await contentSecurity.checkImage(db, {
      buffer: Buffer.alloc(256, 1), mime: 'image/png', mediaUrl: '/uploads/pass.png',
      forceProvider: 'wechat',
    });
    assert.strictEqual(pass.status, 'pass');
  } finally {
    globalThis.fetch = realFetch;
    process.env.NODE_ENV = oldEnv;
  }
});

test('素材引用：生产无检测记录/待审均拒绝，允许待审链路可入计划，放行后可用', () => {
  const oldEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    assert.throws(
      () => contentSecurity.assertMediaUrl(db, { url: '/uploads/missing.png' }),
      (e) => e.code === 'CONTENT_REVIEW_PENDING',
    );
    const pending = db.contentReviews.insert({
      kind: 'video', mediaUrl: '/uploads/pending.mp4', status: 'review', provider: 'manual',
    });
    assert.throws(
      () => contentSecurity.assertMediaUrl(db, { url: '/uploads/pending.mp4', kind: 'video' }),
      (e) => e.code === 'CONTENT_REVIEW_PENDING',
    );
    assert.strictEqual(
      contentSecurity.assertMediaUrl(db, { url: '/uploads/pending.mp4', kind: 'video', allowReview: true }).status,
      'review',
    );
    db.contentReviews.update(pending.id, { status: 'approved' });
    assert.strictEqual(
      contentSecurity.assertMediaUrl(db, { url: '/uploads/pending.mp4', kind: 'video' }).status,
      'approved',
    );
    db.contentReviews.insert({ kind: 'image', mediaUrl: '/uploads/bad.png', status: 'risky', provider: 'wechat' });
    assert.throws(
      () => contentSecurity.assertMediaUrl(db, { url: '/uploads/bad.png' }),
      (e) => e.code === 'CONTENT_REJECTED',
    );
  } finally {
    process.env.NODE_ENV = oldEnv;
  }
});

test('用户资料写接口：违禁昵称服务端 422，正常昵称可保存', async () => {
  const oldEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'development';
    db.switches.delete('wxmp');
    db.switches.set('contentSecurityBlockWords', '违规昵称');
    await withServer(async ({ call }) => {
      const login = await call('POST', '/api/user/login', { deviceId: 'content-profile-device' });
      assert.strictEqual(login.status, 200, JSON.stringify(login.data));
      const token = login.data.token;
      const bad = await call('POST', '/api/user/profile', { nickname: '我的违规昵称' }, token);
      assert.strictEqual(bad.status, 422, JSON.stringify(bad.data));
      assert.strictEqual(bad.data.code, 'CONTENT_REJECTED');
      const ok = await call('POST', '/api/user/profile', { nickname: '正常居民' }, token);
      assert.strictEqual(ok.status, 200, JSON.stringify(ok.data));
      assert.strictEqual(ok.data.nickname, '正常居民');
    });
  } finally {
    db.switches.delete('contentSecurityBlockWords');
    process.env.NODE_ENV = oldEnv;
  }
});

test('商家商品写接口：生产缺素材安全记录拒绝，放行后可提交待审', async () => {
  const oldEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    useWechatConfig('wx-content-product');
    mockWechat({ textSuggest: 'pass' });
    const created = merchantDomain.adminCreateMerchant(db, {
      name: '内容安全商品商家', username: 'content_product_merchant', operator: 'test',
    });
    db.merchants.update(created.merchant.id, { mustChangePassword: false });
    const token = db.merchants.get(created.merchant.id).token;
    const category = catalog.adminListCategories(db)[0];
    assert.ok(category, '缺少测试类目');

    await withServer(async ({ call }) => {
      const body = {
        categoryId: category.id, name: '安全测试商品', priceFen: 1000, costFen: 500,
        deliveryType: 'store', imageUrl: '/uploads/no-record.png',
        sellingPoint: '现碾新米，产地直发', description: '第一段：当季新米\n第二段：冷链配送',
      };
      const blocked = await call('POST', '/api/merchant/products/create', body, token);
      assert.strictEqual(blocked.status, 422, JSON.stringify(blocked.data));
      assert.strictEqual(blocked.data.code, 'CONTENT_REVIEW_PENDING');

      db.contentReviews.insert({
        kind: 'image', mediaUrl: '/uploads/no-record.png', status: 'approved', provider: 'manual',
      });
      const ok = await call('POST', '/api/merchant/products/create', body, token);
      assert.strictEqual(ok.status, 200, JSON.stringify(ok.data));
      assert.strictEqual(ok.data.product.status, 'pending_review');
      assert.strictEqual(ok.data.product.sellingPoint, '现碾新米，产地直发');
      assert.strictEqual(ok.data.product.description, '第一段：当季新米\n第二段：冷链配送');
      assert.strictEqual(ok.data.product.securityStatus, undefined);
    });
  } finally {
    globalThis.fetch = realFetch;
    process.env.NODE_ENV = oldEnv;
  }
});

test('商家商品文案：卖点/详情纳入文本安全检测，风险详情不创建商品', async () => {
  const oldEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    useWechatConfig('wx-content-product-copy');
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes('/cgi-bin/token')) return Response.json({ access_token: 'copy-token', expires_in: 7200 });
      if (u.includes('/wxa/msg_sec_check')) {
        const payload = JSON.parse(String(opts.body || '{}'));
        const risky = String(payload.content || '').includes('违规详情');
        return Response.json(risky ? { errcode: 87014, errmsg: 'risky' } : { errcode: 0, errmsg: 'ok' });
      }
      return realFetch(url, opts);
    };
    const created = merchantDomain.adminCreateMerchant(db, {
      name: '文案安全商家', username: 'copy_security_merchant', operator: 'test',
    });
    db.merchants.update(created.merchant.id, { mustChangePassword: false });
    const token = db.merchants.get(created.merchant.id).token;
    const category = catalog.adminListCategories(db)[0];
    const before = db.products.all().length;

    await withServer(async ({ call }) => {
      const body = {
        categoryId: category.id, name: '文案安全商品', priceFen: 1000, costFen: 500,
        deliveryType: 'store', sellingPoint: '正常卖点', description: '这里包含违规详情，应被拦截',
      };
      const blocked = await call('POST', '/api/merchant/products/create', body, token);
      assert.strictEqual(blocked.status, 422, JSON.stringify(blocked.data));
      assert.strictEqual(blocked.data.code, 'CONTENT_REJECTED');
      assert.strictEqual(db.products.all().length, before, '文案违规时不得创建商品');
    });
  } finally {
    globalThis.fetch = realFetch;
    process.env.NODE_ENV = oldEnv;
  }
});

test('后台内容安全复核：可通过/驳回，驳回联动下架关联商品', () => {
  const product = db.products.insert({
    categoryId: 'c', name: '待复核商品', priceFen: 100, costFen: 50, status: 'on_sale',
    imageUrl: '/uploads/review-me.png',
  });
  const review = db.contentReviews.insert({
    kind: 'image', mediaUrl: '/uploads/review-me.png', status: 'review', provider: 'manual',
    targetType: 'product', targetId: product.id,
  });
  const rejected = contentSecurity.resolveReview(db, {
    id: review.id, approved: false, note: '图片违规', operator: 'admin',
  });
  assert.strictEqual(rejected.status, 'rejected');
  assert.strictEqual(db.products.get(product.id).status, 'off_sale');
  assert.strictEqual(db.products.get(product.id).securityStatus, 'rejected');

  // 上传审核记录不预先绑定商品时，驳回也按 URL 反查并下架，避免前台继续展示。
  const product2 = db.products.insert({
    categoryId: 'c', name: '另一待复核商品', priceFen: 100, costFen: 50, status: 'on_sale',
    imageUrl: '/uploads/review-by-url.png',
  });
  const review2 = db.contentReviews.insert({
    kind: 'image', mediaUrl: '/uploads/review-by-url.png', status: 'review', provider: 'manual',
    targetType: 'merchant_upload', targetId: 'm1',
  });
  contentSecurity.resolveReview(db, { id: review2.id, approved: false, note: '复核驳回', operator: 'admin' });
  assert.strictEqual(db.products.get(product2.id).status, 'off_sale');
});
