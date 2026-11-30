'use strict';
const test=require('node:test'); const assert=require('node:assert/strict'); const express=require('express');
const {createStore}=require('../src/store'); const {buildContext}=require('../src/app-context'); const svc=require('../src/services'); const catalog=require('../src/domain/catalog');

test('商品提交、审核、公开展示与停用商家后的展示和下单限制', async () => {
  const db=createStore(); db.merchants.insert({id:'m',status:'active'}); db.categories.insert({id:'c',name:'餐饮',r:.2}); db.users.insert({id:'u'});
  const ctx=buildContext({db,UPLOAD_DIR:'unused',PRIVATE_UPLOAD_DIR:'unused'}); const app=express(); app.use(express.json()); app.use((req,res,next)=>{req.user=null; next();}); require('../src/routes/public')(app,ctx);
  const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));}); const base='http://127.0.0.1:'+server.address().port;
  const list=()=>fetch(base+'/api/products').then(r=>r.json()); const detail=(id)=>fetch(base+'/api/products/'+id);
  try {
    const p=catalog.submitProductByMerchant(db,{merchantId:'m',categoryId:'c',name:'商品',priceFen:1000,costFen:200,deliveryType:'store',imageUrl:'/uploads/main.jpg',description:'描述'});
    assert.equal((await list()).length,0); assert.equal((await detail(p.id)).status,404);
    catalog.reviewProductSubmission(db,{productId:p.id,approved:true});
    let items=await list(); assert.equal(items.length,1); assert.equal(items[0].costFen,undefined);
    assert.equal((await (await detail(p.id)).json()).purchasable,true);
    db.merchants.update('m',{status:'disabled'});
    assert.equal((await list()).length,0); assert.equal((await (await detail(p.id)).json()).purchasable,false);
    assert.throws(()=>svc.createOrder(db,{userId:'u',productId:p.id,idempotencyKey:'order123'}),/不可售/);
    db.merchants.update('m',{status:'active'}); assert.equal((await list()).length,1);
    assert.ok(svc.createOrder(db,{userId:'u',productId:p.id,idempotencyKey:'order123'}).order);
  } finally {await new Promise(resolve=>server.close(resolve));}
});
