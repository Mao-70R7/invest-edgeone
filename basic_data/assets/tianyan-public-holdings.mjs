// Only questions whose complete scope can be evaluated on the published snapshot are accepted.
const types = [
  ["pure_bond", "纯债基金", /纯债(?:券)?(?:型|类)?基金/], ["equity", "权益基金", /(?:权益|股票)(?:型|类)?基金/],
  ["bond", "债券基金", /债券(?:型|类)?基金/], ["cash", "货币基金", /货币(?:型|类)?基金/],
  ["mixed", "混合基金", /混合(?:型|类)?基金/], ["index", "指数基金", /指数(?:型|类)?基金/],
  ["qdii", "QDII基金", /qdii(?:类)?基金/i], ["fof", "FOF基金", /fof(?:类)?基金/i],
  ["reit", "REITs基金", /reits?(?:类)?基金/i], ["all", "全部基金", /(?:全部|所有)?基金/],
];
const numerals = ["一","二","三","四","五","六","七","八","九","十"];
function count(text) {
  if (/^\d+$/.test(text)) return Number(text);
  if (text === "二十") return 20;
  if (text.startsWith("十") && text.length === 2) return 11 + numerals.indexOf(text[1]);
  return numerals.indexOf(text) + 1;
}
export function parse(question) {
  if (question.length > 220) return null;
  let q = question.normalize("NFKC").toLowerCase().replace(/[\s，,。.!！?？、：:；;]/g, "");
  const exact = /^(?:请(?:问)?|请帮我|给我)?(?:当前|目前|现在)?(?:哪些(?:投顾)?(?:策略|组合)(?:当前)?(?:持有|持仓)|(?:持有|持仓)(?:基金)?)(\d{6})(?:基金)?(?:的(?:投顾)?(?:策略|组合)(?:有哪些|名单|列表)?|有哪些|的名单)?$/.exec(q);
  if (exact) return {kind:"holders", code:exact[1]};
  if (!/(?:持仓|持有|重仓)/.test(q) || !/基金/.test(q)) return null;
  if (!/(?:次数最多|数量最多|策略数最多|策略数量最多|出现最多|持有最多|覆盖最多|持仓最多|持有次数|持仓次数|出现次数|持仓策略数|持有策略数|持有的策略数|覆盖策略数)/.test(q)) return null;
  if (/(?:基金(?:数量|数)最多的(?:投顾)?(?:策略|组合)|持有(?:的)?基金最多的(?:策略|组合)|最多的(?:投顾)?(?:策略|组合)(?:有|是|排)|(?:哪些|哪个|哪只|哪几个)(?:投顾)?(?:策略|组合)(?:当前)?(?:持有|持仓)|重仓)/.test(q)) return null;
  const limits = [...q.matchAll(/(?:前|top)(\d+|二十|十[一二三四五六七八九]?|[一二三四五六七八九])/g)];
  const n = limits.length ? count(limits[0][1]) : 5;
  if (limits.length > 1 || n < 1 || n > 20) return null;
  if (limits.length) q = q.replace(limits[0][0], "");
  const type = types.find(([, , re]) => re.test(q));
  if (!type) return null;
  q = q.replace(type[2], "");
  // Any unconsumed qualifier (institution, date, geography, weight, share, etc.) goes to the full assistant.
  const words = /给我|给出|列出|请问|帮我|请|想知道|具体|当前|目前|最新|现在|投顾|组合|策略|各|哪些|哪几只|有哪些|有多少|分别|对应|数量|次数|最多|出现|覆盖|持仓|持有|每只|基金|按|排行(?:榜)?|排名|统计|名单|多少|从高到低|由高到低|只|位|名|个|数|的|了|是|中|在|被|和|与/y;
  while (words.lastIndex < q.length) if (!words.exec(q)) return null;
  return {kind:"rank", category:type[0], label:type[1], limit:n};
}

let loaded = null;
let expires = 0;
async function getPack() {
  const version = await fetch("/version.json", {cache:"no-cache", signal:AbortSignal.timeout(8000)});
  if (!version.ok) throw Error("公开数据版本暂时无法读取");
  const {publicHoldingsSha256:digest, publicHoldingsAsOf:asOf} = await version.json();
  if (!/^[0-9a-f]{64}$/.test(digest || "")) throw Error("本站本批公开持仓尚未发布");
  const url = "/basic_data/data/assistant-public-holdings.json?v=" + digest;
  const response = await fetch(url, {signal:AbortSignal.timeout(12000)});
  if (!response.ok) throw Error("本批公开持仓暂时无法读取");
  const bytes = await response.arrayBuffer();
  const sha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), x => x.toString(16).padStart(2, "0")).join("");
  if (sha !== digest) throw Error("公开名单正在切换批次，请稍后重试");
  const pack = JSON.parse(new TextDecoder().decode(bytes));
  if (pack.schema !== 1 || pack.asOf !== asOf || !Array.isArray(pack.funds) || !Array.isArray(pack.strategies)) throw Error("公开持仓版本不一致");
  return pack;
}
async function load() {
  if (!loaded || Date.now() >= expires) {
    expires = Date.now() + 120000;
    loaded = getPack().catch(error => { loaded = null; throw error; });
  }
  return loaded;
}
async function listUrl(pack, name, code, holders) {
  const ids = holders.map(i => pack.strategies[i]);
  const spec = {v:1, asOf:pack.asOf, expected:ids.length, ids, summary:`持有${name}（${code}）的投顾策略`};
  const stream = new Blob([JSON.stringify(spec)]).stream().pipeThrough(new CompressionStream("gzip"));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  const encoded = btoa(Array.from(bytes, c => String.fromCharCode(c)).join("")).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
  if (encoded.length > 16000) throw Error("完整名单超出网页链接容量");
  const url = new URL("/basic_data/strategies.html", "https://gfinvest.site");
  url.search = new URLSearchParams({bf:encoded, productStatus:"all", clientScope:"", highlight:"blue"});
  return url.href;
}
export async function answer(plan, pack) {
  pack = pack || await load();
  const scope = `公开数据截至 ${pack.asOf}。近15天有业绩的 ${pack.eligible} 个策略中，${pack.strategies.length} 个有可核对的披露或经核验的模型持仓。按基金份额代码、策略编号去重，推算仓位不计入。`;
  const rows = plan.kind === "holders" ? pack.funds.filter(r => r[0] === plan.code) :
    pack.funds.filter(r => plan.category === "all" || r[2].includes(plan.category))
      .sort((a,b) => b[3].length - a[3].length || a[0].localeCompare(b[0])).slice(0, plan.limit);
  const lines = await Promise.all(rows.map(async ([code,name,,members], i) => {
    const link = await listUrl(pack, name, code, members);
    return `${plan.kind === "rank" ? (i+1)+". " : ""}**${name}**（${code}） · ${members.length} 个策略 · [查看名单](${link})`;
  }));
  const title = plan.kind === "rank" ? plan.label+"持仓策略数排名" : "持有 "+plan.code+" 的投顾策略";
  if (!lines.length) lines.push(plan.kind === "holders" ? "本批可核对的公开持仓中未找到该份额代码。" : "本批可核对的公开持仓中没有该类基金记录。");
  const notes = [scope];
  if (plan.kind === "rank" && plan.category !== "all" && pack.unknownClassCodes)
    notes.push(`${pack.unknownClassCodes} 个基金份额缺少标准分类，未参与分类排名。`);
  if (Date.now() - Date.parse(pack.asOf+"T23:59:59+08:00") > 15*86400000)
    notes.push("本批数据距今已超过15天，结果仅供回看该披露期。");
  return {answer:["**"+title+"**", ...lines, ...notes].join("\n"), asOf:pack.asOf};
}
