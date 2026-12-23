// Preview the same boundaries as talk/mentions.rs. Only the server resolves
// recipients on delivery. Never infer historical recipients from current names.
const at = /[@＠]/gu;
const inAddress = /[A-Za-z0-9_.+@＠-]$/;
const fold = text => text.replace(/[A-Z]/g, c => c.toLowerCase());

function resolve(text, members) {
  const names = [...members, {id:0,name:"all"}, {id:0,name:"所有人"}]
    .sort((a,b)=>b.name.length-a.name.length);
  const ids = new Set();
  let unresolved=false,all=false;
  for (const {index} of text.matchAll(at)) {
    if (inAddress.test(text.slice(0,index))) continue;
    const rest = text.slice(index+1);
    const hit = names.find(({name})=>fold(rest.slice(0,name.length))===fold(name)
      && !/^[\p{L}\p{N}_-]/u.test(rest.slice(name.length)));
    if(hit?.id===0)all=true;
    else if(hit)ids.add(hit.id);
    else if(/^[\p{L}\p{N}_-]/u.test(rest))unresolved=true;
  }
  return {members:all?members:members.filter(m=>ids.has(m.id)),unresolved};
}

export const recipients=(text,members)=>resolve(text,members).members;
export const hasUnresolvedMention=(text,members)=>resolve(text,members).unresolved;

export function mentionPicker({input,menu,trigger,people,caption,avatar,allName,onInsert}) {
  let options=[], selected=0, start=0;
  const close=()=>{
    menu.hidden=true;
    input.removeAttribute("aria-activedescendant");
    trigger.setAttribute("aria-expanded","false");
  };
  function choose(m) {
    const prefix=input.value.slice(0,start);
    const insert=(prefix && !/\s$/.test(prefix) ? " " : "")+"@"+m.name+" ";
    if (input.value.length-(input.selectionEnd-start)+insert.length>input.maxLength) return;
    input.setRangeText(insert,start,input.selectionEnd,"end");
    onInsert?.();
    input.focus();
    close();
  }
  function select(index) {
    selected=(index+options.length)%options.length;
    for(const [i,el] of Array.from(menu.children).entries()) {
      el.setAttribute("aria-selected",String(i===selected));
    }
    const el=menu.children[selected];
    input.setAttribute("aria-activedescendant",el.id);
    el.scrollIntoView({block:"nearest"});
  }
  function update() {
    const before=input.value.slice(0,input.selectionStart);
    const match=/[@＠]([^@＠\r\n]{0,32})$/u.exec(before);
    if(!match || input.selectionStart!==input.selectionEnd ||
       inAddress.test(before.slice(0,match.index)) || /\s$/.test(match[1])) return close();
    start=match.index;
    const query=match[1].toLowerCase();
    const members=people();
    options=members.filter(m=>m.name.toLowerCase().includes(query));
    if(members.length && ["所有人","all"].some(n=>n.includes(query))) options.push({id:0,name:allName});
    if(!options.length)return close();
    menu.replaceChildren(...options.map(m=>{
      const row=document.createElement("div");
      row.setAttribute("role","option");
      row.id="talk-option-"+m.id;
      const name=document.createElement("b"),hint=document.createElement("small");
      name.textContent=m.name;
      hint.textContent=m.id ? caption(m) : "";
      row.append(avatar(m),name,hint);
      row.onmousedown=e=>e.preventDefault();
      row.onclick=()=>choose(m);
      return row;
    }));
    menu.hidden=false;
    trigger.setAttribute("aria-expanded","true");
    select(0);
  }
  input.oninput=e=>{if(!e.isComposing)update();};
  input.oncompositionstart=close;
  input.oncompositionend=update;
  input.onclick=update;
  input.onblur=close;
  input.onkeyup=e=>{if(["ArrowLeft","ArrowRight","Home","End"].includes(e.key))update();};
  input.onkeydown=e=>{
    if(e.isComposing || e.keyCode===229 || e.shiftKey)return;
    if(!menu.hidden && ["ArrowDown","ArrowUp","Tab","Enter","Escape"].includes(e.key)){
      e.preventDefault();
      e.stopPropagation();
      if(e.key==="Escape")close();
      else if(e.key.startsWith("Arrow"))select(selected+(e.key==="ArrowDown"?1:-1));
      else choose(options[selected]);
    }else if(e.key==="Enter"){
      e.preventDefault();
      input.form.requestSubmit();
    }
  };
  trigger.onclick=()=>{
    input.focus();
    const i=input.selectionStart;
    const prefix=input.value.slice(0,i);
    const text=(prefix && !/\s$/.test(prefix) ? " " : "")+"@";
    if (input.value.length-input.selectionEnd+i+text.length<=input.maxLength) {
      input.setRangeText(text,i,input.selectionEnd,"end");
      update();
    }
  };
  return {
    close,
    refresh(){if(!menu.hidden)update();},
    insert(m){start=input.selectionStart;choose(m);}
  };
}
