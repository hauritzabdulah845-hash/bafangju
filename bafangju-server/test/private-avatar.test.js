'use strict';
const os = require('node:os'); const fs = require('node:fs'); const path = require('node:path'); const assert = require('node:assert/strict');
const { test } = require('node:test');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bfj-avatar-private-'));
process.env.BAFANGJU_DB_DRIVER = 'memory'; process.env.BAFANGJU_UPLOAD_DIR = path.join(root, 'uploads'); process.env.BAFANGJU_UPLOAD_PRIVATE_DIR = path.join(root, 'private');
process.env.ADMIN_USER = 'admin'; process.env.ADMIN_PASSWORD = 'AvatarSecurePassword2026'; process.env.WX_APPID = ''; process.env.WX_SECRET = '';
const { app, db } = require('../src/server');
const accounts = require('../src/domain/userAccount'); const promotion = require('../src/domain/promotion'); const privacy = require('../src/domain/avatarPrivacy');
const png = Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]), Buffer.alloc(150,1)]).toString('base64');

test('旧头像受保护、新头像私有上传、仅本人或授权直接邀请人读取、撤回立即失效', async () => {
  fs.mkdirSync(process.env.BAFANGJU_UPLOAD_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.BAFANGJU_UPLOAD_DIR, 'legacy.png'), Buffer.from('old image'));
  fs.writeFileSync(path.join(process.env.BAFANGJU_UPLOAD_DIR, 'product.png'), Buffer.from('public product'));
  db.users.insert({ id:'inviter', nickname:'邀请人' }); db.users.insert({id:'other',nickname:'其他人'});
  db.users.insert({ id:'member', nickname:'成员', directUserId:'inviter', boundAt:'date', avatarUrl:'/uploads/legacy.png' });
  const mt = accounts.createSession(db,'member'), it = accounts.createSession(db,'inviter'), ot = accounts.createSession(db,'other');
  const server = app.listen(0); await new Promise(r=>server.once('listening',r)); const base = `http://127.0.0.1:${server.address().port}`;
  const get = (url, token) => fetch(base+url, {headers:token?{authorization:`Bearer ${token}`}:{}});
  const post = (url, body, token) => fetch(base+url,{ method:'POST', headers:{'content-type':'application/json', authorization:`Bearer ${token}`}, body:JSON.stringify(body) });
  try {
    assert.equal((await get('/uploads/legacy.png')).status,404); assert.equal((await get('/uploads/%6cegacy.png')).status,404); assert.equal((await get('/uploads/product.png')).status,200);
    assert.equal((await get('/api/user/avatar')).status,401);
    let res = await get('/api/user/avatar',mt); assert.equal(res.status,200); assert.match(res.headers.get('cache-control'),/no-store/); assert.equal(await res.text(),'old image');
    assert.equal((await get('/api/user/team-avatar/member',it)).status,404);
    promotion.setTeamProfileSharing(db,{userId:'member', enabled:true, inviterId:'inviter', bindingAt:'date', consentVersion:'team-profile-share-1'});
    assert.equal((await get('/api/user/team-avatar/member',it)).status,200); assert.equal((await get('/api/user/team-avatar/member',ot)).status,404);
    assert.equal((await post('/api/upload',{purpose:'material',dataBase64:png},mt)).status,403);
    assert.equal((await post('/api/upload',{purpose:'avatar',expectedUserId:'other',dataBase64:png},mt)).status,409);
    res = await post('/api/upload',{purpose:'avatar',expectedUserId:'member',dataBase64:png},mt); assert.equal(res.status,200); const up = await res.json();
    assert.match(up.url,/^\/private-avatars\//); const name=up.url.split('/').pop();
    assert.ok(fs.existsSync(path.join(process.env.BAFANGJU_UPLOAD_PRIVATE_DIR,'avatars',name))); assert.ok(!fs.existsSync(path.join(process.env.BAFANGJU_UPLOAD_DIR,name)));
    assert.equal((await get(up.url)).status,404); assert.equal((await get('/uploads/'+name)).status,404);
    assert.equal((await post('/api/user/profile',{avatarUrl:up.url,expectedUserId:'member'},ot)).status,409);
    assert.equal((await post('/api/user/profile',{avatarUrl:up.url,expectedUserId:'other'},ot)).status,400);
    res=await post('/api/user/profile',{avatarUrl:up.url,expectedUserId:'member'},mt); assert.equal(res.status,200); assert.equal((await res.json()).avatarUrl,'/api/user/avatar');
    assert.equal((await get('/uploads/legacy.png')).status,404,'更换后旧链接保持封锁');
    assert.equal((await get('/api/user/team-avatar/member',it)).status,200);
    db.users.update('member', { directUserId:'other' });
    assert.equal((await get('/api/user/team-avatar/member',it)).status,404);
    assert.equal((await get('/api/user/team-avatar/member',ot)).status,404);
    db.users.update('member', { directUserId:'inviter' });
    promotion.setTeamProfileSharing(db,{userId:'member',enabled:false});
    assert.equal((await get('/api/user/team-avatar/member',it)).status,404); assert.equal((await get('/api/user/avatar',mt)).status,200);
    assert.equal((await post('/api/user/profile',{avatarUrl:'/uploads/product.png',expectedUserId:'member'},mt)).status,400);
  } finally { await new Promise(r=>server.close(r)); }
});

test('旧链接封锁记录跨 SQLite 重启保留，不删除商品及历史文件', () => {
  const file=path.join(root,'legacy.db'); const {createStore}=require('../src/store'); const a=createStore({sqlitePath:file});
  a.users.insert({id:'x',avatarUrl:'/uploads/old.jpg'}); privacy.protectCurrentLegacy(a); a.users.update('x',{avatarUrl:''});
  const b=createStore({sqlitePath:file}); assert.equal(privacy.blocksPublic(b,'old.jpg'),true); assert.equal(privacy.blocksPublic(b,'other.jpg'),false);
});

test('历史用户素材审计及安全记录也列为旧头像候选并保守封锁', () => {
  const {createStore}=require('../src/store'); const d=createStore();
  d.contentReviews.insert({targetType:'user_upload',mediaUrl:'/uploads/former.png'});
  d.auditLogs.push({action:'upload.image',detail:JSON.stringify({tier:'user',purpose:'material',url:'/uploads/previous.jpg'})});
  d.auditLogs.push({action:'upload.image',detail:JSON.stringify({tier:'merchant',purpose:'material',url:'/uploads/merch.jpg'})});
  privacy.protectCurrentLegacy(d);
  assert.equal(privacy.blocksPublic(d,'former.png'),true); assert.equal(privacy.blocksPublic(d,'previous.jpg'),true); assert.equal(privacy.blocksPublic(d,'merch.jpg'),false);
});

test('历史迁移默认盘点；只复制可确认独占的当前头像，保留原文件并隔离共用项', () => {
  const {DatabaseSync}=require('node:sqlite'); const {plan,applyMigration}=require('../tools/avatar-legacy');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bfj-avatar-migrate-')); const dbPath=path.join(dir,'db.sqlite');
  const backup=path.join(dir,'backup.sqlite'), pub=path.join(dir,'public'), priv=path.join(dir,'private'); fs.mkdirSync(pub); fs.mkdirSync(priv);
  fs.writeFileSync(path.join(pub,'unique.png'),'unique'); fs.writeFileSync(path.join(pub,'shared.png'),'shared');
  const d=new DatabaseSync(dbPath); d.exec('CREATE TABLE users (id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE products (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  const insert=d.prepare('INSERT INTO users VALUES (?,?)'); insert.run('1',JSON.stringify({id:'1',avatarUrl:'/uploads/unique.png'})); insert.run('2',JSON.stringify({id:'2',avatarUrl:'/uploads/shared.png'}));
  d.prepare('INSERT INTO products VALUES (?,?)').run('p',JSON.stringify({id:'p',imageUrl:'/uploads/shared.png'}));
  const report=plan(d,pub); assert.equal(report.length,2); assert.deepEqual(report.find(x=>x.name==='shared.png').otherTables,['products']);
  d.exec(`VACUUM INTO '${backup.replace(/'/g,"''")}'`); d.close();
  assert.throws(()=>applyMigration(dbPath,pub,priv,dbPath),/独立数据库备份/);
  const result=applyMigration(dbPath,pub,priv,backup); assert.equal(result.migratedUsers,1); assert.equal(result.conflicts,1);
  const after=new DatabaseSync(dbPath,{readOnly:true}); const rows=after.prepare('SELECT data FROM users ORDER BY id').all().map(x=>JSON.parse(x.data));
  assert.match(rows[0].avatarUrl,/^\/private-avatars\//); assert.equal(rows[1].avatarUrl,'/uploads/shared.png');
  assert.equal(after.prepare('SELECT count(*) AS n FROM protectedAvatarFiles').get().n,2); after.close();
  assert.equal(fs.readFileSync(path.join(pub,'unique.png'),'utf8'),'unique');
  assert.equal(fs.readFileSync(path.join(priv,'avatars',path.basename(rows[0].avatarUrl)),'utf8'),'unique');
  assert.equal(applyMigration(dbPath,pub,priv,backup).migratedUsers,0,'重复执行不再次复制当前头像');
});
