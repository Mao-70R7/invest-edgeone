import {createClient} from '../../assistant-runtime/vendor/makers-pg.mjs';
import config from '../../assistant-runtime/auth-config.mjs';
import {createPostgresStore} from '../../assistant-runtime/postgres-store.mjs';
import {createHandler} from '../../assistant-runtime/relay.mjs';
import {createHash, randomUUID} from 'node:crypto';
import {workerCredential} from '../../assistant-runtime/worker-auth.mjs';

const runtimeRevision = 'web-pg-20261212-v1';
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
    if (diagnostics) {
      const keyName='locks/worker';
      const test=await client.rpc('tianyan_relay_record',{op:'get',k:keyName});
      if(test.error || (test.data!==null && test.data?.format!=='json')){
        const reason=String(test.error?.message || '');
        const category=/fetch|connect|network|timeout|resolution/i.test(reason)?'network':
          /schema cache|could not find/i.test(reason)?'schema':
          /permission|denied|jwt|unauthor|forbidden/i.test(reason)?'permission':
          /format|parse|json/i.test(reason)?'format':'other';
        const base=new URL(url);base.pathname=base.pathname.replace(/\/+$/,'').replace(/\/rest\/v1$/,'')+'/rest/v1/';
        async function probe(suffix,body){
          try{
            const r=await fetch(new URL(suffix,base),{method:body?'POST':'GET',headers:{apikey:key,Authorization:'Bearer '+key,Accept:'application/json','Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
            const type=r.headers.get('content-type') || '';const raw=await r.text();let data;
            try{data=JSON.parse(raw);}catch{}
            const shape=data===null?'null':Array.isArray(data)?'array':typeof data;
            return {status:r.status,json:type.includes('json'),length:raw.length,shape,
              ...(Array.isArray(data)?{count:data.length}:{}),code:/^[A-Za-z0-9_]{1,40}$/.test(data?.code||'')?data.code:undefined,
              fields:data && !Array.isArray(data) && typeof data==='object'?Object.keys(data).filter(k=>['code','error','message','data','format','details','hint'].includes(k)):undefined};
          }catch(e){return {networkError:/^[A-Z0-9_]{1,45}$/.test(e?.cause?.code||'')?e.cause.code:e?.name||'FetchError'};}
        }
        const rpc=await probe('rpc/tianyan_relay_record',{op:'get',k:keyName});
        const table=await probe('tianyan_relay_records?select=key&limit=0');
        return reply({ok:false,runtimeRevision,category,sdkCode:test.error?.code,shape:test.data===null?'null':Array.isArray(test.data)?'array':typeof test.data,rpc,table},503);
      }
      if (request.method === 'POST') {
        const id = 'diagnostics/' + randomUUID();
        await store.setJSON(id, {value:id}, {onlyIfNew:true});
        try {
          if ((await store.get(id, {type:'json'}))?.value !== id) throw new Error('Readback failed');
        } finally { await store.delete(id); }
      }
      return reply({ok:true, backend:'postgresql', checked:request.method==='POST'?'read-write-delete':'read',runtimeRevision},200);
    }
    const response = await createHandler({...config,mirrorRequired:false,storageBackend:'postgresql'},store)(request,{clientIp});
    response.headers.set('X-Tianyan-Assistant-Revision', runtimeRevision);
    return response;
  } catch (error) {
    const code = /^[A-Z0-9_]{1,48}$/.test(error.code || '') ? error.code : 'DATABASE_UNAVAILABLE';
    return reply(diagnostics ? {ok:false, code, boundUrl:!!url, boundKey:!!key,runtimeRevision} :
      {error:'助手服务暂时不可用，请稍后再试。'},503);
  }
}
