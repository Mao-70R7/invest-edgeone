import {createClient} from '../../assistant-runtime/vendor/makers-pg.mjs';
import config from '../../assistant-runtime/auth-config.mjs';
import {createPostgresStore} from '../../assistant-runtime/postgres-store.mjs';
import {createHandler} from '../../assistant-runtime/relay.mjs';
import {createHash, randomUUID} from 'node:crypto';
import {workerCredential} from '../../assistant-runtime/worker-auth.mjs';

const runtimeRevision = 'web-pg-20261212-v6';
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
    const response = await createHandler({...config,mirrorRequired:false,storageBackend:'postgresql'},store)(request,{clientIp});
    response.headers.set('X-Tianyan-Assistant-Revision', runtimeRevision);
    return response;
  } catch (error) {
    const code = /^[A-Z0-9_]{1,48}$/.test(error.code || '') ? error.code : 'DATABASE_UNAVAILABLE';
    return reply(diagnostics ? {ok:false, code, boundUrl:!!url, boundKey:!!key,runtimeRevision} :
      {error:'助手服务暂时不可用，请稍后再试。'},503);
  }
}
