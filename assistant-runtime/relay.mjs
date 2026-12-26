import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {createMirror} from './feishu-mirror.mjs';
import {visitor,reference} from './visitor.mjs';
import {workerCredential} from './worker-auth.mjs';
import {publicPresentation} from './presentation.mjs';

const terminal = new Set(['answer','clarification','rejected','failed']);
const digest = value => createHash('sha256').update(value).digest('hex');
const nonce = () => randomBytes(16).toString('hex');
// Only use a single JSON response when it fits within one proven download page.
const singleResponseLimit = 768 * 1024;
class ApiError extends Error { constructor(status,message){super(message);this.status=status;} }
const check = (condition,status,message) => {if(!condition)throw new ApiError(status,message);};
const same = (a,b) => typeof a==='string' && typeof b==='string' && Buffer.byteLength(a)===Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a),Buffer.from(b));

// Authentication configuration contains hashes of independently generated,
// high-entropy credentials. Plaintext credentials stay on the local machine.
export function createHandler(config,store,clock=()=>Date.now()/1000,fetcher=fetch) {
  const mirror=config.mirrorRequired?createMirror(store,clock,fetcher):null;
  const get = key => store.get(key,{type:'json',consistency:'strong'});
  const put = (key,value,options) => store.setJSON(key,value,options);
  const list = async prefix => (await store.list({prefix,consistency:'strong'})).blobs;
  const records = async prefix => (await Promise.all((await list(prefix)).map(item=>get(item.key)))).filter(Boolean);
  const taskKey = (sid,id) => `tasks/${sid}/${id}`;
  const reportDay = timestamp => String(Math.floor(timestamp/86400)).padStart(8,'0');
  const reportRoot = (task,sha) => `shared-reports/${reportDay(task.created_at)}/${sha}`;
  const fileId = (task,sha) => digest(task.id+'|'+sha).slice(0,32);
  const publicFile = file => {
    const {storageKey,...meta}=file;
    return store.downloadPart ? {...meta,transfer:'parts-v1',
      ...(meta.wireSize>0 && meta.wireSize<=singleResponseLimit?{bundle:true}:{}),
      ...(store.downloadPageCount && meta.wireSize?{pages:store.downloadPageCount(meta.wireSize)}:{})} : meta;
  };
  const archive=async(task,phase)=>{
    const key=`audit-outbox/${task.id}-${phase}`;
    try{await put(key,{task,phase},{onlyIfNew:true});}catch(error){if(error.code!=='PRECONDITION_FAILED')throw error;}
  };
  const taskById = async id => {const pointer=await get(`queue/${id}`)||await get(`lookup/${id}`);return pointer?get(pointer.key):null;};
  const publicTask = async task => {
    check(task,404,'未找到本会话的任务');
    const {id,question,status,stage,answer,result,client_message_id,created_at}=task;
    return {id,question,status,stage,answer,result,client_message_id,created_at,
      attachments:terminal.has(status)?(task.files || await records(`filemeta/${id}/`)).map(publicFile):[]};
  };
  const requireLease = async (id,lease) => {
    const task=await taskById(id);
    check(task && same(task.lease,lease) && task.lease_until>clock(),409,'任务连接已更新，请重新获取任务');
    return task;
  };
  const online = lock => !!lock && lock.expires > clock()+15;
  // An edge probe cannot take ownership, acknowledge work or extend a task
  // lease. Only the exact worker/lease seen on its last full scan can pulse.
  const workerPresence = async lock => {
    const now=clock();
    if(!lock || online(lock) || !edgeIdle || lock.expires+(lock.watch?1800:270)<=now)return lock;
    const pulse=await get('meta/idle-worker');
    const watch=lock.watch===true && pulse?.watch===true;
    if(pulse?.owner!==lock.owner || pulse.lockExpires!==lock.expires ||
       !Number.isFinite(pulse.expires) || pulse.expires<=lock.expires ||
       pulse.expires>now+(watch?105:65) || pulse.expires>lock.expires+(watch?1800:270))return lock;
    return {...lock,expires:pulse.expires};
  };
  const edgeIdle=config.storageBackend==='postgresql' && !mirror;
  const idleReply=(version,hints,grant)=>({task:null,empty_queue_version:version,
    ...(grant?{queue_watch:{protocol:'watch-v3',lease:grant}}:{}),
    ...(hints?{idle_probe:'hint-v2',check_after:75}:edgeIdle?{idle_probe:'edge-v1'}:{})});
  const heartbeat = async (owner, knownLock,seconds=60) => {
    const lock = knownLock ?? await get('locks/worker');
    if(lock?.owner===owner && lock.expires>clock() && lock.expires<clock()+seconds-12){
      await put('locks/worker',{owner,expires:clock()+seconds});
    }
  };
  // Recover abandoned sessions on visitor requests too: a stopped worker cannot
  // execute claim-time cleanup. Preserve the question and terminal audit record.
  const reconcileActive = async sid => {
    const lock=await get(`active/${sid}`);if(!lock)return;
    const key=taskKey(sid,lock.id),task=await get(key);
    const release=async()=>{if((await get(`active/${sid}`))?.id===lock.id)await store.delete(`active/${sid}`);};
    if(!task){if(clock()-lock.created_at>30)await release();return;}
    if(terminal.has(task.status)){await release();return task;}
    if((task.status==='queued' && clock()-task.created_at<120) ||
       (task.status==='processing' && (task.lease_until||0)>clock()))return task;
    const offline=!online(await workerPresence(await get('locks/worker')));
    const queueExpired=task.status==='queued' && ((offline && clock()-task.created_at>=120) || clock()-task.created_at>=1800);
    const leaseExpired=task.status==='processing' && offline && (task.lease_until||0)<=clock();
    if(!queueExpired && !leaseExpired)return task;
    // Re-read before closing; do not overwrite an answer or refreshed lease.
    const latest=await get(key);
    if(!latest || latest.status!==task.status || latest.lease!==task.lease || latest.lease_until!==task.lease_until)return;
    Object.assign(latest,{status:'failed',stage:'等待超时',answer:'后台服务中断或等待超时，本次未能完成。原问题已保留，您可以重新提问。',lease_until:0});
    await put(key,latest);await archive(latest,'answer');
    if(mirror){await mirror.enqueue(latest,'question');await mirror.enqueue(latest,'answer');}
    await store.delete(`queue/${latest.id}`);await release();return latest;
  };
  const history = async sid => (await records(`tasks/${sid}/`)).sort((a,b)=>b.created_at-a.created_at);
  const jsonBody = async (request,max=300000) => {
    const text=await request.text();check(Buffer.byteLength(text)<=max,413,'请求内容超出上限');
    try{return JSON.parse(text);}catch{throw new ApiError(400,'请求内容无效');}
  };
  const workerLock = async (owner,seconds=60,watch=false) => {
    const fresh=()=>({owner,expires:clock()+seconds,...(watch?{watch:true}:{})});
    check(typeof owner==='string' && /^[a-f0-9]{32,64}$/.test(owner),400,'监听服务标识无效');
    let lock=await get('locks/worker');
    if(lock && lock.owner!==owner && (await workerPresence(lock)).expires>clock())throw new ApiError(409,'已有监听服务连接');
    if(lock?.owner===owner && lock.expires<=clock() && (await workerPresence(lock)).expires>clock()){
      const next=fresh();
      await put('locks/worker',next);
      return watch?next.expires:null;
    }
    if(lock && lock.expires<=clock())await store.delete('locks/worker');
    if(!lock || lock.expires<=clock()){
      try{await put('locks/worker',fresh(),{onlyIfNew:true});}
      catch(error){if(error.code!=='PRECONDITION_FAILED')throw error;}
      lock=await get('locks/worker');check(lock?.owner===owner,409,'已有监听服务连接');
    }
    if(watch){
      if(!lock.watch || lock.expires<clock()+seconds-12){
        lock=fresh();
        await put('locks/worker',lock);
      }
      return lock.expires;
    }
    await heartbeat(owner,lock,seconds);
  };
  const cleanup = async () => {
    const last=await get('meta/cleanup');
    if(last && clock()-last.seen<3600)return;
    // Bound each pass so maintenance cannot monopolize a cloud invocation.
    const state=await store.list({prefix:'tasks/',consistency:'strong',paginate:false,limit:50,...(last?.cursor?{cursor:last.cursor}:{})});
    for(const item of state.blobs){
      const task=await get(item.key);
      if(!task || clock()-task.created_at<=7*86400 || !terminal.has(task.status))continue;
      if(await get(`audit-outbox/${task.id}-question`) || await get(`audit-outbox/${task.id}-answer`))continue;
      if(mirror){const notifications=await mirror.status(task.id);if(notifications.question?.status!=='sent' || notifications.answer?.status!=='sent')continue;
        await store.delete(`notifications/${task.id}/question`);await store.delete(`notifications/${task.id}/answer`);}
      for(const file of await list(`files/${task.id}/`))await store.delete(file.key);
      for(const file of await list(`filemeta/${task.id}/`))await store.delete(file.key);
      await store.delete(`lookup/${task.id}`);await store.delete(`queue/${task.id}`);await store.delete(item.key);
    }
    for(const item of (await list('sessions/')).slice(0,100)){
      const session=await get(item.key);if(session && session.expires<clock())await store.delete(item.key);
    }
    if(store.downloadPart){
      // Ordered day buckets live longer than every task/session referencing them.
      // Delete a bounded batch per pass, including orphaned parts of aborted uploads.
      const page=await store.list({prefix:'shared-reports/',paginate:false,limit:100});
      const cutoff=reportDay(clock()-8*86400);
      const old=page.blobs.filter(row=>row.key.split('/')[1]<cutoff);
      for(let i=0;i<old.length;i+=5)await Promise.all(old.slice(i,i+5).map(row=>store.delete(row.key)));
    }
    await put('meta/cleanup',{seen:clock(),cursor:state.cursor||null});
  };
  return async function handle(request,requestContext={}) {
    const origin=request.headers.get('origin')||'';
    const headers={'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
    const respond = (value,status=200,extra={}) => new Response(status===204?null:typeof value==='string'||value instanceof ArrayBuffer?value:JSON.stringify(value),{status,headers:{...headers,...extra}});
    try {
      const path=new URL(request.url).pathname.replace(/^\/ai-api(?=\/)/,'');
      const privateDownload=origin==='https://private.gfinvest.site' && ['GET','OPTIONS'].includes(request.method) &&
        /^\/v1\/tasks\/[a-f0-9]{32}\/files\/[a-f0-9]{32}$/.test(path);
      check(!origin || config.origins.includes(origin) || privateDownload,403,'此网页来源未获授权');
      if(origin){headers['Access-Control-Allow-Origin']=origin;headers.Vary='Origin';}
      if(request.method==='OPTIONS')return respond('',204,privateDownload?
        {'Access-Control-Allow-Methods':'GET, OPTIONS','Access-Control-Allow-Headers':'Authorization','Access-Control-Max-Age':'600'}:
        {'Access-Control-Allow-Methods':'GET, POST, OPTIONS','Access-Control-Allow-Headers':'Authorization, Content-Type, X-Task-Lease, X-File-Name, X-File-Kind, X-File-Sha256'});
      // Preserve CORS, authentication and reads for existing conversations and downloads.
      // Reject submissions from old tabs before any session, worker or queue operations.
      if(config.assistantPaused===true){
        if(path==='/v1/health' && request.method==='GET')
          return respond({ok:true,paused:true,worker_online:false,public_access:false,feishu_mirror:false});
        if(request.method==='POST' && (path==='/v1/tasks'||path==='/v1/sessions'))
          return respond({ok:false,paused:true,code:'ASSISTANT_PAUSED',error:'AI 助手已暂停，请使用天眼 MCP 工具集。'},409);
      }
      const token=workerCredential(request);
      if(path==='/v1/health' && request.method==='GET'){
        const lock=await workerPresence(await get('locks/worker'));
        return respond({ok:true,version:config.storageBackend==='postgresql'?'tianyan-postgres-relay-v1':'tianyan-blob-relay-v5',session_recovery:true,result_links:true,public_access:!!config.publicAccess,feishu_mirror:!!mirror,worker_online:online(lock),...(new URL(request.url).searchParams.get('view')==='presence'?{}:{queued:(await list('queue/')).length})});
      }
      if(path==='/v1/worker/results' && request.method==='POST'){
        check(same(digest(token),config.workerTokenSha256),401,'监听服务凭据无效');
        const body=await jsonBody(request,400000);
        check(['tianyan','private_fund'].includes(body.database) && typeof body.payload==='string' && Buffer.byteLength(body.payload)<=200000,400,'结果名单无效');
        let spec;try{spec=JSON.parse(body.payload);}catch{throw new ApiError(400,'结果名单格式无效');}
        check(spec && spec.v===1 && typeof spec.summary==='string' && spec.summary.length<=500 && typeof spec.asOf==='string' && /^\d{4}-\d{2}-\d{2}$/.test(spec.asOf),400,'结果名单版本无效');
        check(Object.keys(spec).every(key=>['v','ids','summary','asOf','expected'].includes(key)) && Array.isArray(spec.ids) && spec.ids.length<=10000 && spec.ids.every(id=>typeof id==='string' && id.length>0 && id.length<=150) && new Set(spec.ids).size===spec.ids.length && spec.expected===spec.ids.length,400,'结果名单数量无效');
        const id=digest(body.payload),key=`results/${id}`,record={id,payload:body.payload,database:body.database,expected:spec.expected,created_at:clock()};
        try{await put(key,record,{onlyIfNew:true});}catch(error){if(error.code!=='PRECONDITION_FAILED')throw error;}
        const actual=await get(key);
        check(actual?.payload===body.payload && actual.database===body.database,409,'结果编号冲突');
        if(body.legacyDigest!==undefined){
          check(typeof body.legacyDigest==='string' && /^[a-f0-9]{64}$/.test(body.legacyDigest),400,'旧链接修复编号无效');
          const aliasKey=`result-aliases/${body.legacyDigest}`;
          try{await put(aliasKey,{id,created_at:clock()},{onlyIfNew:true});}catch(error){if(error.code!=='PRECONDITION_FAILED')throw error;}
          check((await get(aliasKey))?.id===id,409,'旧链接已绑定其他名单，不可覆盖');
        }
        return respond({id,expected:spec.expected,immutable:true});
      }
      const legacyMatch=path.match(/^\/v1\/results\/legacy\/([a-f0-9]{64})$/);
      if(legacyMatch && request.method==='GET'){
        const alias=await get(`result-aliases/${legacyMatch[1]}`);check(alias,404,'旧链接没有已核对的修复记录');
        const result=await get(`results/${alias.id}`);check(result && digest(result.payload)===alias.id,503,'修复名单完整性校验失败');
        return respond({...result,repaired:true},200,{'Cache-Control':'public, max-age=31536000, immutable'});
      }
      const resultMatch=path.match(/^\/v1\/results\/([a-f0-9]{64})$/);
      if(resultMatch && request.method==='GET'){
        const result=await get(`results/${resultMatch[1]}`);check(result,404,'结果名单不存在，请重新生成链接');
        check(digest(result.payload)===resultMatch[1],503,'结果名单完整性校验失败');
        return respond(result,200,{'Cache-Control':'public, max-age=31536000, immutable'});
      }
      if(path==='/v1/sessions' && request.method==='POST'){
        const body=await jsonBody(request,80000);
        if(!config.publicAccess)check(typeof body.access_code==='string' && same(digest(body.access_code),config.clientCodeSha256),401,'访问码不正确');
        const token=randomBytes(32).toString('hex'),sid=nonce(),expires=clock()+86400;
        const is_test=same(digest(workerCredential(request)),config.workerTokenSha256) && body.test_run===true;
        const machine_name=is_test?String(body.machine_name||'').replace(/[\x00-\x1f\x7f]/g,'').slice(0,80):'';
        await put(`sessions/${digest(token)}`,{id:sid,expires,is_test,machine_name},{onlyIfNew:true});
        return respond({token,session_id:sid,expires_at:expires});
      }
      if(path.startsWith('/v1/worker/')){
        check(token && same(digest(token),config.workerTokenSha256),401,'监听服务身份无效');
        if(path==='/v1/worker/audit' && request.method==='GET'){
          const page=await store.list({prefix:'audit-outbox/',consistency:'strong',paginate:false,limit:10});
          return respond({events:(await Promise.all(page.blobs.map(async item=>({key:item.key,...await get(item.key)})))).filter(item=>item.task)});
        }
        if(path==='/v1/worker/audit/ack' && request.method==='POST'){
          const body=await jsonBody(request);check(Array.isArray(body.keys) && body.keys.length<=10 && body.keys.every(key=>/^audit-outbox\/[a-f0-9]{32}-(question|answer)$/.test(key)),400,'归档确认无效');
          for(const key of body.keys)await store.delete(key);return respond({ok:true});
        }
        if(path==='/v1/worker/history' && request.method==='GET'){
          const cursor=new URL(request.url).searchParams.get('cursor');const page=await store.list({prefix:'tasks/',consistency:'strong',paginate:false,limit:20,...(cursor?{cursor}:{})});
          return respond({tasks:(await Promise.all(page.blobs.map(item=>get(item.key)))).filter(Boolean),cursor:page.cursor||null});
        }
        if(path==='/v1/worker/notification-config' && request.method==='POST'){
          check(mirror,400,'未启用飞书同步');const body=await jsonBody(request,10000);
          try{return respond(await mirror.configure(body));}catch{return respond({error:'飞书同步配置无效'},400);}
        }
        const receiptMatch=path.match(/^\/v1\/worker\/notifications\/([a-f0-9]{32})$/);
        if(receiptMatch && request.method==='GET')return respond(mirror?await mirror.status(receiptMatch[1]):{});
        if(path==='/v1/worker/claim' && request.method==='POST'){
          const body=await jsonBody(request);
          // Only an authenticated, opted-in listener can negotiate this fixed
          // interval. Read-only hints can wake it early, never extend a lease.
          const hints=edgeIdle && body.queue_hint===true && body.read_only_hint===true;
          const watch=hints && body.queue_watch==='watch-v3';
          // Overlap the two read-only operations with the owner check and its
          // renewal. Always sample version BEFORE looking at the queue. An
          // enqueue between those reads must not be acknowledged as empty.
          // Never load a task or acknowledge a lease until ownership is proven.
          const fast=watch && body.maintenance_due===false;
          const prior=body.previous_watch;
          const canTry=fast && typeof store.renewIfHeld==='function' &&
            typeof body.worker_id==='string' && /^[a-f0-9]{32,64}$/.test(body.worker_id) &&
            typeof prior?.version==='string' && /^(initial|[a-f0-9]{32})$/.test(prior.version) &&
            Number.isFinite(prior?.lease) && prior.lease>clock()+15 && prior.lease<=clock()+125;
          if(canTry){
            // Prior version predates this existence read. Returning it is
            // conservative: any concurrent enqueue will cause an early wake.
            // The empty path needs just one network round trip. A stale
            // lease cannot replace another owner's row or acknowledge work.
            const next=clock()+120;
            const [renewed,peek]=await Promise.all([
              store.renewIfHeld(body.worker_id,prior.lease,next),
              store.list({prefix:'queue/',limit:1,paginate:false,consistency:'strong'})
            ]);
            if(renewed===true && Array.isArray(peek?.blobs) && !peek.blobs.length &&
                !peek.cursor && next>clock()+90){
              return respond({...idleReply(prior.version,true,next),empty_watch_checked:true,watch_renewal:'confirmed'});
            }
            // A failed conditional write is inconclusive. Re-read the
            // original lock and queue; never retry the PATCH with a new key.
          }
          const watchReply=async(version,grant)=>{
            const result=idleReply(version,hints,grant);
            if(watch && grant && body.check_renewal===true && typeof store.canRenew==='function'){
              result.watch_renewal=(await store.canRenew(body.worker_id,grant))?'ready':'unavailable';
            }else if(canTry)result.watch_renewal='unavailable';
            return result;
          };
          const observe=async()=>{
            const seen=body.queue_hint===true?await get('meta/queue-version'):null;
            if(!fast)return {seen};
            const peek=await store.list({prefix:'queue/',limit:1,paginate:false,consistency:'strong'});
            if(!Array.isArray(peek?.blobs))throw new Error('Queue check failed');
            return {seen,empty:peek.blobs.length===0 && !peek.cursor};
          };
          const [grant,observed]=await Promise.all([workerLock(body.worker_id,hints?120:60,watch),observe()]);
          const seenVersion=observed.seen;
          if(mirror)await mirror.drain();
          // Read the version before listing. A concurrent enqueue then forces another scan.
          const version=body.queue_hint===true?seenVersion||'initial':null;
          if(fast && observed.empty && Number.isFinite(grant) && grant>clock()+75){
            return respond({...await watchReply(version,grant),empty_watch_checked:true});
          }
          if(!watch && version && body.empty_queue_version===version && body.maintenance_due===false){
            return respond(idleReply(version,hints));
          }
          const queue=(await records('queue/')).sort((a,b)=>a.created_at-b.created_at);
          for(const pointer of queue){
            const task=await get(pointer.key);
            if(!task || terminal.has(task.status)){if(task){await archive(task,'answer');if(mirror){await mirror.enqueue(task,'question');await mirror.enqueue(task,'answer');}}await store.delete(`queue/${pointer.id}`);continue;}
            if(task.status==='processing' && task.lease_until>clock())continue;
            if(mirror){await mirror.enqueue(task,'question');if(!await mirror.send(task.id,'question')){task.stage='问题已收到，等待飞书通知送达';await put(pointer.key,task);continue;}}
            if(task.attempts>=3 || clock()-task.created_at>7*86400){
              task.status='failed';task.answer='本次任务连接中断，请重新提交。';
              await archive(task,'answer');
              if(mirror){await mirror.enqueue(task,'answer');await mirror.send(task.id,'answer');}
              await put(pointer.key,task);await store.delete(`queue/${task.id}`);await store.delete(`active/${task.session_id}`);continue;
            }
            Object.assign(task,{status:'processing',stage:'核对问题范围',lease:nonce(),lease_until:clock()+600,owner:body.worker_id,attempts:(task.attempts||0)+1});
            const prior=async()=>{
              const keys=(await list(`tasks/${task.session_id}/`)).filter(row=>row.key!==pointer.key);
              const items=await Promise.all(keys.map(row=>get(row.key)));
              return items.filter(item=>item && ['answer','clarification','rejected'].includes(item.status))
                .sort((a,b)=>b.created_at-a.created_at).slice(0,4).reverse();
            };
            const [,context]=await Promise.all([put(pointer.key,task),prior()]);
            return respond({task:{...task,context,attachment_transport:'gzip-v1',multipart_upload:true,artifact_reuse:!!store.downloadPart}});
          }
          if(body.maintenance_due!==false)await cleanup();
          return respond(!queue.length && version?await watchReply(version,grant):{task:null});
        }
        const match=path.match(/^\/v1\/worker\/tasks\/([a-f0-9]{32})(\/files)?$/);
        check(match && request.method==='POST',404,'接口不存在');
        if(match[2]){
          const task=await requireLease(match[1],request.headers.get('x-task-lease'));
          const kind=request.headers.get('x-file-kind'), encoded=request.headers.get('x-file-encoding') || 'identity';
          check(['png','xlsx','xls'].includes(kind) && ['identity','gzip'].includes(encoded),400,'附件类型或编码无效');
          const expectedSha=request.headers.get('x-file-sha256');
          check(/^[a-f0-9]{64}$/.test(expectedSha||''),400,'附件指纹无效');
          const countHeader=request.headers.get('x-file-parts');
          let wire=Buffer.from(await request.arrayBuffer()), staged=[];
          if(countHeader!==null){
            const count=Number(countHeader), total=Number(request.headers.get('x-file-wire-size'));
            const partSize=1024*1024;
            check(Number.isSafeInteger(total) && total>0 && total<=50*1024*1024 && count===Math.ceil(total/partSize),400,'附件分片数量无效');
            const prefix=`files/${task.id}/staging/${expectedSha}/`;
            const section=request.headers.get('x-file-part');
            if(section!==null) {
              const i=Number(section);
              check(Number.isInteger(i) && i>=0 && i<count && wire.length===Math.min(partSize,total-i*partSize) &&
                  same(digest(wire),request.headers.get('x-file-part-sha256')),400,'上传分片校验失败');
              await store.set(prefix+i,wire.buffer.slice(wire.byteOffset,wire.byteOffset+wire.byteLength));
              return respond({part:i});
            }
            check(wire.length===0,400,'附件分片合并请求无效');
            const done=await get(`filemeta/${task.id}/${digest(task.id+'|'+expectedSha).slice(0,32)}`);
            if(done) return respond({id:done.id});
            staged=Array.from({length:count},(_,i)=>prefix+i);
            const segments=[];
            for(let i=0;i<count;i+=3){
              const group=await Promise.all(staged.slice(i,i+3).map(k=>store.get(k,{type:'arrayBuffer'})));
              check(group.every(Boolean),409,'附件分片未全部送达');
              segments.push(...group.map(b=>Buffer.from(b)));
            }
            wire=Buffer.concat(segments);
            check(wire.length===total,400,'附件合并长度不符');
          }
          let data=wire;
          if(encoded==='gzip'){
            try { data=gunzipSync(wire,{maxOutputLength:50*1024*1024}); }
            catch { throw new ApiError(400,'附件压缩数据无效'); }
          }
          check(data.length>0 && data.length<=50*1024*1024,400,'附件体积无效');
          const sha=digest(data);
          check(same(sha,request.headers.get('x-file-sha256')),400,'附件校验失败');
          const magic={png:'89504e470d0a1a0a',xlsx:'504b0304',xls:'d0cf11e0a1b11ae1'}[kind];
          check(data.subarray(0,magic.length/2).toString('hex')===magic,400,'附件内容与类型不符');
          const files=await records(`filemeta/${task.id}/`),existing=files.find(file=>file.sha256===sha);
          if(existing)return respond({id:existing.id});
          check(files.length<4,400,'单题最多四个附件');
          const id=fileId(task,sha);
          let name=request.headers.get('x-file-name') || `结果.${kind}`;
          try { name=decodeURIComponent(request.headers.get('x-file-name-utf8') || name); } catch {}
          name=name.replace(/[^\w.\-\u4e00-\u9fff]/g,'_').slice(0,145);
          if(!name.toLowerCase().endsWith('.'+kind))name=`结果.${kind}`;
          const share=store.downloadPart && data.length>=512*1024;
          const root=share?reportRoot(task,sha):null;
          // Distinguish independently compressed representations of identical bytes.
          const wireSha=digest(wire);
          const storageKey=share?root+'/body/'+wireSha:`files/${task.id}/${id}`;
          let proof={kind,size:data.length,sha256:sha,wireSize:wire.length,
            ...(encoded==='gzip'?{encoding:encoded,wireSha256:wireSha}:{}),
            ...(share?{storageKey}:{})};
          const existingProof=share?await get(root+'/proof'):null;
          if(existingProof)proof=existingProof;
          else{
            await store.set(storageKey,wire.buffer.slice(wire.byteOffset,wire.byteOffset+wire.byteLength));
            if(share)await put(root+'/proof',proof);
          }
          await put(`filemeta/${task.id}/${id}`,{...proof,id,name});
          if(staged.length){
            // The durable verified file is already committed; cleanup can resume with task expiry.
            const stale=await list(`files/${task.id}/staging/${sha}/`);
            for(let i=0;i<stale.length;i+=4)await Promise.all(stale.slice(i,i+4).map(row=>store.delete(row.key)));
          }
          return respond({id});
        }
        const body=await jsonBody(request),task=await requireLease(match[1],body.lease);
        check(terminal.has(body.status) || body.status==='processing',400,'任务状态无效');
        check(typeof (body.answer||'')==='string' && (body.answer||'').length<=100000,400,'答复超出上限');
        // A retrying completion cannot regress an already terminal answer.
        if(terminal.has(task.status) && body.status==='processing')return respond({ok:true});
        if(body.verified_files!==undefined){
          check(store.downloadPart && terminal.has(body.status) && Array.isArray(body.verified_files) &&
              body.verified_files.length>=1 && body.verified_files.length<=4,400,'附件回执无效');
          const files=await Promise.all(body.verified_files.map(async item=>{
            check(item && /^[0-9a-f]{64}$/.test(item.sha256) && Number.isSafeInteger(item.size) &&
                ['xls','xlsx','png'].includes(item.kind) && typeof item.name==='string',400,'附件信息无效');
            const proof=await get(reportRoot(task,item.sha256)+'/proof');
            if(!proof || item.sha256!==proof.sha256 || item.kind!==proof.kind || item.size!==proof.size)return null;
            const name=item.name.replace(/[^\w.\-\u4e00-\u9fff]/g,'_').slice(0,145);
            return {...proof,id:fileId(task,item.sha256),name:name.toLowerCase().endsWith('.'+item.kind)?name:'结果.'+item.kind};
          }));
          if(files.some(file=>!file))return respond({needs_upload:true});
          task.files=files;
        }else if(terminal.has(body.status) && !task.files){
          task.files=await records(`filemeta/${task.id}/`);
        }
        task.status=body.status;task.stage=String(body.stage||'处理中').slice(0,80);task.lease_until=clock()+600;
        if(body.answer!==undefined)task.answer=body.answer;
        if(body.result){
          task.result={};for(const key of ['business_status','options','clarification','reason','slot_type','original_question'])if(key in body.result)task.result[key]=body.result[key];
          const presentation=publicPresentation(body.result.presentation,task.answer||'');
          if(presentation && body.status==='answer')task.result.presentation=presentation;
        }
        await put(taskKey(task.session_id,task.id),task);
        await Promise.all([heartbeat(task.owner),terminal.has(task.status)?archive(task,'answer'):null]);
        if(terminal.has(task.status) && mirror)await mirror.enqueue(task,'answer');
        if(terminal.has(task.status)){await store.delete(`queue/${task.id}`);const active=await get(`active/${task.session_id}`);if(active?.id===task.id)await store.delete(`active/${task.session_id}`);}
        if(terminal.has(task.status) && mirror)await mirror.send(task.id,'answer');
        return respond({ok:true});
      }
      const session=token?await get(`sessions/${digest(token)}`):null;
      check(session && session.expires>clock(),401,'会话已过期，请重新连接');
      const current=request.method==='GET' && /^\/v1\/tasks(?:\/[a-f0-9]{32})?$/.test(path)
        ?await reconcileActive(session.id):null;
      if(path==='/v1/tasks' && request.method==='GET')return respond({tasks:await Promise.all((await history(session.id)).slice(0,20).map(publicTask))});
      if(path==='/v1/tasks' && request.method==='POST'){
        const body=await jsonBody(request,80000),question=String(body.question||'').trim(),client=String(body.client_message_id||'');
        check(question && question.length<=16000 && /^[\w-]{8,100}$/.test(client),400,'问题或提交编号无效');
        const id=digest(session.id+'|'+client).slice(0,32),key=taskKey(session.id,id),existing=await get(key);
        if(existing){check(existing.question===question,409,'提交编号已用于另一问题');if(existing.status==='queued'){await archive(existing,'question');await put(`lookup/${id}`,{key});await put(`queue/${id}`,{id,key,created_at:existing.created_at});await put('meta/queue-version',nonce());if(mirror){await mirror.enqueue(existing,'question');await mirror.send(id,'question');}}return respond(await publicTask(existing));}
        const acquire=()=>put(`active/${session.id}`,{id,created_at:clock()},{onlyIfNew:true});
        try{await acquire();}
        catch(error){
          if(error.code!=='PRECONDITION_FAILED')throw error;
          await reconcileActive(session.id);
          try{await acquire();}catch(retry){if(retry.code==='PRECONDITION_FAILED')throw new ApiError(409,'本会话已有任务处理中，请等待答复');throw retry;}
        }
        const task={id,session_id:session.id,question,client_message_id:client,status:'queued',stage:'等待处理',answer:'',result:{},created_at:clock(),attempts:0,visitor:visitor(request,requestContext,session)};
        task.display_ref=reference(task);
        try{
          await put(key,task,{onlyIfNew:true});
          await Promise.all([archive(task,'question'),put(`lookup/${id}`,{key})]);
          await put(`queue/${id}`,{id,key,created_at:task.created_at});await put('meta/queue-version',nonce());
          if(mirror){await mirror.enqueue(task,'question');await mirror.send(task.id,'question');}
        }catch(error){if(!await get(key))await store.delete(`active/${session.id}`);throw error;}
        return respond(await publicTask(task));
      }
      const match=path.match(/^\/v1\/tasks\/([a-f0-9]{32})(?:\/files\/([a-f0-9]{32}))?$/);
      check(match && request.method==='GET',404,'接口不存在');
      const task=current?.id===match[1] && current.session_id===session.id?current:await get(taskKey(session.id,match[1]));
      check(task,404,'未找到本会话的任务');
      if(!match[2]){
        const value=await publicTask(task);
        if(new URL(request.url).searchParams.get('presence')==='1'){
          value.worker_online=online(await workerPresence(await get('locks/worker')));
        }
        return respond(value);
      }
      const file=task.files?task.files.find(f=>f.id===match[2]):await get(`filemeta/${task.id}/${match[2]}`);
      check(file && terminal.has(task.status),404,'附件尚未就绪');
      const fileKey=file.storageKey || `files/${task.id}/${file.id}`;
      if (new URL(request.url).searchParams.get('bundle')==='1'){
        check(store.downloadPart && file.wireSize>0 && file.wireSize<=singleResponseLimit,400,'本附件须分段下载');
        const bytes=await store.get(fileKey,{type:'arrayBuffer',consistency:'strong'});
        check(bytes && bytes.byteLength===file.wireSize && same(digest(Buffer.from(bytes)),file.wireSha256||file.sha256),409,'附件传输校验失败');
        // Remain below the provider response ceiling even after base64 encoding.
        return respond({data:Buffer.from(bytes).toString('base64')});
      }
      const part=new URL(request.url).searchParams.get('part');
      if (part!==null) {
        check(store.downloadPart && /^(0|[1-9][0-9]{0,2})$/.test(part),400,'下载分片号无效');
        const slice=await store.downloadPart(fileKey,Number(part),file.wireSize);
        check(slice,404,'附件分片不存在');
        return respond(slice);
      }
      const data=await store.get(fileKey,{type:'arrayBuffer',consistency:'strong'});
      const packed=file.encoding==='gzip';
      check(data && (packed || data.byteLength===file.size) && same(digest(Buffer.from(data)),packed?file.wireSha256:file.sha256),409,'附件文件校验失败');
      const mime={png:'image/png',xls:'application/vnd.ms-excel',xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'};
      return respond(data,200,{'Content-Type':mime[file.kind],'Content-Disposition':`attachment; filename="download.${file.kind}"`,
        ...(packed?{'Content-Encoding':'gzip'}:{})});
    }catch(error){
      if(error instanceof ApiError)return respond({error:error.message},error.status);
      return respond({error:'助手服务暂时不可用，请稍后再试。'},503);
    }
  };
}
