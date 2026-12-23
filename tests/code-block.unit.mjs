import assert from "node:assert/strict";
import { detectLanguage, tokenizeLine, createCodeBlock, MAX_CODE_TOKENS } from "../src/code-block.js";

for (const [name, language] of Object.entries({
  "src/foo.c":"c", "x.hpp":"cpp", "a.PY":"python", "b.rs":"rust",
  "run.sh":"shell", "p.json":"json", "hello.mjs":"js",
})) assert.equal(detectLanguage(name),language);
for (const [language,sample] of Object.entries({
  c:"#define T 4", cpp:"std::vector<int> a;", python:"def f():", rust:"pub fn foo() {",
  shell:"#!/bin/bash", js:"const word = 42;", json:'{"field":42}', text:"AT+OK",
})) {
  assert.equal(detectLanguage("",sample),language);
  assert.equal(tokenizeLine(sample,language).map(t => t.text).join(""),sample);
}
assert.equal(detectLanguage("", "class Reader(Base):"),"python");
assert.equal(detectLanguage("", "class " + "X".repeat(11900) + " {}"),"cpp");
const state = {};
assert.equal(tokenizeLine("x /* note", "c", state).at(-1).kind,"comment");
assert.equal(tokenizeLine("still */ int n;", "c", state)[0].kind,"comment");
assert.equal(tokenizeLine("return 42;", "c", state)[0].kind,"keyword");
assert.equal(tokenizeLine('echo "# literal" # note', "shell").at(-1).text,"# note");
assert.equal(tokenizeLine("'''multi", "python", state)[0].kind,"string");
assert.equal(tokenizeLine("line'''", "python", state)[0].kind,"string");
assert.equal(tokenizeLine("fn borrow<'a>(s: &'a str)", "rust").at(-1).kind,"");

const raw = '<img src=x onerror="alert(1)"> & </span>';
class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.style = {}; }
  set innerHTML(_) { assert.fail("raw HTML insertion"); }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(fragment) { this.children = fragment.children; }
  setAttribute() {}
  querySelector() { return null; }
  scrollIntoView() {}
  classList = { add() {} };
}
const previous = globalThis.document;
try {
  globalThis.document = { createElement:tag => new Element(tag), createDocumentFragment:() => new Element("fragment") };
  let copied;
  const text = raw + "\n" + "const x = 2;\n".repeat(600);
  const {root,jump} = createCodeBlock({name:"x.js",text,copy:value => {copied = value;}});
  const [bar,pre] = root.children;
  assert.equal(pre.children.length,250);
  assert.equal(pre.children[0].children[1].children.map(t => typeof t === "string" ? t : t.textContent).join(""),raw);
  jump(599);
  assert.equal(pre.children[0].dataset.line,"501");
  await bar.children.at(-1).onclick();
  assert.equal(copied,text);
  const dense = "int x = 1; ".repeat(120);
  const big = createCodeBlock({name:"dense.c",text:(dense+"\n").repeat(250)});
  const rows = big.root.children[1].children;
  assert.ok(rows.reduce((n,row)=>n + row.children[1].children.length,0) <= MAX_CODE_TOKENS);
  assert.equal(rows.at(-1).children[1].textContent,dense);
  assert.match(big.root.children[0].children[2].textContent,/纯文本/);
} finally { globalThis.document = previous; }
console.log("Code language, lexical state, text safety, pagination and copy passed");
