import "./transfer-layout.css";
import { verticalGrip } from "./vertical-grip.js";

const $ = id => document.getElementById(id);
const minHeight = el => parseFloat(getComputedStyle(el).minHeight) || 0;

export function bindTransferLayout(en) {
  const host = $("xfer-terminal-host");
  const input = host.querySelector(".txpane");
  const output = host.querySelector(".outpane");
  const fixed = [...host.querySelectorAll(".outhead, .toolbar, .outfoot")];
  const controlsHeight = () => fixed.reduce((sum, el) => sum + el.offsetHeight, 0);
  const logEdge = $("rx-edge"), inputEdge = $("tx-edge"), paramsEdge = $("xfer-params-grip");
  const resize = verticalGrip(logEdge, host, () => {
    const min = minHeight(input);
    const max = Math.max(min, host.clientHeight - controlsHeight() - minHeight(output));
    return { min, max, initial: input.offsetHeight };
  }, (height, changed) => {
    input.style.height = changed ? height + "px" : "";
    if (!changed) return input.offsetHeight;
  }, "kdock_inpane_h", [inputEdge, $("rx-grip")]);
  for (const el of [...fixed, input]) resize.observer.observe(el);

  // A compact connection strip has a content-driven height until the first drag.
  const split = paramsEdge.parentElement;
  const params = $("params");
  const strip = verticalGrip(paramsEdge, split, () => {
    const min = 44;
    const free = host.clientHeight - controlsHeight() - minHeight(input) - minHeight(output);
    const limit = host.hidden ? split.clientHeight - 180 : params.offsetHeight + free;
    const max = Math.max(min, Math.min(Math.floor(split.clientHeight * .55), limit));
    return { min, max, initial: params.offsetHeight };
  }, (height, changed) => {
    split.style.setProperty("--xfer-params-height", changed ? height + "px" : "");
    if (!changed) return params.offsetHeight;
  }, "kdock_xfer_params_h");
  for (const el of [params, host, ...fixed]) strip.observer.observe(el);

  function sync() {
    for (const edge of [logEdge, inputEdge, paramsEdge]) {
      edge.title = en("拖动调整高度，双击复位");
      edge.setAttribute("aria-label", edge === paramsEdge ? en("参数区高度") : en("输入区高度"));
    }
  }
  sync();
  window.kdockOnLang?.(sync);
}
