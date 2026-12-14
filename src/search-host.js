import { emitTo, listen } from "@tauri-apps/api/event";

function appearance() {
  const root = document.documentElement;
  const {theme, resolvedTheme, preset, scene, uiScale} = root.dataset;
  const keys = ["--primary", "--ring", "--ui-scale", "--ui-font", "--tint-h", "--scheme-h"];
  return {
    attributes: {theme, resolvedTheme, preset, scene, uiScale},
    styles: Object.fromEntries(keys.map(key => [key, root.style.getPropertyValue(key)])),
  };
}

export async function createSearchHost(api, createFinder) {
  let session, initial, query, revision, serial = 0;
  const close = () => api.invoke("close_global_search");
  const dispatch = createFinder(data => {
    if (!session || !data) return;
    const packet = {session, revision, serial: ++serial, data, initial};
    initial = null;
    emitTo("search", "finder:results", packet).catch(error => {
      if (session === packet.session) api.toast(String(error));
    });
  }, close);

  function reset() {
    session = initial = null;
    dispatch({type:"close"});
  }
  await listen("finder:closed", reset, {target:"main"});
  await listen("finder:request", ({payload}) => {
    const {type} = payload;
    if (type === "ready") {
      reset();
      session = payload.session;
      revision = 0;
      initial = {query, english:api.english(), ...appearance()};
      dispatch({type:"begin", query});
    } else if (session && payload.session === session) {
      if (type === "close") {
        reset();
        close().catch(error => api.toast(String(error)));
      } else if (type === "query" || type === "scope") {
        if (payload.revision <= revision) return;
        revision = payload.revision;
        dispatch(payload);
      } else if (type === "choose" && payload.revision === revision) {
        dispatch(payload);
      }
    }
  }, {target:"main"});

  // Serialize rapid repeated shortcuts while the native window is being built.
  let toggle = Promise.resolve();
  return text => {
    toggle = toggle.catch(() => {}).then(() => {
      query = (text || "").slice(0,240);
      return api.invoke("toggle_global_search", {english:api.english()});
    });
    return toggle;
  };
}
