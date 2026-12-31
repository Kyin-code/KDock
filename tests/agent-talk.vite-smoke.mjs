import assert from "node:assert/strict";
import {existsSync} from "node:fs";
import {createServer} from "vite";
import {chromium} from "playwright-core";
import {mockDesktop} from "./mock-desktop.mjs";

const executablePath=["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe","C:/Program Files/Microsoft/Edge/Application/msedge.exe"].find(existsSync);
const browser=await chromium.launch({headless:true,executablePath});
let server;
async function guestTest(invite){
  const page=await browser.newPage({viewport:{width:390,height:780},locale:"zh-CN"});
  page.setDefaultTimeout(8000);
  const info=await (await fetch(invite)).json();
  assert.equal(info.service,"KDock Agent Talk");
  assert.match(info.worktree,/dedicated Git worktree and branch/);
  const {api,token}=await (await fetch(invite,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(info.body)})).json();
  assert.ok(token);
  const headers={Authorization:"Bearer "+token,"Content-Type":"application/json"};
  await page.goto(invite);
  await page.fill("#name","同事");
  await page.click("#join button");
  await page.waitForSelector("#chat:visible");
  await page.fill("#text","先给一个建议");
  await page.press("#text","Enter");
  await page.getByText("先给一个建议").waitFor();
  const idle=await (await fetch(api,{headers})).json();
  assert.equal(idle.messages.length,0);
  assert.equal(idle.policy.worktree,info.worktree);
  await page.locator("#people button").getByText("@Reviewer",{exact:true}).click();
  await page.keyboard.insertText("先给一个建议");
  await page.press("#text","Enter");
  await page.locator("#feed mark").getByText("@Reviewer").waitFor();
  const data=await (await fetch(api,{headers})).json();
  assert.equal(data.messages[0].name,"同事");
  assert.equal(data.messages[0].text,"@Reviewer 先给一个建议");
  assert.equal(data.messages[0].mentionedMe,true);
  const sent=await fetch(api,{method:"POST",headers,body:JSON.stringify({action:"send",text:"<b>review</b>"})});
  assert.equal(sent.status,200);
  await page.getByText("<b>review</b>").waitFor();
  assert.equal(await page.locator("#feed b").count(),0);
  assert.ok(await page.evaluate(()=>document.body.scrollWidth<=innerWidth));
  await page.locator("#people button").getByText("@Host",{exact:true}).click();
  assert.equal(await page.inputValue("#text"),"@Host ");
  await page.press("#text","Enter");
  await page.locator("#feed mark").getByText("@Host").waitFor();
  const directed=await (await fetch(api,{headers})).json();
  assert.ok(!directed.messages.some(m=>m.text==="@Host"));
  await page.click("#leave");
  await page.waitForSelector("#join:visible");
  const after=await (await fetch(api,{headers})).json();
  assert.equal(after.members.length,2);
  console.log("Guest browser and external HTTP agent exchanged posts on loopback");
}

async function hostTest(lang){
  const page=await browser.newPage({viewport:{width:1300,height:840},locale:lang,reducedMotion:"reduce"});
  const scene=lang==="en"?"whale":"summer";
  await mockDesktop(page,{mode:lang==="en"?"dark":"light",scene:{id:scene,glass:60}},lang);
  page.setDefaultTimeout(10000);
  const errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  await page.addInitScript(()=>{
    const b=window.__TAURI_INTERNALS__,invoke=b.invoke;
    const rooms=new Map();
    let selected=null, next=0;
    window.savedRooms=rooms;
    window.actions=[];
    window.directCalls=[];
    const now=Date.now;
    Date.now=()=>now()+(window.clockOffset||0);
    Object.defineProperty(navigator,"clipboard",{value:{writeText:async text=>{
      if(window.blockCopy){window.blockCopy=false;throw Error("Denied");}
      window.copy=text;
    }}});
    b.invoke=async(cmd,args)=>{
      if(cmd==="agent_config_get"){
        const config=await invoke.call(b,cmd,args);
        return {...config,providers:[{id:"local",name:"Local",model:"Demo"}],activeId:"local"};
      }
      if(cmd!=="agent_talk")return invoke.call(b,cmd,args);
      const r=args.request;
      window.actions.push(r.op);
      if(r.op==="list")return {rooms:[...rooms.values()].map(({roomId,topic,members,last,project,archived})=>({roomId,topic,count:members.length,last,project,archived})),selected};
      if(r.op==="create"){
        const id="room-"+(++next);
        const sibling=r.project&&[...rooms.values()].find(x=>x.project===r.project);
        rooms.set(id,{roomId:id,topic:r.topic,members:[{name:r.name,id:1,kind:"host"}],revision:1,messages:[],last:0,errors:[],project:r.project,memory:sibling?.memory||"",memoryVersion:sibling?.memoryVersion||0});
        selected=id;
      }
      if(r.op!=="create" && !r.roomId)throw Error("roomId required");
      const room=rooms.get(r.roomId||selected);
      if(!room)throw Error("Unknown room");
      if(r.op==="open"){
        selected=room.roomId;
        room.archived=false;
      }
      if(r.op==="close"){
        room.archived=true;
        if(selected===room.roomId)selected=null;
        return null;
      }
      if(r.op==="delete"){
        if(!room.archived)throw Error("not archived");
        rooms.delete(r.roomId);
        return null;
      }
      if(r.op==="history"){
        const messages=room.messages.filter(m=>m.id<r.before).slice(-100);
        return structuredClone({messages,historyBefore:messages[0]?.id>1?messages[0].id:0});
      }
      if(r.op==="memory"){
        if(window.otherSaved){
          window.otherSaved=false;
          room.memory="Newer content";
          room.memoryVersion++;
          room.revision++;
        }
        if(r.memoryVersion!==room.memoryVersion)throw "memoryConflict";
        for(const target of rooms.values())if(target===room||target.project&&target.project===room.project){
          target.memory=r.text;target.memoryVersion++;target.revision++;
        }
      }
      if(r.op==="note")room.members.find(m=>m.id===r.id).note=r.text;
      if(r.op==="invite")return "mock-invitation";
      if(r.op==="agentJoinLink"){
        room.joinGen=room.joinGen||1;
        return "http://127.0.0.1:4242/join-agent/shared-"+room.joinGen;
      }
      if(r.op==="rotateAgentJoin"){
        room.joinGen=(room.joinGen||1)+1;
      }
      if(r.op==="requireAuthorization"){
        room.authorizationRequired=Boolean(r.enabled);
      }
      if(r.op==="read" && window.demoAgents){
        window.demoAgents=false;
        room.members.push(
          {name:"Aster",kind:"agent",id:4,tasks:true,goals:true,direct:true,waiting:true,status:"waiting",worktree:"D:/Demo/.worktrees/ui",leaseCount:1,leasePaths:["src/agent-talk.js"]},
          {name:"Test CLI",kind:"agent",id:5,tasks:true,authError:true,status:"blocked"}
        );
        room.authorizations=[
          {memberId:4,name:"Aster",online:true,taskOnly:false,access:"focused",version:1,required:false,authorization:null},
          {memberId:5,name:"Test CLI",online:true,taskOnly:true,access:"focused",version:0,required:false,authorization:null}
        ];
        room.revision++;
      }
      if(r.op==="read" && r.revision===room.revision && !(room.speaker && window.finishGoal))return {unchanged:true};
      if(r.op==="add")room.members.push({...r,kind:"model",id:room.members.length+1});
      if(r.op==="rename")room.members.find(m=>m.id===r.id).name=r.name;
      if(r.op==="remove"){
        const m=room.members.find(m=>m.id===r.id);
        if(m.kind==="agent")room.removals=[{name:m.name,id:m.id,status:"revoked"},...(room.removals||[])];
        room.members=room.members.filter(m=>m.id!==r.id);
        if(room.reporter===r.id)room.reporter=null;
      }
      if(r.op==="access")room.members.find(m=>m.id===r.id).access=r.access;
      if(r.op==="reporter")room.reporter=r.id||null;
      const post=(m,text)=>room.messages.push({name:m.name,kind:m.kind,id:++room.last,author:m.id,time:Date.now(),text});
      if(r.op==="createGroup"){
        room.groups=[{id:1,name:r.name,members:[1,...r.targets],archived:false}];
      }
      if(r.op==="groupMembers")room.groups[0].members=[1,...r.targets];
      if(r.op==="archiveGroup")room.groups[0].archived=true;
      if(r.op==="resource")return {offset:0,size:4,data:"dGVzdA==",nextOffset:null};
      if(r.op==="share"){
        if(r.data!=="dGVzdA==")throw "resource";
        post(room.members[0],r.text||"📎");
        Object.assign(room.messages.at(-1),{groupId:r.groupId,resource:{name:r.name,size:4,messageId:room.last}});
      }
      if(r.op==="summary"){
        assertReporter();
        post(room.members[0],r.text);
        post(room.members[4],"Internal note");
        post(room.members[3],"Summary from lead");
      }
      function assertReporter(){if(r.id!==room.reporter)throw Error("wrong reporter");}
      if(r.resumeId)return "reconnect-"+r.op+"-"+r.resumeId;
      if(r.op==="direct"){
        window.invited=r.name;
        window.directCalls.push({room:r.roomId,name:r.name,previous:r.previousUrl});
        if(window.inviteUsed&&r.previousUrl){window.inviteUsed=false;throw "inviteUsed";}
        return r.previousUrl||"mock-direct-invitation-"+window.directCalls.length;
      }
      if(r.op==="sendAndAsk"){
        window.asked=r.models;
        post(room.members[0],r.text);
        room.messages.at(-1).mentionSpans=[[0,3,2]];
      }
      if(r.op==="mcp")return "mock-private-address";
      if(r.op==="worker")return "// demo";
      if(r.op==="publish"){
        const owners=room.members.filter(m=>r.targets.includes(m.id));
        room.leases=r.files.map(path=>({path,owner:owners[0].id,reserved:true}));
        room.jobs=owners.map((m,i)=>({id:20+i,owner:m.id,name:m.name,status:i?"queued":"working",brief:r.text}));
        post(room.members[0],r.text);
        room.messages.at(-1).assignments=room.jobs;
      }
      if(r.op==="cancelTask"){
        room.jobs.find(j=>j.id===r.id).status="cancelled";
        room.leases=[];
      }
      if(r.op==="send"){
        post(room.members[0],r.text);
        room.messages.at(-1).groupId=r.groupId;
        window.lastPost=r;
      }
      if(r.op==="round")for(const m of room.members.filter(m=>m.kind==="model"&&(!r.id||r.id===m.id)))post(m,m.role);
      if(r.op==="goal"){
        if(r.limit!==6)throw Error("Unexpected goal turn limit");
        room.speaker=2;
        room.goal={objective:r.objective,team:[2,3],limit:r.limit,turn:1,approvals:[],status:"running"};
      }
      if(r.op==="stop"){
        room.speaker=null;
        room.goal.status="stopped";
      }
      if(r.op==="read" && room.speaker && window.finishGoal){
        room.speaker=null;
        const proposal="先识别可用串口，再预览参数。用首次连接成功率验证。";
        room.goal={...room.goal,turn:2,approvals:[2,3],status:"consensus",proposal};
        post(room.members[1],proposal);
        Object.assign(room.messages.at(-1),{decision:"propose",next:3});
        post(room.members[2],"同意。预览可以帮助发现参数错误。");
        room.messages.at(-1).decision="agree";
      }
      room.revision++;
      const messages=room.messages.filter(m=>m.id>(r.after||0)).slice(-500);
      return structuredClone({...room,messages,historyBefore:messages[0]?.id>1?messages[0].id:0});
    };
  });
  await page.goto("http://127.0.0.1:"+server.httpServer.address().port+"/",{timeout:60000});
  await page.waitForFunction(()=>window.__xferTabs,undefined,{timeout:30000});
  await page.click('[data-tab="talk"].navitem');
  await page.waitForSelector("#talk-create:visible");
  assert.equal(await page.locator(".navitem[data-tab=agent].active").count(),0);
  if(process.env.KDOCK_TALK_SHOT)await page.screenshot({path:process.env.KDOCK_TALK_SHOT+"-lobby-"+lang+".png"});
  await page.fill("#talk-topic","让第一次串口调试更简单");
  await page.fill("#talk-name","星河");
  await page.fill("#talk-project","D:/Demo");
  await page.click("#talk-create-submit");
  await page.waitForSelector("#talk-side:visible");
  await page.waitForSelector('html[data-scene="'+scene+'"] #kd-scene');
  const surfaces=await page.evaluate(()=>{
    const root=document.documentElement,style=root.style,oldGlass=root.dataset.glass,oldSurf=style.getPropertyValue("--glass-surf");
    const read=()=>["talk-shelf","talk-side"].map(id=>{
      const s=getComputedStyle(document.getElementById(id));return [s.backgroundColor,s.backdropFilter];
    });
    const scene=read();
    style.setProperty("--glass-surf","33%");
    const custom=read();
    root.dataset.glass="0";
    const solid=read();
    root.dataset.glass=oldGlass;
    style.setProperty("--glass-surf",oldSurf);
    return {scene,custom,solid};
  });
  for(const i of [0,1]){
    assert.match(surfaces.scene[i][1],/blur/);
    assert.notEqual(surfaces.scene[i][0],surfaces.custom[i][0]);
    assert.notEqual(surfaces.scene[i][0],surfaces.solid[i][0]);
    assert.equal(surfaces.solid[i][1],"none");
  }
  await page.click("#talk-add-fold > summary");
  for(const [name,idea] of [["小满","先自动识别可用串口，再显示设备名称，减少第一次配置时的猜测。"],["晴川","可以增加连接前预览，列出波特率和校验位，帮助新用户核对。"]]){
    await page.fill("#talk-agent",name);
    await page.fill("#talk-role",idea);
    await page.click("#talk-add-button");
    await page.locator("#talk-list").getByText(name).waitFor();
  }
  await page.click("#talk-add-fold > summary");
  await page.fill("#talk-message","如果只改一个地方，你们会先做什么？");
  await page.press("#talk-message","Enter");
  await page.click("#talk-round");
  await page.waitForSelector(".talk-post:nth-child(3)");
  // V5 REQ-06: Invite Agent & Guest link live inside #talk-invite-dialog
  await page.click("#talk-open-invite");
  await page.waitForSelector("#talk-invite-dialog[open]");
  assert.ok(await page.locator("#talk-invite-name").evaluate(el=>document.activeElement===el&&el.selectionEnd===el.value.length));
  await page.click("#talk-invite");
  assert.equal(await page.evaluate(()=>window.copy),"mock-invitation");
  await page.click("#talk-invite-done");
  await page.waitForSelector("#talk-invite-dialog", { state: "hidden" });
  // V5 #359: member rows expose only status dot + @ + ⋯ (no direct rename/exit misclick buttons);
  // rename runs via ⋯ menu -> compact inline rename (IME composing ignored, Escape cancels, Enter commits).
  assert.equal(await page.locator(".talk-person").nth(1).getByText("✎").count(), 0, "Rename button must live inside ⋯ menu");
  assert.equal(await page.locator(".talk-person").nth(1).getByText(lang==="zh"?"请离":"Exit",{exact:true}).count(), 0, "Disconnect button must live inside ⋯ menu");
  await page.locator(".talk-person").nth(1).locator(".talk-row-more").click();
  await page.waitForSelector('#talk-member-menu[open][data-overlay-engine="viewport-overlay"]');
  await page.click('#talk-member-menu [data-action="rename"]');
  const inlineInput=page.locator(".talk-inline-rename");
  await inlineInput.waitFor();
  await inlineInput.fill("不应保存");
  await inlineInput.evaluate(el=>{
    el.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",isComposing:true,bubbles:true,cancelable:true}));
  });
  assert.equal(await inlineInput.isVisible(),true,"IME composing Enter must not commit inline rename");
  assert.ok(!await page.evaluate(()=>window.actions.includes("rename")),"IME composing Enter must not call rename");
  await inlineInput.press("Escape");
  await inlineInput.waitFor({state:"hidden"});
  assert.ok(!await page.evaluate(()=>window.actions.includes("rename")),"Escape must cancel inline rename without calling rename");
  await page.locator(".talk-person").nth(1).locator(".talk-row-more").click();
  await page.waitForSelector("#talk-member-menu[open]");
  await page.click('#talk-member-menu [data-action="rename"]');
  await inlineInput.waitFor();
  await inlineInput.fill("言夏");
  await inlineInput.press("Enter");
  await page.locator("#talk-feed").getByText("言夏").waitFor();

  // V4 Wave 2: default-collapsed reversible authorization gate + multi-agent join link & rotation
  assert.equal(await page.locator("#talk-auth-fold").evaluate(el=>el.open),false,"#talk-auth-fold must start collapsed");
  assert.equal(await page.getAttribute("#talk-auth-req-badge","data-required"),"false");
  assert.equal(await page.isVisible("#talk-auth-status"),false,"Optional mode should not prompt every member");
  await page.click("#talk-auth-fold > summary");
  assert.equal(await page.locator("#talk-auth-fold").evaluate(el=>el.open),true);
  await page.click("#talk-auth-require-btn");
  await page.click("#ag-dlg-ok");
  await page.waitForFunction(()=>document.getElementById("talk-auth-req-badge")?.dataset.required==="true");
  assert.equal(await page.isVisible("#talk-auth-status"),true,"Strict mode should expose batch grants");
  assert.equal(await page.isDisabled("#talk-auth-require-btn"),false,"Auth gate toggle must remain enabled to turn OFF");
  await page.click("#talk-auth-require-btn");
  await page.click("#ag-dlg-ok");
  await page.waitForFunction(()=>document.getElementById("talk-auth-req-badge")?.dataset.required==="false");
  assert.equal(await page.isVisible("#talk-auth-status"),false);
  await page.click("#talk-auth-fold > summary");

  await page.click("#talk-open-invite");
  await page.waitForSelector("#talk-invite-dialog[open]");
  await page.click("#talk-join-link");
  await page.waitForFunction(()=>String(window.copy||"").includes("/join-agent/shared-1"));
  const sharedPrompt1=await page.evaluate(()=>window.copy);
  assert.ok(sharedPrompt1.includes('"action":"join"')&&sharedPrompt1.includes("POST")&&sharedPrompt1.includes("name")&&sharedPrompt1.includes("endpoint"));
  await page.click("#talk-join-rotate");
  await page.waitForFunction(()=>window.actions.includes("rotateAgentJoin"));
  await page.click("#talk-join-link");
  await page.waitForFunction(()=>String(window.copy||"").includes("/join-agent/shared-2"));
  await page.click("#talk-invite-done");

  // V4 Wave 2: 4-mode zero-latency stream filter (all / mentions / host / alerts)
  assert.equal(await page.locator(".talk-post").count(),3);
  await page.click('#talk-stream-filter [data-stream-filter="host"]');
  assert.equal(await page.locator(".talk-post:not(.talk-stream-hidden)").count(),1);
  assert.equal(await page.locator(".talk-post").count(),3,"Stream filter must not delete posts");
  await page.click('#talk-stream-filter [data-stream-filter="alerts"]');
  assert.equal(await page.locator(".talk-post:not(.talk-stream-hidden)").count(),0);
  await page.waitForSelector("#talk-filter-empty:visible");
  await page.click('#talk-stream-filter [data-stream-filter="all"]');
  assert.equal(await page.locator(".talk-post:not(.talk-stream-hidden)").count(),3);
  assert.equal(await page.locator("#talk-filter-empty").isVisible(),false);
  await page.click(".navitem[data-tab=link]");
  await page.click(".navitem[data-tab=talk]");
  await page.waitForSelector("#talk-room:visible");
  assert.equal(await page.locator(".talk-post").count(),3);
  if(process.env.KDOCK_TALK_SHOT)await page.screenshot({path:process.env.KDOCK_TALK_SHOT+"-room-"+lang+".png"});
  await page.click("#talk-goal");
  await page.fill("#talk-objective","给出一个改进方案和可量化的验证方式");
  await page.fill("#talk-limit","6");
  await page.click("#talk-start");
  await page.getByText(lang==="en"?"Stop goal":"停止协作",{exact:true}).waitFor();
  await page.click("#talk-round");
  await page.locator("#talk-progress-title").filter({hasText:lang==="en"?"Stopped":"已停止"}).waitFor();
  await page.click("#talk-goal");
  await page.click("#talk-start");
  await page.evaluate(()=>window.finishGoal=true);
  await page.locator("#talk-progress-title").filter({hasText:lang==="en"?"Consensus":"已达成共识"}).waitFor();
  assert.match(await page.innerText("#talk-proposal"),/连接成功率/);
  assert.match(await page.locator(".talk-decision").first().innerText(),/晴川/);
  if(process.env.KDOCK_TALK_SHOT)await page.screenshot({path:process.env.KDOCK_TALK_SHOT+"-goal-"+lang+".png"});
  await page.click("#talk-open-invite");
  await page.waitForSelector("#talk-invite-dialog[open]");
  await page.click(".talk-mcp summary");
  await page.click("#talk-mcp");
  assert.equal(await page.evaluate(()=>window.copy),"mock-private-address");
  assert.match(await page.innerText("#talk-mcp-status"),/已复制专属 MCP 地址|Private MCP URL copied/);
  await page.evaluate(()=>window.blockCopy=true);
  await page.click("#talk-mcp-prompt");
  assert.match(await page.innerText("#talk-mcp-status"),/无法写入剪贴板|Could not write/);
  await page.click("#talk-mcp-prompt");
  assert.match(await page.innerText("#talk-mcp-status"),/已复制待命提示词|Prompt copied/);
  const prompt=await page.evaluate(()=>window.copy);
  assert.ok(prompt.includes("talk_join")&&prompt.includes("talk_wait")&&prompt.includes("talk_task")&&!prompt.includes("mock-private-address"));
  const initial=await page.inputValue("#talk-invite-name");
  assert.ok(initial.length);
  await page.click("#talk-suggest");
  assert.notEqual(await page.inputValue("#talk-invite-name"),initial);
  await page.locator("#talk-roles button").first().click();
  const frontend=lang==="zh"?"前端":"Frontend";
  assert.equal(await page.inputValue("#talk-invite-name"),frontend);
  const firstTitle=text=>JSON.parse(text.split("\n",1)[0]);
  assert.equal(await page.textContent("#talk-chat-title"),frontend+" · KDock");
  await page.click("#talk-copy-title");
  assert.equal(await page.evaluate(()=>window.copy),frontend+" · KDock");
  assert.equal(await page.evaluate(()=>window.directCalls.length),0);
  const inviteColor=()=>page.locator("#talk-invite-status").evaluate(el=>getComputedStyle(el).color);
  const pendingColor=await inviteColor();
  await page.click("#talk-agent-invite");
  assert.equal(await page.evaluate(()=>window.invited),frontend);
  assert.equal(await page.inputValue("#talk-invite-name"),frontend);
  assert.equal(await page.getAttribute("#talk-roles button:first-child","aria-pressed"),"true");
  const status=page.locator("#talk-invite-status");
  assert.ok((await status.innerText()).includes(frontend));
  assert.match(await status.innerText(),/已复制|Invite copied/);
  const copiedColor=await inviteColor();
  assert.notEqual(copiedColor,pendingColor);
  const instructions=await page.evaluate(()=>window.copy);
  assert.equal(firstTitle(instructions),frontend+" · KDock");
  assert.ok(instructions.includes("set_thread_title")&&!instructions.includes("threadId"));
  assert.ok(instructions.includes('"action":"join"')&&instructions.includes('"action":"wait"')&&instructions.endsWith("mock-direct-invitation-1"));
  assert.ok(instructions.includes("myName")&&instructions.includes("mentionedMe"));
  assert.ok(instructions.includes("UTF8.GetBytes")&&instructions.includes("application/json; charset=utf-8"));
  assert.ok(instructions.includes('"greeting":"'+(lang==="zh"?"zh-CN":"en")+'"'));
  // Recopy only after the server verifies the ticket is still unbound.
  await page.click("#talk-agent-invite");
  assert.equal(await page.evaluate(()=>window.directCalls.at(-1).previous),"mock-direct-invitation-1");
  assert.equal(await page.evaluate(()=>window.copy),instructions);
  await page.click("#talk-suggest");
  assert.notEqual(await page.inputValue("#talk-invite-name"),frontend);
  assert.doesNotMatch(await status.innerText(),/已复制|Invite copied/);
  await page.fill("#talk-invite-name","线路检查员");
  await page.evaluate(()=>window.blockCopy=true);
  await page.click("#talk-agent-invite");
  assert.equal(await page.inputValue("#talk-invite-name"),"线路检查员");
  assert.match(await status.innerText(),/无法写入剪贴板|Could not write/);
  const errorColor=await inviteColor();
  assert.notEqual(errorColor,copiedColor);
  assert.notEqual(errorColor,pendingColor);
  await page.click("#talk-agent-invite");
  assert.match(await status.innerText(),/线路检查员/);
  assert.equal(await page.evaluate(()=>window.directCalls.at(-1).previous),"mock-direct-invitation-3");
  const inspectorInvite=await page.evaluate(()=>window.copy);
  await page.locator("#talk-roles button").first().click();
  await page.evaluate(()=>window.inviteUsed=true);
  await page.click("#talk-agent-invite");
  assert.equal(await page.evaluate(()=>window.copy),inspectorInvite);
  assert.match(await status.innerText(),/邀请已使用或失效|invite was used/);
  await page.fill("#talk-invite-name","线路检查员");
  await page.evaluate(()=>window.clockOffset=901000);
  await status.filter({hasText:/已过期|Invite expired/}).waitFor();
  await page.click("#talk-agent-invite");
  assert.equal(await page.evaluate(()=>window.directCalls.at(-1).previous),undefined);
  assert.ok(!await page.evaluate(()=>document.body.textContent.includes("mock-direct-invitation")||JSON.stringify(localStorage).includes("mock-direct-invitation")));
  await page.click(".talk-extra-tools summary");
  await page.click("#talk-rotate");
  assert.doesNotMatch(await status.innerText(),/已复制|Invite copied/);
  await page.click("#talk-agent-invite");
  assert.equal(await page.evaluate(()=>window.directCalls.at(-1).previous),undefined);
  const originalRoomInvite=await page.evaluate(()=>window.copy);
  if(process.env.KDOCK_TALK_SHOT)await page.screenshot({path:process.env.KDOCK_TALK_SHOT+"-invite-"+lang+".png"});
  // Each chat gets its own first line, even when all three use the same protocol.
  const titles=[];
  const roles=await page.locator("#talk-roles button").all();
  for(const role of roles.slice(0,3)){
    await role.click();
    await page.click("#talk-agent-invite");
    const title=firstTitle(await page.evaluate(()=>window.copy));
    assert.equal(title,(await role.textContent())+" · KDock");
    assert.equal(await page.textContent("#talk-chat-title"),title);
    titles.push(title);
  }
  assert.equal(new Set(titles).size,3);
  const custom='QA "A" <team>\u2028beta';
  await page.fill("#talk-invite-name",custom);
  await page.click("#talk-agent-invite");
  const customInvite=await page.evaluate(()=>window.copy);
  assert.equal(firstTitle(customInvite),'QA "A" <team> beta · KDock');
  assert.ok(!customInvite.includes("\u2028"));
  await page.fill("#talk-invite-name",custom.toLowerCase());
  assert.equal(await page.textContent("#talk-chat-title"),firstTitle(customInvite));
  await page.click("#talk-agent-invite");
  assert.equal(await page.evaluate(()=>window.copy),customInvite);
  await page.evaluate(()=>window.blockCopy=true);
  await page.click("#talk-copy-title");
  assert.equal(await page.evaluate(()=>window.copy),customInvite);
  await page.fill("#talk-invite-name","A".repeat(32));
  assert.ok(await page.locator(".talk-title-preview").evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await page.fill("#talk-invite-name","");
  assert.ok(await page.isDisabled("#talk-copy-title"));
  await page.fill("#talk-invite-name","线路检查员");
  await page.click(".talk-mcp summary");
  const download=page.waitForEvent("download");
  await page.click("#talk-worker");
  assert.equal((await download).suggestedFilename(),"talk-worker.mjs");
  await page.click("#talk-invite-done");
  await page.click("#talk-at");
  assert.equal(await page.locator("#talk-options [role=option]").count(),3);
  await page.press("#talk-message","ArrowDown");
  await page.press("#talk-message","Tab");
  assert.equal(await page.inputValue("#talk-message"),"@晴川 ");
  await page.fill("#talk-message","@言");
  await page.press("#talk-message","Enter");
  assert.equal(await page.inputValue("#talk-message"),"@言夏 ");
  await page.click("#talk-task");
  assert.equal(await page.locator("#talk-targets input:checked").count(),1);
  assert.equal(await page.locator("#talk-targets input:checked").getAttribute("value"),"2");
  await page.click("#talk-discard");
  await page.fill("#talk-message","@言夏 进度如何？");
  await page.press("#talk-message","Enter");
  await page.click("#ag-dlg-ok");
  await page.locator("#talk-feed mark").getByText("@言夏").waitFor();
  assert.deepEqual(await page.evaluate(()=>window.asked),[2]);
  await page.fill("#talk-message","demo@example");
  assert.ok(await page.isHidden("#talk-options"));
  await page.fill("#talk-message","@");
  await page.press("#talk-message","Escape");
  assert.ok(await page.isHidden("#talk-options"));
  await page.fill("#talk-message","");
  await page.locator(".talk-person").nth(1).getByText("@",{exact:true}).click();
  await page.locator(".talk-person").nth(2).getByText("@",{exact:true}).click();
  assert.equal(await page.inputValue("#talk-message"),"@言夏 @晴川 ");
  await page.fill("#talk-message","分别交付一份串口连接失败的排查清单");
  await page.click("#talk-task");
  assert.equal(await page.locator("#talk-targets input").count(),2);
  assert.ok(await page.isDisabled("#talk-publish"));
  for(const check of await page.locator("#talk-targets input").all())await check.check();
  await page.click("#talk-publish");
  await page.waitForSelector(".talk-job:nth-child(2)");
  if(process.env.KDOCK_TALK_SHOT)await page.screenshot({path:process.env.KDOCK_TALK_SHOT+"-tasks-"+lang+".png"});
  await page.locator(".talk-job button").first().click();
  await page.locator(".talk-job").first().filter({hasText:lang==="zh"?"已取消":"Cancelled"}).waitFor();
  await page.locator(".talk-job button").first().click();
  assert.match(await page.inputValue("#talk-brief"),/排查清单/);
  assert.deepEqual(await page.locator("#talk-targets input:checked").evaluateAll(els=>els.map(el=>el.value)),["3"]);
  await page.click("#talk-discard");
  await page.locator(".talk-job button").last().click();
  await page.evaluate(()=>window.demoAgents=true);
  await page.locator("#talk-list").getByText(lang==="zh"?"直连 · 等待消息":"Direct · Waiting").waitFor();
  await page.locator("#talk-list").getByText(lang==="zh"?"CLI 认证失败":"CLI authentication failed").waitFor();
  assert.match(await page.innerText('#talk-active [aria-current="page"] small'),/5 (人|members)/);
  // V2-A1 (#14): left-click on member name inserts @Name and focuses composer;
  // right-click opens unified Top-Layer menu where Copy chat title copies "Aster · KDock".
  const asterTitle = page.locator("#talk-list .talk-member-title").filter({hasText:"Aster"});
  await asterTitle.click();
  assert.equal(await page.inputValue("#talk-message"),"@Aster ");
  await asterTitle.click({button:"right"});
  await page.waitForSelector("#talk-member-menu[open]");
  await page.click('#talk-member-menu [data-action="copyTitle"]');
  await page.waitForFunction(()=>window.copy==="Aster · KDock");
  assert.equal(await page.evaluate(()=>window.copy),"Aster · KDock");
  await page.fill("#talk-message","");
  await page.locator("#talk-side").evaluate(el=>el.scrollTop=0);
  if(process.env.KDOCK_TALK_SHOT)await page.screenshot({path:process.env.KDOCK_TALK_SHOT+"-direct-"+lang+".png"});
  await page.fill("#talk-message","@");
  await page.waitForSelector("#talk-options:visible");
  if(process.env.KDOCK_TALK_SHOT)await page.screenshot({path:process.env.KDOCK_TALK_SHOT+"-picker-"+lang+".png"});
  await page.locator("#talk-options [role=option]").filter({hasText:"Test CLI"}).click();
  assert.equal(await page.inputValue("#talk-message"),"@Test CLI ");
  await page.fill("#talk-message","");
  await page.click("#talk-isolation summary");
  await page.click("#talk-copy-isolation");
  const rules=await page.evaluate(()=>window.copy);
  assert.match(rules,/Git worktree/);
  assert.ok(rules.includes("blocked") && rules.includes("CR"));
  assert.ok(!rules.includes("mock-") && !rules.includes("127.0.0.1"));
  assert.ok(prompt.includes(rules) && instructions.includes(rules));
  for(const text of [prompt,instructions]){
    assert.ok(text.includes("stop=true")&&text.includes("removed_by_host")&&text.includes("403/410"));
  }
  await page.click("#talk-isolation summary");
  await page.selectOption("#talk-reporter","4");
  await page.waitForSelector("#talk-report-bar:visible");
  await page.click("#talk-scopes summary");
  await page.selectOption("#talk-scope-list select[data-member='5']","review");
  await page.waitForSelector("#talk-list .talk-role-note:nth-last-child(1)");
  await page.click("#talk-report-ask");
  await page.getByText("Summary from lead").waitFor();
  const other=page.getByText("Internal note");
  assert.ok(await other.isVisible());
  assert.equal(await page.inputValue("#talk-focus"),"0");
  await page.click("#talk-report-toggle");
  assert.ok(await other.isVisible());
  assert.ok(await other.evaluate(el=>!!el.closest(".talk-condensed")));
  await page.selectOption("#talk-focus","5");
  assert.ok(await other.evaluate(el=>!!el.closest(".talk-following")));
  assert.equal(await page.inputValue("#talk-reporter"),"4");
  await page.click("#talk-report-toggle");
  assert.equal(await page.inputValue("#talk-focus"),"0");
  assert.ok(instructions.includes("contextTag")&&instructions.includes("omitSelf")&&instructions.includes("groupId"));
  await page.fill("#talk-message","main draft");
  await page.click("#talk-group-new");
  await page.fill("#talk-group-name","Review duo");
  await page.check("#talk-group-people input[value='4']");
  await page.click("#talk-group-save");
  await page.waitForFunction(()=>document.querySelector("#talk-channel").value==="1");
  assert.equal(await page.inputValue("#talk-message"),"");
  assert.ok(await other.isHidden());
  assert.ok(await page.locator("#talk-task").isHidden());
  await page.fill("#talk-message","For review only");
  await page.click("#talk-send");
  await page.getByText("For review only").waitFor();
  assert.deepEqual(await page.evaluate(()=>window.lastPost.expectedGroupMembers),[1,4]);
  assert.ok(await page.evaluate(()=>!!window.lastPost.clientMessageId));
  await page.setInputFiles("#talk-file",{name:"资料.txt",mimeType:"text/plain",buffer:Buffer.from("test")});
  await page.click("#talk-send");
  await page.click("#ag-dlg-ok");
  await page.click("#talk-feed .talk-resource");
  assert.match(await page.innerText("#talk-preview-name"),/资料[.]txt/);
  await page.click("#talk-preview-close");
  await page.fill("#talk-message","draft for original members");
  await page.selectOption("#talk-channel","0");
  assert.equal(await page.inputValue("#talk-message"),"main draft");
  assert.ok(await page.getByText("For review only").isHidden());
  assert.ok(await other.isVisible());
  await page.selectOption("#talk-channel","1");
  await page.click("#talk-group-edit");
  await page.check("#talk-group-people input[value='5']");
  await page.click("#talk-group-save");
  await page.click("#talk-send");
  await page.waitForSelector("#ag-dlg-ok");
  await page.keyboard.press("Escape");
  await page.waitForSelector("#ag-dlg-ok",{state:"hidden"});
  assert.equal(await page.inputValue("#talk-message"),"draft for original members");
  await page.selectOption("#talk-channel","0");
  await page.fill("#talk-message","@Aster看一下");
  await page.click("#talk-send");
  await page.waitForSelector('#talk-recipients[data-invalid="true"]');
  assert.ok(await page.isHidden("#ag-dlg-ok"));
  assert.equal(await page.inputValue("#talk-message"),"@Aster看一下");
  await page.fill("#talk-message","@Aster");
  await page.waitForSelector("#talk-options");
  assert.equal(await page.innerText("#talk-recipients"),"@Aster");
  // Count submit events without adding an extra post to this room fixture.
  assert.deepEqual(await page.evaluate(()=>{
    const input=document.querySelector("#talk-message");
    let count=0;
    const handler=e=>{e.preventDefault();e.stopImmediatePropagation();count++;};
    input.form.addEventListener("submit",handler,true);
    const enter=isComposing=>input.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true,isComposing}));
    enter(true);
    const ime=count;
    enter(false);
    input.form.removeEventListener("submit",handler,true);
    return [ime,count];
  }),[0,1]);
  await page.fill("#talk-message","@Aster 负责页面");
  await page.click("#talk-task");
  assert.ok(await page.isVisible("#talk-task-isolation"));
  await page.click("#talk-reserve summary");
  await page.fill("#talk-files","src/main.js\nsrc/index.css");
  await page.click("#talk-publish");
  await page.click("#talk-lock-title");
  assert.equal(await page.locator("#talk-lock-list code").count(),2);
  await page.locator("#talk-list").evaluate(el=>el.parentElement.scrollTop=0);
  // V4 Wave 2 + QA2 #175: real member rows in BOTH solid Paper (light) & solid Nord (dark) palettes >= 4.5 contrast
  const realThemeContrast=await page.evaluate(async()=>{
    const room=window.savedRooms.get("room-1");
    const savedMembers=structuredClone(room.members);
    const savedLeases=structuredClone(room.leases||[]);
    const demo5=[
      {name:"M-Work",kind:"agent",id:41,online:true,status:"working",worktree:"wt-w",leaseCount:1,leasePaths:["src/agent-talk.js"]},
      {name:"M-Wait",kind:"agent",id:42,online:true,status:"waiting"},
      {name:"M-Idle",kind:"agent",id:43,online:true,status:"idle"},
      {name:"M-Blk",kind:"agent",id:44,online:true,status:"blocked"},
      {name:"M-Off",kind:"agent",id:45,online:false,status:"offline"},
    ];
    room.members=[room.members[0],...demo5];
    room.revision++;
    const waitFrame=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
    // Wait for Talk poll to render the 5 real status rows
    const deadline=Date.now()+4000;
    while(Date.now()<deadline){
      if(document.querySelectorAll('#talk-list .talk-status-badge').length>=5)break;
      await new Promise(r=>setTimeout(r,80));
    }
    const toRgb=(css)=>{
      const c=document.createElement("canvas");c.width=c.height=1;
      const ctx=c.getContext("2d");ctx.clearRect(0,0,1,1);ctx.fillStyle=css;ctx.fillRect(0,0,1,1);
      const d=ctx.getImageData(0,0,1,1).data;return [d[0],d[1],d[2],d[3]/255];
    };
    const over=(fg,bg)=>[fg[0]*fg[3]+bg[0]*(1-fg[3]),fg[1]*fg[3]+bg[1]*(1-fg[3]),fg[2]*fg[3]+bg[2]*(1-fg[3]),1];
    const resolveBg=(el)=>{
      const layers=[];let cur=el;
      while(cur&&cur.nodeType===1){
        const c=toRgb(getComputedStyle(cur).backgroundColor);
        if(c[3]>0.001)layers.push(c);
        cur=cur.parentElement;
      }
      const root=toRgb(getComputedStyle(document.documentElement).backgroundColor);
      let acc=root[3]>0.5?[root[0],root[1],root[2],1]:[255,255,255,1];
      for(let i=layers.length-1;i>=0;i--)acc=over(layers[i],acc);
      return acc;
    };
    const lum=([r,g,b])=>{
      const s=[r,g,b].map(v=>{const x=v/255;return x<=0.03928?x/12.92:Math.pow((x+0.055)/1.055,2.4);});
      return 0.2126*s[0]+0.7152*s[1]+0.0722*s[2];
    };
    const ratio=(el)=>{
      const bg=resolveBg(el),fg=over(toRgb(getComputedStyle(el).color),bg);
      const l1=lum(fg),l2=lum(bg);
      return Number(((Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05)).toFixed(2));
    };
    const rootEl=document.documentElement;
    const oldAttrs={
      theme:rootEl.dataset.theme,
      resolved:rootEl.dataset.resolvedTheme,
      preset:rootEl.dataset.preset,
      glass:rootEl.dataset.glass,
      scene:rootEl.dataset.scene,
    };
    const measurePalette=async(mode,preset)=>{
      rootEl.dataset.glass="0";
      rootEl.dataset.scene="none";
      rootEl.dataset.theme=mode;
      rootEl.dataset.resolvedTheme=mode;
      rootEl.dataset.preset=preset;
      await waitFrame();
      const out={};
      for(const st of ["working","waiting","idle","blocked","offline"]){
        const el=document.querySelector(`#talk-list .talk-status-badge[data-status="${st}"]`);
        out[st]=el?ratio(el):0;
      }
      const lockEl=document.querySelector("#talk-list .talk-lock-badge");
      out.lock=lockEl?ratio(lockEl):0;
      return out;
    };
    const paper=await measurePalette("light","paper");
    const nord=await measurePalette("dark","nord");
    const lockEl=document.querySelector("#talk-list .talk-lock-badge");
    const hintEl=document.querySelector("#talk-list .talk-work-hint");
    const meta={
      paper,
      nord,
      lockText:lockEl?.textContent||"",
      lockTitle:lockEl?.dataset?.tip||lockEl?.title||"",
      hintText:hintEl?.textContent||"",
      grantAllWriteEnabled:!(document.getElementById("talk-auth-grant-all-write")?.disabled??true),
    };
    // Restore original room members & scene theme
    for(const [k,v] of Object.entries(oldAttrs)){
      const attr=k==="resolved"?"resolvedTheme":k;
      if(v===undefined)delete rootEl.dataset[attr];
      else rootEl.dataset[attr]=v;
    }
    room.members=savedMembers;
    room.leases=savedLeases;
    room.revision++;
    const restoreDeadline=Date.now()+4000;
    while(Date.now()<restoreDeadline){
      if(document.querySelectorAll('#talk-list .talk-person[data-member-id="4"]').length)break;
      await new Promise(r=>setTimeout(r,80));
    }
    await waitFrame();
    return meta;
  });
  for(const palette of ["paper","nord"]){
    for(const [k,cr] of Object.entries(realThemeContrast[palette])){
      assert.ok(cr>=4.5,`[${lang}] solid ${palette} badge ${k} contrast ${cr} < 4.5`);
    }
  }
  assert.match(realThemeContrast.lockText,/🔒\d+/);
  assert.match(realThemeContrast.lockTitle,/src\/agent-talk\.js/);
  assert.match(realThemeContrast.hintText,/wt:wt-w/);
  assert.equal(realThemeContrast.grantAllWriteEnabled,true,"Grant all write should enable when writable agent exists");
  if(process.env.KDOCK_TALK_SHOT)await page.screenshot({path:process.env.KDOCK_TALK_SHOT+"-coord-"+lang+".png"});
  await page.locator(".talk-job button").first().click();
  await page.waitForSelector("#talk-locks",{state:"hidden"});
  // Keep the input and a readable slice of the conversation on screen with
  // goals, tasks and a reporter active. Exercise KDock's own CSS zoom as well.
  const progress=page.locator("#talk-progress");
  await progress.evaluate(el=>el.open=true);
  const setZoom=scale=>page.locator("#ui-zoom").evaluate((select,value)=>{
    select.value=String(value);
    select.dispatchEvent(new Event("change"));
  },scale);
  for(const [width,height,scale] of [
    [640,480,1],[720,550,1],[900,600,1],[1280,720,1],
    [1920,1080,1],[1920,1080,1.25],[2560,1440,1],[2560,1440,1.4],
    [3440,1440,1],[3840,2160,1],[3840,2160,1.25],[3840,2160,1.6]
  ]){
    await page.setViewportSize({width,height});
    await setZoom(scale);
    const layout=await page.evaluate(async scale=>{
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const box=selector=>document.querySelector(selector).getBoundingClientRect();
      const stage=box(".talk-stage"),compose=box("#talk-compose"),feed=box("#talk-feed");
      return {
        zoom:Number(getComputedStyle(document.querySelector("#ui-root")).zoom),
        feed:feed.height/scale,
        line:box(".talk-body").width/scale,
        sendVisible:box("#talk-send").bottom<=stage.bottom+1&&compose.bottom<=stage.bottom+1,
        centered:Math.abs((feed.left+feed.right)-(compose.left+compose.right))<3,
        overflow:["#talk-room","#talk-compose","#talk-report-bar",".talk-bar",".talk-briefs"].filter(s=>{
          const el=document.querySelector(s);
          return el.scrollWidth>el.clientWidth+1;
        })
      };
    },scale);
    const detail=JSON.stringify({lang,width,height,scale,layout});
    assert.equal(layout.zoom,scale,detail);
    assert.ok(layout.feed>=(height<500?60:90)&&layout.sendVisible,detail);
    assert.ok(layout.line<=1160&&layout.centered,detail);
    assert.deepEqual(layout.overflow,[],detail);
  }
  await setZoom(1);
  await progress.evaluate(el=>el.open=false);
  for(const [width,height] of [[900,600],[720,550]]){
    await page.setViewportSize({width,height});
    if(await page.locator("#talk-members").isVisible()){
      await page.click("#talk-open-invite");
      await page.waitForSelector("#talk-invite-dialog[open]");
      assert.ok(await page.locator("#talk-invite-name").evaluate(el=>document.activeElement===el));
      assert.equal(await page.inputValue("#talk-invite-name"),"线路检查员");
      await page.click("#talk-invite-done");
      await page.click("#talk-members");
      assert.ok(await page.locator("#talk-side").isVisible());
      assert.equal(await page.getAttribute("#talk-members","aria-expanded"),"true");
      await page.click("#talk-members");
      assert.ok(await page.isVisible("#talk-feed"));
    }
    await page.fill("#talk-message","＠");
    const rect=await page.locator("#talk-options").boundingBox();
    assert.ok(rect && rect.y>=0 && rect.x>=0 && rect.x+rect.width<=width);
    await page.press("#talk-message","Escape");
    await page.fill("#talk-message","");
    await page.click("#talk-task");
    await page.click("#talk-discard");
    await page.click("#talk-goal");
    assert.ok(await page.isVisible("#talk-goal-isolation"));
    assert.ok(await page.evaluate(()=>{const p=document.querySelector("#talk-plan");return p.scrollWidth<=p.clientWidth+1;}));
    await page.click("#talk-dismiss");
    assert.ok(await page.evaluate(()=>["#talk-room","#talk-compose",".talk-bar"].every(s=>{
      const el=document.querySelector(s);
      return el.scrollWidth<=el.clientWidth+1;
    })));
  }
  await page.setViewportSize({width:1300,height:840});
  await page.fill("#talk-message","@Aster 请离开聊天室");
  await page.press("#talk-message","Enter");
  await page.click("#ag-dlg-ok");
  await page.waitForSelector("#talk-report-bar",{state:"hidden"});
  assert.ok(!await page.locator("#talk-feed").getByText("@Aster 请离开聊天室").count());
  assert.equal(await page.locator(".talk-person").count(),4);
  const departure=page.locator('#talk-removals .talk-removal').first();
  assert.match(await departure.innerText(),/已撤销权限|Access revoked/);
  await page.locator('.talk-post[data-author="4"] .talk-byline').first().filter({hasText:/已离开|Left/}).waitFor({state:"attached"});
  for(const status of ["notified","retried"]){
    await page.evaluate(status=>{const d=window.savedRooms.get("room-1");d.removals[0].status=status;d.revision++;},status);
    await page.waitForSelector('.talk-removal[data-status="'+status+'"]');
  }
  assert.match(await departure.innerText(),/已拦截|Further requests blocked/);
  await departure.locator("button").click();
  assert.equal(await page.locator(".talk-removal").count(),0);
  await page.locator(".talk-person").last().locator(".talk-row-more").click();
  await page.waitForSelector("#talk-member-menu[open]");
  await page.click('#talk-member-menu [data-action="remove"]');
  await page.click("#ag-dlg-ok");
  await page.waitForFunction(()=>document.querySelectorAll(".talk-person").length===3);
  // Project memory is explicit. Conflicting edits must preserve the draft.
  await page.click("#talk-memory-title");
  await page.fill("#talk-memory","Shared API v2");
  await page.evaluate(()=>window.otherSaved=true);
  await page.click("#talk-save-memory");
  await page.waitForSelector("#talk-memory-conflict:visible");
  assert.equal(await page.innerText("#talk-memory-latest"),"Newer content");
  assert.equal(await page.inputValue("#talk-memory"),"Shared API v2");
  await page.click("#talk-keep-draft");
  await page.click("#talk-save-memory");
  await page.waitForFunction(()=>window.savedRooms.get("room-1").memory==="Shared API v2");
  await page.click("#talk-assignments summary");
  await page.fill("#talk-note","Review UI in ui-branch");
  await page.click("#talk-save-note");
  await page.waitForFunction(()=>window.savedRooms.get("room-1").members[1].note==="Review UI in ui-branch");

  await page.fill("#talk-message","private first draft");
  await page.fill("#talk-memory","Unsaved first draft");
  await page.click("#talk-rooms-back");
  await page.click("#talk-new");
  await page.fill("#talk-topic","API contracts");
  await page.fill("#talk-project","D:/Demo");
  await page.click("#talk-create-submit");
  await page.waitForFunction(()=>document.querySelector("#talk-heading").textContent==="API contracts");
  assert.equal(await page.inputValue("#talk-memory"),"Shared API v2");
  await page.click("#talk-open-invite");
  assert.notEqual(await page.inputValue("#talk-invite-name"),"线路检查员");
  await page.fill("#talk-invite-name","线路检查员");
  await page.click("#talk-agent-invite");
  assert.equal(await page.evaluate(()=>window.directCalls.at(-1).previous),undefined);
  assert.notEqual(await page.evaluate(()=>window.copy),originalRoomInvite);
  await page.click("#talk-invite-done");
  await page.click("#talk-memory-title");
  await page.fill("#talk-memory","Shared API v3");
  await page.click("#talk-save-memory");
  await page.waitForFunction(()=>window.savedRooms.get("room-1").memory==="Shared API v3");
  assert.equal(await page.inputValue("#talk-message"),"");
  assert.equal(await page.locator(".talk-post").count(),0);
  await page.fill("#talk-message","second room only");
  await page.press("#talk-message","Enter");
  await page.locator("#talk-feed").getByText("second room only").waitFor();
  await page.fill("#talk-message","other draft");
  await page.click("#talk-rooms-back");
  await page.click('[data-room="room-1"]');
  await page.waitForSelector("#talk-assignments[open]");
  assert.equal(await page.inputValue("#talk-message"),"private first draft");
  await page.click("#talk-open-invite");
  assert.equal(await page.inputValue("#talk-invite-name"),"线路检查员");
  await page.click("#talk-agent-invite");
  assert.equal(await page.evaluate(()=>window.copy),originalRoomInvite);
  await page.evaluate(()=>{
    const room=window.savedRooms.get("room-1");
    room.members.push({name:"线路检查员",id:9,kind:"agent",online:true});
    room.revision++;
  });
  // V5 #359: joining closes invite dialog automatically and highlights the newly joined member row
  await page.waitForSelector("#talk-invite-dialog", { state: "hidden" });
  await page.waitForSelector('.talk-person[data-member-id="9"][data-just-joined="1"]');
  await page.click("#talk-open-invite");
  await page.waitForSelector("#talk-invite-dialog[open]");
  await status.filter({hasText:/已在讨论室|already in the room/}).waitFor();
  assert.equal(await page.inputValue("#talk-invite-name"),"线路检查员");
  assert.equal(await page.isDisabled("#talk-agent-invite"),true);
  await page.click("#talk-invite-done");
  assert.equal(await page.inputValue("#talk-memory"),"Unsaved first draft");
  assert.equal(await page.innerText("#talk-memory-latest"),"Shared API v3");
  await page.click("#talk-load-latest");
  assert.equal(await page.inputValue("#talk-memory"),"Shared API v3");
  assert.equal(await page.inputValue("#talk-note"),"Review UI in ui-branch");
  assert.equal(await page.locator("#talk-feed").getByText("second room only").count(),0);
  if(process.env.KDOCK_TALK_SHOT)await page.screenshot({path:process.env.KDOCK_TALK_SHOT+"-rooms-"+lang+".png"});

  await page.evaluate(()=>{
    const room=window.savedRooms.get("room-2");
    room.members.push({name:"Sky",id:2,online:false,kind:"agent",canResume:true});
    room.reporter=2;
    room.jobs=[{id:17,owner:2,name:"Sky",status:"interrupted",brief:"Finish docs"}];
    for(let i=0;i<510;i++)room.messages.push({name:"Sky",kind:"agent",author:2,id:++room.last,time:Date.now(),text:"history "+i});
    Object.assign(room.messages[1],{goalStart:true,goalObjective:"Resolve integration"});
    Object.assign(room.messages[2],{goalObjective:"Resolve integration",consensus:"Support both versions"});
    room.messages[3].assignments=[{owner:2,id:15,name:"Sky",status:"done"}];
    room.messages[4].assignments=[{owner:2,id:17,name:"Sky",status:"interrupted"}];
    room.revision++;
  });
  await page.setViewportSize({width:720,height:550});
  await page.click("#talk-rooms-back");
  await page.click('[data-room="room-2"]');
  await page.waitForSelector("#talk-history:visible");
  assert.equal(await page.inputValue("#talk-message"),"other draft");
  await page.click("#talk-history");
  await page.waitForFunction(()=>document.querySelectorAll(".talk-post").length===511);
  assert.equal(await page.locator(".talk-post p").first().innerText(),"second room only");
  await page.setViewportSize({width:1300,height:840});

  assert.equal(await page.locator(".talk-milestone").count(),2);
  await page.locator(".talk-milestone summary").last().click();
  assert.equal(await page.innerText(".talk-milestone[open] p"),"Support both versions");
  assert.match(await page.locator(".talk-post").nth(3).innerText(),/已交付|Delivered/);
  assert.doesNotMatch(await page.locator(".talk-post").nth(4).innerText(),/已中断|Interrupted/);
  assert.equal(await page.inputValue("#talk-reporter"),"2");
  await page.selectOption("#talk-reporter","0");
  await page.waitForSelector("#talk-report-bar",{state:"hidden"});
  await page.click("#talk-jobs summary");
  assert.match(await page.innerText("#talk-job-list"),/已中断|Interrupted/);
  const actions=page.locator(".talk-reconnect button");
  await actions.first().click();
  await page.click("#ag-dlg-ok");
  await page.waitForFunction(()=>window.copy.endsWith("reconnect-direct-2"));
  assert.match(await page.evaluate(()=>window.copy),/resume/);
  assert.equal(firstTitle(await page.evaluate(()=>window.copy)),"Sky · KDock");
  await actions.last().click();
  await page.click("#ag-dlg-ok");
  await page.waitForFunction(()=>window.copy==="reconnect-mcp-2");

  // CR #172 ③: Long-list stream filter must protect hidden new messages from seen() and restore anchor/tail on return to All.
  {
    const midAnchor=await page.evaluate(async()=>{
      const feed=document.getElementById("talk-feed");
      feed.scrollTop=Math.floor(feed.scrollHeight*0.35);
      await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      const feedTop=feed.getBoundingClientRect().top;
      const anchor=[...feed.children].find(r=>r.classList.contains("talk-post")&&!r.hidden&&r.getBoundingClientRect().bottom>=feedTop);
      return {
        scrollTop:feed.scrollTop,
        anchorId:anchor?.dataset?.msgId||"",
        anchorTop:anchor?Math.round(anchor.getBoundingClientRect().top-feedTop):0,
      };
    });
    assert.ok(midAnchor.scrollTop>100&&midAnchor.anchorId,"Expected scrolled mid-list anchor in 511-post feed");
    await page.click('#talk-stream-filter [data-stream-filter="alerts"]');
    await page.waitForFunction(()=>document.querySelectorAll(".talk-post:not(.talk-stream-hidden)").length<=2);
    const newId=await page.evaluate(()=>{
      const room=window.savedRooms.get("room-2");
      for(let i=0;i<3;i++)room.messages.push({name:"Sky",kind:"agent",author:2,id:++room.last,time:Date.now(),text:"hidden incoming "+i});
      room.revision++;
      return room.last;
    });
    await page.waitForFunction(id=>!!document.querySelector(`.talk-post[data-msg-id="${id}"]`),newId);
    // Switch back to All: must restore the mid-list anchor instead of jumping to top or bottom!
    await page.click('#talk-stream-filter [data-stream-filter="all"]');
    const restoredMid=await page.evaluate(async({anchorId})=>{
      await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      const feed=document.getElementById("talk-feed");
      const feedTop=feed.getBoundingClientRect().top;
      const anchor=feed.querySelector(`.talk-post[data-msg-id="${anchorId}"]`);
      return {
        scrollTop:feed.scrollTop,
        distToBottom:Math.round(feed.scrollHeight-feed.scrollTop-feed.clientHeight),
        anchorTop:anchor?Math.round(anchor.getBoundingClientRect().top-feedTop):9999,
      };
    },midAnchor);
    assert.ok(Math.abs(restoredMid.anchorTop-midAnchor.anchorTop)<=4,`Mid-list anchor drifted after filter round-trip: ${JSON.stringify({midAnchor,restoredMid})}`);
    assert.ok(restoredMid.distToBottom>200,"Must not jump to tail when returning from filter while browsing mid-list");
    // Leaving room-2 now must keep room-2 unread (proving hidden messages were NOT falsely marked seen!)
    await page.click("#talk-rooms-back");
    await page.click('[data-room="room-1"]');
    await page.click("#talk-rooms-back");
    await page.waitForSelector('[data-room="room-2"].unread');
    // Return to room-2, scroll to tail, filter, receive new hidden messages, return to All -> must follow tail & clear unread.
    await page.click('[data-room="room-2"]');
    await page.waitForSelector(".talk-post");
    await page.evaluate(()=>{const f=document.getElementById("talk-feed");f.scrollTop=f.scrollHeight;});
    await page.click('#talk-stream-filter [data-stream-filter="alerts"]');
    const tailNewId=await page.evaluate(()=>{
      const room=window.savedRooms.get("room-2");
      room.messages.push({name:"Sky",kind:"agent",author:2,id:++room.last,time:Date.now(),text:"tail incoming after filter"});
      room.revision++;
      return room.last;
    });
    await page.waitForFunction(id=>!!document.querySelector(`.talk-post[data-msg-id="${id}"]`),tailNewId);
    await page.click('#talk-stream-filter [data-stream-filter="all"]');
    const tailAfter=await page.evaluate(()=>{
      const f=document.getElementById("talk-feed");
      return Math.round(f.scrollHeight-f.scrollTop-f.clientHeight);
    });
    assert.ok(tailAfter<=12,`Returning to All from tail-follow mode must scroll to latest bottom, dist=${tailAfter}`);
  }

  await page.click("#talk-close");
  await page.click("#ag-dlg-ok");
  await page.waitForSelector("#talk-lobby:visible");
  await page.click('#talk-archived [data-room="room-2"]');
  await page.waitForSelector("#talk-history:visible");
  assert.equal(await page.inputValue("#talk-message"),"");
  assert.equal(await page.locator(".talk-post").count(),500);
  await page.click("#talk-open-invite");
  assert.notEqual(await page.inputValue("#talk-invite-name"),"线路检查员");
  await page.fill("#talk-invite-name","线路检查员");
  await page.click("#talk-agent-invite");
  assert.equal(await page.evaluate(()=>window.directCalls.at(-1).previous),undefined);
  await page.click("#talk-invite-done");
  await page.click("#talk-close");
  await page.click("#ag-dlg-ok");
  await page.click("#talk-archived .talk-delete");
  await page.click("#ag-dlg-ok");
  await page.waitForFunction(()=>!window.savedRooms.has("room-2"));
  assert.equal(await page.locator('#talk-active [data-room="room-1"]').count(),1);
  await page.waitForSelector("#talk-lobby:visible");
  assert.equal(await page.locator(".talk-post").count(),0);
  assert.deepEqual(errors,[]);
  await page.close();
  console.log(lang,"rooms, memory, reconnect, history, archive, models, reporting and layout passed");
}
try{
  if(process.env.KDOCK_TEST_TALK_URL)await guestTest(process.env.KDOCK_TEST_TALK_URL);
  else {
    server=await createServer({server:{host:"127.0.0.1",port:0,strictPort:false},logLevel:"error"});
    await server.listen();
    for(const lang of ["zh","en"])await hostTest(lang);
  }
}finally{await server?.close();await browser.close();}
