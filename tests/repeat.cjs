const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {randomUUID}=require('node:crypto');
const root=path.resolve(process.argv[2]||path.join(__dirname,'..','extension'));
const H=require(path.join(root,'shared.js'));
const clone=x=>structuredClone(x);
function worker(initial){
 let data=clone(initial), listener;
 const downloads=new Map(), listeners={};
 const event=n=>({addListener:f=>{listeners[n]=f;}});
 const chrome={
  runtime:{id:'qa',onMessage:{addListener:f=>listener=f},onStartup:event('startup')},
  storage:{local:{get:async k=>({[k]:clone(data)}),set:async o=>{data=clone(o[H.STORAGE]);}}},
  downloads:{search:async({id})=>downloads.has(id)?[clone(downloads.get(id))]:[],show:async()=>{},onCreated:event('created'),onChanged:event('changed'),onErased:event('erased')},
  alarms:{create:async()=>{},clear:async()=>{},onAlarm:event('alarm')}
 };
 const ctx=vm.createContext({chrome,FTDL:H,importScripts:()=>{},crypto:{randomUUID},console,Date});
 vm.runInContext(fs.readFileSync(path.join(root,'background.js'),'utf8'),ctx);
 const sender={id:'qa',frameId:0,tab:{id:7,url:'https://freshtunes.ru/ft/finances?tab=earnings'}};
 const send=(m,s=sender)=>new Promise(resolve=>listener(m,s,resolve));
 return {send,downloads,listeners,state:()=>clone(data),ctx};
}
const reports=H.reportRows([
 {platform:'VK',date:'18.11.2026',period:'2026 Q3',amount:'1 $',invoice:'100',stableId:''},
 {platform:'VK',date:'18.11.2026',period:'2026 Q3',amount:'1 $',invoice:'100',stableId:''}
 ],'1');
const [r,other]=reports;
const old={report:r,status:'downloaded',format:'csv',filename:'old.csv',downloadId:11,updatedAt:'2026-12-14T20:00:00Z',bytes:100};
const initial=(record=old)=>({version:1,namespace:'default',records:{[r.key]:record,[other.key]:{report:other,status:'manual',format:'',updatedAt:'2026-12-14T20:00:00Z'}},pending:null});
async function settled(w){return await w.send({type:'state'});}
function item(id,state='complete'){return {id,url:'https://freshtunes.ru/report.csv',filename:'C:/downloads/report-'+id+'.csv',state,exists:true,mime:'text/csv',fileSize:250,startTime:new Date().toISOString(),error:state==='interrupted'?'NETWORK_FAILED':undefined};}
async function eventDownload(w,id,state){const it=item(id,state);w.downloads.set(id,it);w.listeners.created(it);return (await settled(w)).state;}
test('normal download blocks an already recorded report; forced without confirmation rejected',async()=>{
 const w=worker(initial());
 for(const args of [{},{confirmed:true},{repeat:true}]){
  const res=await w.send({type:'begin',report:r,format:'csv',...args});
  assert.equal(res.ok,false);
 }
 assert.deepEqual(w.state(),initial());
});
test('confirmed repeat completes with new request and preserves previous download details',async()=>{
 const w=worker(initial());
 const started=await w.send({type:'begin',report:r,format:'csv',repeat:true,confirmed:true});
 assert.equal(started.ok,true);assert.ok(started.requestId);
 assert.equal(w.state().records[r.key].downloadId,11);
 assert.equal((await w.send({type:'begin',report:other,format:'csv',repeat:true,confirmed:true})).ok,false);
 const s=await eventDownload(w,22,'complete');
 assert.equal(s.pending,null);
 const rec=s.records[r.key];
 assert.equal(rec.status,'downloaded');assert.equal(rec.downloadId,22);
 assert.equal(rec.requestId,started.requestId);assert.equal(rec.previousDownload.downloadId,11);
 assert.equal(s.records[other.key].status,'manual');
 assert.equal((await w.send({type:'begin',report:r,format:'csv'})).ok,false);
});
test('failed repeat reports failure and retains prior download metadata',async()=>{
 const w=worker(initial());
 const start=await w.send({type:'begin',report:r,format:'csv',repeat:true,confirmed:true});
 const s=await eventDownload(w,23,'interrupted');const rec=s.records[r.key];
 assert.equal(rec.status,'failed');assert.equal(rec.requestId,start.requestId);
 assert.equal(rec.previousDownload.filename,'old.csv');assert.match(rec.reason,/NETWORK_FAILED/);
 assert.equal(s.pending,null);
 const start2=await w.send({type:'begin',report:r,format:'csv',repeat:true,confirmed:true});
 const s2=await eventDownload(w,24,'complete');
 assert.equal(s2.records[r.key].previousDownload.downloadId,11);
 assert.equal(s2.records[r.key].requestId,start2.requestId);
});
test('manual marks can be repeated after confirmation, failed attempts retain mark metadata',async()=>{
 const w=worker(initial({report:r,status:'manual',format:'',updatedAt:'2026-12-14T20:00:00Z'}));
 assert.equal((await w.send({type:'begin',report:r,format:'csv'})).ok,false);
 assert.equal((await w.send({type:'begin',report:r,format:'csv',confirmed:true,repeat:true})).ok,true);
 const s=await eventDownload(w,25,'interrupted');
 assert.equal(s.records[r.key].previousDownload.status,'manual');
});
test('repeat cannot bypass finance page validation or use unrecognized format',async()=>{
 const w=worker(initial());
 assert.equal((await w.send({type:'begin',report:r,format:'csv',repeat:true,confirmed:true},{id:'qa',frameId:0,tab:{id:7,url:'https://example.com'}})).ok,false);
 assert.equal((await w.send({type:'begin',report:r,format:'exe',repeat:true,confirmed:true})).ok,false);
 assert.deepEqual(w.state(),initial());
});
test('new report downloads and ordinary mode remains unchanged',async()=>{
 const w=worker({version:1,namespace:'default',records:{},pending:null});
 const start=await w.send({type:'begin',report:r,format:'csv'});
 assert.equal(start.ok,true);
 const s=await eventDownload(w,26,'complete');
 assert.equal(s.records[r.key].status,'downloaded');assert.equal(s.records[r.key].requestId,start.requestId);
 assert.equal(s.records[r.key].previousDownload,undefined);
});
