'use strict';
/**
 * 商家门店档案（Phase 2：商家主体 / 门店分离的地基）。
 *
 * 当前仍保持「一个商家一个默认门店」，商家端、用户端、订单、核销、结算继续以 merchantId
 * 为业务主键，避免为了多门店改造而触碰资金与分佣链路。门店表先承接门店资料，
 * 与商家主档保持双向同步；后续开放多门店时，可在不迁移商家主体的情况下扩展。
 */
const STORE_STATUS = ['active', 'disabled'];

function clean(v, max = 200) {
  return String(v == null ? '' : v).trim().slice(0, max);
}

function storeView(s) {
  if (!s) return null;
  return {
    id: s.id,
    merchantId: s.merchantId,
    name: s.name || '',
    status: STORE_STATUS.includes(s.status) ? s.status : 'active',
    isDefault: s.isDefault !== false,
    category: s.category || '',
    region: s.region || '',
    address: s.address || '',
    lat: s.lat == null ? null : s.lat,
    lng: s.lng == null ? null : s.lng,
    phone: s.phone || '',
    coverUrl: s.coverUrl || '',
    intro: s.intro || '',
    businessHours: s.businessHours || '',
    createdAt: s.createdAt || null,
    updatedAt: s.updatedAt || null,
  };
}

function storeFieldsFromMerchant(m) {
  return {
    merchantId: String(m.id),
    name: clean(m.name, 80),
    status: m.status === 'disabled' ? 'disabled' : 'active',
    category: clean(m.category, 40),
    region: clean(m.region, 40),
    address: clean(m.address, 200),
    lat: m.lat == null ? null : m.lat,
    lng: m.lng == null ? null : m.lng,
    phone: clean(m.phone, 30),
    coverUrl: clean(m.coverUrl, 300),
    intro: clean(m.intro, 300),
    businessHours: clean(m.businessHours, 40),
  };
}

function getDefaultStore(db, merchantId) {
  if (!db.merchantStores) return null;
  const mid = String(merchantId || '');
  return db.merchantStores.where((s) => String(s.merchantId) === mid && s.isDefault === true)[0]
    || db.merchantStores.where((s) => String(s.merchantId) === mid)[0]
    || null;
}

/** 幂等补齐默认门店；已有门店时不覆盖运营/商家已维护的字段 */
function ensureDefaultStore(db, merchant) {
  if (!db.merchantStores || !merchant) return null;
  const mid = String(merchant.id);
  const exist = getDefaultStore(db, mid);
  if (exist) {
    if (exist.isDefault !== true) db.merchantStores.update(exist.id, { isDefault: true });
    return db.merchantStores.get(exist.id);
  }
  const now = new Date().toISOString();
  return db.merchantStores.insert({
    id: `ms_${mid}`,
    ...storeFieldsFromMerchant(merchant),
    isDefault: true,
    source: 'merchant_profile',
    createdAt: merchant.createdAt || now,
    updatedAt: now,
  });
}

/** 商家主档是当前默认门店资料的事实来源；同步失败不得影响资金/账号主链路 */
function syncDefaultStoreFromMerchant(db, merchant) {
  if (!db.merchantStores || !merchant) return null;
  const store = ensureDefaultStore(db, merchant);
  if (!store) return null;
  const patch = { ...storeFieldsFromMerchant(merchant), updatedAt: new Date().toISOString() };
  db.merchantStores.update(store.id, patch);
  return db.merchantStores.get(store.id);
}

function listStores(db, merchantId) {
  if (!db.merchantStores) return [];
  const mid = String(merchantId || '');
  return db.merchantStores.where((s) => String(s.merchantId) === mid)
    .slice()
    .sort((a, b) => Number(b.isDefault === true) - Number(a.isDefault === true)
      || String(a.createdAt || '').localeCompare(String(b.createdAt || '')))
    .map(storeView);
}

module.exports = {
  STORE_STATUS,
  storeView,
  ensureDefaultStore,
  syncDefaultStoreFromMerchant,
  getDefaultStore,
  listStores,
};