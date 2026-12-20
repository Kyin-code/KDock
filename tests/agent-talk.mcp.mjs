// Optional integration. KDOCK_TEST_MCP_SDK can point at a local SDK dist/esm directory.
import assert from "node:assert/strict";
import {pathToFileURL} from "node:url";
const sdk=process.env.KDOCK_TEST_MCP_SDK;
const base=sdk?pathToFileURL(sdk).href:"@modelcontextprotocol/sdk";
const {Client}=await import(base+"/client/index.js");
const {StreamableHTTPClientTransport}=await import(base+"/client/streamableHttp.js");
const client=new Client({name:"kdock-test",version:"1"});
const server=new URL(process.env.KDOCK_TEST_MCP_URL);
const invoke=async(name,args)=>{
  const res=await client.callTool({name,arguments:args});
  assert.equal(res.isError,false);
  return JSON.parse(res.content[0].text);
};
try{
  await client.connect(new StreamableHTTPClientTransport(server));
  const {tools}=await client.listTools();
  assert.equal(tools.length,11);
  for(const name of ["talk_lock","talk_unlock","talk_resource","talk_history"])assert.ok(tools.some(t=>t.name===name));
  const {me,policy,resume,contextTag,groups}=await invoke("talk_join",{name:"Reviewer",groups:true});
  assert.deepEqual(groups,[]);
  assert.ok(contextTag);
  const idle=await invoke("talk_read",{after:0,groups:true,omitSelf:true,contextTag});
  assert.equal(idle.contextUnchanged,true);
  assert.equal(idle.policy,undefined);
  assert.equal(idle.contextTag,contextTag);
  const noGap=await client.callTool({name:"talk_history",arguments:{after:0,before:2}});
  assert.equal(noGap.isError,true);
  assert.equal(JSON.parse(noGap.content[0].text).error,"historyRange");
  assert.equal(resume.myName,"Reviewer");
  assert.deepEqual(resume.recentJobs,[]);
  assert.match(policy.worktree,/dedicated Git worktree and branch/);
  assert.match(policy.worktree,/blocked/);
  assert.ok(me>1);
  assert.equal((await invoke("talk_lock",{paths:["src/demo.js"]})).ok,true);
  assert.deepEqual((await invoke("talk_unlock",{paths:[]})).released,["src/demo.js"]);
  await invoke("talk_send",{text:"Connected"});
  const v=await invoke("talk_wait",{after:0,seconds:2});
  assert.equal(v.messages[0].text,"Connected");
  let cursor=v.last;
  for(const brief of ["请回复我在不在线","第二次确认"]){
    const room=await invoke("talk_wait",{after:cursor,seconds:5});
    assert.equal(room.assignment.brief,brief);
    const id=room.assignment.id;
    await invoke("talk_task",{id,status:"working"});
    await invoke("talk_task",{id,status:"done",text:"在线，已收到"+brief});
    cursor=(await invoke("talk_read",{after:room.last})).last;
  }
  const reconnect=await invoke("talk_join",{name:"Ignored on reconnect"});
  assert.equal(reconnect.me,me);
  assert.equal(reconnect.resume.myName,"Reviewer");
  assert.equal(reconnect.assignment,null);
  assert.deepEqual(reconnect.resume.recentJobs.map(j=>j.status),["done","done"]);
  const stopped=await invoke("talk_wait",{after:reconnect.last,seconds:5});
  assert.equal(stopped.stop,true);
  assert.equal(stopped.left,true);
  assert.equal(stopped.retry,false);
  assert.equal(stopped.reason,"removed_by_host");
  assert.equal(stopped.assignment,null);
  assert.deepEqual(stopped.messages,[]);
  const late=await client.callTool({name:"talk_send",arguments:{text:"late result"}});
  assert.equal(late.isError,true);
  assert.equal(JSON.parse(late.content[0].text).stop,true);
  console.log("MCP SDK delivered two assignments and received a final stop on host removal");
}catch(error){
  console.error("MCP check failed",String(error).replaceAll(server.href,"[private]").replace(/[0-9a-f]{48}/gi,"[private]"));
  process.exitCode=1;
}finally{await client.close();}
