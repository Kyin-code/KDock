// Page-level lazy loaders. A failed load is evicted so the user can retry after
// a transient filesystem/IPC error; successful modules are shared by all callers.
const pending = new Map();

function once(key, importer) {
  let promise = pending.get(key);
  if (!promise) {
    promise = importer().catch((error) => {
      pending.delete(key);
      throw error;
    });
    pending.set(key, promise);
  }
  return promise;
}

export const loadHelpPage = () => once("help", () => import("./help-content.js"));
export const loadHelpView = () => once("help-view", () => import("./help-view.js"));
export const loadLiveChartPage = () => once("live-chart", () => import("./live-chart.js"));
export const loadLogicPage = () => once("logic", () => import("./logic-analyzer.js"));
export const loadRuntimePage = () => once("runtime", () => import("./runtime-graph.js"));
export const loadToolsPage = () => once("tools", () => import("./tools-batch-calc.js"));
export const loadScopePage = () => once("scope", () => import("./scope-page.js"));
export const loadDebugPage = () => once("debug", () => import("./debug-page.js"));
export const loadCapturePage = () => once("capture", () => import("./capture-page.js"));
export const loadFlashPage = () => once("flash", () => import("./flash-page.js"));
export const loadUsbPage = () => once("usb", () => import("./usb-page.js"));

export function loadUPlot() {
  return once("uplot", async () => {
    const [module] = await Promise.all([
      import("uplot"),
      import("uplot/dist/uPlot.min.css"),
    ]);
    return module.default;
  });
}
