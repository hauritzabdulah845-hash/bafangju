'use strict';
const $ = (id) => document.getElementById(id);
let profile = null;
let galleryUrls = [];
let coverUrl = '';
const token = () => localStorage.getItem('localMerchantToken') || '';
async function api(path, method = 'GET', body) {
  const res = await fetch(path, {
    method, headers: { 'content-type': 'application/json', ...(token() ? { Authorization: 'Bearer ' + token() } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const err = new Error(data.error || `请求失败（${res.status}）`); err.status = res.status; throw err; }
  return data;
}
function drawProfile() {
  $('loginPanel').hidden = true; $('profilePanel').hidden = false;
  $('shopName').textContent = profile.name || '门店资料';
  $('phone').value = profile.phone || '';
  $('businessHours').value = profile.businessHours || '';
  $('address').value = profile.address || '';
  $('intro').value = profile.intro || '';
  $('discountPercent').value = Number(profile.discountPercent) > 0 ? profile.discountPercent : '';
  $('memberOffer').textContent = profile.memberOffer || '暂无平台确认的优惠说明';
  coverUrl = profile.coverUrl || '';
  $('coverPreview').src = coverUrl || '';
  $('coverPreview').hidden = !coverUrl;
  $('coverAlert').hidden = !!coverUrl;
  galleryUrls = Array.isArray(profile.galleryUrls) ? profile.galleryUrls.slice(0, 9) : [];
  drawGallery();
}
function drawGallery() {
  const box = $('galleryPreview'); box.replaceChildren();
  for (const url of galleryUrls) { const img = document.createElement('img'); img.src = url; img.alt = '门店照片'; box.appendChild(img); }
}
function readBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '');
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}
async function uploadImage(file) {
  const dataBase64 = await readBase64(file);
  const result = await api('/api/upload', 'POST', { purpose: 'material', dataBase64 });
  if (result.securityStatus === 'review') throw new Error(result.warning || '图片需审核通过后才能发布');
  return result.url;
}
$('loginBtn').addEventListener('click', async () => {
  $('loginError').textContent = '';
  try {
    const result = await api('/api/local-merchant/login', 'POST', { username: $('username').value.trim(), password: $('password').value });
    localStorage.setItem('localMerchantToken', result.token);
    profile = result.merchant;
    await loadProfile();
  } catch (e) { $('loginError').textContent = e.message; }
});
async function loadProfile() {
  try { profile = await api('/api/local-merchant/profile'); drawProfile(); }
  catch (e) {
    if (e.status === 401) { localStorage.removeItem('localMerchantToken'); $('profilePanel').hidden = true; $('loginPanel').hidden = false; }
    else $('profileError').textContent = e.message;
  }
}
$('coverFile').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0]; if (!file) return;
  $('profileError').textContent = '正在上传店招照片…';
  try { coverUrl = await uploadImage(file); $('coverPreview').src = URL.createObjectURL(file); $('coverPreview').hidden = false; $('coverAlert').hidden = true; $('profileError').textContent = '店招照片已上传，点击保存后生效。'; }
  catch (err) { $('profileError').textContent = err.message; }
});
$('galleryFiles').addEventListener('change', async (e) => {
  const files = [...(e.target.files || [])].slice(0, 9 - galleryUrls.length);
  if (!files.length) return;
  $('profileError').textContent = '正在上传相册…';
  try { const uploads = await Promise.all(files.map(uploadImage)); galleryUrls = galleryUrls.concat(uploads).slice(0, 9); drawGallery(); $('profileError').textContent = '相册已上传，点击保存后生效。'; }
  catch (err) { $('profileError').textContent = err.message; }
  e.target.value = '';
});
$('saveBtn').addEventListener('click', async () => {
  $('profileError').textContent = '';
  try {
    const result = await api('/api/local-merchant/profile', 'POST', {
      coverUrl, galleryUrls, phone: $('phone').value.trim(), businessHours: $('businessHours').value.trim(),
      address: $('address').value.trim(), intro: $('intro').value.trim(), discountPercent: $('discountPercent').value.trim(),
    });
    profile = result.profile; drawProfile(); $('profileError').textContent = '门店资料已保存。';
  } catch (e) { $('profileError').textContent = e.message; }
});
$('logoutBtn').addEventListener('click', async () => {
  try { await api('/api/local-merchant/logout', 'POST', {}); } catch (_) {}
  localStorage.removeItem('localMerchantToken'); location.reload();
});
if (token()) loadProfile();
