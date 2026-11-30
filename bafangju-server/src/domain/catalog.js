'use strict';
/**
 * 商品/类目管理域逻辑（运营后台自助上架）—— 合规要点：
 * - r 值（每周期让利比例）决定阶梯步数 n=⌈1/r⌉+1 与步长，属平台核心定价参数：创建/修改强制审计留痕；
 * - 商品改价遵循"成交快照不追溯"原则（V3.3 §3.6）：已支付订单按下单快照结算，改价只影响后续支付步位；
 * - 下架（off_sale）不影响既有进行中周期（进度/快照保留），仅禁止新下单；
 * - 价格一律整数分，杜绝浮点。
 */
const { audit } = require('../store');
const ladder = require('./ladder');

/** 新增类目：r ∈ (0,1)，n 自动由阶梯引擎推导；icon 为首页金刚区图标（emoji） */
function createCategory(db, { name, r, icon, operator = 'admin' }) {
  // 名称会同时出现在后台表格、官网类目区与小程序首页：先做字符与长度约束（前端另有转义，双保险）
  const nm = String(name == null ? '' : name).trim();
  if (!nm) throw new Error('类目名称必填');
  if (nm.length > 12) throw new Error('类目名称不超过 12 字（官网类目卡为单行展示）');
  if (/[<>\u0000-\u001F]/.test(nm)) throw new Error('类目名称不能包含尖括号或控制字符');
  name = nm;
  const rv = Number(r);
  if (!Number.isFinite(rv) || rv <= 0 || rv >= 1) throw new Error('r 必须为 0 到 1 之间的小数（每周期让利比例）');
  if (db.categories.where((c) => c.name === name).length > 0) throw new Error('类目名称已存在');
  const c = db.categories.insert({ name, r: rv, icon: icon || '' });
  audit(db, operator, 'catalog.category_create', { categoryId: c.id, name, r: rv, n: ladder.stepCount(rv) });
  return { ...c, n: ladder.stepCount(rv) };
}

/** 本地生活标准类目（r 为开发默认值，生产以甲方确认事项 13 拍板后后台调整）。
 *  图标走前端线性图标体系（小程序本地定制图 + 官网内联 SVG），不再种子 iconImage；
 *  旧版种子的类目 PNG（public/img/icons 目录）已废弃下线，启动时统一清除残留引用。 */
const DEFAULT_CATEGORIES = [
  { name: '餐饮美食', r: 0.20, icon: '🍜' },
  { name: '甜点饮品', r: 0.25, icon: '🧋' },
  { name: '生鲜果蔬', r: 0.20, icon: '🥬' },
  { name: '超市便利', r: 0.20, icon: '🛒' },
  { name: '休闲玩乐', r: 0.15, icon: '🎳' },
  { name: '丽人美发', r: 0.15, icon: '💇' },
  { name: '健康养生', r: 0.12, icon: '💆' },
  { name: '酒店旅行', r: 0.10, icon: '🏨' },
  { name: '亲子乐园', r: 0.15, icon: '🎠' },
  { name: '家政服务', r: 0.15, icon: '🧹' },
  // 历史遗留类目（已存在则仅补图标）
  { name: '粮油食品', r: 0.20, icon: '🌾' },
  { name: '百货家居', r: 0.25, icon: '🛍️' },
];

/** 启动播种：幂等补齐标准类目（按名称去重）；已存在但缺图标的类目补默认图标。r 修改不自动覆盖，遵循"运营参数不回填"。
 *  同时幂等清除历史种子写入的 /img/icons/* 图标引用（PNG 已下线，留着会造成官网/后台断图）。 */
function seedDefaultCategories(db) {
  const added = [];
  for (const def of DEFAULT_CATEGORIES) {
    const exist = db.categories.where((c) => c.name === def.name)[0];
    if (!exist) {
      const c = db.categories.insert({ name: def.name, r: def.r, icon: def.icon, iconImage: '' });
      audit(db, 'system', 'catalog.category_seed', { categoryId: c.id, name: def.name, r: def.r, n: ladder.stepCount(def.r) });
      added.push(def.name);
    } else {
      if (!exist.icon) exist.icon = def.icon; // 仅补展示图标，不动运营已配置的 r
    }
  }
  // 清除废弃 PNG 图标的残留引用（运营自己上传的 /uploads/* 不受影响）
  let cleared = 0;
  for (const c of db.categories.all()) {
    if (typeof c.iconImage === 'string' && c.iconImage.startsWith('/img/icons/')) {
      c.iconImage = '';
      cleared++;
    }
  }
  if (cleared > 0) audit(db, 'system', 'catalog.category_icon_legacy_cleanup', { cleared });
  return added;
}

/** 类目图标图片：仅允许站内路径（与广告/运营帧素材同一口径，防外链） */
function sanitizeIconImage(url) {
  if (url == null) return '';
  const u = String(url).trim();
  if (!u) return '';
  if (!/^\/(img|uploads)\/[\w\-./]+$/i.test(u) || u.includes('..')) throw new Error('类目图标必须为站内 /img/ 或 /uploads/ 路径');
  return u;
}

/** 修改类目：r（敏感定价参数，审计留痕）+ 图标/图标图片（展示层，后台可换） */
function updateCategory(db, { categoryId, r, icon, iconImage, name, operator = 'admin' }) {
  const original = db.categories.get(categoryId);
  if (!original) throw new Error('类目不存在');
  const c = { ...original };
  const changed = [];
  let rAudit = null;
  // r 可选：只换图标时不强制传定价参数
  if (r != null && r !== '') {
    const rv = Number(r);
    if (!Number.isFinite(rv) || rv <= 0 || rv >= 1) throw new Error('r 必须为 0 到 1 之间的小数');
    const old = { r: c.r, n: ladder.stepCount(c.r) };
    c.r = rv;
    changed.push('r');
    rAudit = { categoryId, name: c.name, from: old.r, to: rv, oldN: old.n, newN: ladder.stepCount(rv) };
  }
  if (name !== undefined && String(name).trim() && String(name).trim() !== c.name) {
    if (db.categories.where((x) => x.name === String(name).trim()).length > 0) throw new Error('类目名称已存在');
    const nextName = String(name).trim();
    if (nextName.length > 12 || /[<>\u0000-\u001F]/.test(nextName)) throw new Error('类目名称不超过12字且不能包含尖括号或控制字符');
    c.name = nextName;
    changed.push('name');
  }
  if (icon !== undefined) { c.icon = String(icon || '').slice(0, 8); changed.push('icon'); }
  if (iconImage !== undefined) { c.iconImage = sanitizeIconImage(iconImage); changed.push('iconImage'); }
  if (!changed.length) throw new Error('没有需要更新的字段');
  db.categories.update(categoryId, c);
  if (rAudit) audit(db, operator, 'catalog.category_r_change', rAudit);
  if (changed.some((k) => k !== 'r')) {
    audit(db, operator, 'catalog.category_display_change', { categoryId, name: c.name, fields: changed.filter((k) => k !== 'r').join(',') });
  }
  return { ...c, n: ladder.stepCount(c.r) };
}

/** 上架新商品（整数分）。deliveryType: express=快递到家（下单须收货地址）| store=到店自提/核销；imageUrl 可选（站内静态路径，如 /img/products/xx.png）；status 默认 on_sale，商家提交走 pending_review */
function createProduct(db, { categoryId, name, priceFen, costFen, deliveryType, imageUrl, taxFeeRate, opCostFen, merchantId, status, operator = 'admin' }) {
  const cat = db.categories.get(categoryId);
  if (!cat) throw new Error('类目不存在');
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 30) throw new Error('商品名称必填且不能超过30字');
  name = name.trim();
  if (!Number.isInteger(priceFen) || priceFen <= 0) throw new Error('标价必须为正整数分');
  if (!Number.isInteger(costFen) || costFen < 0 || costFen >= priceFen) throw new Error('成本必须为非负整数分且低于标价（分佣基数=实付-成本）');
  if (status != null && !['on_sale', 'pending_review'].includes(status)) throw new Error('status 只能为 on_sale/pending_review');
  // 履约归属：商品可归属某个商家（商家端只能看/发自己商品的订单）；留空即平台自营
  let mid = null;
  if (merchantId != null && merchantId !== '') {
    if (!db.merchants.get(String(merchantId))) throw new Error('商家不存在');
    mid = String(merchantId);
  }
  // 成本项：税费+通道费（按实付比例）、平台基础运营成本（分/单）
  // 这两项直接决定"可分配收益"，漏配会让分佣基数虚高、平台实际亏损（V3.4 修正）
  const rate = taxFeeRate == null || taxFeeRate === '' ? db.switches.get('defaultTaxFeeRate') : Number(taxFeeRate);
  if (!Number.isFinite(rate) || rate < 0 || rate >= 1) throw new Error('税费+通道费率须为 0~1 之间的小数（如 0.06）');
  const op = opCostFen == null || opCostFen === '' ? db.switches.get('defaultOpCostFen') : Number(opCostFen);
  if (!Number.isInteger(op) || op < 0) throw new Error('运营成本必须为非负整数分');
  if (deliveryType != null && !['express', 'store'].includes(deliveryType)) throw new Error('deliveryType 只能为 express/store');
  const dt = deliveryType === 'store' ? 'store' : 'express';
  const url = sanitizeImageUrl(imageUrl);
  const st = status === 'pending_review' ? 'pending_review' : 'on_sale';
  if (st === 'on_sale' && mid && db.merchants.get(mid).status !== 'active') throw new Error('商家未启用，商品不能上架');
  const p = db.products.insert({
    categoryId, name, priceFen, costFen, taxFeeRate: rate, opCostFen: op, deliveryType: dt, imageUrl: url, merchantId: mid,
    status: st, submittedAt: new Date().toISOString(),
  });
  audit(db, operator, 'catalog.product_create', { productId: p.id, name, categoryId, priceFen, costFen, taxFeeRate: rate, opCostFen: op, deliveryType: dt, imageUrl: url, merchantId: mid, status: st });
  return p;
}

// 商品图 URL 白名单：仅允许站内静态路径，防外链、脚本注入与目录穿越
function sanitizeImageUrl(url) {
  if (!url) return '';
  const u = String(url).trim();
  if (!u) return '';
  if (!/^\/(img|uploads)\/[\w\-./]+$/i.test(u)) throw new Error('imageUrl 必须为站内 /img/ 或 /uploads/ 路径');
  if (u.includes('..')) throw new Error('imageUrl 不允许包含 ..');
  return u;
}

/** 商品更新：改价/改成本/改成本项/上下架（全部审计留痕；改价不追溯已成交订单快照） */
function updateProduct(db, { id, name, priceFen, costFen, taxFeeRate, opCostFen, merchantId, status, deliveryType, imageUrl, operator = 'admin' }) {
  const original = db.products.get(id);
  if (!original) throw new Error('商品不存在');
  const p = { ...original }; // validate the whole update before touching persisted state
  const changes = {};
  if (name != null) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 30) throw new Error('商品名称必填且不能超过30字');
    const clean = name.trim();
    if (clean !== p.name) { changes.name = { from: p.name, to: clean }; p.name = clean; }
  }
  if (priceFen != null) {
    if (!Number.isInteger(priceFen) || priceFen <= 0) throw new Error('标价必须为正整数分');
    if (priceFen !== p.priceFen) { changes.priceFen = { from: p.priceFen, to: priceFen }; p.priceFen = priceFen; }
  }
  if (costFen != null) {
    if (!Number.isInteger(costFen) || costFen < 0 || costFen >= p.priceFen) throw new Error('成本必须为非负整数分且低于标价');
    if (costFen !== p.costFen) { changes.costFen = { from: p.costFen, to: costFen }; p.costFen = costFen; }
  }
  if (status != null) {
    if (['pending_review', 'rejected'].includes(original.status)) throw new Error('待审或驳回商品须通过审核后才能上下架');
    if (!['on_sale', 'off_sale'].includes(status)) throw new Error('status 只能为 on_sale/off_sale');
    if (status !== p.status) { changes.status = { from: p.status, to: status }; p.status = status; }
  }
  if (deliveryType != null) {
    if (!['express', 'store'].includes(deliveryType)) throw new Error('deliveryType 只能为 express/store');
    if (deliveryType !== p.deliveryType) { changes.deliveryType = { from: p.deliveryType, to: deliveryType }; p.deliveryType = deliveryType; }
  }
  if (imageUrl != null) {
    const url = sanitizeImageUrl(imageUrl);
    if (url !== (p.imageUrl || '')) { changes.imageUrl = { from: p.imageUrl || '', to: url }; p.imageUrl = url; }
  }
  if (taxFeeRate != null && taxFeeRate !== '') {
    const rate = Number(taxFeeRate);
    if (!Number.isFinite(rate) || rate < 0 || rate >= 1) throw new Error('税费+通道费率须为 0~1 之间的小数（如 0.06）');
    if (rate !== p.taxFeeRate) { changes.taxFeeRate = { from: p.taxFeeRate, to: rate }; p.taxFeeRate = rate; }
  }
  if (opCostFen != null && opCostFen !== '') {
    const op = Number(opCostFen);
    if (!Number.isInteger(op) || op < 0) throw new Error('运营成本必须为非负整数分');
    if (op !== p.opCostFen) { changes.opCostFen = { from: p.opCostFen, to: op }; p.opCostFen = op; }
  }
  if (merchantId !== undefined) {
    let mid = null;
    if (merchantId !== null && merchantId !== '') {
      if (!db.merchants.get(String(merchantId))) throw new Error('商家不存在');
      mid = String(merchantId);
    }
    if (mid !== (p.merchantId || null)) { changes.merchantId = { from: p.merchantId || null, to: mid }; p.merchantId = mid; }
  }
  if (!Number.isInteger(p.costFen) || p.costFen < 0 || p.costFen >= p.priceFen) throw new Error('成本必须为非负整数分且低于标价');
  if (p.status === 'on_sale' && p.merchantId && (!db.merchants.get(p.merchantId) || db.merchants.get(p.merchantId).status !== 'active')) throw new Error('商家未启用，商品不能上架');
  db.products.update(id, p);
  audit(db, operator, 'catalog.product_update', { productId: id, name: p.name, changes });
  return { ...p, changes };
}

/** 管理视角商品全量列表（含下架，带类目信息与阶梯参数） */
function adminListProducts(db) {
  return db.products.all().map((p) => {
    const cat = db.categories.get(p.categoryId) || {};
    const n = cat.r != null ? ladder.stepCount(cat.r) : null;
    return { ...p, categoryName: cat.name || p.categoryId, r: cat.r, n };
  });
}

/* ---------------- 商家自主上传 + 平台审核（V3.23） ----------------
 * 两条硬约束：
 * ① 商家只能选平台已有类目（r 跟随类目，不能自报 r，防虚报利润率破坏「平台不亏」的阶梯保证）；
 * ② 平台审核须看价格合理性（审核界面带「算账」预览，防虚高标价再让利）。
 * 状态机：pending_review →（通过）on_sale /（驳回）rejected；商家再编辑即回 pending_review 停售待审。
 */

const PRODUCT_STATUS_TEXT = { on_sale: '已上架', off_sale: '已下架', pending_review: '待审核', rejected: '已驳回' };

// 商家发布内容只接受站内图片，文本按纯文本保存；旧商品读时允许字段缺失。
function merchantProductContent({ imageUrl, description, detailImages, fulfillmentNote }) {
  const image = sanitizeImageUrl(imageUrl);
  if (!image) throw new Error('请上传商品主图');
  if (typeof description !== 'string' || !description.trim()) throw new Error('请填写商品文字说明');
  const text = description.trim();
  if (text.length > 2000) throw new Error('商品文字说明不能超过2000字');
  if (detailImages == null) detailImages = [];
  if (!Array.isArray(detailImages) || detailImages.length > 9) throw new Error('详情图最多9张');
  const images = detailImages.map((url) => {
    if (typeof url !== 'string' || !url.trim()) throw new Error('详情图地址无效');
    return sanitizeImageUrl(url);
  });
  if (fulfillmentNote != null && typeof fulfillmentNote !== 'string') throw new Error('履约说明格式无效');
  const note = (fulfillmentNote || '').trim();
  if (note.length > 500) throw new Error('履约说明不能超过500字');
  return { imageUrl: image, description: text, detailImages: images, fulfillmentNote: note };
}

/** 商家新商品必须有主图和说明，提交后待审核。 */
function submitProductByMerchant(db, { merchantId, categoryId, name, priceFen, costFen, deliveryType, imageUrl, description, detailImages, fulfillmentNote }) {
  const mid = String(merchantId);
  if (!db.merchants.get(mid)) throw new Error('商家不存在');
  if (!db.categories.get(categoryId)) throw new Error('请选择平台已有类目');
  const content = merchantProductContent({ imageUrl, description, detailImages, fulfillmentNote });
  const cleanName = typeof name === 'string' ? name.trim() : '';
  if (!cleanName || cleanName.length > 30) throw new Error('商品名称必填且不能超过30字');
  if (deliveryType != null && !['express', 'store'].includes(deliveryType)) throw new Error('deliveryType 只能为 express/store');
  const p = createProduct(db, {
    categoryId, name: cleanName, priceFen, costFen, deliveryType, imageUrl: content.imageUrl,
    merchantId: mid, status: 'pending_review', operator: `merchant:${mid}`,
  });
  db.products.update(p.id, content);
  audit(db, `merchant:${mid}`, 'catalog.product_submit', { productId: p.id, name: p.name, categoryId, priceFen, costFen });
  return p;
}

/** 编辑须补全主图和说明；校验完成后才修改原记录。 */
function merchantUpdateProduct(db, { merchantId, productId, categoryId, name, priceFen, costFen, deliveryType, imageUrl, description, detailImages, fulfillmentNote }) {
  const mid = String(merchantId);
  const p = db.products.get(String(productId));
  if (!p) throw new Error('商品不存在');
  if (String(p.merchantId || '') !== mid) throw new Error('无权修改其他商家的商品');
  const nextCategory = categoryId == null ? p.categoryId : String(categoryId);
  if (!db.categories.get(nextCategory)) throw new Error('请选择平台已有类目');
  const nextName = name == null ? p.name : String(name).trim();
  if (!nextName || nextName.length > 30) throw new Error('商品名称必填且不能超过30字');
  const nextPrice = priceFen == null ? p.priceFen : priceFen;
  const nextCost = costFen == null ? p.costFen : costFen;
  if (!Number.isInteger(nextPrice) || nextPrice <= 0) throw new Error('标价必须为正整数分');
  if (!Number.isInteger(nextCost) || nextCost < 0 || nextCost >= nextPrice) throw new Error('成本必须为非负整数分且低于标价');
  const dt = deliveryType == null ? (p.deliveryType || 'express') : deliveryType;
  if (!['express', 'store'].includes(dt)) throw new Error('deliveryType 只能为 express/store');
  const content = merchantProductContent({
    imageUrl: imageUrl === undefined ? p.imageUrl : imageUrl,
    description: description === undefined ? p.description : description,
    detailImages: detailImages === undefined ? p.detailImages : detailImages,
    fulfillmentNote: fulfillmentNote === undefined ? p.fulfillmentNote : fulfillmentNote,
  });
  db.products.update(p.id, { categoryId: nextCategory, name: nextName, priceFen: nextPrice, costFen: nextCost, deliveryType: dt, ...content,
    status: 'pending_review', reviewNote: '', submittedAt: new Date().toISOString() });
  audit(db, `merchant:${mid}`, 'catalog.product_resubmit', { productId: p.id, name: p.name, priceFen: p.priceFen, costFen: p.costFen });
  return p;
}

/** 平台审核商家商品：通过 → on_sale；驳回 → rejected + 驳回原因（必填，商家可见，可修改后重新提交） */
function reviewProductSubmission(db, { productId, approved, note, operator = 'admin' }) {
  const p = db.products.get(String(productId));
  if (!p) throw new Error('商品不存在');
  if (p.status !== 'pending_review') throw new Error('该商品不在待审核状态');
  if (approved) {
    if (p.merchantId && (!db.merchants.get(p.merchantId) || db.merchants.get(p.merchantId).status !== 'active')) throw new Error('商家未启用，暂不能通过审核');
    p.status = 'on_sale';
    p.reviewNote = '';
  } else {
    if (!note || !String(note).trim()) throw new Error('驳回时必须填写驳回原因');
    p.status = 'rejected';
    p.reviewNote = String(note).trim().slice(0, 200);
  }
  p.reviewedAt = new Date().toISOString();
  audit(db, operator, 'catalog.product_review', { productId: p.id, name: p.name, merchantId: p.merchantId, approved: !!approved, note: note || '' });
  return p;
}

/** Only active merchants' approved products may be offered or newly ordered. */
function isProductPurchasable(db, p) {
  if (!p || p.status !== 'on_sale') return false;
  if (!p.merchantId) return true;
  const m = db.merchants.get(String(p.merchantId));
  return !!m && m.status === 'active';
}

/** 商家视角：自己的商品列表（含审核状态与驳回原因） */
function listMerchantProducts(db, merchantId) {
  const mid = String(merchantId);
  return db.products.where((p) => String(p.merchantId || '') === mid)
    .sort((a, b) => ((a.submittedAt || '') < (b.submittedAt || '') ? 1 : -1))
    .map((p) => {
      const cat = db.categories.get(p.categoryId) || {};
      return {
        ...p,
        categoryName: cat.name || p.categoryId,
        statusText: PRODUCT_STATUS_TEXT[p.status] || p.status,
      };
    });
}

/** 平台视角：待审核商品队列（含商家名与类目阶梯参数，审核时结合「算账」预览判断价格合理性） */
function listPendingProducts(db) {
  return db.products.where((p) => p.status === 'pending_review')
    .sort((a, b) => ((a.submittedAt || '') < (b.submittedAt || '') ? -1 : 1)) // 先提交先审
    .map((p) => {
      const cat = db.categories.get(p.categoryId) || {};
      const m = db.merchants.get(p.merchantId) || {};
      return {
        ...p,
        categoryName: cat.name || p.categoryId,
        r: cat.r,
        n: cat.r != null ? ladder.stepCount(cat.r) : null,
        merchantName: m.name || p.merchantId || '平台自营',
      };
    });
}

/** 类目列表（带阶梯参数） */
function adminListCategories(db) {
  return db.categories.all().map((c) => ({ ...c, n: ladder.stepCount(c.r) }));
}

module.exports = {
  createCategory, updateCategory, sanitizeIconImage, createProduct, updateProduct,
  adminListProducts, adminListCategories, seedDefaultCategories, DEFAULT_CATEGORIES,
  submitProductByMerchant, merchantUpdateProduct, reviewProductSubmission,
  listMerchantProducts, listPendingProducts, isProductPurchasable, PRODUCT_STATUS_TEXT,
};
