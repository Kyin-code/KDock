import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { findMatches } from "../src/page-find-matches.js";
import { matchCatalog, mergeRanges, searchOptions, searchTerms } from "../src/search-modes.js";
import { markText } from "../src/search-content.js";

const hits = (text,query,options={}) => findMatches({lines:[text],query,...options}).hits;
assert.deepEqual(searchTerms('UART "Wake UP" 复位'),["uart","wake up","复位"]);
assert.deepEqual(searchTerms('UART "Wake UP"',{exact:true}),["UART","Wake UP"]);
assert.deepEqual(searchTerms("UART  .+ Test",{regex:true}),["UART  .+ Test"]);
assert.equal(searchOptions({regex:true,fuzzy:true}).fuzzy,false);
assert.deepEqual(hits("项目 项目名","项目",{word:true}),[[0,0,2]]);
assert.deepEqual(hits("A\u0301 A_ A","A",{word:true}),[[0,6,7]]);
assert.deepEqual(hits("uart UART2 UART","UART",{exact:true,word:true}),[[0,11,15]]);
assert.deepEqual(hits("UART uart","uRt",{fuzzy:true}),[[0,0,4],[0,5,9]]);
assert.deepEqual(hits("Uart uart","urt",{fuzzy:true,exact:true}),[[0,5,9]]);
assert.deepEqual(hits("😃甲顺序乙群","甲乙",{fuzzy:true}),[[0,2,6]]);
assert.deepEqual(hits("a[b] A[B]","[b]"),[[0,1,4],[0,6,9]]);
assert.deepEqual(hits("UART1 UART2","uart[12]",{regex:true}),[[0,0,5],[0,6,11]]);
assert.deepEqual(hits("test","(?=te)",{regex:true}),[]);
assert.equal(findMatches({lines:[],query:"[",regex:true}).error,"invalid");
assert.equal(findMatches({lines:["a".repeat(10001)],query:"a"}).truncated,true);
const entry = {text:"UART3 primary",label:"UART3",source:"primary"};
const search = (query,options) => matchCatalog({entries:[entry],terms:searchTerms(query,options),options});
assert.deepEqual(search("UR3",{fuzzy:true}).results[0].ranges,[[0,5]]);
assert.deepEqual(search("UART\\d",{regex:true}).results[0].ranges,[[0,5]]);
assert.equal(search("UART",{word:true}).results.length,0);
assert.equal(search("uart3",{exact:true}).results.length,0);
assert.equal(search("(",{regex:true}).error,"invalid");
assert.deepEqual(search("UART3 primary",{word:true}).results[0].sourceRanges,[[0,7]]);
assert.deepEqual(mergeRanges([[0,1],[0,3],[-1,3],[0,11]],5),[[0,3]]);
const doc = globalThis.document;
try {
  const parts = [];
  globalThis.document = {createElement:tag=>({tag})};
  markText({append:(...values)=>parts.push(...values)},"<img> X",[],[[1,4]]);
  assert.deepEqual(parts,["<",{tag:"mark",textContent:"img"},"> X"]);
} finally { globalThis.document = doc; }
const html = await readFile(new URL("../search.html",import.meta.url),"utf8");
for (const id of ["case","word","fuzzy","regex"]) assert.ok(html.includes('id="pf-'+id+'"'));
console.log("Page and global modes, word boundaries, escaped text, Unicode offsets and snippets passed");

// #26: legacy hosts provide no ranges. A regexp can match whitespace that
// differs from the query, so jumping must use the actual source substring.
const {historyQuery} = await import("../src/search-modes.js");
const {jumpContent,conversationRows} = await import("../src/search-content.js");
const api = {sources:()=>({workspaces:[]}),english:()=>true,showPane(){}};
const legacy = conversationRows(api,{rows:[{id:"1",index:1,snippet:"UART   OK"},{id:"2",index:2,snippet:"uart   ok"}]});
const entries = legacy.map(({label,source})=>({text:label,label,source}));
for (const [query,options] of [["UART\\s+OK",{regex:true,exact:true}],["URT O",{fuzzy:true,exact:true}]]) {
  const terms = searchTerms(query,options);
  const wire = historyQuery(query,terms,5,options);
  assert.deepEqual(wire,{terms:[query],query,offset:5,caseSensitive:true,wholeWord:false,fuzzy:!!options.fuzzy,regex:!!options.regex});
  const {results} = matchCatalog({entries,terms,options});
  assert.equal(results.length,1);
  assert.equal(results[0].i,0);
  assert.deepEqual(results[0].ranges,[[0,options.regex ? 9 : 8]]);
}
assert.deepEqual(historyQuery("Foo",["Foo"],0,{exact:true,word:true}),
  {terms:["Foo"],offset:0,caseSensitive:true,wholeWord:true,fuzzy:false,regex:false});
assert.deepEqual(historyQuery("foo",["foo"],0,{}),{terms:["foo"],offset:0});
const [hit] = matchCatalog({entries,terms:["UART\\s+OK"],options:{regex:true}}).results;
assert.deepEqual(hit.literals,["UART   OK"]);
const saved = new Map(["document","CSS","requestAnimationFrame","getComputedStyle","setTimeout"].map(k=>[k,globalThis[k]]));
try {
  const box = {textContent:"previous\nUART   OK",isConnected:true,clientHeight:24,
    getClientRects:()=>[{}],closest:()=>null,scrollIntoView(){},classList:{remove(){},add(){}}};
  globalThis.document = {getElementById:()=>box};
  globalThis.CSS = {};
  globalThis.requestAnimationFrame = fn=>fn();
  globalThis.getComputedStyle = ()=>({lineHeight:"20px"});
  globalThis.setTimeout = fn=>fn();
  const row = {...hit,kind:"logs",box:"log",tab:"usb",no:2,node:box};
  assert.equal(await jumpContent(api,row,row.literals),true);
  box.textContent = "previous\nUART failed";
  assert.equal(await jumpContent(api,row,row.literals),false);
} finally {
  for (const [k,v] of saved) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; }
}
assert.deepEqual(hits(" aa","a*",{regex:true,word:true}),[[0,1,3]]);
assert.deepEqual(hits("draw","dr|draw",{regex:true,word:true}),[[0,0,4]]);
assert.deepEqual(hits("😀😀","😀",{word:true}),[[0,0,2],[0,2,4]]);
console.log("Search request arguments, old-host snippet fallback, log navigation and whole-word progress passed");

// #26: both ends of a preview must fall between Unicode scalars. Verify
// marked text as well as the recalculated offsets when the left edge moves.
for (const [text,term] of [["😀"+"a".repeat(41)+"X","X"],["a".repeat(239)+"😀","a"]]) {
  const [row] = matchCatalog({entries:[{label:text,text,source:""}],terms:[term],options:{exact:true}}).results;
  assert.ok(row.label.isWellFormed());
  assert.ok(row.label.includes("😀"));
  assert.equal(row.label.slice(...row.ranges[0]),term);
  const parts = [];
  try {
    globalThis.document = {createElement:tag=>({tag})};
    markText({append:(...items)=>parts.push(...items)},row.label,[],row.ranges);
    assert.equal(parts.find(part=>part.tag==="mark").textContent,term);
  } finally { globalThis.document = doc; }
}

// #26: deterministically drive the timeout path without evaluating an expensive regex.
const {bindPageFind} = await import("../src/page-find.js");
const env = new Map(["window","document","CSS","MutationObserver","Worker","setTimeout","clearTimeout"]
  .map(k=>[k,globalThis[k]]));
try {
  const timers = new Map(), workers = [], updates = [];
  const trigger = ms => {
    const fn = timers.get(ms);
    assert.equal(typeof fn,"function");
    timers.delete(ms);
    fn();
  };
  globalThis.setTimeout = (fn,ms) => { timers.set(ms,fn); return ms; };
  globalThis.clearTimeout = id => timers.delete(id);
  globalThis.MutationObserver = class { disconnect(){} observe(){} };
  globalThis.Worker = class {
    constructor(){ workers.push(this); }
    terminate(){ this.terminated = true; }
    postMessage(request){ this.request = request; }
  };
  const editor = {value:"READY",addEventListener(){},removeEventListener(){},setSelectionRange(){},scrollHeight:24,clientHeight:20};
  globalThis.document = {querySelector:()=>({querySelector:sel=>sel==="#bt-in"?editor:null})};
  globalThis.window = {getSelection:()=>null};
  globalThis.CSS = {};
  const {dispatch} = bindPageFind(()=>true);
  dispatch({type:"begin",query:"(a+)+$",regex:true,publish:data=>updates.push(data)});
  trigger(65);
  trigger(1800);
  assert.ok(workers[0].terminated);
  assert.equal(updates.at(-1).count,"Timed out");
  dispatch({type:"query",query:"",regex:true});
  assert.equal(updates.at(-1).count,"");
  dispatch({type:"query",query:"READY",regex:true});
  trigger(65);
  assert.equal(workers.length,2);
  workers[0].onmessage({data:{error:"invalid"}});
  workers[1].onmessage({data:findMatches(workers[1].request)});
  assert.equal(updates.at(-1).count,"1 / 1");
  dispatch({type:"close"});
} finally {
  for (const [k,v] of env) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; }
}
console.log("Page timeout, stale response and fresh query recovery passed");
