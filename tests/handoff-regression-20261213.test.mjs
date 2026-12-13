/** Run from the application source root using node --test <absolute-path-to-this-file>.
 * All writes use a new temporary directory. No live QQ or API calls.
 * Assertions encode the desired behavior. Failing cases reproduce defects.
 */
import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'qqa-review-'));
const dst=process.env.QQ_AGENT_DATA_DIR=path.join(tmp,'dest');
const src=path.join(tmp,'source');
const mod=name=>import(pathToFileURL(path.resolve('src',name+'.js')));
const {DATA_DIR,updateConfig}=await mod('config');
assert.equal(path.resolve(DATA_DIR),dst);
const {applyImport,rollbackImport}=await mod('migrate');
const {ChatStore}=await mod('store');
const {Orchestrator}=await mod('orchestrator');
const {ReminderStore}=await mod('reminders');
after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
function put(file,value){
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,JSON.stringify(value));
}
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
async function fixture(id){
  const chatKey='private:'+id;
  const rel='messages/private_'+id+'.json';
  const file=path.join(dst,rel);
  const msg=(id,mid,ts)=>({id,mid,ts,text:'msg'+mid,read:true,self:true});
  put(file,{chatKey,nextLocalId:3,messages:[msg(1,11,1),msg(2,12,2)]});
  put(path.join(src,rel),{chatKey,nextLocalId:2,messages:[msg(1,21,3)]});
  const report=await applyImport(src,{messages:{strategy:'overwrite',chatKeys:[chatKey]}});
  assert.ok(report.ok && report.messages.length===1,JSON.stringify(report));
  const store=new ChatStore();
  store.appendSelf(chatKey,{text:'new',mid:31,ts:4});
  store.flushChat(chatKey);
  assert.deepEqual(read(file).messages.map(x=>x.mid),[21,31]);
  return {file,chatKey,backupId:report.backupId};
}
test('M1: deleting one local id after rollback removes exactly one message',async()=>{
  const {file,chatKey,backupId}=await fixture(1000000004);
  assert.ok((await rollbackImport(backupId)).ok);
  const rows=read(file).messages;
  console.log('M1 [mid,id]', rows.map(m=>[m.mid,m.id]));
  assert.deepEqual(rows.map(m=>m.mid),[11,12,31]);
  const n=new ChatStore().removeByLocalIds(chatKey,[rows.at(-1).id]);
  assert.equal(n,1);
});
test('M2: a transient read failure during rollback must preserve new messages',async()=>{
  const {file,backupId}=await fixture(1000000005);
  const orig=fs.readFileSync;
  let hit=0,result;
  fs.readFileSync=function(p,...rest){
    if(typeof p==='string' && path.resolve(p)===file && !hit++){
      throw Object.assign(new Error('busy'),{code:'EBUSY'});
    }
    return orig.call(this,p,...rest);
  };
  try{result=await rollbackImport(backupId)}finally{fs.readFileSync=orig}
  assert.ok(hit);
  const mids=read(file).messages.map(m=>m.mid);
  console.log('M2 rollback ok, remaining mids',result.ok,mids);
  assert.ok(mids.includes(31));
});
for(const action of ['cancel','pause','stop']){
  test('R: '+action+' during A must prevent pending B', async()=>{
    updateConfig({allow:{private:['1000000006'],users:['1000000006'],groups:['1000000006']},allowAllWhenEmpty:true});
    const reminders=new ReminderStore();
    for(const r of reminders.pending())reminders.cancel(r.id);
    const chatKey='private:1000000006';
    const add=text=>reminders.add({chatKey,text,dueAt:Date.now()-1});
    add('A');
    const b=add('B');
    const delivered=[];
    const sender={async sendTextBatch(key,[text]){
      delivered.push(text.at(-1));
      if(delivered.length===1){
        if(action==='cancel') assert.equal(reminders.cancel(b.id),true);
        if(action==='pause') orch.setPaused(true);
        if(action==='stop') orch.stopReminderLoop();
      }
      return {sent:[{text}],failed:[]};
    }};
    const orch=new Orchestrator({store:{},memory:{},sender,sessions:{current:new Map()},onebot:{},emit(){},reminders});
    const timer=globalThis.setTimeout;
    let tick;
    globalThis.setTimeout=(fn,ms,...a)=>{
      if(ms===5000){tick=fn;return {unref(){}}}
      return timer(fn,ms,...a);
    };
    try{orch.startReminderLoop()}finally{globalThis.setTimeout=timer}
    try{tick();await new Promise(r=>setImmediate(r))}finally{orch.stopReminderLoop()}
    console.log(action,delivered);
    assert.deepEqual(delivered,['A']);
  });
}
test('C1: concurrent configuration writes based on one revision need one conflict',async()=>{
  const {skillsRoutes}=await mod('routes/skills');
  const {getConfigVersion,getConfig}=await mod('config');
  const {stopPriceFeed}=await mod('price-feed');
  const noop=()=>{};
  const route=skillsRoutes({store:{setMaxPerChat:noop},orchestrator:{startProactiveLoop:noop,stopProactiveLoop:noop},emit:noop,sanitizeConfig:()=>({})},{bodyOf:req=>req.payload})
    .find(x=>x.pattern==='/api/config'&&x.method==='POST');
  const rev=String(getConfigVersion());
  const post=payload=>route.handler({req:{headers:{'x-config-rev':rev},payload},res:{},json:(_,status)=>status});
  const orig=globalThis.fetch;
  globalThis.fetch=async()=>new Response('{}');
  try{
    let release;
    const slow=post(new Promise(r=>{release=r}));
    const first=await post({send:{hardSplitAt:999}});
    release({send:{hardSplitAt:111}});
    const last=await slow;
    console.log('C1 first, last, final setting',first,last,getConfig().send.hardSplitAt);
    assert.deepEqual([first,last],[200,409]);
  }finally{stopPriceFeed();globalThis.fetch=orig}
});
const ledger=await mod('usage-ledger');
function ledgerFile(day,rows){
  const f=path.join(dst,'usage-ledger',day+'.ndjson');
  fs.mkdirSync(path.dirname(f),{recursive:true});
  fs.writeFileSync(f,rows.map(r=>JSON.stringify({...r,day})).join('\n')+'\n');
}
test('L1: equal totals across days use the most recent completion',()=>{
  const a='2026-09-01',b='2026-09-02';
  const row={id:'cross',calls:1,totalTokens:100};
  ledgerFile(a,[{...row,endedAt:Date.parse(a)}]);
  ledgerFile(b,[{...row,calls:2,endedAt:Date.parse(b)}]);
  const winners=ledger.usageLedgerWinnerDayById();
  const standard=[...ledger.usageLedgerTotals().days.keys()];
  console.log('L1 normal, with winners',standard,winners.get(row.id));
  assert.equal(winners.get(row.id),b);
});
test('L2: duplicate rows on one day count once with or without winners',()=>{
  const day='2026-09-03';
  const row={id:'same',calls:1,totalTokens:100,endedAt:Date.parse(day)};
  ledgerFile(day,[row,row]);
  const winners=ledger.usageLedgerWinnerDayById();
  const total=opts=>ledger.usageLedgerTotals(d=>d===day,opts).days.get(day).totalTokens;
  console.log('L2 normal, with winners',total(),total({winners}));
  assert.equal(total({winners}),100);
});
test('O1: null status and null retcode cannot confirm delivery',async()=>{
  const {OneBotClient}=await mod('onebot');
  const client=new OneBotClient({httpUrl:'http://localhost',wsUrl:'ws://localhost'});
  const orig=globalThis.fetch;
  globalThis.fetch=async()=>Response.json({status:null,retcode:null,data:null});
  try{await assert.rejects(client.call('send_private_msg'))}
  finally{globalThis.fetch=orig;client.close()}
});
test('M3: a transient read failure during memory rollback must preserve new impressions',async()=>{
  const rel='memory/group_88/100086.json';
  const file=path.join(dst,rel);
  const member=content=>({userId:'100086',name:'A',impressions:[{content,createdAt:100}]});
  put(file,member('original'));
  put(path.join(src,rel),member('imported'));
  const report=await applyImport(src,{memory:true});
  assert.ok(report.ok);
  const current=read(file);
  assert.equal(current.impressions.length,2);
  current.impressions.push({content:'new',createdAt:999});
  put(file,current);
  const orig=fs.readFileSync;
  let hit=0,result;
  fs.readFileSync=function(p,...rest){
    if(typeof p==='string' && path.resolve(p)===file && !hit++){
      throw Object.assign(new Error('busy'),{code:'EBUSY'});
    }
    return orig.call(this,p,...rest);
  };
  try{result=await rollbackImport(report.backupId)}finally{fs.readFileSync=orig}
  assert.ok(hit);
  const contents=read(file).impressions.map(x=>x.content);
  console.log('M3 rollback ok, remaining impressions',result.ok,contents);
  assert.ok(contents.includes('new'));
});
test('L3: retry after a transient totals read error must not count the first attempt twice',async()=>{
  const {SessionRegistry}=await mod('sessions');
  const reg=new SessionRegistry(0);
  const file=path.join(dst,'telemetry-totals.json');
  put(file,{calls:0,totalTokens:0,toolCounts:{}});
  const usage=n=>({promptTokens:n,completionTokens:0,totalTokens:n,calls:1,cachedTokens:0});
  const s=reg.create({chatKey:'private:1000000007',trigger:'message',triggerSummary:'hi'});
  s.usage=usage(100);
  const orig=fs.readFileSync;
  let hits=0;
  fs.readFileSync=function(p,...rest){
    if(typeof p==='string' && path.resolve(p)===file && !hits++){
      throw Object.assign(new Error('busy'),{code:'EBUSY'});
    }
    return orig.call(this,p,...rest);
  };
  try{reg.finish(s.id,'error','test')}finally{fs.readFileSync=orig}
  assert.ok(hits);
  const live=reg.current.get(s.id)||reg.get(s.id);
  live.retriedUsage={...live.usage};
  live.usage=usage(20);
  live.status='running';
  live.endedAt=null;
  reg.current.set(live.id,live);
  reg.finish(live.id,'done');
  const today=read(path.join(dst,'usage-today.json'));
  const totals=read(file);
  console.log('L3 today, totals, runs',today.totalTokens,totals.totalTokens,today.runs);
  assert.deepEqual([today.totalTokens,totals.totalTokens,today.runs],[120,120,1]);
});
