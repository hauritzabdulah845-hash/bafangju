'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createStore, audit } = require('../src/store');
const withdraw = require('../src/domain/withdraw');
const transfer = require('../src/domain/transfer');
const reward = require('../src/domain/adReward');
const createDailyJobs = require('../src/daily-jobs');

async function production(fn) {
  const old = process.env.NODE_ENV; process.env.NODE_ENV = 'production';
  try { await fn(); } finally { if (old === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = old; }
}

test('生产禁用提现申请及所有自动转账路径，即使历史开关仍为开启', async () => production(async () => {
  const db = createStore(); db.switches.set('withdrawEnabled', true); db.switches.set('adRewardEnabled', true);
  db.earnings.insert({ id:'u', balanceFen: 20000, withdrawFrozenFen: 1000 });
  db.withdrawRequests.insert({ id:'w', userId:'u', status:'pending_review', fen:1000, remainingFen:1000 });
  db.withdrawTransfers.insert({ id:'t', userId:'u', requestId:'w', status:'transferred_pending_confirm', fen:1000, confirmDeadline:1 });
  const before = JSON.stringify({ r:db.withdrawRequests.all(), t:db.withdrawTransfers.all(), e:db.earnings.all() });
  assert.throws(() => withdraw.applyWithdraw(db,{userId:'u',fen:1000,idempotencyKey:'a'}),/暂不可用/);
  assert.throws(() => withdraw.approveWithdraw(db,{requestId:'w'}),/暂不可用/);
  assert.throws(() => withdraw.issueQueuedWithdrawals(db,{requestId:'w'}),/暂不可用/);
  assert.throws(() => withdraw.expireStaleTransfers(db),/暂不可用/);
  assert.throws(() => withdraw.confirmTransfer(db,{transferId:'t',userId:'u'}),/暂不可用/);
  assert.throws(() => transfer.retryFailedTransfers(db),/暂停/);
  assert.throws(() => reward.applyRewardWithdraw(db,{userId:'u',fen:1000}),/暂不可用/);
  await assert.rejects(() => reward.payRewardWithdraw(db,{withdrawalId:'x'}),/暂停/);
  assert.equal(withdraw.withdrawStatus(db,'u').withdrawEnabled,false);
  assert.equal(JSON.stringify({ r:db.withdrawRequests.all(), t:db.withdrawTransfers.all(), e:db.earnings.all() }),before);
}));

function context(db, overrides = {}) {
  const noop = () => {};
  return { db, audit, svc: { snapshotActivity: () => 0, runTaskStreakBonus: () => ({awarded:0}), poolBalanceFen: () => 0, isUserActive: () => true, releaseOrder: noop },
    dividend: {dailyPayout: () => ({paidFen:0})}, withdraw:{expireStaleTransfers:noop,issueQueuedWithdrawals:noop},
    commission:{settleDue:()=>[]}, merchant:{releaseExpiredAdSlots:()=>[]}, fulfillment:{autoReceiveShipped:()=>[]}, upload:{purgeExpiredQuota:noop}, ...overrides };
}
test('生产每日任务暂停提现、分红和分佣自动资金动作', async () => production(async () => {
  const db=createStore(); let payouts=0; let transfers=0; let settlements=0;
  const ctx=context(db,{dividend:{dailyPayout:()=>{payouts++;return {paidFen:0};}}, withdraw:{expireStaleTransfers:()=>transfers++,issueQueuedWithdrawals:()=>transfers++}, commission:{settleDue:()=>{settlements++;return [];}}});
  createDailyJobs(ctx).runDailyJobsOnce(); createDailyJobs(ctx).runDailyJobsOnce();
  assert.equal(transfers,0); assert.equal(payouts,0); assert.equal(settlements,0);
  const detail=JSON.parse(db.auditLogs.items.find(x=>x.action==='daily_jobs').detail); assert.equal(detail.withdrawJobsPaused,true); assert.equal(detail.dividendJobsPaused,true); assert.equal(detail.commissionJobsPaused,true);
}));
test('每日任务失败记录日期、失败步骤与已完成步骤，重启不会盲目重复资金动作', () => {
  const db=createStore(); let calls=0;
  const ctx=context(db,{dividend:{dailyPayout:()=>{calls++;throw Error('注入失败');}}});
  createDailyJobs(ctx).runDailyJobsOnce(); createDailyJobs(ctx).runDailyJobsOnce();
  assert.equal(calls,1);
  const detail=JSON.parse(db.auditLogs.items.find(x=>x.action==='daily_jobs_error').detail);
  assert.equal(detail.step,'daily_dividend'); assert.ok(detail.date); assert.deepEqual(detail.completed,['activity_snapshot','streak_bonus']); assert.equal(detail.requiresManualReview,true);
});

test('生产环境大小写差异仍禁止提现，状态不误报开通', async () => {
  const old=process.env.NODE_ENV; process.env.NODE_ENV='Production';
  try {
    const db=createStore(); db.switches.set('withdrawEnabled',true);
    assert.throws(()=>withdraw.applyWithdraw(db,{userId:'u',fen:1000,idempotencyKey:'k'}),/暂不可用/);
    assert.equal(withdraw.withdrawStatus(db,'u').withdrawEnabled,false);
  } finally { if(old===undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV=old; }
});

test('后台手工绑定在生产禁用，开发环境审计不信任客户端操作者', async () => {
  const express=require('express'); const {buildContext}=require('../src/app-context');
  const db=createStore(); db.users.insert({id:'u'}); const ctx=buildContext({db,UPLOAD_DIR:'unused',PRIVATE_UPLOAD_DIR:'unused'});
  ctx.adminAuth={...ctx.adminAuth,sessionByToken:()=>({username:'real_admin'})};
  const app=express(); app.use(express.json()); app.use((req,res,next)=>{req.admin={username:'real_admin'};next();}); require('../src/routes/admin')(app,ctx);
  const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  const post=()=>fetch(`http://127.0.0.1:${server.address().port}/api/admin/withdraw/bind-receiver`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({userId:'u',openid:'o'.repeat(24),operator:'fake_admin'})});
  const old=process.env.NODE_ENV;
  try {
    process.env.NODE_ENV='production'; assert.equal((await post()).status,400); assert.equal(db.earnings.get('u'),null);
    process.env.NODE_ENV='test'; assert.equal((await post()).status,200);
    assert.equal(db.auditLogs.items.find(x=>x.action==='withdraw.bind_receiver').actor,'real_admin');
  } finally { if(old===undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV=old; await new Promise(resolve=>server.close(resolve)); }
});

test('生产禁止手动排队分红，避免绕过跑批暂停和未完成的资金审核', async () => production(async () => {
  const express=require('express'); const {buildContext}=require('../src/app-context');
  const db=createStore(); const ctx=buildContext({db,UPLOAD_DIR:'unused',PRIVATE_UPLOAD_DIR:'unused'});
  ctx.adminAuth={...ctx.adminAuth,sessionByToken:()=>({username:'admin'})};
  const app=express(); app.use(express.json()); app.use((req,res,next)=>{req.admin={username:'admin'};next();}); require('../src/routes/admin')(app,ctx);
  const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  try {
    const r=await fetch(`http://127.0.0.1:${server.address().port}/api/admin/jobs/daily-dividend`,{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
    assert.equal(r.status,503); assert.match((await r.json()).error,/暂不可用/); assert.equal(db.dividendPayouts.all().length,0);
  } finally { await new Promise(resolve=>server.close(resolve)); }
}));

test('生产禁止手工虚增储备和未对账的季度发放', async () => production(async () => {
  const express=require('express'); const {buildContext}=require('../src/app-context'); const db=createStore();
  const ctx=buildContext({db,UPLOAD_DIR:'unused',PRIVATE_UPLOAD_DIR:'unused'});
  ctx.adminAuth={...ctx.adminAuth,sessionByToken:()=>({username:'admin'})};
  const app=express(); app.use(express.json()); app.use((req,res,next)=>{req.admin={username:'admin'};next();}); require('../src/routes/admin')(app,ctx);
  const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  const post=(path,body)=>fetch(`http://127.0.0.1:${server.address().port}${path}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  try {
    assert.equal((await post('/api/admin/reserve/deposit',{source:'other_approved',fen:500,ref:'test'})).status,400);
    assert.equal((await post('/api/admin/quarter/payout-auto',{quarter:'2026Q3'})).status,400);
    assert.equal(db.reserveFlows.all().length,0); assert.equal(db.dividendPayouts.all().length,0);
  } finally {await new Promise(resolve=>server.close(resolve));}
}));

test('生产禁止绕过自动跑批暂停直接进行分佣或团队长分红', async () => production(async () => {
  const express=require('express'); const {buildContext}=require('../src/app-context'); const db=createStore();
  const ctx=buildContext({db,UPLOAD_DIR:'unused',PRIVATE_UPLOAD_DIR:'unused'});
  ctx.adminAuth={...ctx.adminAuth,sessionByToken:()=>({username:'admin'})};
  const app=express(); app.use(express.json()); require('../src/routes/admin')(app,ctx);
  const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  try {
    for(const [url,body] of [['/api/admin/commission/settle',{orderIds:['x']}],['/api/admin/jobs/settle-commission',{}],['/api/admin/jobs/leader-dividend',{}]]) {
      const r=await fetch(`http://127.0.0.1:${server.address().port}${url}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
      assert.ok([400,503].includes(r.status),url); assert.match((await r.json()).error,/暂不可用/);
    }
    assert.equal(db.earningFlows.all().length,0); assert.equal(db.leaderPoolFlows.all().length,0);
  } finally {await new Promise(resolve=>server.close(resolve));}
}));
