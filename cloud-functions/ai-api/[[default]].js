import {getStore} from '@edgeone/pages-blob';
import config from '../../assistant-runtime/auth-config.mjs';
import {createHandler} from '../../assistant-runtime/relay.mjs';
import {createHash} from 'node:crypto';
import {workerCredential} from '../../assistant-runtime/worker-auth.mjs';

const runtimeRevision='web-only-storage-20261209-v1';

export async function onRequest({request,env={},clientIp}) {
  const workerAuthorized=createHash('sha256').update(workerCredential(request)).digest('hex')===config.workerTokenSha256;
  const diagnosticsRequested=new URL(request.url).pathname.endsWith('/v1/worker/diagnostics');
  const diagnostics=diagnosticsRequested && workerAuthorized;
  const responseHeaders={'Content-Type':'application/json','Cache-Control':'no-store','X-Tianyan-Assistant-Revision':runtimeRevision};
  if(diagnosticsRequested && !workerAuthorized){
    return new Response(JSON.stringify({ok:false,error:'监听服务身份无效',runtimeRevision,
      authentication:{credentialConfigured:/^[a-f0-9]{64}$/.test(config.workerTokenSha256||''),
        authorizationPresent:!!request.headers.get('authorization'),dedicatedCredentialPresent:!!request.headers.get('x-tianyan-worker-token'),
        configurationFingerprint:createHash('sha256').update(JSON.stringify(config)).digest('hex').slice(0,12)}}),{status:401,headers:responseHeaders});
  }
  const flags={sdkAvailable:typeof getStore==='function',processProject:!!process.env.PAGES_PROJECT_ID,processCredential:!!process.env.PAGES_BLOB_DEPLOY_CREDENTIAL,contextProject:!!env.PAGES_PROJECT_ID,contextCredential:!!env.PAGES_BLOB_DEPLOY_CREDENTIAL};
  try {
    const store=getStore({name:'tianyan-assistant-v1',consistency:'strong'});
    if(diagnostics){await store.get('meta/worker',{type:'json',consistency:'strong'});return new Response(JSON.stringify({ok:true,flags,runtimeRevision}),{headers:responseHeaders});}
    const response=await createHandler({...config,mirrorRequired:false},store)(request,{clientIp});
    response.headers.set('X-Tianyan-Assistant-Revision',runtimeRevision);
    return response;
  } catch (error) {
    if(diagnostics){
      const message=String(error.message||'');
      const storageStatus=error.statusCode||Number(message.match(/COS returned (\d{3})/)?.[1])||null;
      const storageCode=message.match(/<Code>([a-zA-Z0-9_]{1,60})<\/Code>/)?.[1]||null;
      return new Response(JSON.stringify({ok:false,code:error.code||error.name,storageStatus,storageCode,flags,runtimeRevision}),{status:503,headers:responseHeaders});
    }
    return new Response(JSON.stringify({error:'助手服务暂时不可用，请稍后再试。'}),{status:503,headers:responseHeaders});
  }
}
