(() => {
'use strict';
const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
let activeTool='search_strategies';
const examples = {debt:'广发纯债甄选', global:'全球智投', low:'低波'};
const el = (tag, value, cls) => {
const n = document.createElement(tag);
if (value != null) n.textContent = value;
if (cls) n.className = cls;
return n;
};
let timer;
function say(text) {
const bar = $('#toast');
clearTimeout(timer);
bar.hidden = false;
bar.textContent = text;
timer = setTimeout(() => {bar.hidden = true;}, 2600);
}
$$('[data-copy]').forEach(button => button.addEventListener('click', async () => {
const target = document.getElementById(button.dataset.copy);
try {
await navigator.clipboard.writeText(target.textContent);
say(target.id === 'address' ? '已复制服务地址' : '已复制 JSON');
} catch {
if (target.id === 'address') $('#guide').open = true;
target.scrollIntoView({block:'center'});
const range = document.createRange();
range.selectNodeContents(target);
const selection = window.getSelection();
selection.removeAllRanges();
selection.addRange(range);
say('已选中文本，请手动复制');
}
}));

function validRow(row) {
if (!row || Object.keys(row).length !== 5 || typeof row.name !== 'string' || typeof row.channel !== 'string' ||
!(row.manager === null || typeof row.manager === 'string') ||
!(row.inceptionDate === null || /^\d{4}-\d{2}-\d{2}$/.test(row.inceptionDate))) return false;
if (typeof row.url !== 'string' || !row.url.startsWith('https://gfinvest.site/basic_data/strategy.html?id=')) return false;
const url = new URL(row.url);
return url.pathname === '/basic_data/strategy.html' && !url.hash && Array.from(url.searchParams).length === 1 &&
Boolean(url.searchParams.get('id'));
}
let sequence = 0;
let active = null;
function cancelActive() {
if (active) active.abort();
active = null;
}
function checkReply(data, rpc, args) {
const result = data && data.result && data.result.structuredContent;
if(rpc.params.name!=='search_strategies'){
if(data?.error?.code===-32602)throw Object.assign(Error(data.error.message),{badInput:true});
if(!result||data.id!==rpc.id||data.jsonrpc!=='2.0'||data.result.isError||result.tool!==rpc.params.name||
!['ok','ambiguous','unavailable'].includes(result.status)||!Array.isArray(result.items)||result.items.length>10||
!Number.isSafeInteger(result.total)||result.total<result.items.length||!result.items.every(x=>x&&(typeof x.name==='string'||
(result.tool==='list_dimensions'&&typeof x.value==='string'&&Number.isInteger(x.count)&&x.count>0)||
(['get_data_availability','get_strategy_metrics'].includes(result.tool)&&typeof x.strategyRef==='string'&&['ambiguous','not_found'].includes(x.status)&&Number.isInteger(x.matches))||
(result.tool==='get_nav_series'&&/^\d{4}-\d{2}-\d{2}$/.test(x.date)&&Number.isFinite(x.nav)&&x.nav>0)||
(result.tool==='analyze_drawdown'&&typeof x.peakDate==='string'&&Number.isFinite(x.maxDrawdownPct))||
(result.tool==='analyze_lookthrough'&&typeof x.asset==='string'&&Number.isFinite(x.weightPct))||
(result.tool==='get_goal_series'&&typeof x.seriesName==='string'&&Number.isInteger(x.issues))||
(result.tool==='analyze_peers'&&typeof x.manager==='string'&&Number.isFinite(x.meanChangePp)))&&
(!['export_performance_history','export_histories'].includes(result.tool)||(result.tool==='export_histories'&&x.downloadUrl===null&&x.reason)||result.status!=='ok'||(x.url&&/^https:\/\/gfinvest\.site\/mcp-history\?slot=[0-5]-\d{1,5}&v=[a-f0-9]{32}&from=\d{4}-\d{2}-\d{2}&to=\d{4}-\d{2}-\d{2}&format=csv$/.test(x.downloadUrl)))&&
(!x.url||validRow({name:x.name,channel:x.channel,manager:x.manager,inceptionDate:x.inceptionDate,url:x.url}))))throw Error('invalid response');
if(result.tool==='get_nav_series'&&result.status==='ok'&&
(!/^[0-9a-f]{32}$/.test(result.version)||(args.version&&args.version!==result.version)||
result.items.length!==Math.min(args.limit,Math.max(0,result.total-args.offset))||
result.nextOffset!==(args.offset+args.limit<result.total?args.offset+args.limit:null)||
result.items.some((x,i,arr)=>!Number.isFinite(x.nav)||x.nav<=0||!(x.date>=result.from&&x.date<=result.to)||
(i>0&&(args.order==='asc'?arr[i-1].date>=x.date:arr[i-1].date<=x.date)))))throw Error('invalid series');
return result;
}
if (!data || data.jsonrpc !== '2.0' || data.id !== rpc.id || data.error || !result || data.result.isError ||
!Array.isArray(result.items) || !Number.isSafeInteger(result.total) || result.total < 0 ||
result.items.length !== Math.min(args.limit,Math.max(0,result.total-args.offset)) ||
result.nextOffset !== (args.offset+args.limit<result.total ? args.offset+args.limit : null) ||
!result.items.every(({strategyId,...v})=>validRow(v)&&typeof strategyId==='string'&&v.url.endsWith('?id='+encodeURIComponent(strategyId)))) throw new Error('invalid response');
return result;
}
const recentExamples=new Map();
// Only this read-only lookup can retry. Never replay a business or validation error.
async function query(args, trace, onRetry) {
cancelActive();
const job = new AbortController();
active = job;
try {
for (let attempt=0;attempt<2;attempt++) {
if (job.signal.aborted) throw new Error('cancelled');
if (attempt) onRetry();
const rpc = {jsonrpc:'2.0',id:++sequence,method:'tools/call',params:{...(activeTool==='search_strategies'?{name:'search_strategies'}:{name:activeTool}),arguments:args}};
trace('request',rpc);
trace('response',null);
const controller = new AbortController();
const stop = () => controller.abort();
job.signal.addEventListener('abort',stop,{once:true});
const timeout = setTimeout(stop,['get_nav_series','get_interval_performance','get_historical_holdings','compare_rebalance'].includes(activeTool) ? 8500 : attempt ? 4200 : 3200);
let canRetry = true;
try {
const reply = await fetch('/mcp',{
method:'POST',credentials:'omit',cache:'no-store',redirect:'error',signal:controller.signal,
headers:{'Content-Type':'application/json','Accept':'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25'},
body:JSON.stringify(rpc)
});
canRetry = [408,502,503,504,545].includes(reply.status);
if (canRetry && !attempt) {
if (reply.body) reply.body.cancel().catch(()=>{});
continue;
}
canRetry = reply.ok;
const text = await reply.text();
canRetry = false;
const data = JSON.parse(text);
trace('response',data);
if (!reply.ok) throw new Error('HTTP '+reply.status);
return checkReply(data,rpc,args);
} catch (e) {
if (job.signal.aborted || attempt || !canRetry) throw e;
} finally {
clearTimeout(timeout);
job.signal.removeEventListener('abort',stop);
}
}
} finally {
if (active === job) active = null;
}
}
function retryBox(message, retry) {
const box = el('div',message,'state');
const button = el('button','重新查询','link');
button.type = 'button';
button.onclick = retry;
box.append(button);
return box;
}
function linkTo(item, text) {
const a = el('a',text);
a.href = item.url;
a.target = '_blank';
a.rel = 'noopener noreferrer';
a.setAttribute('aria-label',item.name+'，'+item.channel+'，查看详情（新窗口打开）');
return a;
}
function table(items, mini=false) {
const tab = el('table');
tab.setAttribute('aria-label',mini?'示例结果':'策略查询结果');
const header = tab.createTHead().insertRow();
const labels = ['策略名称 / 渠道','管理机构','成立日期'];
if (!mini) labels.push('操作');
for (const label of labels) {
const cell = el('th',label);
cell.scope = 'col';
header.append(cell);
}
const body = tab.createTBody();
for (const item of items) {
const tr = body.insertRow();
const title = tr.insertCell();
title.append(linkTo(item,item.name),el('span',item.channel,'source'));
for (const v of [item.manager,item.inceptionDate]) {
const cell = tr.insertCell();
cell.dataset.label = labels[cell.cellIndex];
cell.textContent = v || '—';
}
if (!mini) tr.insertCell().append(linkTo(item,'查看详情 ↗'));
}
return tab;
}
const home = $('#tool-home');
const lab = $('#tool-lab');
const combined = Boolean(home && lab);
if (!combined && $('#sample')) {
// Earlier, already cached standalone HTML still has only the home view.
if (location.hash === '#guide') $('#guide').open = true;
const sample = $('#sample');
async function loadExample() {
try {
const result = await query({name:examples.debt,limit:2,offset:0},()=>{},()=>{});
sample.replaceChildren(result.items.length ? table(result.items,true) : el('div','当前暂无匹配的策略','state'));
} catch {sample.replaceChildren(retryBox('示例暂时无法加载',loadExample));}
}
$('a[href="#guide"]').onclick = () => { $('#guide').open = true; };
loadExample();
return;
}

const form = $('#query'), input = $('#name'), submit = $('.submit');
const status = $('#status'), rows = $('#rows'), pager = $('.paging');
const tabs = $$('[role=tab]');
const selectTab = tab => {
for (const t of tabs) {
const active = tab === t;
t.setAttribute('aria-selected', String(active));
t.tabIndex = active ? 0 : -1;
document.getElementById(t.getAttribute('aria-controls')).hidden = !active;
}
};
tabs.forEach((t,i) => {
t.onclick = () => selectTab(t);
t.onkeydown = e => {
const key = {ArrowRight:i+1,ArrowLeft:i-1,Home:0,End:tabs.length-1}[e.key];
if (!Number.isInteger(key)) return;
e.preventDefault();
const tab = tabs[(key+tabs.length)%tabs.length];
selectTab(tab);
tab.focus();
};
});
function trace(which,obj) {
$('#'+which+'-json').textContent = obj ? JSON.stringify(obj,null,2) : '暂无数据';
$('#'+which+' button').disabled = !obj;
}
function report(message,kind) {
status.textContent = message;
status.className = kind;
}
function edited() {
$('#error').hidden = true;
input.removeAttribute('aria-invalid');
$('#clear').hidden = !input.value;
if (runId) {
pager.hidden = true;
report('条件已更改，请重新查询','');
}
}
let runId = 0;
// Editing invalidates pending responses and clears the previous trace.
form.addEventListener('input', () => {
cancelActive();
++runId;
edited();
ready(true);
rows.replaceChildren(el('div','点击“查询策略”查看结果。','state'));
trace('request',null);
trace('response',null);
selectTab(tabs[0]);
});
$('#clear').onclick = () => {
input.value = '';
input.dispatchEvent(new Event('input',{bubbles:true}));
input.focus();
};
function ready(done) {
submit.disabled = !done;
submit.textContent = done ? '查询策略' : '查询中…';
rows.setAttribute('aria-busy',String(!done));
}
async function run(args, scroll=true, auto=false) {
activeTool=selected();
const id = ++runId;
const paintTrace = (which, obj) => {if(id===runId) trace(which,obj);};
selectTab(tabs[0]);
ready(false);
trace('response',null);
pager.hidden = true;
rows.replaceChildren(el('div','正在查询天眼投顾目录…','state'));
report('正在查询','pending');
const start = performance.now();
try {
let retried = false;
const cacheKey=auto&&activeTool!=='search_strategies'?JSON.stringify([activeTool,args]):null;
const hit=recentExamples.get(cacheKey),reuse=hit&&start-hit.at<45000;
let request,response;
const collect=(k,v)=>{if(k==='request')request=v;else response=v;paintTrace(k,v);};
if(reuse){cancelActive();paintTrace('request',hit.request);paintTrace('response',hit.response);}
const data=reuse?hit.data:await query(args,collect,()=>{
retried = true;
if (id === runId) report('连接较慢，正在重试…','pending');
});
if (id !== runId) return;
if(cacheKey&&!reuse&&data.status==='ok'){
if(recentExamples.size>=20)recentExamples.delete(recentExamples.keys().next().value);
recentExamples.set(cacheKey,{request,response,data,at:performance.now()});
}
const elapsed = Math.round(performance.now()-start);
report('共 '+data.total+' 条 · 耗时 '+elapsed+' 毫秒'+(reuse?' · 45 秒内示例缓存，可手动刷新':'')+(retried?' · 已重试':''),'ok');
if(data.tool&&data.tool!=='search_strategies'){rows.replaceChildren(display(data));}
else if (data.items.length) {
rows.replaceChildren(table(data.items));
} else {
rows.replaceChildren(el('div','未找到匹配的策略。请缩短关键词或选择全部渠道再查。','state'));
}
if ((data.status==='ok'||!data.tool||data.status==='ambiguous'&&['get_nav_series','resolve_strategy','get_historical_holdings','compare_rebalance'].includes(data.tool))&&
(args.offset > 0 || data.nextOffset !== null)) {
const pinned=data.status==='ok'&&[18,20,21,22].includes(pick.selectedIndex)&&data.version?{...args,version:data.version}:args;
pager.hidden = false;
$('#position').textContent = '第 '+(1+args.offset/args.limit)+' / '+Math.ceil(data.total/args.limit)+' 页';
$('#prev').disabled = !args.offset;
$('#next').disabled = data.nextOffset===null;
$('#prev').onclick = () => run({...pinned,offset:Math.max(0,args.offset-args.limit)});
$('#next').onclick = () => run({...pinned,offset:data.nextOffset});
}
} catch (e) {
if (id !== runId) return;
if(e.badInput){report('请检查条件','fail');rows.replaceChildren(el('p',e.message,'state'));return;}
report('查询失败','fail');
rows.replaceChildren(retryBox(e.name === 'AbortError'?'查询超时，请稍后重试。':'暂时无法获取结果，请稍后重试。',()=>run(args)));
} finally {
if (id===runId) {
ready(true);
if (scroll && matchMedia('(max-width: 850px)').matches) $('.output').scrollIntoView({block:'start'});
}
}
}
form.onsubmit = event => {
event.preventDefault();
if(pick&&pick.selectedIndex){
try{fields.lastChild.textContent='';run(getArgs());}catch(err){fields.lastChild.textContent=err.message;}
return;
}
const name = input.value.trim();
const normalized = name.normalize('NFKC').replace(/\s+/g,'');
if (Array.from(normalized).length<2 || !/[a-z0-9\u3400-\u9fff]/i.test(normalized)) {
input.setAttribute('aria-invalid','true');
$('#error').textContent = '请填写至少两个字符的策略名称或关键词。';
$('#error').hidden = false;
input.focus();
return;
}
const args = {name,limit:Number(form.elements.limit.value),offset:0};
if ($('#channel').value) args.channel = $('#channel').value;
run(args);
};
function example(key,scroll) {
input.value = Object.prototype.hasOwnProperty.call(examples,key) ? examples[key] : examples.debt;
$('#channel').value = '';
edited();
run({name:input.value,limit:Number(form.elements.limit.value),offset:0},scroll);
}
$$('[data-example]').forEach(b => {b.onclick = () => example(b.dataset.example,true);});

const pick=$('#tool-select'), fields=$('#tool-fields');
function saveFile(blob,name){
const a=el('a');a.href=URL.createObjectURL(blob);a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),30000);
}
function chartButton(data,where){
const b=el('button','下载资产穿透图 PNG','link');b.type='button';where.append(b);
b.onclick=()=>{
const c=el('canvas'),ctx=c.getContext('2d'),w=1200,h=400+data.allocation.length*64;
c.width=w*1.5;c.height=h*1.5;ctx.scale(1.5,1.5);
ctx.fillStyle='white';ctx.fillRect(0,0,w,h);
function line(s,x,y,size,color='#142F50',bold=false,max=w-128){
ctx.font=(bold?'bold ':'')+size+'px "Microsoft YaHei",sans-serif';ctx.fillStyle=color;ctx.fillText(s,x,y,max);
}
const weight=v=>v>0&&v<0.01?'<0.01%':v.toFixed(2)+'%';
line('天眼投顾    /    资产穿透',64,62,24,'#466995');
line(data.strategy.name+'  ·  '+data.strategy.channel,64,128,40,'#102C4B',true);
line('仓位 '+(data.positionDate||'—')+'    '+(data.weightLabel||data.weightBasis)+' '+data.weightDate+'    报告期 '+Object.keys(data.reportPeriodWeights).join('、'),64,184,25);
let y=246;
for(const r of data.allocation){
line(r.asset,64,y,26,'#142F50',false,262);
ctx.fillStyle='#edf1f7';ctx.fillRect(350,y-22,580,23);
ctx.fillStyle='#275B86';ctx.fillRect(350,y-22,580*Math.max(0,Math.min(1,r.weightPct/100)),23);
line(weight(r.weightPct),962,y,26,'#142F50',true,187);y+=64;
}
line('首层核实 '+weight(data.firstLayerVerifiedPct)+'    嵌套未展开 '+weight(data.unresolvedNestedPct)+'    估算 '+weight(data.estimatedPct),64,y+8,24);
line((data.sharedModel?'共享模型 · ':'')+(data.basis==='page'?'已核验大类':'估算单列')+'，按半年报或年报总资产分摊。仅展示大类。',64,y+54,22);
line('来源  gfinvest.site    '+data.strategy.strategyId+'   ·   目录业绩截至 '+data.snapshotDate,64,y+104,21,'#506680');
c.toBlob(blob=>{if(blob)saveFile(blob,'资产穿透-'+data.strategy.strategyId+'.png');},'image/png');
};
}
async function csvRows(r){
const endpoint=new URL(r.downloadUrl);
if(endpoint.origin!=='https://gfinvest.site'||endpoint.pathname!=='/mcp-history')throw Error();
const abort=new AbortController(),timer=setTimeout(()=>abort.abort(),18000);
try{
const res=await fetch('/mcp-history'+endpoint.search,{credentials:'omit',redirect:'error',cache:'no-store',signal:abort.signal});
if(!res.ok||!res.headers.get('content-type')?.startsWith('text/csv'))throw Error();
const lines=(await res.text()).trimEnd().split(/\r?\n/);
if(lines.shift()!==csvHeader||lines.length!==r.observations)throw Error();
let last='';
const id=',"'+r.strategyId.replaceAll('"','""')+'",';
for(const line of lines){
const m=line.match(/(\d{4}-\d{2}-\d{2}),\d+\.\d{6}$/);
if(!m||!line.slice(0,m.index).endsWith(id)||last>=m[1]||(!last&&m[1]!==r.from))throw Error();
last=m[1];
}
if(last!==r.to)throw Error();
return lines.join('\r\n');
}finally{clearTimeout(timer);}
}
const csvHeader='销售渠道,策略管理机构,策略名称,策略代码,统一策略ID,净值日期,净值';
function batchButton(data,where){
const b=el('button','合并下载本页 CSV','link');b.type='button';where.append(b);
b.onclick=async()=>{
const list=data.items.filter(x=>x.downloadUrl),parts=[csvHeader],token=runId;
b.disabled=true;
try{
for(let i=0;i<list.length;i+=2){
b.textContent='正在核对 '+(i+1)+' / '+list.length;
parts.push(...await Promise.all(list.slice(i,i+2).map(csvRows)));
if(runId!==token)return;
}
saveFile(new Blob(['\ufeff'+parts.join('\r\n')+'\r\n'],{type:'text/csv;charset=utf-8'}),'天眼净值-'+data.snapshotDate+'.csv');
b.textContent='再次下载本页 CSV';
}catch{b.textContent='批次未完整核对，点此重试';}finally{b.disabled=false;}
};
}
const selected=()=>pick?pick.value:'search_strategies';
const val=k=>$('#arg-'+k)?.value.trim()||'';
const sampleId='gffunds__GFJJ001326';
const resetError=()=>{if(fields?.lastChild)fields.lastChild.textContent='';};
form.addEventListener('input',resetError);
function setup(key){
if(!pick)return;
pick.value=Array.from(pick.options).some(o=>o.value===key)?key:'search_strategies';
const n=pick.selectedIndex;
$('#error').hidden=true;
$('#legacy').hidden=n!==0;
$('#channel').closest('.field').hidden=n===3||n===23||n===25;
$('#limit-label').closest('.field').hidden=[1,3,9,14,19,24,25,27].includes(n);
$('#channel').value='';
fields.replaceChildren();
function add(k,label,value='',options=null,type='text'){
const row=el('div',null,'field'),l=el('label',label);
const child=el(options?'select':type==='textarea'?'textarea':'input');
child.id=l.htmlFor='arg-'+k;
if(options){
for(const [v,text] of options){const opt=el('option',text);opt.value=v;child.append(opt);}
}else if(type==='textarea'){child.rows=3;child.maxLength=2004;}
else{child.type=type;child.autocomplete='off';child.maxLength=400;if(type==='number')child.step='any';}
child.value=value;
row.append(l,child);fields.append(row);return row;
}
const tip=t=>fields.append(el('p',t,'scope-note'));
if(n>=19){
const all=Array.from(pick.options,o=>[o.value,o.textContent]);
if(n===23)add('scopeTool','限定返回字段的工具','',[['','全部工具'],...all]);
if(n===24||n===27){
add('refs','策略 ID 或全名，每行一个，最多十个',sampleId+'\nttfund__LRJCZ7S',null,'textarea');
if(n===27)add('window','收益与回撤窗口','1y',[['1w','近一周'],['1m','近一月'],['3m','近三月'],['6m','近六月'],['1y','近一年'],['ytd','今年以来'],['since_inception','成立以来']]);
tip('每行按自身截止日统计。名称不唯一时请改用策略 ID。');
}
if(n===25)add('toolName','查看工具','get_strategy_metrics',all);
if(n===26){
add('dimension','维度','channel',[['channel','销售渠道'],['manager','管理机构'],['category','业务分类'],['peerGroup','可比池'],['disclosedRisk','披露风险'],['modelRisk','模型风险'],['operation','运作状态']]);
add('word','关键词（选填）');
}
const date=(k,l,x='')=>add(k,l,x,null,'date');
if(n<=21)add('ref','策略名称、代码或统一 ID',n===21?'ttfund__ZUYS1HU':sampleId);
if(n===19){
date('from','起始日期','2026-12-01');date('to','结束日期','2026-12-17');
tip('按区间内实际披露日复算。波动率不年化。');
}
if(n===20){
date('day','仓位日期','2025-08-08');
add('mode','日期匹配','exact',[['exact','仅指定日期'],['on_or_before','当日或此前最近记录']]);
add('source','仓位来源','auto',[['auto','同日优先当前披露'],['current','最新公开仓位'],['rebalance','历史调后仓位']]);
}
if(n===21){
date('day','调仓日期','2026-12-17');add('code','仅查基金代码（可选）');
tip('只列通过核验的主动调仓。比较起点为上次调后权重。');
}
if(n===22){
add('code','六位基金份额代码','000386');add('manager','管理机构（可选）');
add('basis','持仓来源','all',[['all','全部'],['direct','直接披露'],['shared','共享模型']]);
add('min','最低权重（%）','',null,'number');
date('lo','仓位不早于');date('hi','仓位不晚于');
}
if(n===23){add('word','字段名或关键词','');tip('搜索中文含义或英文字段名，留空浏览全部常用字段。');}
fields.append(el('p','','param-error'));fields.lastChild.setAttribute('role','alert');return;
}
if(n===17||n===18){
add('ref','策略全名、代码或统一 ID',n===17?'GFJJ001326':sampleId);
if(n===17)tip('按全名、代码或详情链接精确匹配。同名时先选择销售渠道。');
else{
add('from','起始日期','',null,'date');add('to','结束日期','',null,'date');
add('order','日期顺序','desc',[['desc','从新到旧'],['asc','从旧到新']]);
tip('留空查看最近披露的净值。查询单日时请将两个日期设为同一天。长区间可用历史业绩导出。');
}
fields.append(el('p','','scope-note'));return;
}
if(n===1||n===4){
add('ref','查询策略',sampleId);
tip('填写策略名称、代码或详情链接。同名时请指定渠道。');
}
if(n===2){
add('manager','管理机构','广发基金');
add('age','成立年数 >','1',null,'number');
add('annual','成立年化收益（满一年） >','1.5',null,'number');
add('dd','最大回撤 <','0.6',null,'number');
add('goal','策略范围','',[['','全部类型'],['yes','目标盈期次'],['no','非目标盈期次']]);
add('from','业绩不早于','',null,'date');
tip('筛选独立完整业绩。成立以来收益与回撤用百分数填，0.6 表示 0.6%。留空取消限制，管理机构填全称。');
}
if(n===3){
add('refs','比较策略',sampleId+'\nttfund__LRJCZ7S',null,'textarea');
tip('每行一个策略，支持详情链接或统一策略 ID。最多 5 个。');
add('window','比较区间','1y',[['1w','近一周'],['1m','近一个月'],['3m','近三个月'],['6m','近半年'],['1y','近一年'],['ytd','今年以来'],['since_inception','成立以来']]);
}
if(n===5){
add('category','查询方式','',[['','按份额代码反查'],['all','全部基金排行'],['bond','债券基金排行'],['pure_bond','纯债基金排行'],['equity','权益基金排行'],['mixed','混合基金排行'],['qdii','QDII 基金排行'],['index','指数基金排行'],['cash','货币基金排行'],['commodity','商品基金排行'],['fof','FOF 排行'],['reit','REIT 排行']]);
const code=add('code','份额代码','005562');
$('#arg-category').onchange=()=>{code.hidden=!!val('category');};
add('manager','管理机构');
tip('反查以最新公开索引为准，默认按近 15 天有业绩的策略统计。可另设仓位日期。');
}
if(n===4||n===5){
add('basis','仓位来源','disclosed',[['disclosed','直接披露与共享'],['direct','仅直接披露'],['shared','仅母策略共享']]);
add('positions','仓位不早于','',null,'date');
}
if(n===6||n===10){
add('manager','管理机构',n===6?'广发基金':'');
if(n===6){
add('ref','指定策略（可选）');add('code','基金份额代码（可选）');
add('event','调仓事件 ID（可选）');
}
const cats=['股票基金','债券基金','混合基金','货币基金','指数基金','QDII','商品基金','FOF','REITs','其他或分类待核'].map(v=>[v,v]);
if(n===6)cats.unshift(['','全部基金类型']);
add('asset','基金类型',n===6?'':'债券基金',cats);
if(n===10){
add('group','汇总方式','manager',[['manager','按管理人'],['month','按月份和管理人']]);
add('min','最少调仓策略数','3',null,'number');
add('sort','排序','breadth',[['breadth','覆盖策略数'],['increase','增配幅度'],['decrease','减配幅度']]);
}
tip('不填日期时查看快照上一个完整自然月。基金类型按档案统一归类，指数单列。');
}
if(n===7||n===9)add('ref','策略名称、代码或链接',sampleId);
if(n===7){
add('view','分析内容','summary',[['summary','大类资产'],['breakdown','资产细分'],['paths','嵌套路径及缺口']]);
add('basis','估算处理','verified_only',[['verified_only','估算单列'],['page','仅无估算时可选']]);
tip('使用半年报或年报。请同时核对仓位来源、权重日和报告期。');
}
if(n===8){
add('series','系列关键词','幸福小列车目标盈');
add('manager','管理机构');
add('grain','统计方式','series',[['series','分渠道汇总'],['issue','逐期明细']]);
add('issue','指定期号（可选）','',null,'number');
add('state','期次状态','',[['','全部状态'],['已止盈','已止盈'],['未披露','未披露'],['待核实','待核实']]);
tip('清空关键词可查看全部系列。仅统计有明确期号的记录。');
}
if([6,9,10].includes(n)){
add('from','开始日期','',null,'date');add('to','结束日期','',null,'date');
if(n===9)tip('留空时导出完整区间。每次导出一个渠道的一条独立净值，日期包含首尾。');
}
if(n>=11){
const periods=[['1w','近一周'],['1m','近一月'],['3m','近三月'],['6m','近半年'],['1y','近一年'],['ytd','今年以来'],['since_inception','成立以来']];
if(n===14)add('ref','策略名称、代码或链接',sampleId);
if(n===15){
add('mode','选择范围','scope',[['scope','按以下条件'],['list','按名单']]);
add('refs','每行一个统一 ID 或策略全名',sampleId+'\nttfund__LRJCZ7S',null,'textarea');
}
if(n===16)add('group','汇总维度','channel',[['channel','渠道'],['manager','管理机构']]);
if(n===11||n===12){
add('fund','基金名称包含',n===11?'黄金':'');
add('fc','基金类别',n===12?'bond':'',[['','不限'],['equity','权益基金'],['mixed','混合基金'],['index','指数基金'],['qdii','QDII'],['bond','债券基金'],['pure_bond','纯债基金'],['cash','货币'],['commodity','商品'],['fof','FOF'],['reit','REITs']]);
if(n===11){
add('code','六位份额代码');
add('weight','合计仓位 ≥ %','',null,'number');
add('age','成立年数 ≥','1',null,'number');
add('window','收益区间','1y',periods);
add('floor','区间收益 > %','0',null,'number');
add('dd','成立以来回撤 < %','15',null,'number');
}else{
add('order','排行指标','count',[['count','持有策略数'],['manager_count','管理机构数'],['mean_weight','持有者平均仓位']]);
add('scope','样本','recent_index',[['recent_index','近期公开索引'],['all_disclosed','所有披露仓位']]);
}
add('basis','仓位口径','',[['','含共享模型'],['direct','仅直接披露'],['shared','仅共享模型']]);
}
if(n!==14){
if(n!==13){
add('goal','策略范围',[12,15].includes(n)?'yes':'',[['','全部'],['yes','目标盈'],['no','非目标盈']]);
add('name','策略名称包含');
}
add('series','系列关键词',n===13?'幸福小列车目标盈':'');
if(n===13){
add('window','收益区间','since_inception',periods);
add('issue','期号','',null,'number');add('state','期次状态');
}
add('manager','管理机构全称',n===15?'广发基金':'');
add('perf','业绩不早于',n===16?'2026-09-30':'',null,'date');
}
if([11,12,16].includes(n))add('positions','仓位不早于','',null,'date');
if(n===11)tip('基金名称、类别、代码至少填一项，多项同时满足。各数值留空取消限制。');
if(n===15){
add('from','净值起始日','',null,'date');add('to','净值结束日','',null,'date');
const mode=()=>{for(const k of ['refs','name','goal','series','manager','perf'])$('#arg-'+k).parentNode.hidden=(k==='refs')!==(val('mode')==='list');};
$('#arg-mode').onchange=mode;mode();
tip('名单最多 10 条。每页可合成一份 CSV，仅含本页有独立完整净值的策略。');
}
}
if([11,12,13,16].includes(n)){
const more=el('details',null,'advanced');
const keys=n===11?['code','basis','goal','name','series','manager','perf','positions']:n===12?['name','manager','series','scope','perf','positions']:n===13?['issue','state','perf']:['name','series'];
const hint=el('summary','更多筛选');
more.append(hint);
for(const k of keys)more.append($('#arg-'+k).parentNode);
more.oninput=()=>{const count=keys.filter(k=>val(k)&&val(k)!=='recent_index').length;hint.textContent='更多筛选'+(count?' · 已设 '+count+' 项':'');};
fields.append(more);
}
fields.append(el('p','','param-error'));fields.lastChild.setAttribute('role','alert');
}
function getArgs(){
const n=pick.selectedIndex,a={};
if(n!==3&&$('#channel').value)a.channel=$('#channel').value;
if([2,4,5,6,7,8,10,11,12,13,15,16].includes(n))Object.assign(a,{limit:Number(form.elements.limit.value),offset:0});
if(n===1||n===4){
a.strategyRef=val('ref');if(!a.strategyRef)throw Error('请填写策略名称、代码或详情链接。');
}
if(val('manager'))a.managerName=val('manager');
if(n===2){
if(val('goal'))a.goal=val('goal')==='yes';
if(val('from'))a.performanceFrom=val('from');
const filters=[];
for(const [id,metric,op] of [['age','age','gt'],['annual','annualized_return','gt'],['dd','max_drawdown_magnitude','lt']]){
if($('#arg-'+id).validity.badInput)throw Error('请填写有效的数字。');
if(!val(id))continue;
const value=Number(val(id));
if(id==='age'&&(!Number.isInteger(value)||value<0||value>300))throw Error('请用 0 到 300 间的整数填写年数。');
if(Math.abs(value)>100000)throw Error('筛选值超出支持范围。');
filters.push({metric,op,value});
}
if(filters.length)a.filters=filters;
}
if(n===3){
a.strategyRefs=val('refs').split(/\n/).map(x=>x.trim()).filter(Boolean);a.window=val('window');
if(!a.strategyRefs.length||a.strategyRefs.length>5||new Set(a.strategyRefs).size!==a.strategyRefs.length)throw Error('请填写 1 至 5 个不重复的策略。');
}
if(n===5){
if(val('category'))a.category=val('category');
else if(/^\d{6}$/.test(val('code')))a.fundShareCode=val('code');
else throw Error('请填写 6 位基金份额代码，保留开头的 0。');
}
if(n===4||n===5){a.basis=val('basis');if(val('positions'))a.positionsFrom=val('positions');}
if(n>=19){
if(n===25)return {toolName:val('toolName')};
if(n===24||n===27){
a.strategyRefs=val('refs').split(/[\n,，]/).map(v=>v.trim()).filter(Boolean);
if(!a.strategyRefs.length||a.strategyRefs.length>10||new Set(a.strategyRefs).size!==a.strategyRefs.length)throw Error('请填写 1 至 10 个不同的策略。');
if(n===27)a.window=val('window');
return a;
}
if(n===26){a.dimension=val('dimension');if(val('word'))a.keyword=val('word');}
if(n===23&&val('scopeTool'))a.toolName=val('scopeTool');
if(n!==19){a.limit=Number(form.elements.limit.value);a.offset=0;}
if(n<=21){if(!val('ref'))throw Error('请填写策略。');a.strategyRef=val('ref');}
if(n===19){
a.from=val('from');a.to=val('to');
if(!a.from||!a.to||a.from>=a.to)throw Error('请填入有效区间，结束日须晚于起始日。');
}
if(n===20||n===21){
a.date=val('day');if(!a.date)throw Error('请指定日期。');
if(n===20){a.source=val('source');a.mode=val('mode');}
}
if(n===22||n===21&&val('code')){
a.fundShareCode=val('code');
if(!/^\d{6}$/.test(a.fundShareCode))throw Error('请填入 6 位基金代码。');
}
if(n===22){
a.basis=val('basis');
if(val('lo'))a.positionsFrom=val('lo');if(val('hi'))a.positionsTo=val('hi');
if(val('min'))a.minWeightPct=Number(val('min'));
}
if(n===23&&val('word'))a.keyword=val('word');
return a;
}
if(n===17||n===18){
if(!val('ref'))throw Error('请填写策略全名、代码或统一 ID。');
a.strategyRef=val('ref');a.limit=Number(form.elements.limit.value);a.offset=0;
if(n===18){
a.order=val('order');
if(val('from'))a.from=val('from');
if(val('to'))a.to=val('to');
if(a.from&&a.to&&a.from>a.to)throw Error('起始日期不能晚于结束日期。');
}
return a;
}
if(n>=11){
if(n===14){if(!val('ref'))throw Error('请填写策略。');return {...a,strategyRef:val('ref')};}
if(n===15){
if(val('from'))a.from=val('from');if(val('to'))a.to=val('to');
if(val('mode')==='list'){
delete a.managerName;
a.strategyRefs=val('refs').split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
if(!a.strategyRefs.length||a.strategyRefs.length>10)throw Error('请输入 1 至 10 个策略。');
return a;
}
}
for(const [k,v] of Object.entries({series:'seriesName',positions:'positionsFrom',perf:'performanceFrom',name:'name',state:'status',fund:'fundName',fc:'fundCategory',basis:'basis',code:'fundShareCode',window:'window',group:'groupBy',order:'orderBy'}))if(val(k))a[v]=val(k);
if(val('goal'))a.goal=val('goal')==='yes';
if(val('issue'))a.issueNumber=Number(val('issue'));
if(n===12&&val('scope')==='all_disclosed')a.scope=val('scope');
if(n===11){
if(!a.fundName&&!a.fundCategory&&!a.fundShareCode)throw Error('请指定基金名称、代码或类别。');
if(val('weight'))a.minWeightPct=Number(val('weight'));
const f=[];
if(val('age'))f.push({metric:'age',op:'gte',value:Number(val('age'))});
if(val('floor'))f.push({metric:'return',op:'gt',window:a.window,value:Number(val('floor'))});
if(val('dd'))f.push({metric:'max_drawdown_magnitude',op:'lt',window:'since_inception',value:Number(val('dd'))});
if(f.length)a.filters=f;
a.sort=[{field:'return',order:'desc',window:a.window}];
}
return a;
}
if(n>=6){
if(val('ref'))a.strategyRef=val('ref');
else if(n===7||n===9)throw Error('请填写策略名称、代码或链接。');
if(val('from'))a.from=val('from');
if(val('to'))a.to=val('to');
if(a.from&&a.to&&a.from>a.to)throw Error('开始日期不能晚于结束日期。');
if(val('asset'))a.assetClass=val('asset');
if(n===6){
if(val('code')){
if(!/^\d{6}$/.test(val('code')))throw Error('请输入 6 位基金代码。');
a.fundShareCode=val('code');
}
if(val('event'))a.eventId=val('event');
}
if(n===7)Object.assign(a,{view:val('view'),basis:val('basis')});
if(n===8){
if(val('series'))a.seriesName=val('series');
if(val('issue')){
if(!/^\d{1,6}$/.test(val('issue')))throw Error('请填写整数期号。');
a.issueNumber=Number(val('issue'));
}
if(val('state'))a.status=val('state');
a.grain=val('grain');
}
if(n===9)a.format='csv';
if(n===10){
const count=Number(val('min'));
if(!Number.isInteger(count)||count<1||count>5000)throw Error('最少策略数须为 1 至 5000 之间的整数。');
Object.assign(a,{groupBy:val('group'),sortBy:val('sort'),minStrategies:count});
}
}
return a;
}
function display(data){
const body=el('div',null,'biz'),summary=el('div',null,'biz-title');
const pct=v=>v==null?'—':v+'%',delta=v=>v==null?'—':v+' 个百分点';
const source=v=>v==='direct'?'直接披露':'母策略共享';
const n=pick.selectedIndex;
const info=t=>summary.append(el('p',t));
if(data.message)info(data.message);
if(data.strategy)info(data.strategy.name+' · '+data.strategy.channel);
if(data.status==='ok'){
if(n===18)info('所选区间 '+data.from+' 至 '+data.to+' · 共 '+data.total+' 个净值日。全历史可查 '+data.availableFrom+' 至 '+data.availableTo+'。');
if(n===11)info('检查 '+data.examined+' 条仓位 · 收益区间 '+$('#arg-window').selectedOptions[0].textContent);
if(n===12)info('样本 '+data.covered+' 条 · '+data.matchedStrategies+' 条持有匹配基金 · 含共享仓位样本 '+data.sharedCovered+' 条'+(data.performanceFrom?' · 业绩不早于 '+data.performanceFrom:''));
if(n===13){
info($('#arg-window').selectedOptions[0].textContent+' · '+data.returnCount+' 期有独立区间收益，等权平均收益 '+pct(data.meanReturnPct));
info('明示已止盈 '+data.explicitProfit+' 期 · 可算用时 '+data.durationCount+' 期'+(data.durationCount?' · 平均 '+data.meanDaysToProfit+' 天':' · 无足够日期计算平均用时'));
}
if(n===14){
info(data.from+' 至 '+data.to+' · '+data.observations+' 个净值点 · 共 '+data.episodeCount+' 段回撤');
info('复算最大回撤 '+pct(data.maxDrawdownPct)+' · 当前回撤 '+pct(data.currentDrawdownPct)+' · 核对通过的摘要 '+pct(data.publishedMaxDrawdownPct)+'（'+(data.publishedRiskTo||'日期未披露')+'）');
if(data.longest)info('最长 '+data.longest.elapsedDays+' 天 · '+data.longest.peakDate+' 至 '+(data.longest.recoveredOn||'期末未修复'));
if(data.ongoing)info('当前一段自 '+data.ongoing.peakDate+' 起，已持续 '+data.ongoing.elapsedDays+' 天。');
}
if(n===15){
info('完整独立曲线 '+data.independentComplete+' 条 · 本页可导出 '+data.downloadableOnPage+' 个策略，共 '+data.observationsOnPage+' 个净值点');
if(data.downloadableOnPage)batchButton(data,summary);
}
if(n===16){
const v=data.totals;
info('在册 '+v.listed+' · 合格 '+v.qualified+' · 有仓位 '+v.withHoldings+' · 同时满足 '+v.combined);
info('目标盈系列合并后，在册 '+v.listedMerged+' · 合格 '+v.qualifiedMerged+' · 同时满足 '+v.combinedMerged);
}
if(n===7&&data.allocation?.length)chartButton(data,summary);
}
if(n>=6){
if([6,10].includes(n)&&data.from){
info(data.from+' 至 '+data.to+' · '+(data.events??0)+' 次调仓 · '+(data.strategies??0)+' 条渠道策略');
if(data.clipped)info('可用调仓窗口为 '+data.availableFrom+' 至 '+data.availableTo+'，所选时段覆盖不全。');
if(data.event)info(data.event.date+'　'+data.event.name+' · 换手率 '+pct(data.event.turnoverPct));
if(n===10)info(data.assetClass+' · 至少 '+data.minStrategies+' 条调仓策略');
}
if(n===7&&data.reportPeriodWeights){
info('仓位日 '+(data.positionDate||'—')+' · '+data.fundCount+' 只基金'+(data.sharedModel?' · 共享模型':''));
info((data.weightLabel||data.weightBasis)+' · 权重日 '+(data.weightDate||'—'));
info('报告期　'+Object.entries(data.reportPeriodWeights).map(([k,v])=>k+'（'+pct(v)+'）').join('、'));
info('首层核实 '+pct(data.firstLayerVerifiedPct)+' · 嵌套展开 '+pct(data.nestedExpandedPct)+' · 估算 '+pct(data.estimatedPct)+' · 嵌套缺口 '+pct(data.unresolvedNestedPct));
}
if(data.seriesCount!=null)info(data.seriesCount+' 个渠道系列 · '+data.issueCount+' 条期次记录 · 名称范围内另有 '+data.unnumberedInNameScope+' 条未确认期号');
}
if(n<6&&data.positionDate)info('仓位日 '+data.positionDate+' · '+source(data.basis)+' · 基金合计 '+pct(data.fundWeightPct)+(data.previousDate?' · 上次调仓 '+data.previousDate:''));
if(n<6&&data.from)info(data.from+' 至 '+data.to+' · 同期比较');
if(data.scoped!=null)info('范围内 '+data.scoped+' 条 · 其中 '+data.excludedByCoverageOrDate+' 条未满足业绩、日期或字段要求');
if(n===5&&data.covered!=null)info('样本 '+data.covered+' 条 · 业绩日 '+data.performanceFrom+' 至 '+data.asOf+(data.positionsFrom?' · 仓位不早于 '+data.positionsFrom:''));
if(n===20&&data.positionDate)info('实际仓位日 '+data.positionDate+' · '+(data.source==='current'?source(data.basis):'调后目标')+' · 合计 '+pct(data.fundWeightPct));
if(n===21&&data.status==='ok')info(data.positionDate+' · 变动 '+data.changedShares+' 只 · 换手率 '+pct(data.turnoverPct));
if(n===22&&data.covered!=null)info('可查 '+data.covered+' 条仓位 · 直接持有 '+data.direct+' 条 · 共享 '+data.shared+' 条');
if(n===5&&data.fundShareCode)info((data.fundName||'未匹配份额')+' '+data.fundShareCode+' · 直接披露 '+data.direct+' 条 · 共享 '+data.shared+' 条');
if(n===14&&data.episodeCount===0)info('净值区间内没有回撤。');else if(!data.items.length&&!data.message)info('没有符合条件的记录。请检查输入或放宽条件。');
if(data.method)info(data.method);
body.append(summary);
for(const r of data.items){
const card=el('article',null,'biz-row'),title=el('h3'),grid=el('dl');
if(r.url){title.append(linkTo(r,r.name),el('span',r.channel,'biz-channel'));}
else if(n===18)title.textContent=r.date;
else if(n>=24)title.textContent=r.value||r.title||r.strategyRef;
else title.textContent=r.name+(r.fundShareCode?' · '+r.fundShareCode:'');
card.append(title,grid);
function cell(k,v,number=null,risk=false){
const item=el('div'),dd=el('dd',v==null||v===''?'—':v,number?(risk||number<0?'minus':'plus'):'');
item.append(el('dt',k),dd);grid.append(item);
}
if(data.status==='ambiguous'){
cell('管理机构',r.manager);cell('统一策略 ID',r.strategyId);
if([1,4,6,7,9,14,17,18,19,20,21].includes(n)){
const use=el('button','查询该渠道','link');use.type='button';
use.onclick=()=>{$('#arg-ref').value=r.strategyId;run(getArgs(),false);};
card.append(use);
}
}else if(n===17){
cell('统一策略 ID',r.strategyId);cell('策略代码',r.strategyCode);cell('管理机构',r.manager);cell('业绩截至',r.performanceTo);
const jump=el('button','查询逐日净值','link');jump.type='button';
jump.onclick=()=>{
setup('get_nav_series');$('#arg-ref').value=r.strategyId;
const u=new URL(location.href);u.search='';u.hash='';u.searchParams.set('tool','get_nav_series');
history.replaceState(null,'',u.href);run(getArgs(),false);
};
card.append(jump);
}else if(n===19){
cell('实际起始日',r.from);cell('实际结束日',r.to);cell('期初净值',r.startNav);cell('期末净值',r.endNav);
cell('区间收益',pct(r.returnPct),r.returnPct);cell('最大回撤',pct(r.maxDrawdownPct),r.maxDrawdownPct,true);
cell('波动率',r.volatilityPct==null?null:pct(r.volatilityPct));cell('披露点数',r.observations);
cell('回撤高点',r.peakDate);cell('回撤低点',r.troughDate);
}else if(n===20){cell('持仓权重',pct(r.weightPct));cell('仓位日',data.positionDate);
}else if(n===21){
cell('上次调后',pct(r.beforePct));cell('本次调后',pct(r.afterPct));cell('变化',delta(r.changePp));cell('动作',r.action);
}else if(n===22){
cell('持仓权重',pct(r.weightPct));cell('仓位日',r.positionDate);cell('持仓来源',source(r.basis));cell('管理机构',r.manager);cell('基金',r.fundName);
}else if(n===25){
cell('工具名',r.name);cell('使用场景',r.useCase);
card.append(el('p',r.how),el('p',r.warning,'scope-note'),el('p','示例参数 '+JSON.stringify(r.exampleArguments),'scope-note'),el('p','完整输入和输出定义请查看响应 JSON。'));
}else if(n===26){cell('策略期次数',r.count);
}else if(n===24||n===27){
if(!r.strategyId)cell('匹配结果',r.matches?'存在同名，请指定渠道或 ID':'未找到');
else if(n===24){
cell('独立净值截至',r.navTo);cell('仓位日',r.positionDate);cell('仓位来源',r.positionBasis?source(r.positionBasis):null);
cell('穿透模型',r.canLookThrough?'可计算':'暂无已核验模型');cell('模型仓位日',r.modelDate);cell('调后目标日',r.targetDate);
}else{
cell('业绩截至',r.performanceTo);cell('区间起点',r.from);
cell('区间收益',pct(r.returnPct),r.returnPct);cell('回撤幅度',pct(r.maxDrawdownPct),r.maxDrawdownPct,true);
cell('成立以来年化',pct(r.annualizedSincePct),r.annualizedSincePct);cell('年投顾费率',pct(r.annualFeePct));
}
if(r.status==='partial')card.append(el('p','部分字段不可用，原因见响应中的 gaps。','scope-note'));
}else if(n===23){
cell('字段',r.field);cell('单位',r.unit);card.append(el('p',r.definition,'scope-note'));
}else if(n===18){
cell('净值',r.nav.toFixed(6));
}else if(n>=6){
const pp=v=>v==null?'—':(v>0?'+':'')+v+' 个百分点';
const act=(label,fn)=>{
const b=el('button',label,'link');b.type='button';b.onclick=fn;card.append(b);
};
if(n===11){
cell('匹配权重',pct(r.matchedPct));cell('匹配份额',r.matchCount);cell('仓位日',r.positionDate);
cell('区间收益',pct(r.returnPct),r.returnPct);cell('区间回撤',pct(r.maxDrawdownPct),r.maxDrawdownPct,true);cell('收益截至',r.returnTo);
cell('成立以来回撤',pct(r.lifetimeDrawdownPct),r.lifetimeDrawdownPct,true);cell('成立日期',r.inceptionDate);cell('仓位口径',source(r.basis));
card.append(el('p',r.largestMatches.map(x=>x.name+' '+x.fundShareCode+' '+pct(x.weightPct)).join(' / ')));
}else if(n===12){
cell('持有策略数',r.count);cell('机构数',r.managerCount);cell('样本占比',pct(r.shareOfCoveredPct));
cell('直接披露',r.direct);cell('共享模型',r.shared);cell('持有者均仓',pct(r.meanWeightPct));
card.append(el('p','仓位日范围 '+r.oldest+' 至 '+r.latest));
}else if(n===13){
cell('状态',r.status);cell('收益',pct(r.returnPct),r.returnPct);cell('收益截至',r.returnTo);
cell('运作起始日',r.start);cell('实际止盈日',r.actualTakeProfitDate);cell('止盈用时（天）',r.durationDays);
cell('目标收益',pct(r.targetPct));cell('独立净值截至',r.navTo);cell('业绩覆盖',r.coverage);
if(r.reason)card.append(el('p',r.reason));
}else if(n===14){
title.textContent=r.peakDate+' 起 · '+(r.recovered?'已修复':'尚未修复');
cell('最大回撤',pct(r.maxDrawdownPct),r.maxDrawdownPct,true);cell('谷底日',r.troughDate);cell('回本日',r.recoveredOn);cell('历时（天）',r.elapsedDays);
}else if(n===15&&!r.downloadUrl){
cell('未导出',r.reason);cell('业绩口径',r.basis);
}else if(n===16){
title.textContent=r.name;
cell('在册',r.listed);cell('独立完整',r.fullIndependent);cell('业绩合格',r.qualified);
cell('有仓位',r.withHoldings);cell('两项均满足',r.combined);cell('业绩合格且可穿透',r.calculable);
cell('在册合并后',r.listedMerged);cell('合格合并后',r.qualifiedMerged);cell('交集合并后',r.combinedMerged);
card.append(el('p','独立净值最新 '+(r.latestNav||'—')+' · 仓位最新 '+(r.latestPosition||'—')));
}else if(n===6&&data.event){
cell('调前',pct(r.beforePct));cell('调后',pct(r.afterPct));cell('变化',pp(r.changePp));
cell('基金类型',r.assetClass);cell('调仓原分类',r.eventTypeLabel);cell('经济分类',r.economicGroup);
}else if(n===6){
cell('调仓日',r.date);cell('换手率',pct(r.turnoverPct));cell('变动份额数',r.changedShares);
for(const x of r.largestChanges)card.append(el('p',x.name+' '+x.fundShareCode+'　'+pct(x.beforePct)+' → '+pct(x.afterPct)+'（'+pp(x.changePp)+'）'));
act('查看调仓明细',()=>{$('#arg-event').value=r.eventId;$('#arg-ref').value=r.strategyId;run(getArgs());});
}else if(n===7){
title.textContent=r.label||r.asset||r.name;
cell('组合占比',pct(r.weightPct));
if(data.view==='paths'){
cell('穿透状态',r.status);cell('报告期',r.reportDate);
card.append(el('p',[...r.path,r.child||'未披露'].join(' → ')));
if(r.reason)card.append(el('p',r.reason));
}else if(r.label)cell('所属大类',r.asset);
}else if(n===8&&data.grain==='series'){
title.textContent=r.seriesName+' · '+r.channel;
cell('管理机构',r.manager);cell('期次记录',r.issues);cell('已止盈',r.explicitProfit);
cell('未披露或待核',r.unknown);cell('独立完整业绩',r.independentComplete);cell('共享业绩',r.shared);
if(r.duplicateNumbers)card.append(el('p','有 '+r.duplicateNumbers+' 条重复期号记录。'));
card.append(el('p',Object.entries(r.statuses).map(([k,v])=>k+' '+v).join(' · ')));
act('查看各期',()=>{$('#arg-grain').value='issue';$('#arg-series').value=r.seriesName;$('#channel').value=r.channel;$('#arg-manager').value=r.manager;run(getArgs());});
}else if(n===8){
cell('期号',r.issueNumber);cell('状态',r.status);cell('目标收益率',pct(r.targetPct));cell('运作日',r.start);cell('计划结束',r.scheduledEnd);cell('实际止盈',r.actualTakeProfitDate);
card.append(el('p',r.performanceBasis||'未披露独立业绩'));
if(r.independentCurveAvailable)act('导出本期净值',()=>{
history.pushState(null,'','/mcp-playground.html?tool=export_performance_history');
setup('export_performance_history');$('#arg-ref').value=r.strategyId;run(getArgs());
});
}else if(n===9||n===15){
cell('首个净值日',r.from);cell('末个净值日',r.to);cell('净值点数',r.observations);
card.append(el('p','完整区间 '+r.availableFrom+' 至 '+r.availableTo+' · '+r.allObservations+' 点'));
const a=el('a','下载历史净值 CSV','link');a.href=r.downloadUrl;a.download='';card.append(a);
}else{
title.textContent=r.manager+(r.month?' · '+r.month:'');
cell(data.assetClass+'平均变化',pp(r.meanChangePp));cell('调仓策略数',r.strategyCount);cell('调仓次数',r.eventCount);
cell('增配策略',r.increased);cell('减配策略',r.reduced);cell('净变动为零',r.unchanged);
card.append(el('p',Object.entries(r.changesPp).filter(([k,v])=>v&&k!==data.assetClass).map(([k,v])=>k+' '+pp(v)).join('　')));
}
}else if(n===1){
cell('管理机构',r.manager);cell('策略代码',r.strategyCode);cell('成立日',r.inceptionDate);
cell('披露风险',r.disclosedRisk);cell('年化投顾费率',pct(r.annualFeePct));cell('业绩截至',r.performanceTo);
cell('运作状态',r.operation);cell('业绩完整性',r.completeness);cell('目标盈期次',r.isGoalPeriod?'是':'否');
if(r.goal){cell('目标收益率',pct(r.goal.targetPct));cell('期次状态',r.goal.status);cell('实际止盈日',r.goal.actualTakeProfitDate);cell('起始运作日',r.goal.start);cell('开始观察日',r.goal.observationFrom);cell('计划结束日',r.goal.scheduledEnd);}
card.append(el('p','业绩基准　'+(r.benchmark||'—')),el('p',r.performanceBasis));
}else if(n===2){
cell('成立以来年化',pct(r.annualizedSincePct),r.annualizedSincePct);cell('最大回撤',pct(r.maxDrawdownPct),r.maxDrawdownPct,true);cell('业绩截至',r.performanceTo);
cell('成立日',r.inceptionDate);cell('管理机构',r.manager);cell('风险截至',r.riskTo);
if(r.isGoalPeriod)card.append(el('p','目标盈 · '+(r.goalStatus||'状态未披露')+' · 目标 '+pct(r.targetPct)));
}else if(n===3){
cell('区间收益',pct(r.returnPct),r.returnPct);cell('最大回撤',pct(r.maxDrawdownPct),r.maxDrawdownPct,true);
cell('净值点数',r.observations);cell('官方基准',pct(r.benchmarkPct),r.benchmarkPct);cell('超额收益',delta(r.excessPp),r.excessPp);cell('最新业绩日',r.performanceTo);
card.append(el('p',r.benchmarkStatus+' · '+(r.benchmark||'—')));
if(r.published)card.append(el('p',r.differenceNote+' 网站汇总收益 '+pct(r.published.returnPct)+'，最大回撤 '+pct(r.published.maxDrawdownPct)+'。','biz-warning'));
}else if(n===4){
cell('本次权重',pct(r.weightPct));cell('上次调仓后',pct(r.previousPct));cell('权重差',delta(r.changePp));
}else if(r.count!=null){
cell('持有策略数',r.count);cell('直接披露',r.direct);cell('母策略共享',r.shared);
}else{
cell('持仓权重',pct(r.weightPct));cell('仓位日',r.positionDate);cell('仓位来源',source(r.basis));cell('管理机构',r.manager);cell('业绩截至',r.performanceTo);
}
body.append(card);
}
body.append(el('p','目录业绩截至 '+data.snapshotDate+' · 各项日期见明细，— 表示未披露或无法核实。','scope-note'));
return body;
}
function changeTool(key){
setup(key);
if(selected()==='search_strategies')example('debt',false);
else run(getArgs(),false,true);
}
if(pick)pick.onchange=()=>{
const u=new URL(location.href);u.search='';u.hash='';
u.searchParams.set('tool',selected());history.replaceState(null,'',u.href);
changeTool(selected());
};
function showPage(initial) {
const url = new URL(location.href);
const isLab = !combined || url.pathname.replace(/\/$/,'').replace(/\.html$/,'') === '/mcp-playground';
if (combined) {
home.hidden = isLab;
lab.hidden = !isLab;
document.body.className = isLab ? 'lab' : 'home';
document.title = (isLab ? '在线调试 · MCP 工具集' : 'MCP 工具集') + '｜天眼投顾';
const tabs = $$('nav a');
tabs.forEach(a => a.removeAttribute('aria-current'));
tabs[isLab ? 1 : 0].setAttribute('aria-current','page');
tabs[2].setAttribute('href',isLab?'/mcp-tools.html#guide':'#guide');
if (!initial) window.scrollTo(0,0);
}
if (isLab) {
if (combined) form.reset();
const key=url.searchParams.get('tool')||new URLSearchParams(url.hash.slice(1)).get('tool');
if(pick&&key)changeTool(key);
else {setup('search_strategies');example(url.searchParams.get('example'),false);}
} else {
++runId;
cancelActive();
if (url.hash === '#guide') {
const guide = $('#guide');
guide.open = true;
requestAnimationFrame(() => guide.scrollIntoView({block:'start'}));
}
}
}
if (combined) {
document.addEventListener('click',e=>{
if (e.defaultPrevented || e.button!==0 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
const a = e.target.closest('a[href]');
if (!a || a.target || a.hasAttribute('download')) return;
const url = new URL(a.href);
if (url.origin !== location.origin || !['/mcp-tools','/mcp-playground'].includes(url.pathname.replace(/\/$/,'').replace(/\.html$/,''))) return;
e.preventDefault();
if (url.href !== location.href) history.pushState(null,'',url.href);
showPage(false);
});
window.addEventListener('popstate',()=>showPage(false));
}
showPage(true);
})();
