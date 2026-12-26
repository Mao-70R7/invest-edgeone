import {createClient} from '../../assistant-runtime/vendor/makers-pg.mjs';
import config from '../../assistant-runtime/auth-config.mjs';
import {createPostgresStore} from '../../assistant-runtime/postgres-store.mjs';
import {createHandler} from '../../assistant-runtime/relay.mjs';
import {createHash, randomUUID} from 'node:crypto';
import {workerCredential} from '../../assistant-runtime/worker-auth.mjs';

const runtimeRevision = 'web-pg-20261224-paused';

// Optional compare-and-set on one existing service-role row. No new tables,
// roles or public endpoints. Probe both a matching and a mismatched value
// before advertising support, since Data API adapters differ on JSON filters.
const record=(owner,expires)=>({format:'json',data:{owner,expires,watch:true}});
const leaseRow=(key,row,owner,expires)=>key==='locks/worker' && row?.format==='json' &&
  row.data?.owner===owner && row.data?.expires===expires && row.data?.watch===true;
function attachWatch(client,store){
  const table=()=>client.from('tianyan_relay_records');
  const filter=(query,owner,expires)=>query.eq('key','locks/worker').eq('value',JSON.stringify(record(owner,expires)));
  store.canRenew=async(owner,expires)=>{
    try{
      const select=v=>filter(table().select('key,value'),owner,v);
      const [good,bad]=await Promise.all([select(expires),select(-1)]);
      return !good.error && !bad.error && Array.isArray(bad.data) && bad.data.length===0 &&
        Array.isArray(good.data) && good.data.length===1 &&
        leaseRow(good.data[0].key,good.data[0].value,owner,expires);
    }catch{return false;}
  };
  store.renewIfHeld=async(owner,expires,next)=>{
    try{
      const {data,error}=await filter(table().update({value:record(owner,next)}),owner,expires).select('key,value');
      return !error && Array.isArray(data) && data.length===1 && leaseRow(data[0].key,data[0].value,owner,next);
    }catch{return false;}
  };
}
export async function onRequest({request, env = {}, clientIp}) {
  const headers = {'Content-Type':'application/json', 'Cache-Control':'no-store', 'X-Tianyan-Assistant-Revision':runtimeRevision};
  const reply = (body, status) => new Response(JSON.stringify(body), {status, headers});
  const diagnostics = new URL(request.url).pathname.endsWith('/v1/worker/diagnostics');
  if (diagnostics && createHash('sha256').update(workerCredential(request)).digest('hex') !== config.workerTokenSha256) {
    return reply({ok:false, error:'监听服务身份无效'}, 401);
  }
  const url = env.MY_PG_URL || process.env.MY_PG_URL;
  const key = env.MY_PG_SECRET_KEY || process.env.MY_PG_SECRET_KEY;
  try {
    if (!url || !key) throw Object.assign(new Error(), {code:'BINDING_UNAVAILABLE'});
    const client=createClient(url,key);
    const store=createPostgresStore(client);
    attachWatch(client,store);
    if (diagnostics) {
      await store.get('locks/worker',{type:'json'});
      if (request.method === 'POST') {
        const id = 'diagnostics/' + randomUUID();
        await store.setJSON(id, {value:id}, {onlyIfNew:true});
        try {
          if ((await store.get(id, {type:'json'}))?.value !== id) throw new Error('Readback failed');
        } finally { await store.delete(id); }
      }
      return reply({ok:true, backend:'postgresql', checked:request.method==='POST'?'read-write-delete':'read',runtimeRevision},200);
    }
    const response = await createHandler({...config,assistantPaused:true,mirrorRequired:false,storageBackend:'postgresql'},store)(request,{clientIp});
    response.headers.set('X-Tianyan-Assistant-Revision', runtimeRevision);
    return response;
  } catch (error) {
    const code = /^[A-Z0-9_]{1,48}$/.test(error.code || '') ? error.code : 'DATABASE_UNAVAILABLE';
    return reply(diagnostics ? {ok:false, code, boundUrl:!!url, boundKey:!!key,runtimeRevision} :
      {error:'助手服务暂时不可用，请稍后再试。'},503);
  }
}
