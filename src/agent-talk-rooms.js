// Store only opaque room IDs and monotonic message positions. Drafts, invite
// links, labels and posts must never enter this index.
export function createRoomReadState(storage = () => localStorage) {
  const key = "kdock_talk_seen_v1";
  const seen = new Map();
  const valid = (id,last) => typeof id==="string" && /^[a-zA-Z0-9_-]{1,32}$/.test(id) &&
    Number.isSafeInteger(last) && last>=0;
  try {
    const stored=JSON.parse(storage().getItem(key)||"{}");
    if(stored && typeof stored==="object" && !Array.isArray(stored)) {
      for(const [id,last] of Object.entries(stored)) if(valid(id,last)) seen.set(id,last);
    }
  } catch { /* Continue with in-memory positions if storage is unavailable. */ }
  function save(){
    try {
      if(seen.size)storage().setItem(key,JSON.stringify(Object.fromEntries(seen)));
      else storage().removeItem(key);
    } catch { /* A quota failure must not block room navigation. */ }
  }
  return {
    baseline(rooms){
      let changed=false;
      for(const {roomId,last} of rooms) {
        if(!seen.has(roomId) && valid(roomId,last)){
          seen.set(roomId,last);
          changed=true;
        }
      }
      if(changed)save();
    },
    position:id=>seen.get(id),
    unread: r => !r.archived && valid(r.roomId,r.last) && r.last>(seen.get(r.roomId)??r.last),
    advance(id,last){
      if(!valid(id,last) || last<=(seen.get(id)??-1))return false;
      seen.set(id,last);
      save();
      return true;
    },
    forget(id){if(seen.delete(id))save();}
  };
}

// Each live page captures exactly one roomId. Opening another room mounts a
// new page, so an outstanding read/confirmation cannot target the new room.
export function mountRooms(root, context, mountPage) {
  const {invoke,confirm,toast,english}=context;
  const t=(zh,en)=>english()?en:zh;
  const send=(op,params={})=>invoke("agent_talk",{request:{op,...params}});
  const el=id=>root.querySelector("#talk-"+id);
  const drafts=new Map(), reads=createRoomReadState();
  let page, rooms=[], selected="", selectedCount, initialized=false, switching=false;
  let language, timer, polling=false, sequence=0, lastList=0, signature;

  function draw(){
    language=english();
    root.innerHTML=`
      <div id="talk-space">
        <div id="talk-rail">
          <button class="btn small" id="talk-switch" aria-expanded="false" aria-controls="talk-shelf">☰ ${t("讨论室","Rooms")}</button>
          <button class="btn small" id="talk-quick-new">＋ ${t("新建","New room")}</button>
        </div>
        <button id="talk-scrim" aria-label="${t("关闭列表","Close list")}"></button>
        <div id="talk-shelf">
          <div class="talk-shelf-top"><h2>${t("讨论室","Rooms")}</h2><span id="talk-room-count"></span></div>
          <button id="talk-new" class="btn small primary">＋ ${t("新建讨论室","New room")}</button>
          <div id="talk-directory">
            <div id="talk-active"></div>
            <details id="talk-archives"><summary id="talk-archive-total"></summary><div id="talk-archived"></div></details>
          </div>
          <button id="talk-retry" class="btn small" hidden>${t("读取失败，点击重试","Could not load. Retry")}</button>
        </div>
        <div id="talk-pane"></div>
      </div>`;
    el("switch").onclick=()=>toggle(!el("space").classList.contains("show-shelf"));
    el("scrim").onclick=()=>toggle(false);
    el("new").onclick=el("quick-new").onclick=()=>navigate("new");
    el("space").onkeydown=e=>{
      if(e.key==="Escape"&&el("space").classList.contains("show-shelf")){
        e.preventDefault();
        toggle(false);
        const backBtn=el("rooms-back");
        const switchBtn=el("switch");
        const target=(backBtn && backBtn.getClientRects().length) ? backBtn
          : (switchBtn && switchBtn.getClientRects().length) ? switchBtn
          : null;
        target?.focus({preventScroll:true});
      }
    };
    el("retry").onclick=()=>refresh(true);
    signature=null;
  }

  function toggle(open){
    el("space").classList.toggle("show-shelf",open);
    el("switch").setAttribute("aria-expanded",String(open));
    el("rooms-back")?.setAttribute("aria-expanded",String(open));
    if(open)el("shelf").querySelector('[aria-current="page"]')?.focus();
  }

  function list(){
    const unread=reads.unread;
    // The open room gets member updates more often than the directory.
    const current=rooms.find(r=>r.roomId===selected);
    if(current && selectedCount!=null)current.count=selectedCount;
    const key=JSON.stringify([selected,rooms.map(r=>[r.roomId,r.topic,r.project,r.archived,r.count,r.running,unread(r)])]);
    if(key===signature)return;
    signature=key;
    const active=rooms.filter(r=>!r.archived);
    const archives=rooms.filter(r=>r.archived);
    el("room-count").textContent=active.length;
    el("space").dataset.hasRooms=rooms.length?"1":"0";
    el("archive-total").textContent=t("已归档","Archived")+" · "+archives.length;
    el("archives").hidden=!archives.length;
    if(!active.length&&archives.length)el("archives").open=true;
    const row=r=>{
      const holder=document.createElement("div");
      holder.className="talk-room-item";
      const btn=document.createElement("button");
      btn.type="button";
      btn.className="talk-room-link";
      btn.dataset.room=r.roomId;
      const name=document.createElement("span"), detail=document.createElement("small");
      name.textContent=r.topic;
      const project=r.project?.split(/[\\/]/).filter(Boolean).at(-1);
      detail.textContent=r.archived?t("恢复讨论","Restore"):
        [r.running?t("进行中","Working"):"",t(r.count+" 人",r.count===1?"1 member":r.count+" members"),project].filter(Boolean).join(" · ");
      btn.title=[r.topic,r.project,detail.textContent].filter(Boolean).join("\n");
      btn.append(name,detail);
      if(r.roomId===selected)btn.setAttribute("aria-current","page");
      if(unread(r)){
        btn.classList.add("unread");
        btn.title=t("有新消息","New messages")+" · "+btn.title;
      }
      if(r.running)btn.classList.add("working");
      btn.onclick=()=>navigate("open",{roomId:r.roomId});
      holder.append(btn);
      if(r.archived){
        const del=document.createElement("button");
        del.type="button";
        del.className="talk-tool talk-delete";
        del.textContent="×";
        del.title=t("永久删除","Delete permanently")+" · "+r.topic;
        del.setAttribute("aria-label",del.title);
        del.onclick=async()=>{
          if(!await confirm(t("将永久删除这个讨论室及其历史记录。如果这是项目最后一个房间，共享记忆也会删除。此操作无法撤销。","Permanently delete this room and its history? If this is the project's last room, shared memory is also deleted. This cannot be undone."),r.topic,true,t("永久删除","Delete permanently")))return;
          await navigate("delete",{roomId:r.roomId});
        };
        holder.append(del);
      }
      return holder;
    };
    el("active").replaceChildren(...active.map(row));
    el("archived").replaceChildren(...archives.map(row));
    if(!active.length){
      const empty=document.createElement("p");
      empty.textContent=t("还没有进行中的讨论。","No active rooms.");
      el("active").append(empty);
    }
  }

  async function refresh(initial=false){
    const token=++sequence;
    try{
      const data=await send("list");
      if(sequence!==token)return;
      lastList=Date.now();
      rooms=data?.rooms||[];
      reads.baseline(rooms);
      el("retry").hidden=true;
      list();
      if(initial && !page){
        const current=rooms.find(r=>!r.archived&&r.roomId===data?.selected);
        if(current && await navigate("open",{roomId:current.roomId}))return;
        await navigate("new");
      }
    }catch{
      if(sequence!==token)return;
      el("retry").hidden=false;
      if(!page)await navigate("new");
      toast(t("无法读取讨论室列表，请重试。","Could not load rooms. Please retry."));
    }
  }

  function mount(data){
    const pane=document.createElement("div");
    pane.className="talk-page";
    const previous = {id:selected,count:selectedCount,pane:el("pane").firstElementChild, page};
    el("pane").replaceChildren(pane);
    try {
      const id=selected=data?.roomId||"";
      selectedCount=data?.members?.length;
      el("space").dataset.inRoom=id?"1":"0";
      const canRead=()=>Boolean(id && id===selected && pane.isConnected && !root.hidden &&
        !document.hidden && document.hasFocus() && pane.getClientRects().length &&
        !el("space").classList.contains("show-shelf") &&
        !document.querySelector(".modal:not([hidden]), .kdmodal, dialog[open]"));
      page=mountPage(pane,context,{
        data,id,draft:drafts.get(id),
        canRead, readThrough:reads.position(id)??data?.last??0,
        openRooms:()=>toggle(!el("space").classList.contains("show-shelf")),
        updateCount:count=>{
          if(id!==selected||!pane.isConnected||selectedCount===count)return;
          selectedCount=count;
          list();
        },
        active:()=>pane.isConnected&&selected===id,
        seen:last=>{
          if(!canRead())return;
          if(reads.advance(id,last))list();
        },
        request:(op,args={})=>{
          if(!id||!pane.isConnected||id!==selected)return Promise.reject("missing");
          return send(op,{...args,roomId:id});
        },
        navigate:(op,args={})=>pane.isConnected?navigate(op,{...args,...(id?{roomId:id}:{})}):Promise.resolve(false)
      });
    } catch (error) {
      selected = previous.id;
      selectedCount = previous.count;
      page = previous.page;
      el("space").dataset.inRoom = selected ? "1" : "0";
      el("pane").replaceChildren(...(previous.pane ? [previous.pane] : []));
      throw error;
    }
    drafts.delete(selected);
    list();
    toggle(false);
  }

  async function navigate(op,params={}){
    if(switching)return false;
    if((op==="new"&&!selected&&page)||(op==="open"&&page&&params.roomId===selected)){
      toggle(false);
      return true;
    }
    ++sequence;
    switching=true;
    el("space").inert=true;
    try{
      await page?.drain();
      const data=op==="new"?null:await send(op,params);
      if ((op==="create" || op==="open") &&
          (typeof data?.roomId!=="string" || !data.roomId.trim() ||
           !Array.isArray(data.members) || !data.members.length || !Array.isArray(data.messages))) throw "snapshot";
      if(op==="delete"){
        reads.forget(params.roomId);
        drafts.delete(params.roomId);
      }else{
        if(page&&op!=="close"&&op!=="create")drafts.set(selected,page.capture());
        if(op==="close"){
          page.clearInvites();
          drafts.delete(selected);
        }
        mount(data);
        if(op==="create")drafts.delete("");
        if(op==="close")el("archives").open=true;
      }
      return true;
    }catch(error){
      const messages={
        project:["请选择已存在的项目根目录，可留空。","Use an existing project directory or leave it blank."],
        storage:["无法读写本地讨论记录，请检查存储。","Unable to read or write local room data."],
        topic:["请输入讨论主题。","Enter a topic."],
        name:["请使用 1–32 个字符的名字，避开 @ 和所有人。","Use a name of 1–32 characters. Avoid @ and all."],
        listen:["无法启动本机邀请服务，请检查端口占用和本机网络权限。","Cannot start the invitation service. Check local ports and network permissions."],
        room:["讨论室不可用，请刷新列表后重试。","Room unavailable. Refresh the list and retry."],
        forbidden:["没有操作此讨论室的权限。","Permission denied for this room."],
        snapshot:["返回的讨论室信息不完整，请先刷新列表检查房间是否已创建。","Incomplete room data. Refresh the list to check whether the room was created."]
      };
      const code=String(error?.message || error?.code || error);
      const reason=Object.hasOwn(messages,code) ? messages[code] : op==="create" ?
        ["无法打开新讨论室，请先刷新列表确认创建状态，再重试。","Cannot open the new room. Refresh the list to check creation before retrying."] :
        ["无法切换讨论室，请重试。","Could not switch rooms. Please retry."];
      const feedback=op==="create" && el("create-error");
      if(feedback){
        feedback.hidden=false;
        feedback.textContent=t(...reason);
        feedback.scrollIntoView({block:"nearest"});
      }else toast(t(...reason));
      return false;
    }finally{
      switching=false;
      el("space").inert=false;
      if(op==="create")el("message")?.focus();
      if(op==="new")el("topic")?.focus();
      if(op!=="new")void refresh();
    }
  }

  async function poll(){
    if(root.hidden){clearInterval(timer);return;}
    if(switching||polling||document.hidden)return;
    polling=true;
    try{
      if(selected)await page.read();
      if(!switching && Date.now()-lastList>3500)await refresh();
    }finally{polling=false;}
  }
  return {
    async show(){
      if(root.hidden||switching)return;
      clearInterval(timer);
      if(!initialized||language!==english()){
        if(page){await page.drain();drafts.set(selected,page.capture());page=null;}
        draw();
        if(initialized&&selected){
          if(!await navigate("open",{roomId:selected}))mount(null);
        }else await refresh(true);
        initialized=true;
      }else{
        await Promise.all([refresh(),page?.show()]);
      }
      // Concurrent show calls must not leave multiple pollers running.
      clearInterval(timer);
      if(!root.hidden)timer=setInterval(poll,900);
    }
  };
}
