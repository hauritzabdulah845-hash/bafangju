'use strict';
const test=require('node:test'); const assert=require('node:assert/strict'); const fs=require('node:fs'); const vm=require('node:vm'); const path=require('node:path');
const root=path.join(__dirname,'../../bafangju-miniprogram-user');

test('文案缓存过期时等待最新请求，同一轮请求合并且失败回退旧缓存', async () => {
  const src=fs.readFileSync(path.join(root,'utils/content.js'),'utf8'); let calls=0, resolve;
  const api={get:()=>{calls++; return new Promise(r=>resolve=r);}}; const storage={items:{'rules.header':'旧'},ts:1};
  const sandbox={require:()=>api,wx:{getStorageSync:()=>storage,setStorageSync:()=>{}},module:{exports:{}},Date,Promise};
  vm.runInNewContext(src,sandbox); const c=sandbox.module.exports;
  const a=c.ready(), b=c.ready(); assert.equal(calls,1);
  resolve({items:{'rules.header':'新'}}); await Promise.all([a,b]); assert.equal(c.text('rules.header'),'新');
  assert.equal((await c.ready())['rules.header'],'新'); assert.equal(calls,1);
});

test('备案标签安全转义文本与链接，避免 HTML 注入', async () => {
  const src=fs.readFileSync(path.join(__dirname,'../public/js/filing-badge.js'),'utf8');
  const element={getAttribute:()=> 'both',innerHTML:''};
  const document={readyState:'complete',querySelectorAll:()=>[element]};
  const fetch=async()=>({ok:true,json:async()=>({icp:{no:'<img src=x onerror=alert(1)>',link:'https://safe.gov.cn/" onclick="alert(1)'},police:null})});
  vm.runInNewContext(src,{document,fetch,window:{}}); await new Promise(resolve=>setImmediate(resolve));
  assert.ok(!element.innerHTML.includes('<img')); assert.ok(element.innerHTML.includes('&lt;img')); assert.ok(element.innerHTML.includes('&quot;'));
});

test('网络失败时文案读取保留本地缓存', async () => {
  const src=fs.readFileSync(path.join(root,'utils/content.js'),'utf8');
  const sandbox={require:()=>({get:()=>Promise.reject(Error('offline'))}),wx:{getStorageSync:()=>({items:{'rules.header':'缓存版本'},ts:1}),setStorageSync:()=>{}},module:{exports:{}},Date,Promise};
  vm.runInNewContext(src,sandbox); const c=sandbox.module.exports;
  assert.equal((await c.ready())['rules.header'],'缓存版本'); assert.equal(c.text('rules.header'),'缓存版本');
});

test('首页已配置空运营帧时不复活默认帧，商家广告仍展示', () => {
  const src=fs.readFileSync(path.join(root,'pages/index/index.js'),'utf8'); let page;
  const sandbox={require:()=>({BASE_URL:'https://example.test'}),getApp:()=>({globalData:{}}),Page:x=>{page=x;},wx:{},console};
  vm.runInNewContext(src,sandbox);
  assert.equal(page.buildSlides([],[]).length,0);
  const ad=page.buildSlides([{bookingId:'a',title:'活动'}],[]);
  assert.equal(ad.length,1); assert.equal(ad[0].type,'ad');
  assert.ok(page.buildSlides([],null).length>0);
});
