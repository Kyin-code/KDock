/**
 * Startup bridge that binds `agent://host_call` and `agent://host_cancel`
 * synchronously while lazy-loading `src/agent-host-dispatch.js` on first use.
 * Preserves FIFO call/cancel ordering across cold import and coalesces
 * duplicate in-flight `id` waiters so outer import failure sends at most one
 * `agent_host_result` per `id`.
 */
export function createLazyHostBinder({ invoke, loadDispatcher }) {
  let dispatcher = null;
  let loadPromise = null;
  const loadingIds = new Set();

  function ensureDispatcher() {
    if (dispatcher) return Promise.resolve(dispatcher);
    return (loadPromise ??= (async () => loadDispatcher())()
      .then((d) => (dispatcher = d))
      .catch((err) => { loadPromise = null; throw err; }));
  }

  async function onHostCall(raw) {
    let d = dispatcher;
    if (!d) {
      const id = typeof raw?.id === "number" && Number.isSafeInteger(raw.id) && raw.id > 0 ? raw.id : null;
      if (id && loadingIds.has(id)) return;
      if (id) loadingIds.add(id);
      try {
        d = await ensureDispatcher();
      } catch (err) {
        if (id) await invoke("agent_host_result", { id, ok: false, result: String(err?.message || err) }).catch(() => {});
        return;
      } finally {
        if (id) loadingIds.delete(id);
      }
    }
    return d.handleCall(raw);
  }

  function onHostCancel(raw) {
    if (dispatcher) return dispatcher.handleCancel(raw);
    if (loadPromise) return loadPromise.then((d) => d.handleCancel(raw)).catch(() => false);
    return false;
  }

  async function bind(on) {
    await on("agent://host_call", (ev) => onHostCall(ev?.payload));
    await on("agent://host_cancel", (ev) => { void onHostCancel(ev?.payload); });
  }

  return { onHostCall, onHostCancel, bind };
}
