// admin-catalog.js —— 商品管理（类目 r 值 / 商品上架 / 完整编辑 / 图片上传 / 商品审核 / 算账）
// ==================== 商品管理 ====================
let prodTab = 'on_sale';
let PRODUCT_CACHE = [];
let CATALOG_META = { cats: [], merchants: [] };
let PD_CURRENT_ID = '';
let DETAIL_IMAGE_FORMS = { create: [], edit: [] };
let DETAIL_UPLOAD_BUSY = { create: false, edit: false };
let PRODUCT_IMAGE_BUSY = { create: false, edit: false };
let EDIT_FORM_VERSION = 0;
// 表单按元输入，使用字符串拆分为整数分，避免浮点乘法舍入和 parseInt 截断。
function parseProductYuan(raw, label, optional = false) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text && optional) return undefined;
  const parts = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!parts) throw new Error(label + '请输入非负金额（元），最多两位小数');
  const whole = Number(parts[1]);
  const fraction = Number((parts[2] || '').padEnd(2, '0'));
  if (!Number.isSafeInteger(whole) || whole > Math.floor(Number.MAX_SAFE_INTEGER / 100)) throw new Error(label + '金额过大');
  const fen = whole * 100 + fraction;
  if (!Number.isSafeInteger(fen)) throw new Error(label + '金额过大');
  return fen;
}
function productFenToYuan(fen) {
  if (!Number.isSafeInteger(fen) || fen < 0) return '';
  return Math.floor(fen / 100) + '.' + String(fen % 100).padStart(2, '0');
}
function productPriceFields(priceRaw, costRaw, opRaw) {
  const priceFen = parseProductYuan(priceRaw, '标价');
  const costFen = parseProductYuan(costRaw, '成本');
  const opCostFen = parseProductYuan(opRaw, '运营成本', true);
  if (priceFen <= 0) throw new Error('标价必须大于 0 元');
  if (costFen >= priceFen) throw new Error('成本必须低于标价');
  return { priceFen, costFen, opCostFen };
}

document.querySelectorAll('#pane-catalog .tr-item').forEach((el) => el.onclick = () => {
  document.querySelectorAll('#pane-catalog .tr-item').forEach((x) => x.classList.remove('on'));
  el.classList.add('on');
  prodTab = el.dataset.f;
  if (paneData.catalog) renderProducts(paneData.catalog);
});
async function loadCatalog() {
  const [cats, prods, merchants, pending] = await Promise.all([
    authed('/api/admin/catalog/categories').then((r) => r.json()),
    authed('/api/admin/catalog/products').then((r) => r.json()),
    authed('/api/admin/merchants').then((r) => r.ok ? r.json() : []).catch(() => []),
    authed('/api/admin/catalog/products/pending').then((r) => r.ok ? r.json() : []).catch(() => []),
  ]);
  renderPendingProducts(pending || []);
  CATALOG_META = { cats: cats || [], merchants: merchants || [] };
  paneData.catalog = prods;
  document.getElementById('pc-on').textContent = prods.filter((p) => p.status === 'on_sale').length ? ' ' + prods.filter((p) => p.status === 'on_sale').length : '';
  document.getElementById('pc-off').textContent = prods.filter((p) => p.status === 'off_sale').length ? ' ' + prods.filter((p) => p.status === 'off_sale').length : '';
  renderProducts(prods);
  document.querySelector('#cats tbody').innerHTML = cats.map((c) =>
    `<tr><td>${c.id}</td>
      <td>${c.iconImage ? thumbHtml(c.iconImage, c.name) : ''}${c.icon || ''} ${escHtml(c.name)}</td><td>${c.r}</td><td>${c.n}</td>
      <td><input type="number" step="0.01" min="0.01" max="0.99" style="width:90px;padding:4px;" id="r_${c.id}" value="${c.r}">
          <button class="sm ghost" data-act="updateCategoryR" data-id="${escHtml(c.id)}">修改 r</button>
          <button class="sm plain" data-act="pickCatIcon" data-id="${escHtml(c.id)}">换图标</button>
          <input type="file" id="caticon_${escHtml(c.id)}" accept="image/png,image/jpeg,image/webp" style="display:none" onchange="uploadCatIcon(this,'${escHtml(c.id)}')"></td></tr>`).join('')
    || '<tr><td colspan="5"><div class="empty"><div class="e-icon">🗂️</div>还没有类目，先在上方新增一个</div></td></tr>';
  const msel = document.getElementById('prodMerchant');
  if (msel && msel.options.length <= 1 && merchants.length) {
    msel.innerHTML = '<option value="">平台自营</option>' + merchants.map((m) => `<option value="${m.id}">${escHtml(m.name)}</option>`).join('');
  }
  const sel = document.getElementById('prodCat');
  const selectedCat = sel.value;
  sel.innerHTML = cats.map((c) => `<option value="${escHtml(c.id)}">${escHtml(c.name)}（n=${c.n}）</option>`).join('');
  if (cats.some((c) => String(c.id) === selectedCat)) sel.value = selectedCat;
}
function renderProducts(list) {
  const kw = document.getElementById('prodKeyword').value.trim();
  PRODUCT_CACHE = list || [];
  const view = PRODUCT_CACHE.filter((p) => p.status === prodTab && (!kw || (p.name || '').includes(kw) || String(p.id || '').includes(kw)));
  const tb = document.querySelector('#prods tbody');
  if (!view.length) { tb.innerHTML = '<tr><td colspan="8"><div class="empty"><div class="e-icon">🛍️</div>暂无商品</div></td></tr>'; return; }
  tb.innerHTML = view.map((p) =>
    `<tr><td><div class="prod-cell">${thumbHtml(p.imageUrl, p.name)}<div class="p-name">${escHtml(p.name)}<div class="muted" style="font-size:11px">ID ${escHtml(p.id)}</div></div></div></td>
      <td>${escHtml(p.categoryName || '-')}</td><td>${p.merchantId ? escHtml(p.merchantId) : '<span class="tag">自营</span>'}</td>
      <td class="money">${yuan(p.priceFen)}</td>
      <td><span class="muted" style="font-size:11px">成本 ${yuan(p.costFen)} · 税率 ${p.taxFeeRate ?? '-'} · 运营 ${p.opCostFen == null ? '-' : yuan(p.opCostFen)} /单 · r=${p.r ?? '-'} · n=${p.n ?? '-'}</span></td>
      <td>${p.deliveryType === 'store' ? '<span class="tag blue">到店</span>' : '<span class="tag orange">快递</span>'}</td>
      <td><span class="tag ${p.status === 'on_sale' ? 'green' : 'accent'}">${p.status === 'on_sale' ? '在售' : '已下架'}</span></td>
      <td><button class="sm ghost" data-act="previewEcon" data-id="${escHtml(p.id)}">算账</button>
          <button class="sm plain" data-act="previewStoredProduct" data-id="${escHtml(p.id)}">预览</button>
          <button class="sm plain" data-act="showProductDetail" data-id="${escHtml(p.id)}">详情</button>
          <button class="sm" data-act="editProduct" data-id="${escHtml(p.id)}">编辑</button>
          <button class="sm" data-act="toggleProduct" data-id="${escHtml(p.id)}" data-p1="${escHtml(p.status)}">${p.status === 'on_sale' ? '下架' : '上架'}</button></td></tr>`).join('');
  // 抽屉开着时同步刷新
  if (PD_CURRENT_ID && document.getElementById('productDrawer').classList.contains('on')) refreshProductDetail();
}
/** 商品详情抽屉：承接从列表里移出的 成本/税率/运营成本/让利率 r/原价单数 n/改价/归属等低频操作 */
function showProductDetail(id) {
  const p = PRODUCT_CACHE.find((x) => String(x.id) === String(id));
  if (!p) return toast('商品信息已过期，请刷新列表', 'err');
  PD_CURRENT_ID = String(id);
  const row = (k, v) => `<div class="kv"><div class="k">${k}</div><div class="v">${v}</div></div>`;
  document.getElementById('pdTitle').textContent = p.name || '商品详情';
  document.getElementById('pdBody').innerHTML =
    row('商品 ID', escHtml(p.id)) +
    row('类目', escHtml(p.categoryName || '-')) +
    row('归属商家', p.merchantId ? escHtml(p.merchantId) : '<span class="tag green">平台自营</span>') +
    row('标价', `<b class="money">${yuan(p.priceFen)}</b>`) +
    row('成本', yuan(p.costFen)) +
    row('税率', p.taxFeeRate ?? '-') +
    row('运营成本/单', p.opCostFen == null ? '-' : yuan(p.opCostFen)) +
    row('让利率 r', p.r ?? '-') +
    row('原价单数 n', p.n ?? '-') +
    row('配送方式', p.deliveryType === 'store' ? '到店自提/核销' : '快递到家') +
    row('商品卖点', p.sellingPoint ? escHtml(p.sellingPoint) : '-') +
    row('商品详情', p.description ? `<div style="white-space:pre-wrap;line-height:1.7">${escHtml(p.description)}</div>` : '-') +
    row('状态', `<span class="tag ${p.status === 'on_sale' ? 'green' : 'accent'}">${p.status === 'on_sale' ? '在售' : '已下架'}</span>`) +
    row('详情图', (p.detailImages || []).length ? p.detailImages.map((url) => thumbHtml(url, '详情图')).join(' ') : '-') +
    row('图片路径', p.imageUrl ? `<a href="${escHtml(p.imageUrl)}" target="_blank">查看</a>` : '-') +
    `<div class="hint-live" style="margin:10px 0 0"><b>上架前算账</b> — 点下方按钮预览一整轮的收益/留存，留存为负必须调价。</div>
     <div class="drawer-acts">
      <button class="sm" data-act="previewEcon" data-id="${escHtml(p.id)}">算账</button>
      <button class="sm plain" data-act="previewStoredProduct" data-id="${escHtml(p.id)}">预览商品</button>
      <button class="sm" data-act="editProduct" data-id="${escHtml(p.id)}">编辑商品</button>
      <button class="sm ghost" data-act="editPrice" data-id="${escHtml(p.id)}" data-p1="${escHtml(p.priceFen)}" data-p2="${escHtml(p.costFen)}">改价/成本</button>
      <button class="sm ghost" data-act="assignMerchant" data-id="${escHtml(p.id)}">改归属商家</button>
      <button class="sm plain" data-act="toggleProduct" data-id="${escHtml(p.id)}" data-p1="${escHtml(p.status)}">${p.status === 'on_sale' ? '下架' : '上架'}</button>
    </div>`;
  document.getElementById('productDrawer').classList.add('on');
}
function closeProductDetail() { closeDrawer('productDrawer'); PD_CURRENT_ID = ''; }
function refreshProductDetail() { if (PD_CURRENT_ID) showProductDetail(PD_CURRENT_ID); }
async function createCategory() {
  const name = document.getElementById('catName').value.trim();
  const r = Number(document.getElementById('catR').value);
  const icon = document.getElementById('catIcon').value.trim();
  const res = await post('/api/admin/catalog/categories', { name, r, icon });
  if (res.error) { toast('失败：' + res.error, 'err'); return; }
  document.getElementById('catResult').textContent = `已创建（n=${res.category.n}）`;
  document.getElementById('catName').value = ''; document.getElementById('catR').value = ''; document.getElementById('catIcon').value = '';
  document.getElementById('prodCat').innerHTML = '';
  loadCatalog();
}
// 类目图标后台可换（此前 iconImage 只能改种子数据，换金刚区图标要动数据库）
function pickCatIcon(id) {
  const el = document.getElementById('caticon_' + id);
  if (el) el.click();
}
async function uploadCatIcon(input, id) {
  const file = input.files && input.files[0];
  if (!file) return;
  if (file.size > 4 * 1024 * 1024) { toast('图片不能超过 4MB', 'err'); input.value = ''; return; }
  const dataBase64 = await new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(fr.result);
    fr.onerror = () => rej(new Error('读取失败'));
    fr.readAsDataURL(file);
  }).catch(() => null);
  input.value = '';
  if (!dataBase64) { toast('图片读取失败', 'err'); return; }
  const up = await post('/api/admin/upload', { dataBase64 });
  if (!up || up.error || !up.url) { toast('上传失败：' + ((up && up.error) || '未知错误'), 'err'); return; }
  const res = await post('/api/admin/catalog/categories/update', { categoryId: id, iconImage: up.url });
  res.error ? toast('失败：' + res.error, 'err') : toast('类目图标已更新');
  loadCatalog();
}
async function updateCategoryR(id) {
  const r = Number(document.getElementById('r_' + id).value);
  if (!confirm(`确认修改该类目的让利率 r？这会改变该类目一轮的单数和优惠力度，影响进行中的轮次（敏感操作，全程留痕）。`)) return;
  const res = await post('/api/admin/catalog/categories/update', { categoryId: id, r });
  res.error ? toast('失败：' + res.error, 'err') : toast(`已修改，新的原价单数 n=${res.category.n}`);
  document.getElementById('prodCat').innerHTML = '';
  loadCatalog();
}

// ==================== 商品图片上传（后台直传公开素材目录） ====================
function pickProductImage(inputId, previewId) {
  const el = document.getElementById(inputId + 'File');
  if (el) { el.dataset.input = inputId; el.dataset.preview = previewId; el.click(); }
}
async function uploadProductImage(input, inputId, previewId) {
  const file = input.files && input.files[0];
  if (!file) return;
  const form = inputId === 'prodImg' ? 'create' : 'edit';
  if (PRODUCT_IMAGE_BUSY[form]) { input.value = ''; return; }
  if (file.size > 4 * 1024 * 1024) { toast('图片不能超过 4MB', 'err'); input.value = ''; return; }
  const version = EDIT_FORM_VERSION;
  PRODUCT_IMAGE_BUSY[form] = true;
  try {
    const dataBase64 = await new Promise((resolve, reject) => {
      const fr = new FileReader(); fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(new Error('图片读取失败')); fr.readAsDataURL(file);
    });
    const up = await post('/api/admin/upload', { dataBase64 });
    if (!up || up.error || !up.url) throw new Error((up && up.error) || '上传失败');
    if (form === 'edit' && version !== EDIT_FORM_VERSION) return;
    const target = document.getElementById(inputId);
    if (target) target.value = up.url;
    const pv = document.getElementById(previewId);
    if (pv) { pv.src = up.url; pv.style.display = ''; }
    if (form === 'create') syncCreateLivePreview();
    toast('图片已上传');
  } catch (e) { toast('图片上传失败：' + (e.message || '网络异常'), 'err'); }
  finally { input.value = ''; PRODUCT_IMAGE_BUSY[form] = false; }
}

// 详情图独立于主图；每张走既有后台上传及内容安全检测。
function renderDetailImages(form) {
  const list = document.getElementById(form + 'DetailList');
  if (!list) return;
  list.innerHTML = DETAIL_IMAGE_FORMS[form].map((url, i, all) => `
    <div class="detail-image-item"><img src="${escHtml(url)}" alt="详情图 ${i + 1}">
      <span>第 ${i + 1} 张</span>
      <button class="sm plain" onclick="moveDetailImage('${form}',${i},-1)" ${i === 0 ? 'disabled' : ''}>上移</button>
      <button class="sm plain" onclick="moveDetailImage('${form}',${i},1)" ${i === all.length - 1 ? 'disabled' : ''}>下移</button>
      <button class="sm plain" onclick="removeDetailImage('${form}',${i})">移除</button></div>`).join('');
  if (form === 'create') syncCreateLivePreview();
}
function moveDetailImage(form, index, direction) {
  const a = DETAIL_IMAGE_FORMS[form];
  const to = index + direction;
  if (!a || DETAIL_UPLOAD_BUSY[form] || index < 0 || to < 0 || to >= a.length) return;
  [a[index], a[to]] = [a[to], a[index]];
  renderDetailImages(form);
}
function removeDetailImage(form, index) {
  const a = DETAIL_IMAGE_FORMS[form];
  if (!a || DETAIL_UPLOAD_BUSY[form] || index < 0 || index >= a.length) return;
  a.splice(index, 1); renderDetailImages(form);
}
async function uploadDetailImages(input, form) {
  const files = Array.from(input.files || []); input.value = '';
  if (!DETAIL_IMAGE_FORMS[form] || !files.length || DETAIL_UPLOAD_BUSY[form]) return;
  if (files.length + DETAIL_IMAGE_FORMS[form].length > 10) return toast('详情图最多 10 张', 'err');
  if (files.some((f) => f.size > 4 * 1024 * 1024)) return toast('每张图片不能超过 4MB', 'err');
  const version = EDIT_FORM_VERSION;
  DETAIL_UPLOAD_BUSY[form] = true;
  try {
    for (const file of files) {
      const dataBase64 = await new Promise((resolve, reject) => {
        const reader = new FileReader(); reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error('图片读取失败')); reader.readAsDataURL(file);
      });
      const up = await post('/api/admin/upload', { dataBase64 });
      if (!up || up.error || !up.url) throw new Error((up && up.error) || '上传失败');
      if (form === 'edit' && version !== EDIT_FORM_VERSION) return;
      DETAIL_IMAGE_FORMS[form].push(up.url);
      renderDetailImages(form);
    }
    toast('详情图上传完成');
  } catch (e) { toast('详情图上传失败：' + (e.message || '网络异常') + '；已成功上传的图片已保留', 'err'); }
  finally { DETAIL_UPLOAD_BUSY[form] = false; }
}
function renderProductPreview(p) {
  const safeImage = (url) => typeof url === 'string' && /^\/(img|uploads)\/[\w\-./]+$/i.test(url) && !url.includes('..');
  const image = (url) => safeImage(url) ? `<img class="product-preview-image" src="${escHtml(url)}" alt="商品图片">` : '';
  const price = Number(p.priceFen);
  document.getElementById('productPreviewBody').innerHTML = image(p.imageUrl)
    + `<h3>${escHtml(p.name || '未填写商品名称')}</h3><p>标价 ${Number.isInteger(price) && price > 0 ? yuan(price) : '未填写'}</p>`
    + `<p>${escHtml(p.sellingPoint || '')}</p><h3>商品详情</h3><div class="product-preview-description">${escHtml(p.description || '')}</div>`
    + (Array.isArray(p.detailImages) ? p.detailImages : []).map(image).join('');
  document.getElementById('productPreviewDrawer').classList.add('on');
}
function previewProductForm(form) {
  const prefix = form === 'create' ? 'prod' : 'ep';
  const get = (id) => (document.getElementById(prefix + id).value || '').trim();
  let priceFen;
  try { priceFen = parseProductYuan(get('Price'), '标价'); } catch (_) { priceFen = 0; }
  renderProductPreview({ name: get('Name'), priceFen, imageUrl: get('Img'), sellingPoint: get('SellingPoint'), description: get('Desc'), detailImages: DETAIL_IMAGE_FORMS[form] });
}
function previewStoredProduct(id) {
  const p = PRODUCT_CACHE.find((x) => String(x.id) === String(id));
  if (!p) return toast('商品信息已过期，请刷新列表', 'err');
  renderProductPreview(p);
}

function syncCreateLivePreview() {
  const box = document.getElementById('createLivePreview');
  if (!box) return;
  // 局部降级：预览在独立沙箱/测试环境中运行时，admin-core.js 的全局 escHtml 可能不存在
  const esc = (typeof escHtml === 'function') ? escHtml
    : (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const val = (id) => ((document.getElementById(id) && document.getElementById(id).value) || '').trim();
  const safeImg = (url) => typeof url === 'string' && /^\/(img|uploads)\/[\w\-./]+$/i.test(url) && !url.includes('..');
  const name = val('prodName');
  const sp = val('prodSellingPoint');
  const desc = val('prodDesc');
  const imgUrl = val('prodImg');
  const delivery = val('prodDelivery') || 'express';
  const descCount = document.getElementById('prodDescCount');
  if (descCount) descCount.textContent = desc.length + ' / 2000';

  // 实时毛利测算
  const pill = document.getElementById('prodMarginPill');
  // 局部格式化，避免依赖 admin-core.js 的全局 yuan()（预览在独立沙箱/测试环境中也要能跑）
  const fmtYuan = (fen) => '¥' + ((fen || 0) / 100).toFixed(2);
  let priceFen = 0;
  let costFen = null;
  try { priceFen = parseProductYuan(val('prodPrice'), '标价'); } catch (_) { priceFen = 0; }
  try { costFen = val('prodCost') === '' ? null : parseProductYuan(val('prodCost'), '成本'); } catch (_) { costFen = null; }
  if (pill) {
    if (priceFen > 0 && costFen !== null) {
      const gross = priceFen - costFen;
      if (gross <= 0) {
        pill.className = 'prod-margin-pill warn';
        pill.innerHTML = '<span>成本须低于标价</span><b>毛利 ' + fmtYuan(gross) + '</b>';
      } else {
        const rate = ((gross / priceFen) * 100).toFixed(1);
        pill.className = 'prod-margin-pill';
        pill.innerHTML = '<span>预估毛利 <b>' + fmtYuan(gross) + '</b></span><span>毛利率 <b>' + rate + '%</b></span>';
      }
    } else {
      pill.className = 'prod-margin-pill empty';
      pill.textContent = '填写标价与成本后，自动测算毛利与毛利率';
    }
  }

  // 右侧小程序模拟预览
  const heroHtml = safeImg(imgUrl)
    ? `<img class="phone-hero" src="${esc(imgUrl)}" alt="商品主图">`
    : '<div class="phone-hero-empty">上传主图后在此预览</div>';
  const priceText = priceFen > 0 ? (priceFen / 100).toFixed(2) : '0.00';
  const tags = delivery === 'store'
    ? '<span class="phone-tag">到店使用</span><span class="phone-tag">凭码核销</span>'
    : '<span class="phone-tag">全场包邮</span><span class="phone-tag">7天无理由</span>';
  const detailImgs = (DETAIL_IMAGE_FORMS.create || []).filter(safeImg)
    .map((u) => `<img class="phone-dimg" src="${esc(u)}" alt="详情图">`).join('');
  const detailCard = (desc || detailImgs)
    ? `<div class="phone-card"><div class="phone-sec-h">商品详情</div>${desc ? `<div class="phone-desc">${esc(desc)}</div>` : ''}${detailImgs}</div>`
    : '<div class="phone-card"><div class="phone-sec-h">商品详情</div><div class="phone-desc" style="color:#9ca3af">填写商品详情文字或上传详情图后，将在此展示</div></div>';
  box.innerHTML = heroHtml
    + `<div class="phone-card"><div class="phone-price"><small>¥</small>${esc(priceText)}</div>`
    + `<div class="phone-name">${esc(name || '商品名称预览')}</div>`
    + (sp ? `<div class="phone-sp">${esc(sp)}</div>` : '')
    + `<div class="phone-tags">${tags}</div></div>`
    + detailCard;
}

function resetProductForm() {
  DETAIL_IMAGE_FORMS.create = []; renderDetailImages('create');
  ['prodName', 'prodPrice', 'prodCost', 'prodTaxRate', 'prodOpCost', 'prodImg', 'prodSellingPoint', 'prodDesc'].forEach((id) => {
    const el = document.getElementById(id); if (el) el.value = '';
  });
  const pv = document.getElementById('prodImgPreview');
  if (pv) { pv.style.display = 'none'; pv.removeAttribute('src'); }
  syncCreateLivePreview();
}
function openCreateProduct() {
  document.getElementById('createProductDrawer').classList.add('on');
  syncCreateLivePreview();
}
function closeCreateProduct(event) {
  closeDrawer('createProductDrawer', event);
}
async function createProduct() {
  const submit = document.getElementById('createProductSubmit');
  if (submit.disabled) return;
  if (DETAIL_UPLOAD_BUSY.create || PRODUCT_IMAGE_BUSY.create) return toast('图片上传中，请稍后提交', 'err');
  const taxRaw = document.getElementById('prodTaxRate').value;
  const opRaw = document.getElementById('prodOpCost').value;
  let amounts;
  try { amounts = productPriceFields(document.getElementById('prodPrice').value, document.getElementById('prodCost').value, opRaw); }
  catch (e) { toast(e.message, 'err'); return; }
  const body = {
    categoryId: document.getElementById('prodCat').value,
    name: document.getElementById('prodName').value.trim(),
    priceFen: amounts.priceFen,
    costFen: amounts.costFen,
    deliveryType: document.getElementById('prodDelivery').value,
    merchantId: document.getElementById('prodMerchant').value || undefined,
    imageUrl: document.getElementById('prodImg').value.trim(),
    detailImages: [...DETAIL_IMAGE_FORMS.create],
    sellingPoint: document.getElementById('prodSellingPoint').value.trim(),
    description: document.getElementById('prodDesc').value.trim(),
    taxFeeRate: taxRaw === '' ? undefined : Number(taxRaw),
    opCostFen: amounts.opCostFen,
  };
  submit.disabled = true;
  let res;
  try { res = await post('/api/admin/catalog/products', body); }
  catch (e) { toast('上架失败：' + (e.message || '网络异常'), 'err'); return; }
  finally { submit.disabled = false; }
  if (!res || res.error || !res.product) { toast('失败：' + ((res && res.error) || '响应异常'), 'err'); return; }
  toast('上架成功');
  resetProductForm();
  closeCreateProduct();
  previewEcon(res.product.id); // 上架即算账，留存为负立刻可见
  loadCatalog();
}

// ==================== 完整编辑商品（名称 / 类目 / 价格 / 成本 / 图文 / 配送） ====================
let EDIT_PRODUCT_ID = '';
function editProduct(id) {
  const p = PRODUCT_CACHE.find((x) => String(x.id) === String(id));
  if (!p) return toast('商品信息已过期，请刷新列表', 'err');
  EDIT_PRODUCT_ID = String(id);
  PD_CURRENT_ID = '';
  EDIT_FORM_VERSION++;
  DETAIL_IMAGE_FORMS.edit = Array.isArray(p.detailImages) ? [...p.detailImages] : [];
  const cats = CATALOG_META.cats || [];
  const catOpts = cats.map((c) => `<option value="${escHtml(c.id)}" ${String(c.id) === String(p.categoryId) ? 'selected' : ''}>${escHtml(c.name)}（n=${c.n ?? '-'}）</option>`).join('');
  const merchants = CATALOG_META.merchants || [];
  const missingMerchant = p.merchantId && !merchants.some((m) => String(m.id) === String(p.merchantId));
  const merchantOpts = '<option value="">平台自营</option>' + (missingMerchant ? `<option value="${escHtml(p.merchantId)}">${escHtml(p.merchantId)}（当前归属）</option>` : '') + merchants
    .map((m) => `<option value="${escHtml(m.id)}">${escHtml(m.name)}</option>`).join('');
  const body = `
    <details class="hint-live" style="margin-bottom:12px">
      <summary>新手填写指引（价格、成本、图片和商品介绍）</summary>
      <p><b>标价：</b>按元填写，最多两位小数，99 元填 99，9.9 元填 9.90。</p>
      <p><b>成本：</b>每件的进货、包装及商家承担的物流等实际成本，按元填写且低于标价；例如 45 元填 45。税费和每单运营成本在独立字段填写，不要重复计入。</p>
      <p><b>商品图片：</b>上传清晰真实的主图，支持 PNG、JPEG、WEBP，最大 4MB，需通过安全检测。主图为一张，另可上传最多 10 张详情图并调整顺序。</p>
      <p><b>商品介绍：</b>卖点不超过 60 字；详情用纯文字分段介绍产地、规格、成分或材质、使用方法和配送说明，不超过 2000 字；详情图在下方单独上传。</p>
      <p><b>其他：</b>税费+通道费率 0.06 表示 6%，运营成本以元/单填写；编辑时留空表示保留原值。保存后可点击“算账”检查平台留存。</p>
    </details>
    <div class="frow">
      <div class="field"><div class="f-label">商品名称</div><input id="epName" value="${escHtml(p.name)}" style="width:200px"></div>
      <div class="field"><div class="f-label">所属类目</div><select id="epCat">${catOpts}</select></div>
      <div class="field"><div class="f-label">标价（元）</div><input id="epPrice" type="text" inputmode="decimal" value="${escHtml(productFenToYuan(p.priceFen))}" style="width:110px"></div>
      <div class="field"><div class="f-label">成本（元）</div><input id="epCost" type="text" inputmode="decimal" value="${escHtml(productFenToYuan(p.costFen))}" style="width:110px"></div>
    </div>
    <div class="frow">
      <div class="field"><div class="f-label">税费+通道费率</div><input id="epTaxRate" type="number" step="0.01" min="0" max="0.5" value="${p.taxFeeRate ?? ''}" style="width:120px"></div>
      <div class="field"><div class="f-label">运营成本（元/单）</div><input id="epOpCost" type="text" inputmode="decimal" value="${escHtml(productFenToYuan(p.opCostFen))}" style="width:120px"></div>
      <div class="field"><div class="f-label">配送方式</div><select id="epDelivery"><option value="express" ${p.deliveryType === 'store' ? '' : 'selected'}>快递到家</option><option value="store" ${p.deliveryType === 'store' ? 'selected' : ''}>到店自提/核销</option></select></div>
      <div class="field"><div class="f-label">归属商家</div><select id="epMerchant">${merchantOpts}</select></div>
    </div>
    <div class="frow">
      <div class="field"><div class="f-label">商品卖点</div><input id="epSellingPoint" maxlength="60" value="${escHtml(p.sellingPoint || '')}" style="width:260px"></div>
    </div>
    <div class="frow"><div class="field" style="flex:1"><div class="f-label">商品详情</div><textarea id="epDesc" maxlength="2000" rows="5" style="width:100%;padding:8px;border:1px solid var(--line);border-radius:8px">${escHtml(p.description || '')}</textarea></div></div>
    <div class="frow">
      <div class="field"><div class="f-label">商品图片</div>
        <button class="sm plain" onclick="pickProductImage('epImg','epImgPreview')">上传图片</button>
        <input type="file" id="epImgFile" accept="image/png,image/jpeg,image/webp" style="display:none" onchange="uploadProductImage(this,'epImg','epImgPreview')">
        <input id="epImg" value="${escHtml(p.imageUrl || '')}" placeholder="/uploads/xxx.png" style="width:240px">
        <img id="epImgPreview" class="thumb" src="${escHtml(p.imageUrl || '')}" alt="" style="${p.imageUrl ? '' : 'display:none;'}margin-left:6px">
      </div>
    </div>
    <div class="field product-detail-field"><div class="f-label">商品详情图（最多 10 张）</div>
      <div class="muted">按展示顺序上传，每张不超过 4MB，可调整顺序或移除。</div>
      <input type="file" id="editDetailFiles" accept="image/png,image/jpeg,image/webp" multiple onchange="uploadDetailImages(this,'edit')">
      <div id="editDetailList" class="detail-image-list"></div>
    </div>
    <div class="drawer-acts">
      <button class="sm plain" onclick="previewProductForm('edit')">预览商品</button>
      <button class="sm" onclick="saveProductEdit()">保存修改</button>
      <button class="sm plain" onclick="closeEditProduct()">取消</button>
    </div>
    <div class="muted" style="margin-top:8px">改价/改类目只影响后续订单，已成交订单按下单快照结算；改类目会同步改变该商品的阶梯参数 r/n。</div>`;
  document.getElementById('pdTitle').textContent = '编辑商品 · ' + (p.name || '');
  document.getElementById('pdBody').innerHTML = body;
  renderDetailImages('edit');
  document.getElementById('productDrawer').classList.add('on');
  const msel = document.getElementById('epMerchant');
  if (msel) msel.value = p.merchantId || '';
}
function closeEditProduct() { EDIT_FORM_VERSION++; EDIT_PRODUCT_ID = ''; closeDrawer('productDrawer'); PD_CURRENT_ID = ''; }
async function saveProductEdit() {
  if (!EDIT_PRODUCT_ID) return;
  if (DETAIL_UPLOAD_BUSY.edit || PRODUCT_IMAGE_BUSY.edit) return toast('图片上传中，请稍后保存', 'err');
  const taxRaw = document.getElementById('epTaxRate').value;
  const opRaw = document.getElementById('epOpCost').value;
  let amounts;
  try { amounts = productPriceFields(document.getElementById('epPrice').value, document.getElementById('epCost').value, opRaw); }
  catch (e) { toast(e.message, 'err'); return; }
  const body = {
    id: EDIT_PRODUCT_ID,
    name: document.getElementById('epName').value.trim(),
    categoryId: document.getElementById('epCat').value,
    priceFen: amounts.priceFen,
    costFen: amounts.costFen,
    taxFeeRate: taxRaw === '' ? undefined : Number(taxRaw),
    opCostFen: amounts.opCostFen,
    deliveryType: document.getElementById('epDelivery').value,
    merchantId: document.getElementById('epMerchant').value,
    sellingPoint: document.getElementById('epSellingPoint').value,
    description: document.getElementById('epDesc').value,
    imageUrl: document.getElementById('epImg').value.trim(),
    detailImages: [...DETAIL_IMAGE_FORMS.edit],
  };
  const res = await post('/api/admin/catalog/products/update', body);
  if (res.error) { toast('保存失败：' + res.error, 'err'); return; }
  toast('商品已更新');
  closeEditProduct();
  await loadCatalog();
}
async function previewEcon(productId) {
  const el = document.getElementById('econPreview');
  try {
    const d = await authed('/api/admin/economics/preview?productId=' + encodeURIComponent(productId)).then((r) => r.json());
    if (d.error) { el.textContent = '算账失败：' + d.error; return; }
    const rows = d.rows.map((r) =>
      `<tr><td>第 ${r.step} 单</td><td>${(r.paidFen / 100).toFixed(2)}</td><td>${(r.allocFen / 100).toFixed(2)}</td><td>${(r.commissionBaseFen / 100).toFixed(2)}</td></tr>`).join('');
    const bad = d.platformRetainFen < 0;
    el.innerHTML = `<b>${escHtml(d.productName)}</b>（n=${d.n}，税率 ${d.taxFeeRate}，运营 ${yuan(d.opCostFen)} /单）`
      + `<table style="margin-top:8px"><thead><tr><th>第几单</th><th>实付(元)</th><th>可分配收益(元)</th><th>佣金基数(元)</th></tr></thead><tbody>${rows}</tbody></table>`
      + `<p style="margin:8px 0 0" class="${bad ? 'warn' : 'ok'}">一整轮可分配 ${d.allocTotalYuan} 元 · 佣金基数合计 ${d.commissionBaseTotalYuan} 元 · <b>平台留存 ${d.platformRetainYuan} 元</b>`
      + (bad ? ' ⚠️ 为负：必须调价 / 调 r / 降成本' : ' ✓ 不会亏') + '</p>';
  } catch (e) { el.textContent = '算账失败：' + e.message; }
}
async function editPrice(id, oldPrice, oldCost) {
  const priceRaw = prompt('新标价（元）：', productFenToYuan(Number(oldPrice)));
  if (priceRaw === null) return;
  const costRaw = prompt('新成本（元）：', productFenToYuan(Number(oldCost)));
  if (costRaw === null) return;
  let amounts;
  try { amounts = productPriceFields(priceRaw, costRaw, ''); }
  catch (e) { toast(e.message, 'err'); return; }
  const res = await post('/api/admin/catalog/products/update', { id, priceFen: amounts.priceFen, costFen: amounts.costFen });
  res.error ? toast('失败：' + res.error, 'err') : toast('已更新（已成交订单按下单快照结算，不追溯）');
  loadCatalog();
}
async function assignMerchant(id) {
  const merchantId = prompt('输入商家 ID（留空表示平台自营）：', '');
  if (merchantId === null) return;
  const res = await post('/api/admin/catalog/products/update', { id, merchantId: merchantId.trim() });
  res.error ? toast('失败：' + res.error, 'err') : toast('已更新商家归属');
  loadCatalog();
}
async function toggleProduct(id, status) {
  const to = status === 'on_sale' ? 'off_sale' : 'on_sale';
  if (to === 'off_sale' && !confirm('确认下架？下架后用户不能新下单，已在进行中的轮次不受影响。')) return;
  const res = await post('/api/admin/catalog/products/update', { id, status: to });
  res.error ? toast('失败：' + res.error, 'err') : toast('已更新');
  loadCatalog();
}

// ==================== 商品审核（商家提交，V3.23） ====================
function renderPendingProducts(list) {
  const tb = document.querySelector('#prodPending tbody');
  if (!tb) return;
  if (!list.length) { tb.innerHTML = '<tr><td colspan="8"><div class="empty"><div class="e-icon">✅</div>暂无待审核商品</div></td></tr>'; return; }
  tb.innerHTML = list.map((p) =>
    `<tr><td class="muted">${escHtml(String(p.submittedAt || '').slice(0, 16).replace('T', ' '))}</td>
      <td>${escHtml(p.merchantName || '-')}</td>
      <td><div class="prod-cell">${thumbHtml(p.imageUrl, p.name)}<div class="p-name">${escHtml(p.name)}
        ${p.sellingPoint ? `<div class="muted" style="font-size:12px;color:#8F1F26">${escHtml(p.sellingPoint)}</div>` : ''}
        ${p.description ? `<details style="margin-top:4px"><summary class="muted" style="cursor:pointer">查看商品详情文案</summary><div style="white-space:pre-wrap;line-height:1.6;max-width:420px;margin-top:4px">${escHtml(p.description)}</div></details>` : '<div class="muted" style="font-size:12px">未填写详情文案</div>'}
      </div></div></td>
      <td>${escHtml(p.categoryName || '-')}（n=${p.n ?? '-'}）</td>
      <td class="money">${yuan(p.priceFen)}</td><td class="money">${yuan(p.costFen)}</td>
      <td>${p.deliveryType === 'store' ? '<span class="tag blue">到店</span>' : '<span class="tag orange">快递</span>'}</td>
      <td><button class="sm ghost" data-act="previewEcon" data-id="${escHtml(p.id)}">算账</button>
          <button class="sm" data-act="reviewProduct" data-id="${escHtml(p.id)}" data-p1="true">通过</button>
          <button class="sm ghost" data-act="reviewProduct" data-id="${escHtml(p.id)}" data-p1="false">驳回</button></td></tr>`).join('');
}
async function reviewProduct(id, approved) {
  let note = '';
  if (!approved) {
    note = prompt('驳回原因（必填，商家可见，修改后可重新提交）：') || '';
    if (!note.trim()) return;
  } else if (!confirm('确认通过？通过后商品立即上架售卖。建议先点「算账」确认平台留存 ≥ 0。')) return;
  const res = await post('/api/admin/catalog/products/review', { productId: String(id), approved, note: note.trim() });
  res.error ? toast('失败：' + res.error, 'err') : toast(approved ? '已通过，商品上架' : '已驳回');
  loadCatalog();
}