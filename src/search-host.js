import { emitTo, listen } from "@tauri-apps/api/event";

function appearance() {
  const root = document.documentElement;
  const {theme, resolvedTheme, preset, scene, glass, uiScale, uiStyle} = root.dataset;
  const computed = getComputedStyle(root);
  const keys = ["--primary", "--primary-foreground", "--ring", "--background", "--foreground",
    "--muted-foreground", "--destructive", "--destructive-foreground", "--border",
    "--surface-0", "--surface-1", "--surface-2", "--surface-3", "--surface-line", "--surface-line-soft", "--ui-scale", "--ui-font", "--font-ui", "--tint-h", "--scheme-h",
    "--glass-blur", "--glass-sat", "--glass-surf", "--glass-input", "--glass-chrome", "--glass-modal", "--glass-content", "--glass-card"];
  return {
    attributes: {theme:theme || "",resolvedTheme:resolvedTheme || "",preset:preset || "",scene:scene || "",glass:glass || "",uiScale:uiScale || "",uiStyle:uiStyle || ""},
    styles: Object.fromEntries(keys.map(key => [key, computed.getPropertyValue(key).trim()])),
  };
}

export async function createSearchHost(api, createFinder) {
  let session, initial, query, mode, revision, serial = 0;
  const close = () => api.invoke("close_global_search");
  const changes = new MutationObserver(()=>{
    if (!session) return;
    emitTo("search","finder:results",{session,appearance:appearance()}).catch(error=>api.toast(String(error)));
  });
  function publish(data) {
    if (!session || !data) return;
    const packet = {session,revision,serial:++serial,data,initial,mode};
    initial = null;
    emitTo("search","finder:results",packet).catch(error => {
      if (session === packet.session) api.toast(String(error));
    });
  }
  const global = createFinder(publish,close);
  const dispatch = event => (mode === "page" ? api.pageFind.dispatch : global)(event);
  function reset() {
    changes.disconnect();
    session = initial = null;
    dispatch({type:"close"});
  }
  function begin(event) {
    dispatch({type:"close"});
    mode = event.mode === "page" ? "page" : "global";
    dispatch({...event,type:"begin",publish,leave:close,tree:api.tree,jump:api.jump,onError:error=>api.toast(String(error))});
  }
  await listen("finder:closed",reset,{target:"main"});
  await listen("finder:request",({payload})=>{
    const {type} = payload;
    if (type === "ready") {
      reset();
      session = payload.session;
      revision = 0;
      initial = {query,english:api.english(),...appearance()};
      begin({query,mode});
      changes.observe(document.documentElement,{attributes:true,attributeFilter:["style","data-theme","data-resolved-theme","data-scene","data-glass","data-preset","data-ui-scale","data-ui-style"]});
    } else if (session && payload.session === session) {
      if (type === "close") {
        reset();
        close().catch(error=>api.toast(String(error)));
      } else if (["mode","query","scope"].includes(type)) {
        if (payload.revision <= revision) return;
        revision = payload.revision;
        query = payload.query ?? query;
        if (type === "mode" || payload.mode !== mode) begin({...payload,query});
        else dispatch(payload);
      } else if (["choose","step"].includes(type) && payload.revision === revision) dispatch(payload);
    }
  },{target:"main"});

  let toggle = Promise.resolve();
  return (text,nextMode)=>{
    toggle = toggle.catch(()=>{}).then(async ()=>{
      if (session && (mode !== nextMode || nextMode === "page")) {
        // Keep the user's query when the main window owns the shortcut.
        await emitTo("search","finder:results",{session,changeMode:nextMode});
        return api.invoke("toggle_global_search",{english:api.english(),focusOnly:true});
      }
      if (!session) {
        query = (text || "").slice(0,240);
        mode = nextMode;
      }
      return api.invoke("toggle_global_search",{english:api.english(),focusOnly:false});
    });
    return toggle;
  };
}
