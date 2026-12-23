import assert from "node:assert/strict";
import { parseOutline, suggestCode } from "../src/code-outline.js";

const c = parseOutline("#define LED 1\ntypedef struct Port {\n int x;\n} Port;\nvoid run(void)\n{\n int count = 1;\n}\nenum State { OFF, ON };","c");
assert.deepEqual(c.map(i => [i.kind,i.name,i.parent]),[
  ["macro","LED",null],["struct","Port",null],["variable","x",1],["function","run",null],
  ["variable","count",3],["enum","State",null],
]);
const cpp = parseOutline('namespace hw {\nclass Sensor {\npublic:\n int read() const {\n  return value;\n }\n int value = 42;\n};\n}',"cpp");
assert.deepEqual(cpp.map(i=>i.name),["hw","Sensor","read","value"]);
assert.deepEqual(cpp.map(i=>i.depth),[0,1,2,2]);
const py = parseOutline('class Reading:\n    """multi\n    def hidden():\n    """\n    async def update(self):\n        sample = 2\nvalue = 3\n# def no():\n',"python");
assert.deepEqual(py.map(i=>[i.name,i.line,i.parent]),[["Reading",1,null],["update",5,0],["sample",6,1],["value",7,null]]);
const rust = parseOutline("pub trait Read {\n fn get(&self) -> i32;\n}\nimpl Read for Device {\n pub fn read() {\n let mut val = 2;\n }\n}\nmacro_rules! log {}","rust");
assert.deepEqual(rust.map(i=>i.kind),["trait","function","impl","function","variable","macro"]);
assert.deepEqual(rust.map(i=>i.parent),[null,0,null,2,3,null]);
assert.equal(parseOutline("/*\n class Fake {\n*/\n// int x;\n\"struct Foo {};\"","cpp").length,0);
assert.equal(parseOutline("int value;\n".repeat(8000),"c").length,3000);
assert.deepEqual(suggestCode("re",rust,"rust").slice(0,2),["Read","read"]);
assert.ok(suggestCode("wh",c,"c").includes("while"));
assert.deepEqual(suggestCode("run",c,"c"),[]);
assert.deepEqual(suggestCode(".*",c,"c"),[]);
console.log("C, C++, Rust, Python, scopes, limits and local completion passed");
