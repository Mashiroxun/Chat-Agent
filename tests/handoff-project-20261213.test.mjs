// Run with node --test <path to this file> from a disposable copy of resources/app.
// Tests use synthetic conversations, a temporary data directory and mock model/QQ calls.
import {test,after} from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'qqa-full-review-'));
process.env.QQ_AGENT_DATA_DIR=tmp;
const mod=file=>import(pathToFileURL(path.resolve(file+'.js')));
const {updateConfig,getConfig,DATA_DIR}=await mod('src/config');
assert.equal(path.resolve(DATA_DIR),tmp);
const original=globalThis.fetch;
globalThis.fetch=async()=>new Response('{}',{status:503});
const {ChatStore}=await mod('src/store');
const {SessionRegistry}=await mod('src/sessions');
const {Orchestrator}=await mod('src/orchestrator');
const {createPetChat}=await mod('src/pet-chat');
const {chatCompletion,chatCompletionWithRetry}=await mod('src/llm');
const api={model:'review-m',apiKey:'test',baseUrl:'http://127.0.0.1:9/v1',timeoutMs:5000};
const messages=[{role:'user',content:'hello'}];
const flush=new ChatStore();
test('A1 model attempts must not exceed the per-wake cap',async()=>{
  const key='group:1000000008';
  updateConfig({api:{...api,fallbackModels:['m2','m3','m4','m5'].map(model=>({model}))},maxRequestsPerWake:3,sessionRetryAttempts:0,store:{contextTier:4},allow:{groups:['1000000008']},telemetry:{enabled:false},cacheWarm:{enabled:false}});
  const store=new ChatStore(),sessions=new SessionRegistry(0);
  const o=new Orchestrator({store,sessions,onebot:{selfId:'100086',connected:true,call:async()=>({})},sender:{},memory:{query:()=>[],formatForPrompt:()=>'',listChats:()=>[]}});
  store.appendIncoming(key,{mid:1,ts:Date.now(),senderId:'100086',senderName:'A',text:'hello'});
  const calls=[],prev=globalThis.fetch;
  globalThis.fetch=async(url,req)=>{
    if(String(url).includes('127.0.0.1:9/'))calls.push(JSON.parse(req.body).model);
    return Response.json({error:{message:'unknown model'}},{status:400});
  };
  try{await o.wake(key,{manual:true})}finally{globalThis.fetch=prev;await o.abortAll()}
  console.log('QA A1 cap='+getConfig().maxRequestsPerWake+' actual='+calls.join(','));
  assert.ok(calls.length>0 && calls.length<=3);
});
test('A2 user cancellation during response body must propagate the abort reason',async()=>{
  const ctrl=new AbortController(),reason=new Error('cancelled by reviewer'),prev=globalThis.fetch;
  globalThis.fetch=async()=>({status:200,ok:true,headers:new Headers(),text:async()=>{ctrl.abort(reason);throw reason}});
  try{await assert.rejects(chatCompletion({messages,overrides:api,signal:ctrl.signal}),e=>{
    console.log('QA A2',e.message.slice(0,96));return e===reason;
  })}finally{globalThis.fetch=prev}
});
test('A3 abort during empty-length upgrade cannot return a successful response',async()=>{
  let n=0;const ctrl=new AbortController(),reason=new Error('cancel on upgrade'),prev=globalThis.fetch;
  globalThis.fetch=async()=>{
    if(++n===2){ctrl.abort(reason);throw reason}
    return Response.json({choices:[{finish_reason:'length',message:{role:'assistant',content:''}}],usage:{total_tokens:10}})
  };
  try{await assert.rejects(chatCompletionWithRetry({messages,overrides:api,signal:ctrl.signal,maxTokens:128},0),e=>e===reason)}
  finally{globalThis.fetch=prev;console.log('QA A3 attempts',n);assert.equal(n,2)}
});
test('P1 pet chat reflects the active account after a changed OneBot self id',async()=>{
 const store=new ChatStore(),onebot={selfId:'1000000001'};
 const pet=createPetChat({deps:{store,onebot,orchestrator:{onebot,injectOwnerMessage:async()=>({ok:true,items:[{type:'text',text:'alpha',at:10}]})}}});
 assert.equal((await pet.send({text:'one'})).ok,true);
 onebot.selfId='1000000002';store.appendSelf('private:1000000002',{text:'beta',ts:11});
 const state=await pet.snapshot();console.log('QA P1',state.chatKey,state.messages.map(x=>x.text));
 assert.deepEqual(state.messages.map(x=>x.text),['beta']);
});
test('P2 deleted pet reply must disappear on next snapshot',async()=>{
 const store=new ChatStore(),pet=createPetChat({deps:{store,selfId:'1000000003',orchestrator:{injectOwnerMessage:async()=>({ok:true,items:[{type:'text',text:'removed',at:10}]})}}});
 const result=await pet.send({text:'two'});assert.equal(result.ok,true);
 assert.equal(store.removeByLocalIds(pet.chatKey,[result.items[0].entryId]),1);
 const state=await pet.snapshot();console.log('QA P2',state.messages.map(x=>x.text));
 assert.equal(state.messages.length,0);
});
const {parseWhen}=await mod('skills/schedule/index');
const now=+new Date(2026,11,13,15,22);
for(const q of ['明天25:00','明天9:75','每月32号9点'])test('S1 reject invalid schedule '+q,()=>{
 const r=parseWhen(q,{now});console.log('QA S1',q,r.ok,new Date(r.at).toString());assert.equal(r.ok,false)
});
test('S2 compound duration includes both hours and minutes',()=>{
 const r=parseWhen('两小时三十分钟后',{now});console.log('QA S2 minutes',(r.at-now)/60000);assert.equal(r.at,now+150*60000)
});
test('K1 keyword tool cannot confirm a partial delivery as fully sent',async()=>{
 const {setup}=await mod('skills/keyword-reply/index');const tools={};
 setup({config:()=>({rules:'abc=01000000001789',cooldownSec:60}),log(){},registerTool:t=>{tools[t.id]=t}});
 let calls=0;
 const ctx={chatKey:'group:1000000002',sender:{sendTextBatch:async()=>{calls++;return {sent:[{text:'01234'}],failed:[{text:'56789',error:'offline'}]}}}};
 const result=await tools.keyword_reply.execute(ctx,{text:'abc'});
 console.log('QA K1',result.content);assert.equal(calls,1);assert.ok(result.isError||/部分|失败/.test(result.content));
});
test('K2 nested valid unary exponent arithmetic',async()=>{
 const {register}=await mod('skills/calculator/index'),tools={};
 register({registerTool:t=>{tools[t.id]=t}});
 const r=await tools.calculate.execute({},{expression:'-sqrt((16))^2'});
 console.log('QA K2',r.content);assert.equal(r.isError===true,false);assert.equal(JSON.parse(r.content).result,-16)
});

function put(file,obj){
 fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(obj));
}
function withBusyRead(file,work){
 const read=fs.readFileSync;let hits=0;
 fs.readFileSync=function(p,...args){
   if(typeof p==='string'&&path.resolve(p)===file&&!hits++)throw Object.assign(new Error('test busy'),{code:'EBUSY'});
   return read.call(this,p,...args)
 };
 try{return work()}catch(e){if(e.code!=='EBUSY')throw e}
 finally{fs.readFileSync=read;assert.ok(hits>0)}
}
test('D1 transient cache statistics read failure must not erase daily history on dispose',async()=>{
 const c=await mod('plugins/cache-guard/index'),file=path.join(tmp,'plugin-data/cache-guard/stats.json');
 const day=new Date().toLocaleDateString('sv-SE');put(file,{days:{[day]:{prompt:128,cached:36}}});
 withBusyRead(file,()=>c.setup({config:()=>({}),registerTool(){},log(){}}));c.dispose();
 const days=JSON.parse(fs.readFileSync(file)).days;console.log('QA D1',days);assert.equal(days[day]?.prompt,128)
});
test('D2 transient read failure must not roll a valid sticker library back to yesterday',async()=>{
 const {loadStickerStore,stickerBackupDir}=await mod('plugins/sticker/lib/stickers');
 const file=path.join(tmp,'stickers.json');put(file,[{id:'1',desc:'new'}]);put(path.join(stickerBackupDir(file),'stickers-2026-11-30.json'),[{id:'1',desc:'old'}]);
 withBusyRead(file,()=>loadStickerStore(file));
 const result=fs.existsSync(file)?JSON.parse(fs.readFileSync(file))[0]?.desc:'missing';console.log('QA D2',result);assert.equal(result,'new')
});
test('D3 transient read failure must not quarantine the valid hidden list',async()=>{
 const {loadHiddenSet}=await mod('plugins/sticker/lib/stickers');
 const file=path.join(tmp,'stickers-hidden.json');put(file,{v:1,hidden:['a','b']});
 withBusyRead(file,()=>loadHiddenSet(file));console.log('QA D3 file exists',fs.existsSync(file));assert.ok(fs.existsSync(file));assert.equal(loadHiddenSet(file).size,2);
});
test('D4 one failed read cannot reset a valid pet state',async()=>{
 const {createDesktopPetService}=await mod('plugins/desktop-pet/lib/service');
 const deps={dataDir:tmp,getConfig:()=>({}),getProviders:()=>[]};
 const file=path.join(tmp,'desktop-pet/state.json');
 const first=createDesktopPetService(deps);first.shutdown();
 const prev=JSON.parse(fs.readFileSync(file));prev.stats.activeSeconds=999;put(file,prev);
 const good=createDesktopPetService(deps);good.shutdown();
 assert.equal(JSON.parse(fs.readFileSync(file)).stats.activeSeconds,999);
 withBusyRead(file,()=>createDesktopPetService(deps)?.shutdown());
 const now=JSON.parse(fs.readFileSync(file));console.log('QA D4 seconds',now.stats.activeSeconds);assert.equal(now.stats.activeSeconds,999)
});
test('V1 very compressible oversized image must respect maxDim with bundled ffmpeg',async t=>{
 const {execFileSync}=await import('node:child_process');
 const ff=path.resolve('runtime/ffmpeg.exe');if(!fs.existsSync(ff))return t.skip('needs bundled ffmpeg');
 const {compressImage,imageDimensionsFromHeader}=await mod('src/image-compress');
 const file=path.join(tmp,'source.png');
 execFileSync(ff,['-loglevel','error','-f','lavfi','-i','color=c=white:s=3200x2400','-frames:v','1','-compression_level','9','-pix_fmt','gray',file],{windowsHide:true,timeout:20000});
 const original=fs.readFileSync(file),out=await compressImage(original,{maxDim:1568}),dim=imageDimensionsFromHeader(out.buffer);
 console.log('QA V1 bytes, output',original.length,dim);assert.ok(Math.max(dim.width,dim.height)<=1568);
});

const {applyImport,rollbackImport}=await mod('src/migrate');
const source=fs.mkdtempSync(path.join(os.tmpdir(),'qqa-full-source-'));
test('M4 overwrite must wait for a durable rollback manifest',async()=>{
 const chatKey='private:1000000009',rel='messages/private_1000000009.json',file=path.join(tmp,rel);
 const rows=mid=>({chatKey,nextLocalId:2,messages:[{id:1,mid,ts:mid,text:String(mid)}]});
 put(file,rows(11));put(path.join(source,rel),rows(22));
 let faults=0,r;const orig=fs.renameSync;
 fs.renameSync=function(a,b){
   if(String(b).startsWith(path.join(tmp,'import-backups'))&&path.basename(b)==='manifest.json'){
    faults++;throw Object.assign(new Error('manifest unavailable'),{code:'EIO'})
   }
   return orig.call(this,a,b);
 };
 try{r=await applyImport(source,{messages:{strategy:'overwrite',chatKeys:[chatKey]}})}finally{fs.renameSync=orig}
 const active=JSON.parse(fs.readFileSync(file)).messages[0].mid;
 console.log('QA M4 faults, ok, active mid',faults,r.ok,active);
 assert.ok(faults>0);assert.equal(r.ok,false);assert.equal(active,11)
});
test('M5 cumulative statistics rollback should retain usage incurred after import',async()=>{
 const name='telemetry-totals.json',file=path.join(tmp,name);
 put(file,{calls:10});put(path.join(source,name),{calls:20});
 const r=await applyImport(source,{stats:{telemetryTotals:true}});
 assert.ok(r.ok);let stats=JSON.parse(fs.readFileSync(file));assert.equal(stats.calls,30);
 stats.calls+=5;put(file,stats);
 const rb=await rollbackImport(r.backupId);assert.ok(rb.ok);
 const calls=JSON.parse(fs.readFileSync(file)).calls;console.log('QA M5 after rollback',calls);
 assert.equal(calls,15)
});
test('A4 unrelated setting saves should not restart proactive idle interval',async()=>{
 const {skillsRoutes}=await mod('src/routes/skills'),{stopPriceFeed}=await mod('src/price-feed');
 updateConfig({proactive:{enabled:true,checkIntervalMinMs:1800000,checkIntervalMaxMs:1800000,probability:1}});
 const o=new Orchestrator({store:{},memory:{},onebot:{},sessions:{current:new Map()},sender:{}});
 const post=skillsRoutes({orchestrator:o,store:{setMaxPerChat(){}},emit(){},sanitizeConfig:()=>({})},{bodyOf:async()=>({ui:{bgFit:'contain'}})}).find(x=>x.pattern==='/api/config'&&x.method==='POST');
 const timer=globalThis.setTimeout;let armed=[],tick;
 try{
  globalThis.setTimeout=(fn,ms,...a)=>{
    if(ms===15000||ms===1800000){armed.push(ms);tick=fn;return {unref(){}}}
    return timer(fn,ms,...a)
  };
  o.startProactiveLoop();o.paused=true;tick();o.paused=false;
  const r=await post.handler({req:{headers:{}},res:{},json:(_,code)=>code});assert.equal(r,200);
  console.log('QA A4 armed ms',armed);assert.deepEqual(armed,[15000,1800000])
 }finally{globalThis.setTimeout=timer;o.stopProactiveLoop();stopPriceFeed()}
});

test('control: account pool rotation and one cooldown',async()=>{
 const m=await mod('plugins/account-pool/index');
 m.setup({log(){},config:()=>({strategy:'round-robin',accounts:['X','Y'].map(id=>({id,baseUrl:'https://example.invalid/'+id}))})});
 assert.deepEqual([m.pickAccount().id,m.pickAccount().id],['X','Y']);m.recordError('X',true);assert.equal(m.pickAccount().id,'Y');
});
test('control: independent group mute and unmute',async()=>{
 const m=await mod('plugins/ban-state/index');m.noteMuted('group:9',120);
 assert.equal(m.isMuted('group:9'),true);assert.equal(m.isMuted('group:8'),false);
 m.noteUnmuted('group:9');assert.equal(m.isMuted('group:9'),false)
});
test('control: mixed media fallback preserves original text and leaves input intact',async()=>{
 const m=await mod('plugins/image-compat/index'),a=[{role:'user',content:[{type:'text',text:'abc'},{type:'image_url'},{type:'video_url'}]}];
 const b=m.stripImageParts(a);assert.ok(m.hasMediaParts(a));assert.equal(m.hasMediaParts(b),false);assert.equal(b[0].content[0].text,'abc')
});
test('control: video id parsing from two supported site formats',async()=>{
 const dy=await mod('plugins/media-download/douyin'),bili=await mod('plugins/media-download/bili');
 assert.equal(dy.extractAwemeId('https://www.douyin.com/video/7234567890123456789'),'7234567890123456789');
 assert.equal(bili.extractBvid('https://www.bilibili.com/video/BV17x411w7KC/'),'BV17x411w7KC')
});
test('control: owner-call distinction and speaker labels',async()=>{
 const o=await mod('plugins/owner-identity/index'),s=await mod('plugins/speaker-identity/index');
 const ids=o.normalizeOwnerIds('1000000001，1000000001;1000000002');assert.deepEqual(ids,['1000000001','1000000002']);
 const m={senderId:'1000000001',senderName:'Apple'};const a={kind:'group',ids,triggerEntries:[m],conf:{scope:'caller'}};
 assert.equal(o.resolveOwnerMode(a),false);m.atSelf=true;assert.equal(o.resolveOwnerMode(a),true);assert.ok(s.labeledSpeaker(m).includes('Apple'));
});
test('control: transcript with timestamps and progress lines',async()=>{
 const m=await mod('plugins/speech-to-text/index');
 assert.equal(m.cleanWhisperOutput('main: progress\n[00:00:00.000 --> 00:00:02.000] hello\nworld'),'hello world')
});
test('control: thinking adapter extracts usage and strips only reasoning settings',async()=>{
 const m=await mod('plugins/thinking-adapters/dialects');
 assert.equal(m.extractReasoningTokens({completion_tokens_details:{reasoning_tokens:32}}),32);
 const b=m.stripThinkingParams({model:'abc',thinking:{type:'enabled'},reasoning_effort:'high'});
 assert.equal(b.model,'abc');assert.equal(b.thinking,undefined)
});
test('control: mixed image reply shapes decoded without network',async()=>{
 const {internals:m}=await mod('skills/image-generate/index');
 const refs=m.extractImages({data:[{url:'https://example.invalid/1.png'},{b64_json:'YWJj'}]});
 assert.deepEqual(refs.map(x=>x.kind),['url','base64'])
});
test('control: text fallback for help board',async()=>{
 const m=await mod('skills/help-board/index');const text=m.buildText({subtitle:'qa-test',groups:[{skillName:'tools',source:'skill',items:[{name:'abc',when:'run',examples:['do this']}]}]});
 assert.match(text,/qa-test|abc|tools/)
});
test('control: recall tool passes current chat and returns synthetic hit',async()=>{
 const m=await mod('skills/memory-recall/index'),tools=[];let key;
 m.setup({registerTool:t=>tools.push(t),capability:async(_,a)=>{key=a.chatKey;return {ok:true,hits:[{text:'found'}]}}});
 const x=await tools[0].execute({chatKey:'group:1000000001'},{query:'abc'});assert.equal(key,'group:1000000001');assert.match(x.content,/found/)
});
test('control: knowledge tool finds last user text',async()=>{
 const {internals:m}=await mod('skills/knowledge-memes/index');
 assert.equal(m.lastUserText([{role:'user',content:'abc'},{role:'assistant',content:'def'}]),'abc');
});
test('control: random-image local metadata and source parsing',async()=>{
 const a=await mod('skills/random-image/setu'),b=await mod('skills/random-image/pixiv');
 assert.equal(a.chatContextFromKey('group:1000000011').groupId,'1000000011');assert.equal(b.pixivArtworkId('https://example.invalid/path/1000000001_p0.png'),'1000000001')
});
test('control: doctor and report generation from synthetic evidence only',async()=>{
 const a=await mod('src/harness/doctor/triage'),b=await mod('src/harness/fix/doc');
 assert.deepEqual(a.parseTriageReply('bad',1),[]);assert.equal(b.parseReport('{"why":"busy"}').why,'busy');
 assert.ok(b.markdownToDocumentXml('a & b').includes('a &amp; b'));assert.equal(b.buildDocx('# QA').subarray(0,2).toString(),'PK');
});


test('M6 paging after merging older messages must not repeat the previous page',async()=>{
 const chatKey='private:1000000010',rel='messages/private_1000000010.json';
 const row=(id,mid,ts)=>({id,mid,ts,text:String(mid),self:true,read:true});
 put(path.join(tmp,rel),{chatKey,nextLocalId:4,messages:[row(1,11,200),row(2,12,300),row(3,13,400)]});
 put(path.join(source,rel),{chatKey,nextLocalId:2,messages:[row(1,8,100)]});
 const result=await applyImport(source,{messages:{strategy:'merge',chatKeys:[chatKey]}});
 assert.ok(result.ok);
 const store=new ChatStore(),{buildPastState}=await mod('src/prompt');
 const past=buildPastState(store,chatKey,{limit:4,anchorChunk:1});
 const next=store.recent(chatKey,{limit:30,offset:past.offsetCount});
 console.log('QA M6 ids, offset, duplicates',past.messages.map(x=>x.id),past.offsetCount,next.length);
 assert.equal(past.count,4);assert.equal(next.length,0)
});
const core=await mod('src/harness/fix/core');
function makeFix(id,isNew=false){
 const root=path.join(tmp,id,'fix'),app=path.join(tmp,id,'app'),data=path.join(tmp,id,'data');
 const target={scope:'code',path:'src/example.js'},file=path.join(app,target.path);
 const staged=core.stagedPath(root,id,target);
 for(const d of [path.dirname(staged),path.dirname(file),data])fs.mkdirSync(d,{recursive:true});
 if(!isNew)fs.writeFileSync(file,'before');
 fs.writeFileSync(staged,'applied');
 return {args:[root,id,app,data],record:{proposal:{changes:[target]}},file}
}
test('F1 transient read failure during rollback must preserve subsequent manual edits',()=>{
 const {args,record,file}=makeFix('case1');
 const snapshot=core.commit(...args,record);assert.ok(snapshot.ok,snapshot.error);
 fs.writeFileSync(file,'manual-change');
 const baseline=core.rollback(...args,{snapshot});assert.equal(baseline.skipped?.length,1);
 const result=withBusyRead(file,()=>core.rollback(...args,{snapshot}));
 const after=fs.readFileSync(file,'utf8');console.log('QA F1 rollback ok, file',result?.ok,after);
 assert.equal(after,'manual-change')
});
test('F2 a post-write read failure must leave the change recoverable',()=>{
 const {args,record,file}=makeFix('case2',true);
 const snapshot=withBusyRead(file,()=>core.commit(...args,record));
 const written=snapshot?.written?.length;
 const result=snapshot&&core.rollback(...args,{snapshot});
 console.log('QA F2 commit ok, written, rollback ok, file remains',snapshot?.ok,written,result?.ok,fs.existsSync(file));
 assert.ok(!fs.existsSync(file))
});


test('control: restore the desktop pet after removing a monitor',async()=>{
 const {petSize,restorePetBounds,layoutPetSpeechWindow}=await mod('electron/desktop-pet-geometry');
 let count=0;
 for(const scale of [0.5,1,1.25,2,3])for(const x of [-5600,-1,200,6000])for(const y of [-3000,1000]){
   const area={x:-1366,y:0,width:1366,height:728},displays=[{id:1,workArea:area}];
   const a=restorePetBounds({x,y},petSize(scale),displays,1);
   const b=layoutPetSpeechWindow(a,{height:160,width:480},displays,1);
   for(const t of [a,b.bounds])assert.ok(t.x>=-1366&&t.y>=0&&t.x+t.width<=0&&t.y+t.height<=728);
   assert.equal(b.scene.left+b.bounds.x,a.x);assert.equal(b.scene.top+b.bounds.y,a.y);count++
 }
 assert.equal(count,40)
});
test('control: preserve five newest crash dump fixtures and unrelated files',async()=>{
 const {pruneCrashDumps}=await mod('electron/crash-dumps'),base=path.join(tmp,'dumps');
 fs.mkdirSync(base);for(let i=0;i<8;i++){let d=path.join(base,i+'.dmp');fs.writeFileSync(d,'mock');fs.utimesSync(d,86400+i,86400+i)}
 fs.writeFileSync(path.join(base,'untouched.txt'),'test');
 assert.equal(pruneCrashDumps(base).removed,3);assert.deepEqual(fs.readdirSync(base).sort(),['3.dmp','4.dmp','5.dmp','6.dmp','7.dmp','untouched.txt'])
});
test('control: example prompt composes with default prompt',async()=>{
 const {systemPrompt}=await import(pathToFileURL(path.resolve('overrides/10-example/system-prompt.mjs')));
 assert.match(systemPrompt({persona:'测试',skillContext:''}),/示例层/)
});
test('control: all seven preload bridges register and detach event listeners using an Electron mock',async()=>{
 const {createRequire}=await import('node:module'),{EventEmitter}=await import('node:events');
 const req=createRequire(path.resolve('package.json')),Module=req('node:module'),load=Module._load;
 const ipcRenderer=new EventEmitter(),bridges={};
 const mock={ipcRenderer,contextBridge:{exposeInMainWorld:(k,v)=>bridges[k]=v},webUtils:{}};
 try{
  Module._load=function(n,...args){if(n==='electron')return mock;return load.call(this,n,...args)};
  for(const file of fs.readdirSync('electron').filter(x=>x.endsWith('preload.cjs')))req('./electron/'+file);
 }finally{Module._load=load}
 assert.equal(Object.keys(bridges).length,7);
 let n=0;
 for(const bridge of Object.values(bridges))for(const [name,fn] of Object.entries(bridge)){
  if(!/^on[A-Z]/.test(name))continue;
  let calls=0;const off=fn(()=>calls++);const topics=ipcRenderer.eventNames();
  assert.equal(topics.length,1,name);ipcRenderer.emit(topics[0],{},{});assert.equal(calls,1,name);off();assert.deepEqual(ipcRenderer.eventNames(),[]);n++
 }
 console.log('QA bridge listeners',n);assert.ok(n>0)
});
test('control: style audit on a synthetic archive counts self messages within the selected period',async()=>{
 const {execFileSync}=await import('node:child_process');
 const dir=path.join(tmp,'audit-sample');
 put(path.join(dir,'messages','a.json'),{messages:[{ts:Date.now(),senderId:'self',text:'你好'},{ts:Date.now(),senderId:'other',text:'收到'},{ts:Date.now()-864000000,senderId:'self',text:'你好'}]});
 const stats=days=>JSON.parse(execFileSync(process.execPath,['scripts/style-audit.mjs','--json','--days',String(days)],{env:{...process.env,QQ_AGENT_DATA_DIR:dir},windowsHide:true,timeout:10000}));
 assert.equal(stats(7).total,1);assert.equal(stats(30).total,2)
});
test('E1 example amount converter must reject empty input',async()=>{
 const {register}=await mod('src/harness/forge/examples/golden-skill');let tool;
 register({registerTool:t=>tool=t,log(){}});
 const r=await tool.execute({},{amount:''});console.log('QA E1',r.content);
 assert.ok(r.isError)
});
after(()=>{globalThis.fetch=original;flush.flushPendingSaves();fs.rmSync(tmp,{force:true,recursive:true,maxRetries:4})});
after(()=>fs.rmSync(source,{force:true,recursive:true,maxRetries:4}));
