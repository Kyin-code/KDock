import assert from "node:assert/strict";
import { mentionPicker, resolve } from "../src/agent-talk-mentions.js";
import { authorizationInstructions } from "../src/agent-talk-access.js";

const people = [{id:2,name:"水星"},{id:3,name:"水星龙娘"},{id:4,name:"A/B"}];
assert.deepEqual(resolve("＠水星龙娘，@水星龙娘 @A/B hello a@site.com", people).members,people.slice(1));
assert.equal(resolve("@水星人",people).unresolved,true);
assert.equal(resolve("@所有人家",people).members.length,0);
assert.equal(resolve("@all",people.slice(0,1)).members.length,1);
assert.equal(resolve("@水星龙娘",people.slice(0,1)).unresolved,true);
let sends=0;
function el() {
  return { children:[], setAttribute(){},removeAttribute(){}, append(){},scrollIntoView(){},
    replaceChildren(...rows){this.children=rows;},focus(){} };
}
globalThis.document={createElement:el};
const menu=el(), input=Object.assign(el(),{
  maxLength:4000,form:{requestSubmit(){sends++;}},
  setRangeText(text,start,end){
    this.value=this.value.slice(0,start)+text+this.value.slice(end);
    this.selectionStart=this.selectionEnd=start+text.length;
  }
});
const picker=mentionPicker({input,menu,trigger:el(),people:()=>people,caption:()=>"",avatar:el,allName:"所有人"});
function type(text){
  input.value=text; input.selectionStart=input.selectionEnd=text.length; input.oninput({});
}
function press(key,flags={}){input.onkeydown({key,preventDefault(){},stopPropagation(){},...flags});}
type("@水星"); press("Enter"); press("Enter",{repeat:true});
assert.equal(sends,1);
type("@水"); press("Enter"); assert.equal(input.value,"@水星 "); assert.equal(sends,1);
type("@水星"); press("ArrowDown"); picker.refresh(); press("Enter");
assert.equal(input.value,"@水星龙娘 "); assert.equal(sends,1);
type("＠水"); press("Tab"); assert.equal(input.value,"@水星 ");
input.oncompositionstart(); press("Enter"); input.oncompositionend();
press("Enter",{keyCode:229}); press("Enter",{isComposing:true}); press("Enter",{shiftKey:true});
assert.equal(sends,1);
type("@A/B"); press("Enter"); assert.equal(sends,2);
const t=(_zh,en)=>en;
const auth={confirmed:true,project:"demo",owner:"Lead"};
for (const [scopes,local] of [[[],auth],[["edit"],null],[["review"],{...auth,project:""}]]){
  assert.doesNotMatch(authorizationInstructions(false,scopes,t,local),/I authorize/);
}
const prompt=authorizationInstructions(true,["review"],t,auth);
assert.match(prompt,/I authorize Read-only review.*demo.*Lead.*Strict mode still requires/);
assert.doesNotMatch(prompt,/Local commits only/);
console.log("Talk mention input, routing and local operator scope passed");
