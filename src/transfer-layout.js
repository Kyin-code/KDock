import "./transfer-layout.css";
import { verticalGrip } from "./vertical-grip.js";

const $ = (id) => document.getElementById(id);
const minHeight = (el) => parseFloat(getComputedStyle(el).minHeight) || 0;

export function bindTransferLayout(en) {
  const host = $("xfer-terminal-host");
  const input = host.querySelector(".txpane");
  const output = host.querySelector(".outpane");
  const splitter = $("rx-grip");
  const fixed = [...host.querySelectorAll(".outhead, .xfer-splitter, .toolbar, .term-bar, .upg-bottom-dock, .outfoot, .xfer-tabbar")];
  const controlsHeight = () => fixed.reduce((sum, el) => sum + (el.hidden || !host.contains(el) ? 0 : el.offsetHeight), 0);
  const paramsEdge = $("xfer-params-grip");

  const resize = verticalGrip(splitter, host, () => {
    const min = minHeight(input);
    const max = Math.max(min, host.clientHeight - controlsHeight() - minHeight(output));
    return { min, max, initial: input.offsetHeight };
  }, (height, changed) => {
    if (!input.offsetHeight || input.hasAttribute("data-collapsing")) return;
    const next = changed ? height + "px" : "";
    if (input.style.getPropertyValue("--xfer-input-height") !== next) {
      input.style.setProperty("--xfer-input-height", next);
    }
    if (!changed) return input.offsetHeight;
  }, "kdock_inpane_h");
  for (const el of [...fixed, input]) resize.observer.observe(el);

  // Compact parameter strip resize grip (used on pages that still have a right panel, e.g. Commands)
  const split = paramsEdge?.parentElement;
  const params = $("params");
  if (paramsEdge && split && params) {
    const strip = verticalGrip(paramsEdge, split, () => {
      const min = 44;
      const free = host.clientHeight - controlsHeight() - minHeight(input) - minHeight(output);
      const limit = host.hidden ? split.clientHeight - 180 : params.offsetHeight + free;
      const max = Math.max(min, Math.min(Math.floor(split.clientHeight * .55), limit));
      return { min, max, initial: params.offsetHeight };
    }, (height, changed) => {
      if (!params.offsetHeight || input.hasAttribute("data-collapsing")) return;
      const next = changed ? height + "px" : "";
      for (const key of ["--xfer-params-height", "--xfer-params-max"]) {
        if (split.style.getPropertyValue(key) !== next) split.style.setProperty(key, next);
      }
      if (!changed) return params.offsetHeight;
    }, "kdock_xfer_params_h");
    for (const el of [params, host, ...fixed]) strip.observer.observe(el);
  }

  function sync() {
    for (const edge of [splitter, paramsEdge]) {
      if (!edge) continue;
      edge.title = en("拖动调整高度，双击复位");
      edge.setAttribute("aria-label", edge === paramsEdge ? en("参数区高度") : en("输入区高度"));
    }
  }
  sync();
  window.kdockOnLang?.(sync);
}
