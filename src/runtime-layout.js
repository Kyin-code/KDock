import "./runtime-layout.css";

const $ = id => document.getElementById(id);
const clamp = (v, min, max) => Math.min(max, Math.max(min, Math.round(v)));

// Height preferences are layout pixels. Only a deliberate resize changes them.
function verticalGrip(grip, parent, bounds, render, key) {
  let preferred = Number(localStorage.getItem(key)) || 0;
  let drag;
  function refresh() {
    if (!parent.clientHeight || !grip.offsetHeight) return;
    const {min,max,initial,snap} = bounds();
    let height = clamp(preferred || initial, min, max);
    if (snap && height<snap) height = height<(min+snap)/2 ? min : snap;
    render(height);
    grip.setAttribute("aria-valuemin",min);
    grip.setAttribute("aria-valuemax",max);
    grip.setAttribute("aria-valuenow",height);
  }
  function set(value, save=true) {
    preferred = value;
    if (save) {
      if (value) localStorage.setItem(key,String(value));
      else localStorage.removeItem(key);
    }
    refresh();
  }
  const height = () => Number(grip.getAttribute("aria-valuenow"));
  grip.addEventListener("pointerdown", e => {
    if (e.button !== 0 || drag) return;
    refresh();
    drag = {id:e.pointerId, y:e.clientY, height:height(), preferred,
      scale:parent.getBoundingClientRect().height / parent.offsetHeight || 1};
    grip.setPointerCapture(e.pointerId);
    grip.classList.add("dragging");
    e.preventDefault();
  });
  grip.addEventListener("pointermove", e => {
    if (drag?.id !== e.pointerId) return;
    const {min,max} = bounds();
    set(clamp(drag.height + (drag.y-e.clientY)/drag.scale,min,max),false);
  });
  function end(e) {
    if (drag?.id !== e.pointerId) return;
    const last=drag;
    drag=null;
    grip.classList.remove("dragging");
    if (e.type==="pointercancel") set(last.preferred,false);
    else if (height()!==last.height) set(height());
    else set(last.preferred,false);
  }
  for (const type of ["pointerup","pointercancel","lostpointercapture"]) grip.addEventListener(type,end);
  grip.addEventListener("dblclick",()=>set(0));
  grip.addEventListener("keydown",e=>{
    const {min,max,snap}=bounds();
    const step=e.shiftKey ? 40 : 10;
    if (snap && ((e.key==="ArrowUp" && height()===min) || (e.key==="ArrowDown" && height()<=snap))) {
      e.preventDefault();
      set(e.key==="ArrowUp" ? snap : min);
      return;
    }
    const next={ArrowUp:height()+step, ArrowDown:height()-step, Home:min, End:max}[e.key];
    if (next==null) return;
    e.preventDefault();
    set(clamp(next,min,max));
  });
  const observer=new ResizeObserver(refresh);
  observer.observe(parent);
  observer.observe(grip);
  refresh();
  return {refresh,observer,set,height};
}

export function bindRuntimeLayout(translate) {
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
    const initial=free<210 ? compact : clamp(free*.2,minimum,154);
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
      resize.set(Math.max(minimum,lastOpen || limits().initial));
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
}
