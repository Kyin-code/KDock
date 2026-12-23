import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { HELP_GROUPS, HELP_TITLE_EN } from "../src/help-content.js";
import { summaries } from "../src/help-summaries.js";
import { helpMatches, highlightHelp } from "../src/help-view.js";

const ids = new Set();
for (const group of HELP_GROUPS) {
  assert.ok(group.items.some(item => item.zh.includes("### 排障速查") && item.en.includes("### Troubleshooting")), group.title);
  for (const item of group.items) {
    assert.ok(!ids.has(item.id), item.id);
    ids.add(item.id);
    assert.ok(HELP_TITLE_EN[item.title] && item.zh.trim() && item.en.trim());
    assert.ok(summaries[item.id]?.length === 2 && summaries[item.id].every(s => s.trim()), item.id);
  }
}
const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
for (const [, id] of html.matchAll(/data-help-topic="([^"]+)"/g)) assert.ok(ids.has(id), id);
const all = HELP_GROUPS.flatMap(g => g.items);
for (const query of ["BOOT0 NRST", "IO0 EN", "high-frequency slot", "Talk", "Glitch", "Streamable HTTP SSE", "GDB Server", "VNC", "F1", "USBPcap"]) {
  assert.ok(all.some(i => helpMatches([i.id, i.title, i.zh, i.en].join(" "), query)), query);
}
assert.equal(helpMatches("ADC", ".*"), false);
const pieces = [];
const text = "Serial [TX] tx+ <img> abc";
const node = { nodeValue: text, replaceWith() {} };
const doc = {
  createTreeWalker: () => ({ currentNode: node, once: true, nextNode() {
    const prev = this.once;
    this.once = false;
    return prev;
  } }),
  createElement: tag => ({ tag, dataset: {}, style: {} }),
  createDocumentFragment: () => ({ append: part => pieces.push(part) }),
};
highlightHelp({ ownerDocument: doc, querySelectorAll: () => [] }, "[tx] TX+ <img>");
assert.deepEqual(pieces.filter(p => p.tag === "mark").map(p => p.textContent), ["[TX]", "tx+", "<img>"]);
assert.equal(pieces.map(p => p.textContent ?? p).join(""), text);
console.log("Help pages, bilingual summaries, literal highlighting passed", HELP_GROUPS.length, ids.size);
