'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const express = require('express'); const {createStore}=require('../src/store'); const {buildContext}=require('../src/app-context');

test('后台退款及售后受理先验证订单状态，不向支付通道提交无效订单', async () => {
  const db=createStore(); const ctx=buildContext({db,UPLOAD_DIR:'unused',PRIVATE_UPLOAD_DIR:'unused'}); let calls=0;
  ctx.adminAuth = { ...ctx.adminAuth, sessionByToken: () => ({username:'tester'}) };
  ctx.ensureWxRefund=async()=>{ calls++; return {status:'PROCESSING',refundNo:'RF_test'}; };
  const app=express(); app.use(express.json()); app.use((req,res,next)=>{req.admin={username:'tester'};next();}); require('../src/routes/admin')(app,ctx);
  const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  const post=async(path,body)=>{const r=await fetch(`http://127.0.0.1:${server.address().port}${path}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});return {status:r.status,data:await r.json()};};
  try {
    db.orders.insert({id:'cancel',status:'cancelled',payType:'WX_PAY',paidFen:1000});
    db.orders.insert({id:'paid',status:'paid',payType:'WX_PAY',paidFen:1000});
    assert.equal((await post('/api/admin/orders/refund',{orderId:'cancel'})).status,400);
    assert.equal((await post('/api/admin/orders/after-sale/resolve',{orderId:'paid',approved:true})).status,400);
    assert.equal(calls,0);
    db.orders.update('paid',{afterSaleStatus:'applying'});
    const valid=await post('/api/admin/orders/after-sale/resolve',{orderId:'paid',approved:true});
    assert.equal(valid.status,200); assert.equal(valid.data.pending,true); assert.equal(calls,1);
  } finally { await new Promise(resolve=>server.close(resolve)); }
});
