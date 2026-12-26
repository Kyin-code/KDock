import { showNativeDialog } from "./dialog-focus.js";

// The host's reading view never changes server-side membership or model routing.
export function mountTalkViews({$, t, node, draft, confirm, act, getState, resources, notify, onDraftChange, readThrough = 0}) {
  let groupId=draft?.groupId||0, focus=draft?.focus||0, editId=0;
  let peopleKey, groupsKey;
  const drafts=new Map(draft?.groupDrafts);
  const seen=new Map(draft?.groupSeen);
  const active=()=>getState()?.groups?.find(g=>g.id===groupId);
  let priorMembers=draft?.composeMembers, groupUnread=false;
  const latest=new Map();
  function readCurrent(){
    const id=latest.get(groupId)||0;
    if(id>(seen.get(groupId)??readThrough)){
      seen.set(groupId,id);
      update();
    }
    return !groupUnread;
  }
  function audience(){
    return (getState()?.members||[]).filter(inScope).map(m=>[m.id,m.name]);
  }
  async function checkDraft(){
    const now=audience();
    if(!priorMembers)return true;
    const previous=new Map(priorMembers);
    const changed=now.some(([id,name])=>previous.get(id)!==name);
    if(!changed)return true;
    const ok=await confirm(now.map(([,name])=>name).join("、"),
      t("草稿编辑后成员有变化，仍发给当前成员？","Participants changed since you drafted this. Send to the current group?"),
      false,t("确认范围","Confirm audience"));
    if(ok)priorMembers=now;
    return ok&&JSON.stringify(audience())===JSON.stringify(now);
  }
  const inScope=m=>!groupId||active()?.members.includes(m.id);
  const available=()=>getState()?.members.filter(m=>m.kind!=="host"&&inScope(m))||[];
  const filters=$("focus"), groups=$("channel");
  const dialog=$("group-form");
  const person=id=>getState()?.members.find(m=>m.id===id);

  function highlight(row) {
    const author=Number(row.dataset.author);
    const lead=getState().reporter;
    const involved=author===focus || row.dataset.involved?.split(",").includes(String(focus));
    row.hidden=Number(row.dataset.channel||0)!==groupId;
    row.classList.toggle("talk-lead",!!lead&&author===lead);
    row.classList.toggle("talk-following",!!focus&&involved);
    row.classList.toggle("talk-condensed",!!focus&&!involved&&row.dataset.agent==="true"
      && !row.hasAttribute("data-important") && !row.classList.contains("talk-expanded"));
  }
  function filter() {
    const feed=$("feed");
    for(const row of feed.children)if(row.dataset.author)highlight(row);
    for(const row of $("job-list").children)row.classList.toggle("talk-following",!!focus&&Number(row.dataset.owner)===focus);
    $("report-toggle").setAttribute("aria-pressed",String(!!focus&&focus===getState()?.reporter));
    $("report-toggle").textContent=focus?t("全部展开","Expand all"):t("突出汇报","Focus reports");
  }
  function refocus(id) {
    const feed=$("feed");
    const tail=feed.scrollHeight-feed.scrollTop-feed.clientHeight<80;
    const top=feed.getBoundingClientRect().top;
    const anchor=!tail&&Array.from(feed.children).find(r=>!r.hidden&&r.getBoundingClientRect().bottom>=top);
    const before=anchor&&anchor.getBoundingClientRect().top;
    focus=id;
    filters.value=String(id);
    filter();
    if(tail)feed.scrollTop=feed.scrollHeight;
    else if(anchor)feed.scrollTop+=anchor.getBoundingClientRect().top-before;
  }
  filters.onchange=()=>refocus(Number(filters.value));
  $("report-toggle").onclick=()=>refocus(focus?0:getState().reporter);
  function decorate(row,msg,body) {
    row.dataset.channel=msg.groupId||0;
    row.dataset.involved=[...(msg.mentions||[]),...(msg.assignments||[]).map(a=>a.owner)].join(",");
    if(msg.mentions?.includes(1)||["done","blocked"].includes(msg.taskStatus)||msg.resource||msg.consensus)
      row.dataset.important="";
    if(row.dataset.agent==="true"&&msg.text){
      const expand=node("button","talk-tool talk-expand",t("展开","Expand"));
      expand.type="button";
      expand.onclick=()=>{row.classList.add("talk-expanded");highlight(row);};
      body.append(expand);
    }
    highlight(row);
  }
  function switchGroup(next){
    if(next===groupId)return;
    drafts.set(groupId,{text:$("message").value,file:resources.take(),members:priorMembers});
    groupId=next;
    focus=0;
    priorMembers=drafts.get(next)?.members;
    $("message").value=drafts.get(next)?.text||"";
    onDraftChange?.();
    resources.set(drafts.get(next)?.file);
    drafts.delete(next);
    $("dispatch").hidden=$("plan").hidden=true;
    $("compose").hidden=false;
    notify();
    update();
    filter();
    $("feed").scrollTop=$("feed").scrollHeight;
  }
  groups.onchange=()=>switchGroup(Number(groups.value));

  function edit(group, preselectIds = []){
    editId=group?.id||0;
    const picked=new Set(group?.members||preselectIds);
    $("group-name").value=group?.name||"";
    $("group-name").readOnly=!!editId;
    $("group-archive").hidden=!editId;
    $("group-people").replaceChildren(...getState().members.filter(m=>["agent","human"].includes(m.kind)).map(m=>{
      const label=node("label","","");
      const check=node("input","","");
      check.type="checkbox";check.value=m.id;check.checked=picked.has(m.id);
      label.append(check,document.createTextNode(m.name));
      return label;
    }));
    $("group-error").textContent="";
    showNativeDialog(dialog, { initialFocus: $("group-name") });
  }
  $("group-new").onclick=()=>edit(null);
  $("group-edit").onclick=()=>edit(active());
  $("group-cancel").onclick=()=>dialog.close();
  $("group-archive").onclick=async()=>{
    if(!editId)return;
    dialog.close();
    if(await confirm(t("归档后小群只读，原记录仍可查看。","The group will become read-only. Its history is retained."),t("归档小群？","Archive group?"),false,t("归档","Archive")))
      await act("archiveGroup",{groupId:editId});
  };
  dialog.querySelector("form").onsubmit=async e=>{
    e.preventDefault();
    const targets=Array.from($("group-people").querySelectorAll(":checked"),c=>Number(c.value));
    const name=$("group-name").value.trim();
    if(!targets.length||!name){$("group-error").textContent=t("填写名称并选择成员","Name this group and select a member.");return;}
    const prior=new Set((getState().groups||[]).map(g=>g.id));
    $("group-save").disabled=true;
    const ok=await act(editId?"groupMembers":"createGroup",editId?{targets,groupId:editId}:{name,targets});
    $("group-save").disabled=false;
    if(!ok){$("group-error").textContent=t("请核对群名和成员后重试。","Check the group name and members.");return;}
    dialog.close();
    const added=getState().groups.find(g=>!prior.has(g.id));
    if(added)switchGroup(added.id);
  };

  function update(){
    const state=getState();
    if(!state)return;
    const all=state.groups||[];
    const group=active();
    if(!priorMembers||(!$("message").value&&!resources.take()))priorMembers=audience();
    for(const m of state.messages){
      const id=m.groupId||0;
      latest.set(id,Math.max(latest.get(id)||0,m.id));
    }
    const unread=id=>(latest.get(id)||0)>(seen.get(id)??readThrough)?" •":"";
    groupUnread=!!unread(0)||all.some(g=>!!unread(g.id));
    const key=JSON.stringify([all,unread(0),all.map(g=>unread(g.id))]);
    if(key!==groupsKey){
      groupsKey=key;
      groups.replaceChildren(new Option(t("主群","Main")+unread(0),"0"),...all.map(g=>new Option(
        (g.archived?t("已归档 · ","Archived · "):"")+g.name+unread(g.id),g.id)));
    }
    groups.value=String(groupId);
    const people=available(), memberKey=JSON.stringify(people.map(m=>[m.id,m.name]));
    if(peopleKey!==memberKey){
      peopleKey=memberKey;
      if(!people.some(m=>m.id===focus))focus=0;
      filters.replaceChildren(new Option(t("关注所有人","All participants"),"0"),
        ...people.map(m=>new Option(t("关注 · ","Follow · ")+m.name,m.id)));
    }
    filters.value=String(focus);
    filters.disabled=!people.length;
    $("room").classList.toggle("talk-group",!!groupId);
    $("group-edit").hidden=!group||group.archived;
    $("group-new").disabled=!state.members.some(m=>["agent","human"].includes(m.kind));
    $("audience").hidden=!groupId;
    $("audience").textContent=group?(group.archived?t("已归档 · 只读","Archived · read-only"):
      t("仅组内可见 · ","Only visible to ")+group.members.map(id=>person(id)?.name).filter(Boolean).join("、")):"";
    $("audience").title=$("audience").textContent;
    const isArchived=!!groupId&&(!group||group.archived);
    const isSending=$("compose").dataset.sending==="1";
    const count=group?group.members.length:(state.members||[]).length;
    const countLabel=t(count+" 人",count===1?"1 member":count+" members");
    const destBadge=$("dest-badge"), destNote=$("dest-note");
    if(destBadge){
      destBadge.textContent=group
        ? t("房间 › ","Room › ")+"#"+group.name+" · "+countLabel
        : t("房间 › 主群","Room › Main")+" · "+countLabel;
      destBadge.title=destBadge.textContent;
    }
    if(destNote){
      destNote.textContent=isArchived
        ? t("已归档 · 只读，不可发送","Archived · read-only, sending disabled")
        : group?t("仅小群成员可见","Group members only"):"";
      destNote.title=destNote.textContent;
    }
    $("compose").classList.toggle("talk-compose-group",!!group&&!isArchived);
    $("compose").classList.toggle("talk-compose-archived",isArchived);
    $("compose").inert=isArchived;
    $("send").disabled=isSending||isArchived;
    $("send").textContent=isArchived
      ? t("已归档","Archived")
      : group?t("发往 #","Send to #")+group.name:t("发送","Send");
    $("send").title=isArchived
      ? t("小群已归档，无法继续发送","Archived group is read-only")
      : group?t("发往小群 #","Send to group #")+group.name:t("发往主群","Send to main room");
    if($("attach"))$("attach").disabled=isArchived;
    $("group-empty").hidden=!group||latest.has(groupId);
    $("group-empty").textContent=group?.archived?t("此小群已归档，记录保持只读。","This group is archived and read-only."):t("只有本组与主持人可见。可先发消息或共享附件。","Only this group and the host can see your posts and files.");
    $("channel").disabled=!$("dispatch").hidden||!$("plan").hidden||isSending;
    $("group-edit").disabled=isSending;
    if($("channel").disabled)$("group-new").disabled=true;
  }
  return {update,readCurrent,filter,decorate,available,inScope,group:active,checkDraft,hasUnreadGroup:()=>groupUnread,
    openNewGroupWith:(ids)=>edit(null, ids),
    capture:()=>({focus,groupId,composeMembers:priorMembers,groupDrafts:[...drafts],groupSeen:[...seen]})};
}
