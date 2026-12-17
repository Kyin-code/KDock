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
  await mockDesktop(page,{mode:lang==="en"?"dark":"light"},lang);
  page.setDefaultTimeout(10000);
  const errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  await page.addInitScript(()=>{
    const b=window.__TAURI_INTERNALS__,invoke=b.invoke;
    let room=null;
    window.actions=[];
    Object.defineProperty(navigator,"clipboard",{value:{writeText:async text=>{window.copy=text;}}});
    b.invoke=async(cmd,args)=>{
      if(cmd==="agent_config_get"){
        const config=await invoke.call(b,cmd,args);
        return {...config,providers:[{id:"local",name:"Local",model:"Demo"}],activeId:"local"};
      }
      if(cmd!=="agent_talk")return invoke.call(b,cmd,args);
      const r=args.request;
      window.actions.push(r.op);
      if(r.op==="create")room={topic:r.topic,members:[{name:r.name,id:1,kind:"host"}],revision:1,messages:[],last:0,errors:[]};
      if(r.op==="close")room=null;
      if(!room)return null;
      if(r.op==="invite")return "mock-invitation";
      if(r.op==="read" && window.demoAgents){
        window.demoAgents=false;
        room.members.push({name:"Aster",kind:"agent",id:4,tasks:true,goals:true,direct:true,waiting:true},{name:"Test CLI",kind:"agent",id:5,tasks:true,authError:true});
        room.revision++;
      }
      if(r.op==="read" && r.revision===room.revision && !(room.speaker && window.finishGoal))return {unchanged:true};
      if(r.op==="add")room.members.push({...r,kind:"model",id:room.members.length+1});
      if(r.op==="rename")room.members.find(m=>m.id===r.id).name=r.name;
      if(r.op==="remove"){
        room.members=room.members.filter(m=>m.id!==r.id);
        if(room.reporter===r.id)room.reporter=null;
      }
      if(r.op==="access")room.members.find(m=>m.id===r.id).access=r.access;
      if(r.op==="reporter")room.reporter=r.id||null;
      const post=(m,text)=>room.messages.push({name:m.name,kind:m.kind,id:++room.last,author:m.id,time:Date.now(),text});
      if(r.op==="summary"){
        assertReporter();
        post(room.members[0],r.text);
        post(room.members[4],"Internal note");
        post(room.members[3],"Summary from lead");
      }
      function assertReporter(){if(r.id!==room.reporter)throw Error("wrong reporter");}
      if(r.op==="direct"){
        window.invited=r.name;
        return "mock-direct-invitation";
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
      if(r.op==="send")post(room.members[0],r.text);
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
      return structuredClone({...room,messages:room.messages.filter(m=>m.id>r.after)});
    };
  });
  await page.goto("http://127.0.0.1:"+server.httpServer.address().port+"/",{timeout:60000});
  await page.waitForFunction(()=>window.__xferTabs);
  await page.click('[data-tab="talk"].navitem');
  await page.waitForSelector("#talk-create:visible");
  assert.equal(await page.locator(".navitem[data-tab=agent].active").count(),0);
  if(process.env.KDOCK_TALK_SHOT)await page.screenshot({path:process.env.KDOCK_TALK_SHOT+"-lobby-"+lang+".png"});
  await page.fill("#talk-topic","让第一次串口调试更简单");
  await page.fill("#talk-name","星河");
  await page.click("#talk-create button");
  for(const [name,idea] of [["小满","先自动识别可用串口，再显示设备名称，减少第一次配置时的猜测。"],["晴川","可以增加连接前预览，列出波特率和校验位，帮助新用户核对。"]]){
    await page.fill("#talk-agent",name);
    await page.fill("#talk-role",idea);
    await page.click("#talk-add-button");
    await page.locator("#talk-list").getByText(name).waitFor();
  }
  await page.fill("#talk-message","如果只改一个地方，你们会先做什么？");
  await page.press("#talk-message","Enter");
  await page.click("#talk-round");
  await page.waitForSelector(".talk-post:nth-child(3)");
  await page.click("#talk-invite");
  assert.equal(await page.evaluate(()=>window.copy),"mock-invitation");
  await page.locator(".talk-person").nth(1).getByText("✎").click();
  await page.fill("#ag-dlg-input","言夏");
  await page.click("#ag-dlg-ok");
  await page.locator("#talk-feed").getByText("言夏").waitFor();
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
  await page.click(".talk-mcp summary");
  await page.click("#talk-mcp");
  assert.equal(await page.evaluate(()=>window.copy),"mock-private-address");
  await page.click("#talk-mcp-prompt");
  const prompt=await page.evaluate(()=>window.copy);
  assert.ok(prompt.includes("talk_join")&&prompt.includes("talk_wait")&&prompt.includes("talk_task")&&!prompt.includes("mock-private-address"));
  const initial=await page.inputValue("#talk-invite-name");
  assert.ok(initial.length);
  await page.click("#talk-suggest");
  assert.notEqual(await page.inputValue("#talk-invite-name"),initial);
  await page.locator("#talk-roles button").first().click();
  const frontend=lang==="zh"?"前端":"Frontend";
  assert.equal(await page.inputValue("#talk-invite-name"),frontend);
  await page.click("#talk-agent-invite");
  assert.equal(await page.evaluate(()=>window.invited),frontend);
  assert.notEqual(await page.inputValue("#talk-invite-name"),frontend);
  const instructions=await page.evaluate(()=>window.copy);
  assert.ok(instructions.includes('"action":"join"')&&instructions.includes('"action":"wait"')&&instructions.endsWith("mock-direct-invitation"));
  assert.ok(instructions.includes("myName")&&instructions.includes("mentionedMe"));
  await page.click(".talk-mcp summary");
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
  const download=page.waitForEvent("download");
  await page.click("#talk-worker");
  assert.equal((await download).suggestedFilename(),"talk-worker.mjs");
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
  await page.click("#talk-discard");
  await page.locator(".talk-job button").last().click();
  await page.evaluate(()=>window.demoAgents=true);
  await page.locator("#talk-list").getByText(lang==="zh"?"直连 · 等待消息":"Direct · Waiting").waitFor();
  await page.locator("#talk-list").getByText(lang==="zh"?"CLI 认证失败":"CLI authentication failed").waitFor();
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
  await page.click("#talk-isolation summary");
  await page.selectOption("#talk-reporter","4");
  await page.waitForSelector("#talk-report-bar:visible");
  await page.click("#talk-scopes summary");
  await page.selectOption("#talk-scope-list select[data-member='5']","review");
  await page.waitForSelector("#talk-list .talk-role-note:nth-last-child(1)");
  await page.click("#talk-report-ask");
  await page.getByText("Summary from lead").waitFor();
  assert.ok(await page.getByText("Internal note").isHidden());
  await page.click("#talk-report-toggle");
  await page.getByText("Internal note").waitFor();
  await page.click("#talk-report-toggle");
  await page.fill("#talk-message","@Aster 负责页面");
  await page.click("#talk-task");
  assert.ok(await page.isVisible("#talk-task-isolation"));
  await page.click("#talk-reserve summary");
  await page.fill("#talk-files","src/main.js\nsrc/index.css");
  await page.click("#talk-publish");
  await page.click("#talk-lock-title");
  assert.equal(await page.locator("#talk-lock-list code").count(),2);
  await page.locator("#talk-list").evaluate(el=>el.parentElement.scrollTop=0);
  if(process.env.KDOCK_TALK_SHOT)await page.screenshot({path:process.env.KDOCK_TALK_SHOT+"-coord-"+lang+".png"});
  await page.locator(".talk-job button").first().click();
  await page.waitForSelector("#talk-locks",{state:"hidden"});
  for(const [width,height] of [[900,600],[720,550]]){
    await page.setViewportSize({width,height});
    if(await page.locator("#talk-members").isVisible()){
      await page.click("#talk-members");
      assert.ok(await page.locator("#talk-side").isVisible());
      await page.click("#talk-members");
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
  await page.locator(".talk-person").last().getByText(lang==="zh"?"请离":"Exit",{exact:true}).click();
  await page.click("#ag-dlg-ok");
  await page.waitForFunction(()=>document.querySelectorAll(".talk-person").length===3);
  await page.click("#talk-close");
  await page.click("#ag-dlg-ok");
  await page.waitForSelector("#talk-lobby:visible");
  assert.equal(await page.locator(".talk-post").count(),0);
  assert.deepEqual(errors,[]);
  await page.close();
  console.log(lang,"host navigation, models, posting, rename, layout and end passed");
}
try{
  if(process.env.KDOCK_TEST_TALK_URL)await guestTest(process.env.KDOCK_TEST_TALK_URL);
  else {
    server=await createServer({server:{host:"127.0.0.1",port:0,strictPort:false},logLevel:"error"});
    await server.listen();
    for(const lang of ["zh","en"])await hostTest(lang);
  }
}finally{await server?.close();await browser.close();}
