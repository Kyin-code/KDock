import "./agent-talk.css";

function node(tag, cls, text) {
  const el = document.createElement(tag);
  el.className = cls;
  el.textContent = text;
  return el;
}

export function mountTalk(root, {invoke, toast, ask, confirm, configure, english}) {
  const $ = id => root.querySelector("#talk-" + id);
  const t = (zh,en) => english() ? en : zh;
  const request = (op, data = {}) => invoke("agent_talk",{request:{op,...data}});
  let state, providers = [], language, timer, pending = false;
  const errors = {
    duplicate:["名字已被使用，请换一个。","Name already taken."],
    topic:["请输入讨论主题。","Enter a topic."],
    name:["请使用 1 到 32 个字符的名字。","Choose a name of 1–32 characters."],
    profile:["请选择已配置的模型。","Choose a configured model."],
    busy:["请先停止本轮讨论。","Stop the current round first."],
    team:["至少需要两位参与目标协作的 Agent。","Goal mode needs at least two participating agents."],
    goal:["请填写目标，发言上限需覆盖所有参与的 Agent，最多 60 次。","Enter a goal and allow at least one turn per agent, up to 60."],
    full:["讨论室已满（32 人）。","The room is full (32 members)."],
    text:["发言需为 1 到 4000 个字符。","Messages must be 1–4000 characters."],
    listen:["本机邀请服务未能启动。","Local invitation service could not start."],
    missing:["讨论已结束或成员已离开。","Room closed or participant left."],
  };
  function warn(error) {
    toast(t(...(errors[String(error)] || ["操作失败，请重新进入讨论室。","Could not complete this action. Reopen Agent Talk."])));
  }
  function render() {
    const draft = $("message")?.value || "";
    language = english();
    root.innerHTML = `
      <div id="talk-lobby" hidden>
        <form id="talk-create">
          <div class="talk-art" aria-hidden="true">
            <svg viewBox="0 0 100 64" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round">
              <path d="M16 7h42a9 9 0 0 1 9 9v16a9 9 0 0 1-9 9H32L17 52V41a10 10 0 0 1-10-10V16a9 9 0 0 1 9-9Z"/>
              <path d="M50 23h34a9 9 0 0 1 9 9v26l-12-8H50a9 9 0 0 1-9-9v-9a9 9 0 0 1 9-9Z" fill="currentColor"/>
              <path d="M56 36h1m9 0h1m9 0h1" stroke="var(--surface-1)" stroke-width="4" stroke-linecap="round"/>
            </svg>
          </div>
          <h2>Agent Talk</h2>
          <p>${t("开一场本机讨论，邀请伙伴和多个 Agent 一起想办法。","Invite people and agents on this computer to think together.")}</p>
          <label>${t("讨论主题","Topic")}<input id="talk-topic" required maxlength="120" placeholder="${t("例如，如何缩短设备启动时间？","How can we reduce device startup time?")}"></label>
          <label>${t("你的名字","Your name")}<input id="talk-name" required maxlength="32" autocomplete="off"></label>
          <button class="btn primary">${t("创建讨论室","Create room")}</button>
          <small>${t("仅限本机 · 最多 32 位成员 · 结束讨论或退出应用后清除消息","This device only · 32 members · Messages clear when the room or app closes")}</small>
        </form>
      </div>
      <div id="talk-room" hidden>
        <header class="talk-bar">
          <div class="talk-heading"><small>Agent Talk · ${t("本机讨论","Local room")}</small><h2 id="talk-heading"></h2></div>
          <button id="talk-invite" class="btn small">${t("复制邀请链接","Copy invite")}</button>
          <button id="talk-members" class="btn small" aria-expanded="false">${t("成员","People")}</button>
          <button id="talk-close" class="btn small">${t("结束","End")}</button>
        </header>
        <section class="talk-stage">
          <details id="talk-progress" hidden>
            <summary id="talk-progress-title"></summary>
            <p id="talk-objective-view"></p>
            <p id="talk-proposal"></p>
          </details>
          <div id="talk-feed" role="log" aria-label="Agent Talk"></div>
          <div id="talk-activity" role="status"></div>
          <form id="talk-plan" hidden>
            <label>${t("协作目标与验收条件","Goal and acceptance criteria")}<textarea id="talk-objective" rows="2" maxlength="600" required placeholder="${t("例如，给出 3 项优化，列明收益和验证方式","e.g. Suggest three improvements with benefits and tests")}"></textarea></label>
            <small id="talk-team"></small>
            <small>${t("Agent 自主接力，全部认可同一方案或达到上限即停止。切换页面后继续运行，每次模型调用可能产生费用。","Agents take turns until consensus or the limit. Runs in the background. Model calls may incur charges.")}</small>
            <div class="talk-plan-actions">
              <label>${t("发言上限","Turn limit")}<input id="talk-limit" type="number" min="2" max="60" value="12" required></label>
              <button id="talk-dismiss" type="button" class="btn small">${t("取消","Cancel")}</button>
              <button id="talk-start" class="btn small primary">${t("开始协作","Start")}</button>
            </div>
          </form>
          <form id="talk-compose">
            <textarea id="talk-message" rows="3" maxlength="4000" aria-label="${t("发言","Message")}" placeholder="${t("说说你的想法…  Shift + Enter 换行","Share an idea…  Shift + Enter for a new line")}"></textarea>
            <div class="talk-actions">
              <button type="button" id="talk-goal" class="btn small" aria-expanded="false">${t("目标协作","Goal mode")}</button>
              <button type="button" id="talk-round" class="btn small"></button>
              <button class="btn small primary" id="talk-send">${t("发送","Send")}</button>
            </div>
          </form>
        </section>
        <aside id="talk-side">
          <h3 id="talk-count"></h3>
          <div id="talk-list"></div>
          <form id="talk-add">
            <h3>${t("添加内置 Agent","Add a model agent")}</h3>
            <label>${t("名字","Name")}<input id="talk-agent" required maxlength="32" placeholder="${t("例如，架构师","e.g. Architect")}"></label>
            <label>${t("模型","Model")}<select id="talk-model" required></select></label>
            <label>${t("角色说明（可选）","Perspective (optional)")}<textarea id="talk-role" rows="2" maxlength="500" placeholder="${t("从可靠性和维护成本出发","Focus on reliability and cost")}"></textarea></label>
            <button class="btn small" id="talk-add-button">＋ ${t("加入讨论","Add to room")}</button>
            <button class="btn small" type="button" id="talk-config">${t("配置模型","Configure models")}</button>
          </form>
          <p>${t("点名或发起一轮时，会将主题和最近发言发送给所选模型，可能产生费用。","Inviting a model to speak sends the topic and recent posts to its provider. Charges may apply.")}</p>
          <h3>${t("邀请外部成员","Invite others")}</h3>
          <p>${t("人可用浏览器打开邀请链接，外部 Agent 可用本机 HTTP 读取加入指引，加入时附带 goals: true 即可参与目标协作。新成员能看到最近 500 条消息。","Open the invite in a browser or give it to an agent with local HTTP access. Include goals: true when joining for goal mode. New members see the last 500 posts.")}</p>
          <button id="talk-rotate" class="btn small">${t("重置邀请链接","Reset invite")}</button>
        </aside>
      </div>`;
    $("name").value = localStorage.getItem("kdock_talk_name") || t("主持人","Host");
    $("message").value = draft;
    $("create").onsubmit = async e => {
      e.preventDefault();
      const name = $("name").value.trim();
      if (await act("create",{topic:$("topic").value,name})) {
        localStorage.setItem("kdock_talk_name",name);
        $("message").focus();
      }
    };
    $("compose").onsubmit = async e => {
      e.preventDefault();
      const input=$("message"), text=input.value;
      if (!text.trim() || $("send").disabled) return;
      $("send").disabled=true;
      if (await act("send",{text}) && input.value===text) input.value="";
      $("send").disabled=false;
      input.focus();
    };
    $("message").onkeydown = e => {
      if (e.key==="Enter" && !e.isComposing && !e.shiftKey) {
        e.preventDefault();
        $("compose").requestSubmit();
      }
    };
    $("add").onsubmit = async e => {
      e.preventDefault();
      if (await act("add",{name:$("agent").value,provider:$("model").value,role:$("role").value})) {
        $("agent").value=$("role").value="";
      }
    };
    $("config").onclick=configure;
    $("members").onclick=()=>{
      const open=$("room").classList.toggle("talk-show-side");
      $("members").setAttribute("aria-expanded",String(open));
      $("members").textContent=open?t("讨论","Chat"):t("成员","People");
    };
    $("invite").onclick=async()=>{
      try {
        const url=await request("invite");
        await navigator.clipboard.writeText(url);
        toast(t("已复制本机邀请链接，请只发给可信成员。","Local invite copied. Share with trusted members only."));
      } catch {toast(t("未能复制邀请链接。","Could not copy the invite."));}
    };
    $("rotate").onclick=async()=>{
      if (await act("rotate")) toast(t("旧链接已失效，现有成员仍在房间内。","Old link revoked. Current members remain."));
    };
    $("close").onclick=async()=>{
      if (await confirm(t("所有成员将断开，讨论记录会被清除。","Disconnect all members and clear the transcript?"),t("结束讨论？","End discussion?"),true,t("结束","End"))) {
        if(await act("close")) {
          plan(false);
          $("progress").open=false;
          $("limit").value=12;
          $("objective").value=$("topic").value=$("message").value=$("agent").value=$("role").value="";
          $("room").classList.remove("talk-show-side");
          $("members").setAttribute("aria-expanded","false");
          $("members").textContent=t("成员","People");
        }
      }
    };
    const plan=open=>{
      $("plan").hidden=!open;
      $("goal").setAttribute("aria-expanded",String(open));
      $("compose").hidden=open;
      if(open){
        $("objective").value=$("objective").value||state.goal?.objective||state.topic;
        $("limit").value=Math.max(Number($("limit").min),Number($("limit").value)||12);
        $("objective").focus();
        $("objective").select();
      }
    };
    $("goal").onclick=()=>plan(true);
    $("dismiss").onclick=()=>plan(false);
    $("plan").onkeydown=e=>{if(e.key==="Escape")plan(false);};
    $("plan").onsubmit=async e=>{
      e.preventDefault();
      if(await act("goal",{objective:$("objective").value.trim(),limit:Number($("limit").value)})){
        plan(false);
        $("progress").open=true;
        $("message").focus();
      }
    };
    $("round").onclick=()=>act(state.speaker?"stop":"round");
  }

  const caption = member => ({
    host:t("主持人","Host"), human:t("参与者","Guest"), agent:member.goals?t("外部 Agent · 可协作","External · Goals enabled"):t("外部 Agent","External agent"),
    model:providers.find(p=>p.id===member.provider)?.model || t("内置 Agent","Model agent"),
  })[member.kind];
  function avatar(m) {
    const a=node("span","talk-avatar",Array.from(m.name)[0].toUpperCase());
    a.dataset.color=m.kind==="host"?0:1+((m.id||m.author)%5);
    return a;
  }
  function button(text,action,disabled,label) {
    const b=node("button","talk-tool",text);
    b.type="button";
    b.onclick=action;
    b.disabled=!!disabled;
    b.title=label;
    b.setAttribute("aria-label",label);
    return b;
  }
  function progress() {
    const {members,goal:g,speaker}=state;
    const team=members.filter(m=>m.kind==="model"||m.goals);
    $("goal").hidden=!!speaker;
    $("team").textContent=team.length<2?t("请先添加至少两位内置或已开启目标协作的外部 Agent。","Add at least two built-in or opted-in external agents."):t("参与协作 · ","Participants · ")+team.map(m=>m.name).join("、");
    $("start").disabled=team.length<2 || !!speaker;
    $("limit").min=Math.max(2,team.length);
    $("progress").hidden=!g;
    if(!g)return;
    const labels={
      running:["目标协作中","Working toward goal"],consensus:["已达成共识","Consensus reached"],
      limit:["已达上限，未达成共识","Limit reached without consensus"],stopped:["协作已停止","Stopped"],
      left:["参与者离开，协作已停止","Participant left"],timeout:["外部 Agent 响应超时","External agent timed out"],
      error:["模型调用失败，协作已停止","Model request failed"]
    };
    $("progress-title").textContent=t(...labels[g.status])+" · "+g.turn+"/"+g.limit+t(" 次发言"," turns")+" · "+g.approvals.length+"/"+g.team.length+t(" 认可"," approvals");
    $("objective-view").textContent=t("目标 · ","Goal · ")+g.objective;
    $("proposal").hidden=!g.proposal;
    $("proposal").textContent=g.proposal?(g.status==="consensus"?t("共识方案 · ","Agreed plan · "):t("候选方案 · ","Proposal · "))+g.proposal:"";
  }
  function roster() {
    if (!state) return;
    const {members,speaker}=state;
    progress();
    $("count").textContent=t("讨论成员","People")+" · "+members.length;
    $("list").replaceChildren(...members.map(m=>{
      const row=node("div","talk-person","");
      const info=node("div","talk-person-info","");
      info.append(node("b","",m.name),node("small","",caption(m)));
      info.title=[m.name,caption(m),m.role].filter(Boolean).join("\n");
      row.append(avatar(m),info);
      if(m.kind==="model")row.append(button(t("发言","Ask"),()=>act("round",{id:m.id}),speaker,t("请其发言","Ask to speak")+" · "+m.name));
      row.append(button("✎",async()=>{
        const value=await ask(t("成员名字","Display name"),m.name,t("重命名","Rename"));
        if (value!==null && await act("rename",{id:m.id,name:value}) && m.kind==="host") {
          $("name").value=value.trim();
          localStorage.setItem("kdock_talk_name",value.trim());
        }
      },speaker,t("重命名","Rename")+" · "+m.name));
      if (m.kind!=="host") row.append(button("×",async()=>{
        const text=m.kind==="model"?m.name:t("移除后会重置邀请链接。","Removing this member also resets the invite.");
        if(await confirm(text,t("移除成员","Remove member")+" · "+m.name,true,t("移除","Remove")))await act("remove",{id:m.id});
      },speaker,t("移除","Remove")+" · "+m.name));
      return row;
    }));
    const hasModels=members.some(m=>m.kind==="model");
    $("round").textContent=speaker?t("停止本轮","Stop round"):t("讨论一轮","Run one round");
    $("round").disabled=!speaker && !hasModels;
    if(state.goal?.status==="running")$("round").textContent=t("停止协作","Stop goal");
    $("round").title=t("每个内置 Agent 按顺序发言一次","Each model agent speaks once, in order");
    if(speaker)$("round").title=$("round").textContent;
    $("add-button").disabled=!!speaker || !providers.length;
    const who=members.find(m=>m.id===speaker);
    const failure=state.errors?.length?t("未能回复，请检查模型配置 · ","Check model configuration · ")+state.errors.join(", "):"";
    $("activity").textContent=who?who.name+t(" 正在思考…"," is thinking…"):failure;
    $("activity").hidden=!$("activity").textContent;
  }
  function paint(data) {
    if(data?.unchanged)return;
    $("lobby").hidden=!!data;
    $("room").hidden=!data;
    const feed=$("feed");
    if(!data) {
      state=null;
      feed.replaceChildren();
      $("list").replaceChildren();
      $("heading").textContent="";
      return;
    }
    const tail=feed.scrollHeight-feed.scrollTop-feed.clientHeight<80;
    const renamed=state?.members.some(m=>data.members.some(n=>n.id===m.id && n.name!==m.name));
    if(!state || renamed)feed.replaceChildren();
    const posts=[...(state?.messages||[]),...data.messages].slice(-500);
    state={...data,messages:posts};
    $("heading").textContent=data.topic;
    $("heading").title=data.topic;
    roster();
    if (!posts.length) {
      feed.replaceChildren(node("p","talk-empty",t("先说说你的想法，或邀请成员一起讨论。","Share an idea or invite someone to join.")));
    } else {
      feed.querySelector(".talk-empty")?.remove();
      for(const msg of renamed?posts:data.messages) {
        const member=data.members.find(m=>m.id===msg.author) || {...msg,id:msg.author};
        msg.name=member.name;
        const row=node("article","talk-post","");
        const body=node("div","talk-body","");
        const stamp=new Date(msg.time).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"});
        const head=node("div","talk-author","");
        head.append(node("b","",member.name),node("small","",caption(member)+" · "+stamp));
        if(msg.decision) {
          const action={discuss:["讨论","Discuss"],propose:["提案","Proposal"],agree:["认可","Approved"]}[msg.decision];
          const peer=data.members.find(m=>m.id===msg.next);
          if(action)head.append(node("small","talk-decision",t(...action)+(peer?" → "+peer.name:"")));
        }
        body.append(head,node("p","",msg.text));
        row.append(avatar(member),body);
        feed.append(row);
      }
      while(feed.children.length>500)feed.firstChild.remove();
    }
    if(tail || data.messages.some(m=>m.kind==="host"))feed.scrollTop=feed.scrollHeight;
  }

  // Keep incremental reads and local mutations ordered across slow IPC.
  let queue=Promise.resolve();
  function act(op,params={}) {
    const job=queue.then(async()=>{
      const data=await request(op,{...params,after:state?.last||0,revision:state?.revision});
      paint(data);
      return true;
    }).catch(error=>{warn(error);return false;});
    queue=job;
    return job;
  }
  async function refreshProfiles() {
    try {
      const config=await invoke("agent_config_get");
      providers=config?.providers || [];
      const list=$("model"),selected=list.value||config?.activeId;
      list.replaceChildren(...providers.map(p=>new Option(p.name+" · "+p.model,p.id)));
      if (!providers.length)list.add(new Option(t("请先配置模型","Configure a model first"),""));
      if (providers.some(p=>p.id===selected))list.value=selected;
      $("config").hidden=!!providers.length;
      roster();
    } catch {warn("profile");}
  }
  return {
    async show(){
      if(root.hidden)return;
      if(language!==english()) {render();state=null;}
      await Promise.all([refreshProfiles(),act("read")]);
      clearInterval(timer);
      timer=setInterval(async()=>{
        if(root.hidden){clearInterval(timer);return;}
        if(!state || pending || document.hidden)return;
        pending=true;
        await act("read");
        pending=false;
      },900);
    }
  };
}
