export const clamp = (v, min, max) => Math.min(max, Math.max(min, Math.round(v)));

// Height preferences are layout pixels. Only a deliberate resize changes them.
export function verticalGrip(grip, parent, bounds, render, key, extra = []) {
  const handles = [grip, ...extra];
  let preferred = Number(localStorage.getItem(key)) || 0;
  let drag;
  function refresh() {
    if (!parent.clientHeight || !grip.offsetHeight) return;
    const {min,max,initial,snap} = bounds();
    let height = clamp(preferred || initial, min, max);
    if (snap && height<snap) height = height<(min+snap)/2 ? min : snap;
    // Resetting to CSS auto can change the height immediately. Keyboard input
    // can arrive before ResizeObserver reports the new layout.
    const measured = render(height, !!preferred);
    if (measured != null) height = clamp(measured, min, max);
    for (const handle of handles) {
      for (const [key, value] of [["aria-valuemin", min], ["aria-valuemax", max], ["aria-valuenow", height]]) {
        if (handle.getAttribute(key) !== String(value)) handle.setAttribute(key, value);
      }
    }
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
  for (const handle of handles) {
    handle.addEventListener("pointerdown", e => {
      if (e.button !== 0 || drag) return;
      refresh();
      drag = {id:e.pointerId, y:e.clientY, height:height(), preferred,
        scale:parent.getBoundingClientRect().height / parent.offsetHeight || 1};
      handle.setPointerCapture(e.pointerId);
      handle.classList.add("dragging");
      e.preventDefault();
    });
    handle.addEventListener("pointermove", e => {
      if (drag?.id !== e.pointerId) return;
      const {min,max} = bounds();
      set(clamp(drag.height + (drag.y-e.clientY)/drag.scale,min,max),false);
    });
    function end(e) {
      if (drag?.id !== e.pointerId) return;
      const last=drag;
      drag=null;
      handle.classList.remove("dragging");
      if (e.type==="pointercancel") set(last.preferred,false);
      else if (height()!==last.height) set(height());
      else set(last.preferred,false);
    }
    for (const type of ["pointerup","pointercancel","lostpointercapture"]) handle.addEventListener(type,end);
    handle.addEventListener("dblclick",()=>set(0));
    handle.addEventListener("keydown",e=>{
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
  }
  // Avoid writing layout while the browser is delivering size notifications.
  let pending = false;
  const observer = new ResizeObserver(() => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      if (parent.isConnected !== false && !parent.hidden) refresh();
    });
  });
  observer.observe(parent);
  observer.observe(grip);
  refresh();
  return {refresh,observer,set,height};
}
