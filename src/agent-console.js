const $ = id => document.getElementById(id);
export function bindConsole({state,api,tr,select,visible,safe}) {
  const wait=$("dock-wait"), prompt=$("dock-prompt"), delay=$("dock-delay"), shell=$("dock-pty");
  const timers=new Map();
  let listing=0, listingAt=0;
  const sid=()=>api.meta()?.id;
  function paintTimer(){
    const task=timers.get(sid());
    $("dock-wake").hidden=!task;
    $("dock-timer").disabled=!!task || !sid();
    $("dock-shell").disabled=!sid();
    $("dock-shell").title=tr("需要完全访问，每个会话一个交互终端","Requires full access. One interactive shell per session.");
    prompt.placeholder=tr("唤醒后要做什么？","What should Agent check?");
    if(!task)return;
    const sec=Math.max(0,Math.ceil((task.next_at_ms-Date.now())/1000));
    $("dock-remains").textContent=sec?"◷ "+[Math.floor(sec/3600),Math.floor(sec/60)%60,sec%60].map(n=>String(n).padStart(2,"0")).join(":"):tr("等待唤醒","Pending");
    $("dock-task").textContent=$("dock-task").title=task.prompt;
    wait.hidden=true;
  }
  async function refresh(){
    const seq=++listing;
    listingAt=Date.now();
    const rows=await api.invoke("agent_schedule_list").catch(()=>null);
    if (seq!==listing || !Array.isArray(rows)) return;
    timers.clear();
    for(const t of rows) if(t.kind==="resume") timers.set(t.session,t);
    paintTimer();
  }
  setInterval(()=>{
    const t=timers.get(sid());
    if(t)paintTimer();
    if(t && Date.now()-listingAt>(t.next_at_ms<=Date.now()?1000:5000)) void refresh();
  },500);
  $("dock-timer").onclick=()=>{
    wait.hidden=!wait.hidden;
    if(!wait.hidden)delay.focus();
  };
  $("dock-remains").onclick=()=>select("terminal");
  $("dock-cancel").onclick=safe(async()=>{
    const task=timers.get(sid());
    if(!task)return;
    await api.invoke("agent_schedule_cancel",{id:task.id});
    await refresh();
  });
  delay.oninput=()=>{state().delay=delay.value;};
  prompt.oninput=()=>{state().prompt=prompt.value;};
  wait.onsubmit=safe(async e=>{
    e.preventDefault();
    const s=state(),id=sid();
    const text=prompt.value.trim()||tr("继续刚才的任务，检查等待的操作是否结束。","Continue the task and check whether the operation finished.");
    if(!id)return;
    await api.invoke("agent_schedule_add",{sessionId:id,kind:"resume",delayMs:Number(delay.value)*1000,prompt:text});
    s.prompt="";
    if(state()===s){prompt.value="";wait.hidden=true;}
    await refresh();
  });
  let widget=null, fit=null, owner, cursor=0, id=0, loading=false, pending=false, generation=0;
  const call=(sessionId,op,args={})=>api.invoke("inspector_shell",{sessionId,op,args});
  function reset(){
    generation++;
    widget?.dispose();
    shell.replaceChildren();
    widget=fit=owner=null;
    cursor=id=0;
  }
  function resize(){
    if(!widget || !id || !shell.clientWidth || !shell.clientHeight) return;
    fit.fit();
    void call(owner,"resize",{id,cols:widget.cols,rows:widget.rows}).catch(()=>{});
  }
  new ResizeObserver(resize).observe(shell);
  async function mount(s){
    if(loading || widget || !sid()) return;
    const gen=generation;
    loading=true;
    try {
      const [{Terminal},{FitAddon}]=await Promise.all([
        import("@xterm/xterm"),import("@xterm/addon-fit"),import("@xterm/xterm/css/xterm.css")
      ]);
      if(gen!==generation || s!==state())return;
      owner=sid();
      widget=new Terminal({fontSize:12,fontFamily:"Consolas, monospace",scrollback:2000,
        theme:{background:"#151923",foreground:"#edf0fa",cursor:"#bdb0ff"}});
      fit=new FitAddon();
      widget.loadAddon(fit);
      widget.open(shell);
      widget.onData(data=>{
        if(id && s.alive && !s.agentShell) void call(owner,"input",{id,data}).catch(e=>api.toast(String(e)));
      });
      widget.focus();
    } finally {loading=false;}
  }
  function paint(){
    const s=state(),on=!!s.interactive;
    $("dock-pty-note").hidden=shell.hidden=!on;
    for (const key of ["ag-term-form","ag-term-log","dock-cmd-note"]) $(key).hidden=on;
    $("dock-cmd").setAttribute("aria-pressed",String(!on));
    $("dock-shell").setAttribute("aria-pressed",String(on));
    if(on){
      $("ag-term-stop").disabled=false;
      $("ag-term-title").textContent=s.agentShell?"Agent · cmd.exe":"cmd.exe";
      $("dock-pty-note").textContent=s.alive===false ? tr("Shell 已退出，点停止关闭","Shell exited. Stop to close.") :
        s.agentShell ? tr("Agent 终端 · 只读，可停止","Agent shell · View or stop") :
        tr("个人终端 · Agent 无权读写","Private shell · Inaccessible to Agent");
    }
  }
  async function poll(){
    if(pending || !visible("terminal") || !state().interactive)return;
    const s=state(),gen=generation;
    pending=true;
    try{
      await mount(s);
      if(!widget || gen!==generation)return;
      const v=await call(owner,"poll",{id,cursor});
      if(gen!==generation || state()!==s)return;
      if(!v){s.interactive=s.alive=false;reset();select("terminal");return;}
      if(v.id!==id){widget.reset();id=v.id;resize();}
      s.agentShell=v.agent;
      s.alive=v.alive;
      cursor=v.cursor;
      if(v.data)widget.write(Uint8Array.from(atob(v.data),c=>c.charCodeAt(0)));
      paint();
    }catch(e){
      if(gen===generation){s.interactive=false;reset();select("terminal");api.toast(String(e));}
    }finally{pending=false;}
  }
  setInterval(poll,180);
  $("dock-shell").onclick=safe(async()=>{
    const s=state(),session=sid();
    if(!session)return;
    const data=await call(session,"poll") || await call(session,"open");
    s.agentShell=data.agent;
    s.alive=data.alive;
    s.interactive=true;
    if(s===state())select("terminal");
  });
  $("dock-cmd").onclick=()=>{state().interactive=false;select("terminal");};
  async function close(){
    const s=state();
    await call(sid(),"close");
    s.interactive=s.alive=false;
    if(s===state()){reset();select("terminal");}
  }
  function render(){
    const s=state();
    wait.hidden=true;
    delay.value=s.delay||"30";
    prompt.value=s.prompt||"";
    paintTimer();
    if(s.view!=="terminal" || !s.interactive || owner!==sid())reset();
    paint();
    if(s.view==="terminal" && s.interactive)void poll();
  }
  return {refresh,paint,render,close,clear:()=>widget?.clear()};
}
