'use strict';
const test=require('node:test'); const assert=require('node:assert/strict'); const vm=require('node:vm'); const fs=require('node:fs'); const path=require('node:path');
test('看板在子管理员无订单商家等权限时仍可渲染，未知数据不显示为零',async()=>{
  const nodes={}; const doc={getElementById(id){return nodes[id] ||= {innerHTML:'',textContent:'',classList:{toggle(){}}};}};
  const ok=(d)=>({ok:true,json:async()=>d}); const denied=()=>({ok:false,json:async()=>({error:'无权限'})});
  const fetch=async(url)=>url==='/api/home'?ok({switches:{}}):url==='/api/dividend/pool'?ok({balanceFen:0}):url==='/api/contribution/value'?ok({}):ok({users:0});
  const authed=async(url)=>url==='/api/admin/orders/fulfillment-summary'?ok({}):url==='/api/admin/stats/daily'?ok([]):denied();
  const context={document:doc,fetch,authed,S:{},yuan:(v)=>`¥${(v/100).toFixed(2)}`,escHtml:String,loadAudit:()=>{},console};
  vm.createContext(context); vm.runInContext(fs.readFileSync(path.join(__dirname,'../public/js/admin-overview.js'),'utf8'),context);
  context.loadTrend=()=>{}; await context.loadOverview();
  assert.match(nodes.kpis.innerHTML,/无权限或加载失败/); assert.match(nodes.todoGrid.innerHTML,/无权限或加载失败/);
  assert.match(nodes.fundCards.innerHTML,/平台留存（账面）/); assert.doesNotMatch(nodes.fundCards.innerHTML,/已对账/);
});
