import assert from "node:assert/strict";
import { bindSeqLimit, parseStepLimit } from "../src/seq-limit.js";

const nodes = new Map();
const get = (id) => {
  if (!nodes.has(id)) nodes.set(id, { setAttribute() {}, focus() {} });
  return nodes.get(id);
};
let persisted = null;
const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: { getItem: () => persisted, setItem: (_, data) => { persisted = data; } },
});
globalThis.document = { getElementById: get, documentElement: { dataset: { lang: "zh" } } };
try {
  for (const value of ["", "0", "1e4", "1.2", "9999999999999999999999"]) assert.equal(parseStepLimit(value), null);
  const limit = bindSeqLimit();
  const toggle = get("sq-limit-enabled"), field = get("sq-max-steps");
  assert.equal(field.value, "400");
  assert.match(get("sq-limit-hint").textContent, /4000/);
  field.value = "invalid";
  field.oninput();
  assert.throws(() => limit.start(), RangeError);
  field.value = "4000";
  field.oninput();
  assert.equal(limit.start(), 4000);
  assert.equal(field.disabled, true);
  limit.finish();
  toggle.checked = false;
  toggle.onchange();
  assert.match(get("sq-limit-hint").textContent, /停止/);
  assert.equal(limit.start(), null);
  limit.finish();
  document.documentElement.dataset.lang = "en";
  bindSeqLimit();
  assert.equal(toggle.checked, false);
  assert.match(get("sq-limit-hint").textContent, /Stop/);
  toggle.checked = true;
  toggle.onchange();
  assert.equal(field.value, "4000");
} finally {
  if (original) Object.defineProperty(globalThis, "localStorage", original);
  else delete globalThis.localStorage;
  delete globalThis.document;
}
console.log("seq-limit passed");
