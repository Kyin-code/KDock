/**
 * Unified `agent://host_call` and `agent://host_cancel` dispatcher shared by
 * production (`src/main.js`) and unit tests (`tests/phase5a-ui.unit.mjs`).
 *
 * Guarantees:
 * - Strict `(id, session)` validation & exact matching for cancellation of both
 *   `edithere_annotate` and `flow_run`.
 * - Explicit `flow_run` ownership (`ownsFlow`) + `AbortSignal` so cancelling during
 *   cold-load never starts a flow afterwards, and cancelling a rejected `flow_run`
 *   never calls `sqRequestStop()` on an unrelated manual sequencer run.
 * - In-flight same-`id` re-entry deduplication so stale aborts never steal a live `id`.
 * - Single `agent_host_result` reply constructed once and dispatched in an isolated
 *   `try/finally` (IPC rejection never triggers a second `ok: false` reply).
 */

function validCallId(raw) {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0 ? raw : null;
}

function validSessionId(raw) {
  return typeof raw === "string" && raw.trim().length > 0 ? raw : "";
}

export function createAgentHostDispatcher({
  invoke,
  hostTools,
  isEnglish = () => false,
  isFlowRunning = () => false,
  stopFlow = () => {},
  loadAnnotate = () => import("./visual-annotate.js"),
}) {
  const activeCalls = new Map();

  async function sendResultOnce(reply) {
    try {
      await invoke("agent_host_result", reply);
    } catch {
      // Never emit a second fallback reply when agent_host_result itself rejects.
    }
  }

  async function handleCall(rawPayload) {
    if (!rawPayload || typeof rawPayload !== "object") {
      return { status: "ignored", reason: "invalid-payload" };
    }
    const id = validCallId(rawPayload.id);
    const session = validSessionId(rawPayload.session);
    const tool = typeof rawPayload.tool === "string" ? rawPayload.tool.trim() : "";
    if (!id || !tool) {
      return { status: "ignored", reason: "invalid-id-or-tool" };
    }
    if (activeCalls.has(id)) {
      return { status: "deduped", id };
    }

    const isAnnotate = tool === "edithere_annotate";
    const isFlowRun = tool === "flow_run";
    if ((isAnnotate || isFlowRun) && !session) {
      await sendResultOnce({
        id,
        ok: false,
        result: isAnnotate ? "Invalid annotation session" : "Invalid flow session",
      });
      return { status: "rejected", id, reason: "invalid-session" };
    }
    const fn = isAnnotate ? null : hostTools?.[tool];
    if (!isAnnotate && typeof fn !== "function") {
      await sendResultOnce({ id, ok: false, result: `前端没有实现工具 ${tool}` });
      return { status: "missing-tool", id };
    }

    const args = rawPayload.args && typeof rawPayload.args === "object" ? rawPayload.args : {};
    const controller = isAnnotate || isFlowRun ? new AbortController() : null;
    const entry = { id, session, tool, controller, ownsFlow: false, done: false };
    activeCalls.set(id, entry);
    let reply;
    try {
      try {
        if (isAnnotate) {
          if (controller.signal.aborted) {
            throw new DOMException("Annotation cancelled", "AbortError");
          }
          const mod = await loadAnnotate();
          if (controller.signal.aborted) {
            throw new DOMException("Annotation cancelled", "AbortError");
          }
          if (typeof mod?.annotateImages !== "function") {
            throw new Error("Visual annotation module unavailable");
          }
          const res = await mod.annotateImages(args, {
            invoke,
            signal: controller.signal,
            english: isEnglish,
          });
          if (controller.signal.aborted) {
            throw new DOMException("Annotation cancelled", "AbortError");
          }
          reply = { id, ok: true, result: JSON.stringify(res) };
        } else if (isFlowRun) {
          if (controller.signal.aborted) {
            throw new DOMException("Flow cancelled", "AbortError");
          }
          const res = await fn.call(hostTools, args, {
            session,
            signal: controller.signal,
            markFlowOwned: (owned) => { entry.ownsFlow = !!owned; },
          });
          if (controller.signal.aborted) {
            throw new DOMException("Flow cancelled", "AbortError");
          }
          reply = { id, ok: true, result: String(res == null ? "ok" : res) };
        } else {
          const res = await fn.call(hostTools, args, { session });
          reply = { id, ok: true, result: String(res == null ? "ok" : res) };
        }
      } catch (err) {
        reply = {
          id,
          ok: false,
          result: String(
            err?.message || err || (isAnnotate ? "Annotation cancelled" : isFlowRun ? "Flow cancelled" : "Error"),
          ),
        };
      }
      entry.ownsFlow = false;
      entry.done = true;
      await sendResultOnce(reply);
    } finally {
      entry.ownsFlow = false;
      if (activeCalls.get(id) === entry) activeCalls.delete(id);
    }
    return { status: reply.ok ? "ok" : "error", id };
  }

  function handleCancel(rawPayload) {
    if (!rawPayload || typeof rawPayload !== "object") return false;
    const id = validCallId(rawPayload.id);
    const session = validSessionId(rawPayload.session);
    if (!id || !session) return false;
    const entry = activeCalls.get(id);
    if (!entry || entry.session !== session || entry.done) return false;
    if (entry.tool === "edithere_annotate") {
      entry.controller?.abort();
      return true;
    }
    if (entry.tool === "flow_run") {
      entry.controller?.abort();
      if (entry.ownsFlow && isFlowRunning()) stopFlow();
      return true;
    }
    return false;
  }

  async function bind(on) {
    await on("agent://host_call", (ev) => { void handleCall(ev?.payload); });
    await on("agent://host_cancel", (ev) => { handleCancel(ev?.payload); });
  }

  return {
    activeCalls,
    handleCall,
    handleCancel,
    bind,
  };
}
