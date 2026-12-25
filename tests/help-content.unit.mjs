import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { HELP_GROUPS, HELP_TITLE_EN } from "../src/help-content.js";
import { dynamicSummaries, summaries } from "../src/help-summaries.js";
import { readHelpSummary } from "../src/context-help.js";
import { helpMatches, highlightHelp } from "../src/help-view.js";

const ids = new Set();
for (const group of HELP_GROUPS) {
  assert.ok(group.items.some(item => item.zh.includes("### 排障速查") && item.en.includes("### Troubleshooting")), group.title);
  for (const item of group.items) {
    assert.ok(!ids.has(item.id), item.id);
    ids.add(item.id);
    assert.ok(HELP_TITLE_EN[item.title] && item.zh.trim() && item.en.trim());
  }
}
assert.equal(ids.size, 119, "keep the full help center, including non-menu articles");

// Default page menus use template headings and the lazily mounted chart headings.
// USB network controls only appear after changing the capture mode.
const topics = new Set();
for (const file of ["../index.html", "../src/live-chart.js"]) {
  const source = await readFile(new URL(file, import.meta.url), "utf8");
  for (const [, id] of source.matchAll(/data-help-topic="([^"]+)"/g)) topics.add(id);
}
assert.equal(topics.size, 62);
assert.deepEqual(new Set(Object.keys(summaries)), topics, "summaries must match the page menus exactly");
const usb = await readFile(new URL("../src/usb-page.js", import.meta.url), "utf8");
const talk = await readFile(new URL("../src/agent-talk.js", import.meta.url), "utf8");
const dynamic = new Set([
  ...[...usb.matchAll(/\.dataset\.helpTopic\s*=\s*"([^"]+)"/g)].map(m => m[1]),
  ...[...talk.matchAll(/data-help-topic="([^"]+)"/g)].map(m => m[1]),
]);
assert.ok(dynamic.has("help-usb-network") && !topics.has("help-usb-network"));
assert.ok(dynamic.has("help-agent-talk") && !topics.has("help-agent-talk"));
assert.deepEqual(new Set(Object.keys(dynamicSummaries)), dynamic);
for (const id of [...topics, ...dynamic]) {
  assert.ok(ids.has(id), id);
  const pair = await readHelpSummary(id);
  assert.deepEqual(pair, dynamic.has(id) ? dynamicSummaries[id] : summaries[id], id);
  assert.ok(Array.isArray(pair) && pair.length === 2 && pair.every(s => typeof s === "string" && s.trim()), id);
}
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
console.log("Help pages, bilingual summaries, literal highlighting passed", HELP_GROUPS.length, ids.size, topics.size, dynamic.size);
