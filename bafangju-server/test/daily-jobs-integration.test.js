'use strict';
const test=require('node:test'); const assert=require('node:assert/strict');
const fs=require('node:fs'); const os=require('node:os'); const path=require('node:path');
const {createStore,audit}=require('../src/store'); const {buildContext}=require('../src/app-context');
const createDailyJobs=require('../src/daily-jobs'); const bizdate=require('../src/domain/bizdate');

test('真实领域模块与 SQLite 连接：超时订单、快照、广告到期和自动收货持久化', () => {
  const old=process.env.NODE_ENV; process.env.NODE_ENV='production';
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bfj-jobs-')); const file=path.join(dir,'store.sqlite');
  try {
    const db=createStore({sqlitePath:file}); const ctx=buildContext({db,UPLOAD_DIR:dir,PRIVATE_UPLOAD_DIR:dir});
    ctx.sweepProcessingRefunds=undefined; // 无需连接真实微信
    db.users.insert({id:'u'}); db.taskRecords.insert({userId:'u',date:bizdate.yesterday(),status:'done',taskType:'sign_in'});
    db.orders.insert({id:'expired',status:'pending_pay',expireAt:Date.now()-5000});
    db.orders.insert({id:'shipped',userId:'u',status:'shipped',shippedAt:new Date(Date.now()-10*864e5).toISOString()});
    db.adSlots.insert({id:'slot',status:'occupied'});
    db.adBookings.insert({id:'booking',slotId:'slot',status:'active',reviewStatus:'approved',endAt:new Date(Date.now()-5000).toISOString()});
    createDailyJobs(ctx).runDailyJobsOnce();
    const db2=createStore({sqlitePath:file});
    assert.equal(db2.orders.get('expired').status,'cancelled'); assert.equal(db2.orders.get('shipped').status,'done');
    assert.equal(db2.adBookings.get('booking').status,'expired'); assert.equal(db2.adSlots.get('slot').status,'available');
    assert.equal(db2.activitySnapshots.where(x=>x.userId==='u' && x.date===bizdate.yesterday()).length,1);
    const detail=JSON.parse(db2.auditLogs.items.find(x=>x.action==='daily_jobs').detail);
    assert.ok(detail.completed.includes('auto_receive')); assert.ok(detail.skipped.includes('daily_dividend'));
  } finally { if(old===undefined)delete process.env.NODE_ENV; else process.env.NODE_ENV=old; fs.rmSync(dir,{recursive:true,force:true}); }
});

test('退款查单单实例内不重叠，上一轮结束后允许下一轮', async () => {
  const db=createStore(); let calls=0; let finish;
  const ctx=buildContext({db,UPLOAD_DIR:'unused',PRIVATE_UPLOAD_DIR:'unused'});
  ctx.sweepProcessingRefunds=()=>{calls++; return new Promise(resolve=>{finish=resolve;});};
  const job=createDailyJobs(ctx); job.runDailyJobsOnce(); job.runDailyJobsOnce();
  await new Promise(resolve=>setImmediate(resolve)); assert.equal(calls,1);
  finish(); await new Promise(resolve=>setImmediate(resolve)); job.runDailyJobsOnce();
  await new Promise(resolve=>setImmediate(resolve)); assert.equal(calls,2); finish();
});
