// Room-level controls stay mounted while polling so an open native select
// is not torn down when another agent starts or finishes a wait.
export function mountCoordination({$,t,node,act,getState}){
  let signature,reporterId,all=false;
  const scopes=[
    ["focused",t("按需接收","On demand")],
    ["review",t("CR · 只读审查","CR · Read only")],
    ["open",t("开放讨论","Open discussion")]
  ];
  $("reporter").onchange=async e=>{
    const id=Number(e.target.value);
    if(!await act("reporter",{id}))$("reporter").value=String(getState()?.reporter||0);
  };
  $("report-toggle").onclick=()=>{
    all=!all;
    filter();
    $("feed").scrollTop=$("feed").scrollHeight;
  };
  $("report-ask").onclick=async()=>{
    const id=getState()?.reporter;
    if(!id)return;
    $("report-ask").disabled=true;
    await act("summary",{id,text:t("请汇总项目进度、阻塞和下一步，只根据已有反馈说明，标出尚未确认的内容。","Summarize progress, blockers and next steps from existing updates. Flag anything unconfirmed.")});
    $("report-ask").disabled=getState()?.members.find(m=>m.id===id)?.online===false;
  };

  function filter(){
    const data=getState();
    if(!data)return;
    let hidden=0;
    for(const row of $("feed").children){
      if(!row.dataset.author)continue;
      const other=reporterId && Number(row.dataset.author)!==reporterId && row.dataset.agent==="true";
      row.hidden=!!(other&&!all);
      if(other)hidden++;
    }
    $("report-toggle").textContent=all?t("只看汇报","Reports only"):t("全部消息","All messages")+(hidden?" +"+hidden:"");
    $("report-toggle").setAttribute("aria-pressed",String(all));
  }

  function update(){
    const {members,reporter,leases=[]}=getState();
    const agents=members.filter(m=>m.kind==="agent");
    const lead=agents.find(m=>m.id===reporter);
    if(reporterId!==reporter){
      reporterId=reporter;
      all=false;
    }
    $("coord").hidden=!agents.length;
    $("report-bar").hidden=!lead;
    if(lead){
      $("report-label").textContent=t("汇报人 · ","Reporter · ")+lead.name+(lead.online===false?t("（离线）"," (offline)"):"");
      $("report-ask").disabled=lead.online===false;
    }
    const key=JSON.stringify([reporter,agents.map(m=>[m.id,m.name,m.access,m.direct,m.mcp,m.online])]);
    if(signature!==key){
      signature=key;
      const eligible=agents.filter(m=>m===lead||(m.direct||m.mcp)&&m.access!=="review");
      const none=new Option(t("不指定","Unassigned"),"0");
      $("reporter").replaceChildren(none,...eligible.map(m=>{
        const option=new Option(m.name,m.id);
        option.disabled=m.online===false&&m!==lead;
        return option;
      }));
      $("reporter").value=String(reporter||0);
      $("reporter").disabled=!eligible.length;
      $("scope-list").replaceChildren(...agents.map(m=>{
        const label=node("label","","");
        const name=node("span","",m.name);
        name.title=m.name;
        const select=node("select","","");
        select.dataset.member=m.id;
        select.setAttribute("aria-label",m.name+t(" · 消息范围"," · Message scope"));
        if(m===lead){
          select.add(new Option(t("汇报人 · 全部","Reporter · All")));
          select.disabled=true;
        }else{
          for(const [value,text] of scopes)select.add(new Option(text,value));
          select.value=m.access||"focused";
          select.onchange=async()=>{
            if(!await act("access",{id:m.id,access:select.value}))select.value=m.access||"focused";
          };
        }
        label.append(name,select);
        return label;
      }));
    }
    $("locks").hidden=!leases.length;
    $("lock-title").textContent=t("写入占用","Write locks")+" · "+leases.length;
    $("lock-list").replaceChildren(...leases.map(lock=>{
      const row=node("div","","");
      const name=lock.otherRoom?t("同项目其他房间","Another room in this project"):members.find(m=>m.id===lock.owner)?.name;
      row.append(node("code","",lock.path),node("small","",name+" · "+(lock.reserved?t("任务预留","Reserved"):t("临时占用","Temporary"))));
      return row;
    }));
  }
  return {update,filter};
}
