import "./runtime-layout.css";
import { clamp, verticalGrip } from "./vertical-grip.js";

const $ = id => document.getElementById(id);

export function bindRuntimeLayout(translate, shouldExpandLog = () => true) {
  const log=$("rt-log"), box=$("rt-logbox"), grip=$("rt-log-grip"), toggle=$("rt-log-toggle");
  const work=box.parentElement;
  const compact=38, minimum=90;
  let lastOpen=Number(localStorage.getItem("kdock_rt_log_open")) || 0;
  function limits() {
    const style=getComputedStyle(work);
    const reserved=parseFloat(style.paddingTop)+parseFloat(style.paddingBottom)+
      4*parseFloat(style.rowGap)+grip.offsetHeight+
      work.firstElementChild.offsetHeight+work.querySelector(".rtfilter").offsetHeight;
    const free=work.clientHeight-reserved;
    const max=Math.max(minimum,free-120);
    const idleCollapsed = !shouldExpandLog();
    const initial=(free<210 || idleCollapsed) ? compact : clamp(free*.16,minimum,128);
    return {min:compact,max,initial,snap:minimum};
  }
  const resize=verticalGrip(grip,work,limits, height=>{
    const show=height>compact;
    const atEnd=log.scrollHeight-log.clientHeight-log.scrollTop<4;
    box.style.height=height+"px";
    toggle.setAttribute("aria-expanded",String(show));
    log.hidden=!show;
    if (show && atEnd) log.scrollTop=log.scrollHeight;
  },"kdock_rt_log_h");
  resize.observer.observe(work.firstElementChild);
  resize.observer.observe(work.querySelector(".rtfilter"));
  toggle.onclick=()=>{
    if(log.hidden) {
      resize.set(Math.max(minimum,lastOpen || clamp(work.clientHeight * 0.18, minimum, 128)));
      log.scrollTop=log.scrollHeight;
    } else {
      lastOpen=resize.height();
      localStorage.setItem("kdock_rt_log_open",String(lastOpen));
      resize.set(compact);
    }
  };
  const params=$("rt-params-grip");
  if (params) {
    const split=params.parentElement;
    verticalGrip(params,split,()=>{
      const h=split.clientHeight;
      return {min:66,max:Math.max(66,Math.min(Math.floor(h*.55),h-220)),initial:clamp(h*.30,84,220)};
    },height=>split.style.setProperty("--rt-params-height",height+"px"),"kdock_rt_params_h");
  }
  const sync=()=>{
    const hint=translate("拖动调整高度，双击复位","Drag to resize, double-click to reset");
    grip.title=hint;
    grip.setAttribute("aria-label",translate("分析日志高度","Analysis log height"));
    if (params) {
      params.title=hint;
      params.setAttribute("aria-label",translate("参数区高度","Inspector height"));
    }
    resize.refresh();
  };
  sync();
  window.kdockOnLang?.(sync);
  return { refresh: () => resize.refresh() };
}
