'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createStore } = require('../src/store');
const { buildContext } = require('../src/app-context');
const ac = require('../src/domain/adCenter');
const ar = require('../src/domain/adReward');
const svc = require('../src/services');

test('生产广告资金与无可信凭证的奖励一律拒绝且不修改存量', () => {
  const previous = process.env.NODE_ENV;
  const db = createStore(); db.merchants.insert({id:'m',status:'active'});
  db.adVideos.insert({id:'v',merchantId:'m',status:'active',budgetFen:1000,spentFen:100,claimedIpCount:1,targetIpCount:10});
  db.adVideoSettlements.insert({id:'s',merchantId:'m',videoId:'v',status:'pending_refund',refundFen:900});
  try {
    process.env.NODE_ENV = 'production';
    for (const fn of [
      () => ac.grantQuota(db,{merchantId:'m',fen:100}),
      () => ac.createVideoWithQuota(db,{merchantId:'m'}),
      () => ac.appendBudgetWithQuota(db,{videoId:'v',amountFen:100}),
      () => ac.settleVideo(db,{videoId:'v'}),
      () => ac.markSettlementRefunded(db,{settlementId:'s'}),
      () => ac.adminBookAdSlot(db,{merchantId:'m'}),
      () => ar.startWatch(db,{videoId:'v',userId:'u',ip:'1'}),
      () => ar.reward(db,{videoId:'v',userId:'u',ip:'1'}),
      () => svc.startAdTask(db,{userId:'u',date:'2026-01-01'}),
      () => svc.finishAdTask(db,{userId:'u',date:'2026-01-01'}),
    ]) assert.throws(fn, /暂不可用/);
    assert.deepEqual(ar.listVideosForUser(db,'u'), []);
    assert.equal(db.adVideos.get('v').status,'active');
    assert.equal(db.adVideoSettlements.get('s').status,'pending_refund');
    assert.equal(db.adQuotaFlows.all().length,0);
  } finally { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; }
});

test('任务HTTP入口不接受直接完成广告浏览、伪造时间和历史日期', async () => {
  const db=createStore(); db.users.insert({id:'u'}); db.products.insert({id:'p'});
  const ctx=buildContext({db,UPLOAD_DIR:'unused',PRIVATE_UPLOAD_DIR:'unused'});
  ctx.requireUser=(req,res,next)=>{req.user=db.users.get('u');next();};
  const app=express(); app.use(express.json()); require('../src/routes/user')(app,ctx);
  const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  const post=async(path,body)=>{const r=await fetch(`http://127.0.0.1:${server.address().port}${path}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});return {status:r.status,data:await r.json()};};
  try {
    assert.equal((await post('/api/tasks/complete',{taskType:'browse:p',date:'2000-01-01'})).status,400);
    assert.equal((await post('/api/tasks/complete',{taskType:'ad',date:'2000-01-01'})).status,400);
    assert.equal((await post('/api/tasks/browse-start',{productId:'fake'})).status,400);
    assert.equal((await post('/api/tasks/browse-start',{productId:'p',date:'2000-01-01'})).status,200);
    assert.equal((await post('/api/tasks/browse-finish',{productId:'p',date:'2000-01-01',minDwellMs:0,now:Date.now()+999999})).status,400);
    assert.equal((await post('/api/tasks/complete',{taskType:'sign_in',date:'2000-01-01'})).status,200);
    assert.equal(db.taskRecords.where(r=>r.date==='2000-01-01').length,0);
  } finally { await new Promise(resolve=>server.close(resolve)); }
});
