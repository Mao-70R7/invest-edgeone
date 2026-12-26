// Edge-only idle checks. No task payloads, session data, queue or lock writes.
import config from '../assistant-runtime/auth-config.mjs';
import {workerCredential} from '../assistant-runtime/worker-auth.mjs';
import {createClient} from '../assistant-runtime/vendor/makers-pg.mjs';

const reply=(state,status=200,detail)=>new Response(JSON.stringify({protocol:'edge-v1',state,...detail}),{
  status,headers:{'Content-Type':'application/json','Cache-Control':'private, no-store'}
});

export async function onRequest({request,env}) {
  if(request.method!=='POST')return reply('unsupported',405);
  const token=workerCredential(request);
  if(!token || token.length>512 || !/^[a-f0-9]{64}$/.test(config.workerTokenSha256))return reply('denied',401);
  try {
    const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(token)));
    let mismatch=0;
    for(let i=0;i<32;i++)mismatch|=hash[i]^parseInt(config.workerTokenSha256.slice(2*i,2*i+2),16);
    if(mismatch)return reply('denied',401);
    // Only an authenticated worker can see coarse categories. No upstream
    // response, credential, host, database identifier or queue key is exposed.
    const start=Date.now();
    const fail=(reason,error)=>reply('fallback',503,{reason,
      cause:error?.code==='DATABASE_UNAVAILABLE'?'unavailable':
        error?.code==='RATE_LIMIT_EXCEEDED'?'limited':
        ['API_KEY_INVALID','DATABASE_PERMISSION_DENIED'].includes(error?.code)?'permission':
        error?'upstream':'invalid',
      slow:Date.now()-start>=4000});
    if(!env?.MY_PG_URL?.startsWith('https://') || !env.MY_PG_SECRET_KEY || config.mirrorRequired)return fail('binding');
    const {worker_id:owner,empty_queue_version:version,read_only_hint:hint,watch_lease:lease}=await request.json();
    if(typeof owner!=='string' || !/^[a-f0-9]{32,64}$/.test(owner) ||
       typeof version!=='string' || !/^(initial|[a-f0-9]{32})$/.test(version))return reply('invalid',400);
    const client=createClient(env.MY_PG_URL,env.MY_PG_SECRET_KEY);
    try {
    const read=async k=>{
      const {data,error}=await client.rpc('tianyan_relay_record',{op:'get',k});
      if(error)throw {phase:'read',error};
      if(!Array.isArray(data) || data.length>1)throw {phase:'format'};
      if(!data.length)return null;
      if(data[0]?.format!=='json')throw {phase:'format'};
      return data[0].data;
    };
    if(lease!==undefined){
      if(hint===true || !Number.isFinite(lease) || lease<=0)return reply('invalid',400);
      // One key suffices to detect pending work even if a queue-version
      // notification was lost. Do not fetch or return any task or session.
      const [lock,queue]=await Promise.all([
        read('locks/worker'),
        client.rpc('tianyan_relay_record',{op:'list',k:'queue/',after_key:'',page_size:1})
      ]);
      if(queue.error || !Array.isArray(queue.data))return fail('queue',queue.error);
      const now=Date.now()/1000;
      if(queue.data.length || lock?.owner!==owner || lock.watch!==true ||
        lock.expires!==lease || lease+1800<=now+100)return reply('claim');
      const pulse={owner,lockExpires:lease,expires:now+100,watch:true};
      const {error}=await client.rpc('tianyan_relay_record',{
        op:'set',k:'meta/idle-worker',val:{format:'json',data:pulse}
      });
      return error?fail('write',error):reply('watched');
    }
    if(hint===true){
      // Only a hint for earlier wake-up. Neither the owner nor its lease is
      // established here. An unchanged version never delays the next claim.
      const seen=await read('meta/queue-version');
      return reply((seen??'initial')===version?'unchanged':'claim');
    }
    const [lock,seen]=await Promise.all([read('locks/worker'),read('meta/queue-version')]);
    const now=Date.now()/1000;
    if(lock?.owner!==owner || !Number.isFinite(lock.expires) || lock.expires+270<=now ||
       (seen??'initial')!==version)return reply('claim');
    const pulse={owner,lockExpires:lock.expires,expires:Math.min(now+60,lock.expires+270)};
    const {error}=await client.rpc('tianyan_relay_record',{
      op:'set',k:'meta/idle-worker',val:{format:'json',data:pulse}
    });
    return error?fail('write',error):reply('idle');
    } catch (error) {
      return fail(['read','format'].includes(error?.phase)?error.phase:'rpc',error?.error);
    }
  } catch {return reply('fallback',503);}
}
