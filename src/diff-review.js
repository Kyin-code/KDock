// Shared read-only view for complete texts and Git patches. A hunk is not a file.
import {computeInlineSegments, computeUnifiedDiff, diffPrefix, MAX_DIFF_ROWS, renderDiffLineContent} from "./diff-engine.js";

export function parsePatch(value) {
  const prefix=diffPrefix(value);
  const files=[];
  let file, block, left=0, right=0, oldRemaining=0, newRemaining=0;
  let cut=prefix.truncated, used=0, removed=[], inserted=[];
  function start(title) {
    file={title,blocks:[],added:0,deleted:0};
    files.push(file);
  }
  function flush() {
    const n=Math.max(removed.length,inserted.length);
    for (let i=0; i<n; i++) {
      if (used>=MAX_DIFF_ROWS) {cut=true;break;}
      const a=removed[i], b=inserted[i];
      const row={kind:a&&b?"mod":a?"del":"add",leftNo:a?.no,rightNo:b?.no,leftText:a?.text,rightText:b?.text};
      if (a) file.deleted++;
      if (b) file.added++;
      block.rows.push(row);
      used++;
    }
    removed=[]; inserted=[];
  }
  const lines=prefix.text.split(/\r?\n/,MAX_DIFF_ROWS*3+2);
  if (lines.length >= MAX_DIFF_ROWS*3+2) cut=true;
  let hunkCount=0;
  if (lines.at(-1)==="") lines.pop();
  for (const line of lines) {
    if (used>=MAX_DIFF_ROWS || Math.max(removed.length,inserted.length)>MAX_DIFF_ROWS-used) {cut=true;break;}
    const hunk=/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (line.startsWith("diff --git ") || hunk) {
      flush();
      if (oldRemaining || newRemaining) cut=true;
      oldRemaining=newRemaining=0;
      if (!hunk) {
        if (files.length>=500) {cut=true;break;}
        start(line.replace(/^diff --git /,"").split(" b/").pop());
        block=null;
        continue;
      }
      if (++hunkCount>MAX_DIFF_ROWS) {cut=true;break;}
      if (!file) start("Diff");
      left=Number(hunk[1]); right=Number(hunk[3]);
      oldRemaining=Number(hunk[2]??1);newRemaining=Number(hunk[4]??1);
      block={type:"hunk",header:line,rows:[]};
      file.blocks.push(block);
      continue;
    }
    if (!file) start("Diff");
    if (block && oldRemaining && line[0]==="-") {
      removed.push({no:left++,text:line.slice(1)});oldRemaining--;continue;
    }
    if (block && newRemaining && line[0]==="+") {
      inserted.push({no:right++,text:line.slice(1)});newRemaining--;continue;
    }
    flush();
    if (used>=MAX_DIFF_ROWS) {cut=true;break;}
    if (block && oldRemaining && newRemaining && line[0]===" ") {
      block.rows.push({kind:"equal",leftNo:left++,rightNo:right++,leftText:line.slice(1),rightText:line.slice(1)});
      oldRemaining--;newRemaining--;
    } else {
      // Includes --- / +++ path headers, rename/binary notices and EOF markers.
      const meta={kind:"meta",text:line};
      if (block && line.startsWith("\\")) block.rows.push(meta);
      else {
        block=null;
        if (file.blocks.at(-1)?.type!=="meta") file.blocks.push({type:"meta",rows:[]});
        file.blocks.at(-1).rows.push(meta);
      }
    }
    used++;
  }
  flush();
  if (oldRemaining || newRemaining) cut=true;
  return {files,truncated:cut};
}

// Keep one keyboard navigation sequence across files in an Agent tool result.
export function showPatch(host, raw, tr) {
  const {files, truncated} = parsePatch(raw);
  if (!files.length) return;
  const blocks = files.flatMap(file => [
    ...(file.title === "Diff" ? [] : [{type:"meta", rows:[{kind:"meta", text:file.title}]}]),
    ...file.blocks,
  ]);
  return showReview(host, {blocks, truncated}, tr, "Diff");
}

export {diffPrefix};

export function compareSnapshots(a,b) {
  const result=computeUnifiedDiff(a.text,b.text,{preserveExactLines:true,highlightMode:"word"});
  if (a.truncated || b.truncated) {result.truncated=true;result.identical=false;}
  return result;
}

export function showReview(host, diff, tr, label="") {
  const doc=host.ownerDocument;
  const el=(tag,cls,text)=>{
    const node=doc.createElement(tag);
    node.className=cls;
    if (text!=null) node.textContent=text;
    return node;
  };
  const root=el("section","kd-review");
  root.tabIndex=0;
  const bar=el("div","kdr-bar");
  const title=el("span","kdr-title",label);
  title.title=label;
  const nav=el("output","kdr-count");
  const body=el("div","kdr-body");
  const steps=[];
  let pos=-1;
  function button(text,tip,action) {
    const b=el("button","btn tiny",text);
    b.type="button"; b.title=tip; b.setAttribute("aria-label",tip);
    b.onclick=action;
    return b;
  }
  function jump(delta) {
    if (!steps.length) return;
    steps[pos]?.classList.remove("kdr-current");
    pos=pos<0?(delta<0?steps.length-1:0):(pos+steps.length+delta)%steps.length;
    steps[pos].classList.add("kdr-current");
    steps[pos].scrollIntoView({block:"center",inline:"nearest"});
    nav.textContent=(pos+1)+" / "+steps.length;
  }
  const prev=button("↑",tr("上一处 (Shift+F7)","Previous (Shift+F7)"),()=>jump(-1));
  const next=button("↓",tr("下一处 (F7)","Next (F7)"),()=>jump(1));
  let split=host.clientWidth>=620;
  const switcher=button("",tr("切换对照布局","Toggle diff layout"),()=>{split=!split;layout();});
  function layout(){
    root.classList.toggle("kdr-split",split);
    switcher.textContent=split?tr("单栏","Unified"):tr("并排","Split");
  }
  layout();
  bar.append(title,nav,prev,next,switcher);
  root.append(bar);
  if(diff.truncated) root.append(el("div","kdr-warn",tr("结果已截断，仅显示部分内容","Truncated · partial results")));
  else if(diff.identical) root.append(el("div","kdr-note",tr("内容一致","Identical")));
  root.onkeydown=e=>{
    if(e.key==="F7"){e.preventDefault();e.stopPropagation();jump(e.shiftKey?-1:1);}
  };
  function line(r) {
    if (r.kind==="meta") return el("div","kdr-meta",r.text);
    const row=el("div","kdr-row");
    const changed=r.kind==="mod";
    if(changed && !r.leftSegments) [r.leftSegments,r.rightSegments]=computeInlineSegments(r.leftText,r.rightText,{highlightMode:"word"});
    const same=!changed && r.kind!=="add" && r.kind!=="del";
    if(same && r.leftNo!=null && r.rightNo!=null) row.classList.add("kdr-same");
    for (const side of ["left","right"]) {
      const no=r[side+"No"];
      if(no==null)continue;
      const sign=same?" ":side==="left"?"-":"+";
      const part=el("div","kdr-cell kdr-"+side+(same?"":sign==="-"?" del":" add"));
      const number=el("span","kdr-ln",String(no));
      const code=el("code","kdr-code",sign);
      renderDiffLineContent(code,r[side+"Segments"],r[side+"Text"],doc,{highlightClass:"kdr-word"});
      part.append(number,code);row.append(part);
    }
    return row;
  }
  function appendRows(rows,container){
    let cursor=0;
    function more(){
      const end=Math.min(rows.length,cursor+400);
      const frag=doc.createDocumentFragment();
      while(cursor<end) frag.append(line(rows[cursor++]));
      if(cursor<rows.length) {
        const load=button(tr("显示更多","More")+" · "+(rows.length-cursor),tr("显示后续行","Show more lines"),()=>{load.remove();more();});
        frag.append(load);
      }
      container.append(frag);
    }
    more();
  }
  for(const block of diff.blocks){
    const group=el("div","kdr-group");
    if(block.type==="context" && block.rows.length>6){
      const fold=button(tr("展开上下文","Show context")+" · "+block.rows.length,tr("展开上下文","Show context"),()=>{
        fold.remove();appendRows(block.rows,group);
      });
      fold.classList.add("kdr-fold"); group.append(fold);
    }else{
      if(block.type==="hunk"){
        const header=el("div","kdr-hunk",block.header);
        steps.push(header);group.append(header);
      }
      appendRows(block.rows,group);
    }
    body.append(group);
  }
  prev.disabled=next.disabled=!steps.length;
  nav.textContent=steps.length?"– / "+steps.length:"";
  root.append(body);host.replaceChildren(root);
  return root;
}
