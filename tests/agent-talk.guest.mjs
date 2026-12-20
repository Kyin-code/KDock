import assert from "node:assert/strict";
import {existsSync,readFileSync} from "node:fs";
import {chromium} from "playwright-core";

// All requests are intercepted. This test never attaches to a real room.
const html=readFileSync(new URL("../src-tauri/src/agent/talk/guest.html",import.meta.url),"utf8");
const executablePath=["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe","C:/Program Files/Microsoft/Edge/Application/msedge.exe"].find(existsSync);
const browser=await chromium.launch({headless:true,executablePath});
async function guest(locale,status){
  const page=await browser.newPage({viewport:{width:390,height:760},locale});
  const errors=[],sent=[],offsets=[];
  let stage="ok",reads=0,goal="interrupted";
  let groups=[{id:7,name:"Design",members:[1,2],archived:false}];
  const messages=[
    {id:1,author:1,name:"Host",text:"Main thread",time:1},
    {id:2,author:1,name:"Host",text:"Private post",groupId:7,time:2,resource:{messageId:2,name:"note.txt",size:6}},
  ];
  const origin="http://guest.invalid";
  page.on("pageerror",err=>errors.push(err.message));
  page.setDefaultTimeout(6000);
  await page.route("**/*",async r=>{
    const req=r.request(),url=new URL(req.url());
    if(url.origin!==origin)return r.abort();
    if(req.isNavigationRequest())return r.fulfill({body:html,contentType:"text/html; charset=utf-8"});
    if(url.pathname==="/join"){
      return r.fulfill({json:req.method()==="GET"?{topic:"Room"}:{id:2,token:"guest",api:origin+"/api"}});
    }
    if(url.pathname!=="/api")return r.abort();
    if(req.method()==="POST"){
      const body=req.postDataJSON();
      if(body.action==="resource"){
        offsets.push(body.offset);
        const last=body.offset>0;
        return r.fulfill({json:{messageId:2,size:6,data:last?"ZGVm":"YWJj",offset:body.offset,nextOffset:last?null:3}});
      }
      if(body.action==="send"){
        sent.push(body);
        if(stage==="uncertain")return r.abort("connectionreset");
      }
      return r.fulfill({json:{ok:true}});
    }
    reads++;
    if(stage==="offline")return r.abort("connectionreset");
    if(stage==="terminal")return r.fulfill({status,json:status===410?{stop:true,reason:"removed_by_host"}:{error:403}});
    if(url.searchParams.get("groups")!=="1")errors.push("Missing group opt-in");
    const after=Number(url.searchParams.get("after"));
    return r.fulfill({json:{
      members:[{id:1,name:"Host"},{id:2,name:"Guest"},{id:3,name:"Other"}],groups,last:2,
      goal:{status:goal,objective:"Target",turn:1,limit:5},messages:messages.filter(m=>m.id>after)
    }});
  });
  await page.goto(origin+"/join");
  await page.fill("#name","Guest");
  await page.click("#join button");
  await page.locator("#goal").filter({hasText:/协作已中断|Goal interrupted/}).waitFor();
  goal="future-state";
  await page.evaluate(()=>refresh());
  assert.match(await page.textContent("#goal"),/状态未知|Unknown status/);
  assert.equal(await page.getByText("Private post").isVisible(),false);
  await page.fill("#text","public draft");
  await page.selectOption("#channel","7");
  assert.equal(await page.inputValue("#text"),"");
  assert.equal(await page.getByText("Main thread").isVisible(),false);
  assert.equal(await page.getByText("Private post").isVisible(),true);
  assert.equal(await page.locator("#people").getByText("@Other").count(),0);
  assert.ok(await page.evaluate(()=>document.body.scrollWidth<=innerWidth));
  const saving=page.waitForEvent("download");
  await page.click(".file");
  const file=await saving;
  assert.equal(file.suggestedFilename(),"note.txt");
  assert.equal(readFileSync(await file.path(),"utf8"),"abcdef");
  assert.deepEqual(offsets,[0,3]);
  await page.fill("#text","private draft");
  stage="offline";
  await page.evaluate(()=>refresh());
  await page.locator("#status").filter({hasText:/重试|Retrying/}).waitFor();
  stage="ok";
  await page.waitForFunction(()=>!document.getElementById("status").textContent);
  assert.equal(await page.inputValue("#text"),"private draft");
  stage="uncertain";
  await page.press("#text","Enter");
  await page.locator("#notice").filter({hasText:/发送结果未知|Delivery unconfirmed/}).waitFor();
  await page.waitForFunction(()=>!document.getElementById("text").disabled);
  assert.equal(await page.inputValue("#text"),"private draft");
  const key=sent[0].clientMessageId;
  assert.match(key,/^[0-9a-f]{32}$/);
  assert.deepEqual(sent,[{action:"send",groupId:7,text:"private draft",expectedGroupMembers:[1,2],clientMessageId:key}]);
  stage="ok";
  await page.press("#text","Enter");
  await page.waitForFunction(()=>!document.getElementById("text").disabled&&!document.getElementById("text").value);
  assert.deepEqual(sent[1],sent[0]);
  await page.fill("#text","private draft");
  await page.press("#text","Enter");
  await page.waitForFunction(()=>!document.getElementById("text").disabled&&!document.getElementById("text").value);
  assert.notEqual(sent[2].clientMessageId,key);
  await page.fill("#text","do not retarget");
  groups=[];
  await page.evaluate(()=>refresh());
  assert.equal(await page.inputValue("#channel"),"7");
  assert.equal(await page.isDisabled("#text"),true);
  assert.equal(await page.locator("#feed article:visible").count(),0);
  await page.selectOption("#channel","0");
  assert.equal(await page.inputValue("#text"),"public draft");
  assert.equal(sent.length,3);
  stage="terminal";
  await page.evaluate(()=>refresh());
  await page.waitForSelector("#chat",{state:"hidden"});
  const finalReads=reads;
  await page.waitForTimeout(1400);
  assert.equal(reads,finalReads);
  assert.deepEqual(errors,[]);
  await page.close();
  console.log(locale,"guest recovery, groups, attachment download, drafts and stop",status,"passed");
}
try{await Promise.all([guest("zh-CN",403),guest("en",410)]);}finally{await browser.close();}
