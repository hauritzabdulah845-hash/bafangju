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

// 商品文案：纯文本展示，不开放 HTML；卖点用于列表/详情页吸引点击，详情支持换行分段。
const PRODUCT_TEXT_LIMITS = Object.freeze({ sellingPoint: 60, description: 2000 });

function sanitizeProductText(value, field) {
  const max = PRODUCT_TEXT_LIMITS[field];
  if (!max) throw new Error('未知商品文案字段');
  if (value == null) return '';
  let text = String(value)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
  if (field === 'sellingPoint') text = text.replace(/\s*\n+\s*/g, ' ');
  if (field === 'description') text = text.replace(/\n{3,}/g, '\n\n');
  if (text.length > max) {
    throw new Error(field === 'sellingPoint' ? `商品卖点不能超过 ${max} 字` : `商品详情不能超过 ${max} 字`);
  }
  return text;
}

/** 类目名称约束：会同时出现在后台表格、官网类目区与小程序首页（前端另有转义，双保险） */
function sanitizeCategoryName(name) {
  const nm = String(name == null ? '' : name).trim();
  if (!nm) throw new Error('类目名称必填');
  if (nm.length > 12) throw new Error('类目名称不超过 12 字（官网类目卡为单行展示）');
  if (/[<>\u0000-\u001F]/.test(nm)) throw new Error('类目名称不能包含尖括号或控制字符');
  return nm;
}

/**
 * 类目图标（emoji 短文本）约束（安全批）：icon 会被后台列表/官网 innerHTML 直拼，
 * 旧实现创建时零校验、编辑时仅截断，`<img onerror>` 类载荷可存入后台形成存储型 XSS。
 * 口径：trim 后 ≤8 个码点（容纳 ZWJ 组合 emoji），拒绝尖括号及 HTML/属性相关字符与控制字符。
 */
const CATEGORY_ICON_MAX = 8;
function sanitizeCategoryIcon(icon) {
  if (icon == null) return '';
  const text = String(icon).trim();
  if (!text) return '';
  if (Array.from(text).length > CATEGORY_ICON_MAX) throw new Error(`类目图标不能超过 ${CATEGORY_ICON_MAX} 个字符（请使用单个 emoji）`);
  if (/[<>&"'`\\/=\u0000-\u001F\u007F]/.test(text)) throw new Error('类目图标不能包含尖括号等 HTML 字符（请使用单个 emoji）');
  return text;
}
function isValidCategoryIcon(icon) {
  try { return sanitizeCategoryIcon(icon) === String(icon || '').trim(); } catch (e) { return false; }
}

/**
 * 存量类目图标清洗（安全批）：启动播种与后台类目列表读取时调用（幂等）。
 * 不合规 icon（尖括号/超长）与不合规 iconImage（非站内路径）一律清空，运营可重新设置；
 * 仅实际清洗到数据时留一条审计，避免每次读取刷日志。
 */
function cleanCategoryIcons(db) {
  let cleaned = 0;
  for (const c of db.categories.all()) {
    if (c.icon && !isValidCategoryIcon(c.icon)) { c.icon = ''; cleaned++; }
    if (c.iconImage) {
      let ok = true;
      try { ok = sanitizeIconImage(c.iconImage) === c.iconImage; } catch (e) { ok = false; }
      if (!ok) { c.iconImage = ''; cleaned++; }
    }
  }
  if (cleaned > 0) audit(db, 'system', 'catalog.category_icon_legacy_cleanup', { cleaned, reason: '存量类目图标不合规清洗' });
  return cleaned;
}

/** 新增类目：r ∈ (0,1)，n 自动由阶梯引擎推导；icon 为首页金刚区图标（emoji） */
function createCategory(db, { name, r, icon, operator = 'admin' }) {
  name = sanitizeCategoryName(name);
  const rv = Number(r);
  if (!Number.isFinite(rv) || rv <= 0 || rv >= 1) throw new Error('r 必须为 0 到 1 之间的小数（每周期让利比例）');
  if (db.categories.where((c) => c.name === name).length > 0) throw new Error('类目名称已存在');
  const c = db.categories.insert({ name, r: rv, icon: sanitizeCategoryIcon(icon) });
  audit(db, operator, 'catalog.category_create', { categoryId: c.id, name, r: rv, n: ladder.stepCount(rv) });
  return { ...c, n: ladder.stepCount(rv) };
}

/** 本地生活标准类目（r 为开发默认值，生产以甲方确认事项 13 拍板后后台调整）。
 *  图标走前端线性图标体系（小程序本地定制图 + 官网内联 SVG），不再种子 iconImage；
 *  旧版种子的类目 PNG（public/img/icons 目录）已废弃下线，启动时统一清除残留引用。 */
const DEFAULT_CATEGORIES = [
  { name: '餐饮美食', r: 0.20, icon: '🍜' },
  { name: '甜点饮品', r: 0.25, icon: '🥤' },
  { name: '生鲜果蔬', r: 0.20, icon: '🥦' },
  { name: '超市便利', r: 0.20, icon: '🛒' },
  { name: '休闲玩乐', r: 0.15, icon: '🎳' },
  { name: '丽人美发', r: 0.15, icon: '💇' },
  { name: '健康养生', r: 0.12, icon: '💆' },
  { name: '酒店旅行', r: 0.10, icon: '🏨' },
  { name: '亲子乐园', r: 0.15, icon: '🎠' },
  { name: '家政服务', r: 0.15, icon: '🏠' },
  // 历史遗留类目（已存在则仅补图标）
  { name: '粮油食品', r: 0.20, icon: '🌾' },
  { name: '百货家居', r: 0.25, icon: '👜' },
];

/** 启动播种：幂等补齐标准类目（按名称去重）；已存在但缺图标的类目补默认图标。r 修改不自动覆盖，遵循"运营参数不回填"。
 *  同时幂等清除历史种子写入的 /img/icons/* 图标引用（PNG 已下线，留着会造成官网/后台断图）。 */
function seedDefaultCategories(db) {
  cleanCategoryIcons(db); // 启动时先清洗存量不合规图标，标准类目随后按缺图标口径补默认 emoji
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
  // 存量缺字 emoji 迁移：🧋/🥬/🧹/🛍️ 在部分 Windows 字体下显示为方框，换通用兼容字符（幂等）
  const LEGACY_ICON_MAP = { '🧋': '🥤', '🥬': '🥦', '🧹': '🏠', '🛍️': '👜', '🛍': '👜' };
  let migrated = 0;
  for (const c of db.categories.all()) {
    if (c.icon && LEGACY_ICON_MAP[c.icon]) { c.icon = LEGACY_ICON_MAP[c.icon]; migrated++; }
  }
  if (migrated > 0) audit(db, 'system', 'catalog.category_icon_legacy_cleanup', { migrated, reason: '缺字emoji换通用兼容字符' });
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
  if (!/^\/(img|uploads)\/[\w\-./]+$/i.test(u)) throw new Error('类目图标必须为站内 /img/ 或 /uploads/ 路径');
  return u;
}

/** 修改类目：r（敏感定价参数，审计留痕）+ 图标/图标图片（展示层，后台可换） */
function updateCategory(db, { categoryId, r, icon, iconImage, name, operator = 'admin' }) {
  const c = db.categories.get(categoryId);
  if (!c) throw new Error('类目不存在');
  // 先全量校验再落字段：图标/名称不合规时不得已把 r 改掉一半
  const nextIcon = icon !== undefined ? sanitizeCategoryIcon(icon) : undefined;
  const nextIconImage = iconImage !== undefined ? sanitizeIconImage(iconImage) : undefined;
  const nextName = (name !== undefined && String(name).trim() && String(name).trim() !== c.name)
    ? sanitizeCategoryName(name) : undefined;
  if (nextName && db.categories.where((x) => x.name === nextName).length > 0) throw new Error('类目名称已存在');
  const changed = [];
  // r 可选：只换图标时不强制传定价参数
  if (r != null && r !== '') {
    const rv = Number(r);
    if (!Number.isFinite(rv) || rv <= 0 || rv >= 1) throw new Error('r 必须为 0 到 1 之间的小数');
    const old = { r: c.r, n: ladder.stepCount(c.r) };
    c.r = rv;
    changed.push('r');
    audit(db, operator, 'catalog.category_r_change', {
      categoryId, name: c.name, from: old.r, to: rv, oldN: old.n, newN: ladder.stepCount(rv),
    });
  }
  if (nextName !== undefined) { c.name = nextName; changed.push('name'); }
  if (nextIcon !== undefined) { c.icon = nextIcon; changed.push('icon'); }
  if (nextIconImage !== undefined) { c.iconImage = nextIconImage; changed.push('iconImage'); }
  if (!changed.length) throw new Error('没有需要更新的字段');
  if (changed.some((k) => k !== 'r')) {
    audit(db, operator, 'catalog.category_display_change', { categoryId, name: c.name, fields: changed.filter((k) => k !== 'r').join(',') });
  }
  return { ...c, n: ladder.stepCount(c.r) };
}

/** 库存：null = 不限；非负整数（0 = 售罄）。更新语义：undefined = 不改，null/'' = 清为不限 */
function sanitizeStock(v) {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('库存必须为非负整数（留空表示不限库存）');
  return n;
}

/** 核销有效期（天）：null = 不限期；1~365 天整数。仅对到店（store）订单生效 */
function sanitizeVerifyValidDays(v) {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 1 || n > 365) throw new Error('核销有效期须为 1~365 天的整数（留空表示长期有效）');
  return n;
}

/** 下单须选服务日期（预约型商品：酒店/门票等）：布尔；更新语义 undefined = 不改 */
function sanitizeRequireServiceDate(v) {
  if (v === undefined) return undefined;
  return v === true || v === 'true' || v === 1;
}

/** 商品级复购阶梯开关：默认参加（老商品无字段 = 参加）；只有显式 false/'false'/0 才关闭 */
function sanitizeLadderEnabled(v) {
  if (v === undefined) return undefined;
  return !(v === false || v === 'false' || v === 0);
}

/** 商品名称：后台表格/小程序列表均为单行展示，统一做非空、长度与字符约束 */
function sanitizeProductName(name) {
  const nm = String(name == null ? '' : name).trim();
  if (!nm) throw new Error('商品名称必填');
  if (Array.from(nm).length > 30) throw new Error('商品名称不能超过 30 字');
  if (/[<>\u0000-\u001F]/.test(nm)) throw new Error('商品名称不能包含尖括号或控制字符');
  return nm;
}

/** 上架新商品（整数分）。deliveryType: express=快递到家（下单须收货地址）| store=到店自提/核销；imageUrl 可选（站内静态路径，如 /img/products/xx.png）；status 默认 on_sale，商家提交走 pending_review */
function createProduct(db, { categoryId, name, priceFen, costFen, deliveryType, imageUrl, detailImages, sellingPoint, description, taxFeeRate, opCostFen, merchantId, status, stock, verifyValidDays, requireServiceDate, ladderEnabled, operator = 'admin' }) {
  const cat = db.categories.get(categoryId);
  if (!cat) throw new Error('类目不存在');
  name = sanitizeProductName(name);
  // 预约型商品扩展字段（酒店/门票/游乐场）：库存、核销有效期、下单须选服务日期
  const stockVal = sanitizeStock(stock === undefined ? null : stock);
  const vd = sanitizeVerifyValidDays(verifyValidDays);
  const rsd = sanitizeRequireServiceDate(requireServiceDate) === true;
  const ladderOn = sanitizeLadderEnabled(ladderEnabled) !== false;
  if (!Number.isSafeInteger(priceFen) || priceFen <= 0) throw new Error('标价必须为正整数分');
  if (!Number.isSafeInteger(costFen) || costFen < 0 || costFen >= priceFen) throw new Error('成本必须为非负整数分且低于标价（分佣基数=实付-成本）');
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
  if (!Number.isSafeInteger(op) || op < 0) throw new Error('运营成本必须为非负整数分');
  const dt = deliveryType === 'store' ? 'store' : 'express';
  const url = sanitizeImageUrl(imageUrl);
  const images = sanitizeDetailImages(detailImages === undefined ? [] : detailImages);
  const sp = sanitizeProductText(sellingPoint, 'sellingPoint');
  const desc = sanitizeProductText(description, 'description');
  const st = status === 'pending_review' ? 'pending_review' : 'on_sale';
  const p = db.products.insert({
    categoryId, name, priceFen, costFen, taxFeeRate: rate, opCostFen: op, deliveryType: dt, imageUrl: url, detailImages: images,
    sellingPoint: sp, description: desc, merchantId: mid,
    stock: stockVal, verifyValidDays: vd, requireServiceDate: rsd, ladderEnabled: ladderOn,
    status: st, submittedAt: new Date().toISOString(),
  });
  audit(db, operator, 'catalog.product_create', { productId: p.id, name, categoryId, priceFen, costFen, taxFeeRate: rate, opCostFen: op, deliveryType: dt, imageUrl: url, detailImages: images, sellingPoint: sp, description: desc, merchantId: mid, stock: stockVal, verifyValidDays: vd, requireServiceDate: rsd, ladderEnabled: ladderOn, status: st });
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

// 详情图保持顺序；限制数量和站内路径，避免外链和脚本注入。
function sanitizeDetailImages(images) {
  if (!Array.isArray(images) || images.length > 10) throw new Error('详情图须为数组，最多 10 张');
  return images.map((image) => {
    if (typeof image !== 'string' || !image.trim()) throw new Error('详情图路径不能为空');
    return sanitizeImageUrl(image);
  });
}

/** 商品更新：改名/改类目/改价/改成本/改成本项/上下架（全部审计留痕；改价不追溯已成交订单快照） */
function updateProduct(db, { id, categoryId, name, priceFen, costFen, taxFeeRate, opCostFen, merchantId, status, deliveryType, imageUrl, detailImages, sellingPoint, description, stock, verifyValidDays, requireServiceDate, ladderEnabled, operator = 'admin' }) {
  const stored = db.products.get(id);
  if (!stored) throw new Error('商品不存在');
  const p = { ...stored }; // 先在副本上校验，避免失败时部分字段已落盘
  const changes = {};
  if (name !== undefined && name !== null) {
    const nm = sanitizeProductName(name);
    if (nm !== p.name) { changes.name = { from: p.name, to: nm }; p.name = nm; }
  }
  // 类目变更会连带改变阶梯参数 r/n：必须校验目标类目真实存在，且全程留痕
  if (categoryId !== undefined && categoryId !== null && String(categoryId) !== String(p.categoryId)) {
    if (!db.categories.get(String(categoryId))) throw new Error('类目不存在');
    changes.categoryId = { from: p.categoryId, to: String(categoryId) };
    p.categoryId = String(categoryId);
  }
  if (priceFen != null) {
    if (!Number.isSafeInteger(priceFen) || priceFen <= 0) throw new Error('标价必须为正整数分');
    if (priceFen !== p.priceFen) { changes.priceFen = { from: p.priceFen, to: priceFen }; p.priceFen = priceFen; }
  }
  if (costFen != null) {
    if (!Number.isSafeInteger(costFen) || costFen < 0 || costFen >= p.priceFen) throw new Error('成本必须为非负整数分且低于标价');
    if (costFen !== p.costFen) { changes.costFen = { from: p.costFen, to: costFen }; p.costFen = costFen; }
  }
  if (status != null) {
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
  if (detailImages !== undefined) {
    const images = sanitizeDetailImages(detailImages);
    const previous = Array.isArray(p.detailImages) ? p.detailImages : [];
    if (JSON.stringify(images) !== JSON.stringify(previous)) {
      changes.detailImages = { from: [...previous], to: [...images] };
      p.detailImages = images;
    }
  }
  if (sellingPoint !== undefined) {
    const sp = sanitizeProductText(sellingPoint, 'sellingPoint');
    if (sp !== (p.sellingPoint || '')) { changes.sellingPoint = { from: p.sellingPoint || '', to: sp }; p.sellingPoint = sp; }
  }
  if (description !== undefined) {
    const desc = sanitizeProductText(description, 'description');
    if (desc !== (p.description || '')) { changes.description = { from: p.description || '', to: desc }; p.description = desc; }
  }
  if (taxFeeRate != null && taxFeeRate !== '') {
    const rate = Number(taxFeeRate);
    if (!Number.isFinite(rate) || rate < 0 || rate >= 1) throw new Error('税费+通道费率须为 0~1 之间的小数（如 0.06）');
    if (rate !== p.taxFeeRate) { changes.taxFeeRate = { from: p.taxFeeRate, to: rate }; p.taxFeeRate = rate; }
  }
  if (opCostFen != null && opCostFen !== '') {
    const op = Number(opCostFen);
    if (!Number.isSafeInteger(op) || op < 0) throw new Error('运营成本必须为非负整数分');
    if (op !== p.opCostFen) { changes.opCostFen = { from: p.opCostFen, to: op }; p.opCostFen = op; }
  }
  // 预约型商品扩展字段：undefined = 不改；库存可清空（null = 不限），有效期同理
  if (stock !== undefined) {
    const s = sanitizeStock(stock);
    if (s !== (p.stock ?? null)) { changes.stock = { from: p.stock ?? null, to: s }; p.stock = s; }
  }
  if (verifyValidDays !== undefined) {
    const vd = sanitizeVerifyValidDays(verifyValidDays);
    if (vd !== (p.verifyValidDays ?? null)) { changes.verifyValidDays = { from: p.verifyValidDays ?? null, to: vd }; p.verifyValidDays = vd; }
  }
  if (requireServiceDate !== undefined) {
    const rsd = sanitizeRequireServiceDate(requireServiceDate) === true;
    if (rsd !== !!p.requireServiceDate) { changes.requireServiceDate = { from: !!p.requireServiceDate, to: rsd }; p.requireServiceDate = rsd; }
  }
  if (ladderEnabled !== undefined) {
    const on = sanitizeLadderEnabled(ladderEnabled) !== false;
    if (on !== (p.ladderEnabled !== false)) { changes.ladderEnabled = { from: p.ladderEnabled !== false, to: on }; p.ladderEnabled = on; }
  }
  if (merchantId !== undefined) {
    let mid = null;
    if (merchantId !== null && merchantId !== '') {
      if (!db.merchants.get(String(merchantId))) throw new Error('商家不存在');
      mid = String(merchantId);
    }
    if (mid !== (p.merchantId || null)) { changes.merchantId = { from: p.merchantId || null, to: mid }; p.merchantId = mid; }
  }
  if (p.costFen >= p.priceFen) throw new Error('成本必须低于标价');
  Object.assign(stored, p);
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

/** 商家提交新商品：强制归属当前商家、类目必须已存在、税费/运营成本按平台默认值计，状态 pending_review */
function submitProductByMerchant(db, { merchantId, categoryId, name, priceFen, costFen, deliveryType, imageUrl, detailImages, sellingPoint, description, stock, verifyValidDays, requireServiceDate, ladderEnabled }) {
  const mid = String(merchantId);
  if (!db.merchants.get(mid)) throw new Error('商家不存在');
  if (!db.categories.get(categoryId)) throw new Error('请选择平台已有类目');
  const p = createProduct(db, {
    categoryId, name, priceFen, costFen, deliveryType, imageUrl, detailImages, sellingPoint, description,
    stock, verifyValidDays, requireServiceDate, ladderEnabled,
    merchantId: mid, status: 'pending_review', operator: `merchant:${mid}`,
  });
  audit(db, `merchant:${mid}`, 'catalog.product_submit', { productId: p.id, name: p.name, categoryId, priceFen, costFen, ladderEnabled: p.ladderEnabled !== false });
  return p;
}

/** 商家编辑自己的商品：保存后即回 pending_review（停售待审，审核通过恢复上架）；越权改他人商品直接报错 */
function merchantUpdateProduct(db, { merchantId, productId, categoryId, name, priceFen, costFen, deliveryType, imageUrl, detailImages, sellingPoint, description, stock, verifyValidDays, requireServiceDate, ladderEnabled }) {
  const mid = String(merchantId);
  const stored = db.products.get(String(productId));
  if (!stored) throw new Error('商品不存在');
  if (String(stored.merchantId || '') !== mid) throw new Error('无权修改其他商家的商品');
  const p = { ...stored };
  if (name !== undefined && name !== null) p.name = sanitizeProductName(name);
  if (categoryId !== undefined && categoryId !== null && String(categoryId) !== String(p.categoryId)) {
    if (!db.categories.get(String(categoryId))) throw new Error('请选择平台已有类目');
    p.categoryId = String(categoryId);
  }
  if (priceFen != null) {
    if (!Number.isSafeInteger(priceFen) || priceFen <= 0) throw new Error('标价必须为正整数分');
    p.priceFen = priceFen;
  }
  if (costFen != null) {
    if (!Number.isSafeInteger(costFen) || costFen < 0 || costFen >= p.priceFen) throw new Error('成本必须为非负整数分且低于标价');
    p.costFen = costFen;
  }
  if (deliveryType != null) {
    if (!['express', 'store'].includes(deliveryType)) throw new Error('deliveryType 只能为 express/store');
    p.deliveryType = deliveryType;
  }
  if (imageUrl != null) p.imageUrl = sanitizeImageUrl(imageUrl);
  if (detailImages !== undefined) p.detailImages = sanitizeDetailImages(detailImages);
  if (sellingPoint !== undefined) p.sellingPoint = sanitizeProductText(sellingPoint, 'sellingPoint');
  if (description !== undefined) p.description = sanitizeProductText(description, 'description');
  // 预约型商品扩展字段：undefined = 不改
  if (stock !== undefined) p.stock = sanitizeStock(stock);
  if (verifyValidDays !== undefined) p.verifyValidDays = sanitizeVerifyValidDays(verifyValidDays);
  if (requireServiceDate !== undefined) p.requireServiceDate = sanitizeRequireServiceDate(requireServiceDate) === true;
  if (ladderEnabled !== undefined) p.ladderEnabled = sanitizeLadderEnabled(ladderEnabled) !== false;
  if (p.costFen >= p.priceFen) throw new Error('成本必须低于标价');
  // 是否触发「回待审停售」按**实际变更**判定（小程序编辑会全量回传字段，按传参判定会误伤）：
  // 仅库存变化（酒店房量每日调整）→ 保持在售即时生效；售卖规则变化（价格/文案/类目/有效期/服务日期）→ 回 pending_review。
  const contentBefore = {
    categoryId: String(stored.categoryId), name: stored.name, priceFen: stored.priceFen, costFen: stored.costFen,
    deliveryType: stored.deliveryType || 'express', imageUrl: stored.imageUrl || '',
    detailImages: JSON.stringify(stored.detailImages || []),
    sellingPoint: stored.sellingPoint || '', description: stored.description || '',
    verifyValidDays: stored.verifyValidDays ?? null, requireServiceDate: !!stored.requireServiceDate, ladderEnabled: stored.ladderEnabled !== false,
  };
  const contentAfter = {
    categoryId: String(p.categoryId), name: p.name, priceFen: p.priceFen, costFen: p.costFen,
    deliveryType: p.deliveryType || 'express', imageUrl: p.imageUrl || '',
    detailImages: JSON.stringify(p.detailImages || []),
    sellingPoint: p.sellingPoint || '', description: p.description || '',
    verifyValidDays: p.verifyValidDays ?? null, requireServiceDate: !!p.requireServiceDate, ladderEnabled: p.ladderEnabled !== false,
  };
  const sellingRuleChanged = Object.keys(contentBefore).some((k) => contentBefore[k] !== contentAfter[k]);
  if (!sellingRuleChanged) {
    Object.assign(stored, p);
    audit(db, `merchant:${mid}`, 'catalog.product_stock_update', {
      productId: p.id, name: p.name, stock: p.stock ?? null,
    });
    return p;
  }
  p.status = 'pending_review';
  p.reviewNote = '';
  p.submittedAt = new Date().toISOString();
  Object.assign(stored, p);
  audit(db, `merchant:${mid}`, 'catalog.product_resubmit', {
    productId: p.id, name: p.name, priceFen: p.priceFen, costFen: p.costFen,
    sellingPoint: p.sellingPoint || '', description: p.description || '',
    stock: p.stock ?? null, verifyValidDays: p.verifyValidDays ?? null, requireServiceDate: !!p.requireServiceDate, ladderEnabled: p.ladderEnabled !== false,
  });
  return p;
}

/** 平台审核商家商品：通过 → on_sale；驳回 → rejected + 驳回原因（必填，商家可见，可修改后重新提交） */
function reviewProductSubmission(db, { productId, approved, note, operator = 'admin' }) {
  const p = db.products.get(String(productId));
  if (!p) throw new Error('商品不存在');
  if (p.status !== 'pending_review') throw new Error('该商品不在待审核状态');
  if (approved) {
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

/** 类目列表（带阶梯参数）；读取时顺带清洗存量不合规图标（幂等，见 cleanCategoryIcons） */
function adminListCategories(db) {
  cleanCategoryIcons(db);
  return db.categories.all().map((c) => ({ ...c, n: ladder.stepCount(c.r) }));
}

module.exports = {
  createCategory, updateCategory, sanitizeIconImage, sanitizeCategoryIcon, sanitizeCategoryName,
  cleanCategoryIcons, createProduct, updateProduct,
  adminListProducts, adminListCategories, seedDefaultCategories, DEFAULT_CATEGORIES,
  submitProductByMerchant, merchantUpdateProduct, reviewProductSubmission,
  listMerchantProducts, listPendingProducts, PRODUCT_STATUS_TEXT,
  PRODUCT_TEXT_LIMITS, sanitizeProductText,
};
