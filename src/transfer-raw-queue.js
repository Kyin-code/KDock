/**
 * Per-slot, generation-isolated raw-input queue for ASCII interactive terminal mode,
 * plus repeat/IME guard for transfer send-box Enter / Ctrl+Enter shortcuts.
 *
 * Key invariants:
 * - Each connection slot owns an independent state object and monotonically increasing epoch.
 * - `clear(slotId)` advances the slot epoch and evicts the entire old state object so a
 *   reconnect on the same slot allocates a brand-new queue; late resolve/reject of an old
 *   in-flight send only touches its own cancelled state and never drops or pollutes new input.
 * - On an active-generation send failure, queued tail chunks for that failed generation are
 *   discarded and `onError` is notified so stale text never piggybacks on the next keypress.
 */

export function createAsciiRawQueue({
  send,
  isSlotConnected = () => true,
  onError = null,
} = {}) {
  const epochs = new Map();
  const slots = new Map();

  const epochOf = (slotId) => epochs.get(slotId) || 1;

  const stateOf = (slotId) => {
    let st = slots.get(slotId);
    if (!st) {
      st = { pending: "", waiters: [], busy: false, epoch: epochOf(slotId), cancelled: false };
      slots.set(slotId, st);
    }
    return st;
  };

  const settleWaiters = (list, ok, err = null) => {
    for (const w of list) {
      try {
        if (ok) w.onSuccess?.();
        else w.onError?.(err);
      } catch {
        // Isolate caller callback errors from queue drain
      }
    }
  };

  const isStateCurrent = (slotId, st) => (
    !st.cancelled &&
    slots.get(slotId) === st &&
    epochOf(slotId) === st.epoch
  );

  const drain = async (slotId, st) => {
    if (st.busy) return;
    st.busy = true;
    let failed = false;
    let activeWaiters = [];
    try {
      while (st.pending) {
        if (!isStateCurrent(slotId, st) || !isSlotConnected(slotId)) {
          const dropped = st.waiters.splice(0);
          st.pending = "";
          settleWaiters(dropped, false, new Error("cancelled"));
          return;
        }
        const chunk = st.pending;
        activeWaiters = st.waiters.splice(0);
        st.pending = "";
        const isCurrent = () => isStateCurrent(slotId, st) && isSlotConnected(slotId);
        const res = await send(slotId, chunk, { epoch: st.epoch, isCurrent });
        if (!isCurrent() || res === false) {
          const dropped = activeWaiters.concat(st.waiters.splice(0));
          activeWaiters = [];
          st.pending = "";
          settleWaiters(dropped, false, new Error("aborted"));
          return;
        }
        const done = activeWaiters;
        activeWaiters = [];
        settleWaiters(done, true);
      }
    } catch (err) {
      failed = true;
      const dropped = activeWaiters.concat(st.waiters.splice(0));
      activeWaiters = [];
      st.pending = "";
      settleWaiters(dropped, false, err);
      if (isStateCurrent(slotId, st)) {
        onError?.(err, slotId, st.epoch);
      }
    } finally {
      st.busy = false;
      if (!failed && st.pending && isStateCurrent(slotId, st) && isSlotConnected(slotId)) {
        void drain(slotId, st);
      }
    }
  };

  return {
    generation(slotId) {
      return epochOf(slotId);
    },
    capture(slotId) {
      const epoch = epochOf(slotId);
      const validAtCapture = Boolean(slotId) && Boolean(isSlotConnected(slotId));
      return {
        slotId,
        epoch,
        validAtCapture,
        isValid(activeSlotId = slotId) {
          return (
            validAtCapture &&
            !!slotId &&
            activeSlotId === slotId &&
            epochOf(slotId) === epoch &&
            isSlotConnected(slotId)
          );
        },
      };
    },
    advance(slotId) {
      return this.clear(slotId);
    },
    enqueue(slotId, text, expectedEpoch = null, hooks = null) {
      if (!slotId || !text) return false;
      if (expectedEpoch != null && epochOf(slotId) !== expectedEpoch) return false;
      if (!isSlotConnected(slotId)) return false;
      const st = stateOf(slotId);
      st.pending += text;
      if (hooks && (hooks.onSuccess || hooks.onError)) st.waiters.push(hooks);
      void drain(slotId, st);
      return true;
    },
    clear(slotId) {
      if (!slotId) return;
      const nextEpoch = epochOf(slotId) + 1;
      epochs.set(slotId, nextEpoch);
      const oldSt = slots.get(slotId);
      if (oldSt) {
        oldSt.cancelled = true;
        oldSt.pending = "";
        const dropped = oldSt.waiters.splice(0);
        slots.delete(slotId);
        settleWaiters(dropped, false, new Error("cancelled"));
      }
      return nextEpoch;
    },
    clearAll() {
      const keys = new Set([...epochs.keys(), ...slots.keys()]);
      for (const slotId of keys) this.clear(slotId);
    },
    pendingText(slotId) {
      return slots.get(slotId)?.pending || "";
    },
    isBusy(slotId) {
      return !!slots.get(slotId)?.busy;
    },
  };
}

export function createTransferEnterGuard({ imeGraceMs = 50 } = {}) {
  let composing = false;
  let lastCompositionEnd = -Infinity;

  return {
    onCompositionStart() {
      composing = true;
    },
    onCompositionEnd(now = Date.now()) {
      composing = false;
      lastCompositionEnd = now;
    },
    isImeActive(ev, now = Date.now()) {
      if (!ev) return false;
      if (ev.isComposing || ev.keyCode === 229 || ev.key === "Process") return true;
      if (composing) return true;
      return Number.isFinite(lastCompositionEnd) && (now - lastCompositionEnd) >= 0 && (now - lastCompositionEnd) < imeGraceMs;
    },
    classify(ev, now = Date.now()) {
      if (!ev || this.isImeActive(ev, now)) return "ignore";
      if (ev.key !== "Enter") return "ignore";
      if ((ev.ctrlKey || ev.metaKey) && !ev.altKey) {
        return ev.repeat ? "suppress-repeat" : "send-ctrl";
      }
      if (!ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        return ev.repeat ? "suppress-repeat" : "send-enter";
      }
      return "ignore";
    },
  };
}

/**
 * Live RX terminal private-mode tracker isolated by `(slotId, epoch)`:
 * - Tracks `ESC[?2004h/l` (bracketed paste), `ESC[?1h/l` (application cursor),
 *   and `ESC[?25h/l` (cursor visibility) directly from live RX frames, even while
 *   display is paused (`rxPaused = true`).
 * - Resets to unknown/disabled on every connection/disconnect/error boundary and
 *   never infers protection state from old log replay.
 * - Unknown state always reports `bracketedPaste: false` so multiline paste
 *   confirmation cannot be bypassed across device switches or reconnects.
 */
export function createLiveTerminalModeTracker() {
  const slots = new Map();

  const blank = (epoch = 1) => ({
    epoch: Number(epoch) || 1,
    known: false,
    bracketedPaste: false,
    applicationCursor: false,
    cursorVisible: true,
    pendingEsc: "",
  });

  function ensure(slotId, epoch) {
    const sid = Number(slotId) || 1;
    const ep = Number(epoch) || 1;
    let st = slots.get(sid);
    if (!st || st.epoch !== ep) {
      st = blank(ep);
      slots.set(sid, st);
    }
    return st;
  }

  function scanCsi(st, input, { allowEnable = true, savePending = true } = {}) {
    let i = 0;
    while (i < input.length) {
      const escAt = input.indexOf("\u001b", i);
      if (escAt < 0) break;
      const rest = input.slice(escAt);
      if (rest.length === 1) {
        if (savePending) st.pendingEsc = rest;
        break;
      }
      if (rest[1] === "[") {
        const m = /^\u001b\[([0-9;?><!=]*)[ -/]*([@-~])/.exec(rest);
        if (!m) {
          // Only pause & buffer when `rest` is strictly an incomplete CSI prefix at end of chunk;
          // unsupported CSI forms (e.g. colon-separated SGR `ESC[38:2::1:2:3m`) advance past `ESC[`
          // so subsequent sequences like `ESC[?2004l` in the same chunk are never skipped.
          if (/^\u001b\[[0-9;?><!= -/]*$/.test(rest) && rest.length < 128) {
            if (savePending) st.pendingEsc = rest;
            break;
          }
          i = escAt + 2;
          continue;
        }
        // Only exact DEC private mode sequences without intermediate bytes (`ESC[?2004h/l`)
        // may toggle `?2004` / `?1` / `?25`; rejects `ESC[>2004h`, `ESC[?2004 h`, `ESC[?2004`, etc.
        const exactDec = /^\u001b\[\?([0-9;]+)([hl])$/.exec(m[0]);
        if (exactDec) {
          const enabled = exactDec[2] === "h";
          for (const rawMode of exactDec[1].split(";")) {
            if (!rawMode) continue;
            const mode = Number(rawMode);
            if (mode === 2004) {
              if (!enabled || allowEnable) {
                st.bracketedPaste = enabled;
                st.known = true;
              }
            } else if (mode === 1 && (!enabled || allowEnable)) {
              st.applicationCursor = enabled;
            } else if (mode === 25 && (!enabled || allowEnable)) {
              st.cursorVisible = enabled;
            }
          }
        }
        i = escAt + m[0].length;
        continue;
      }
      // Advance by 1 so double-ESC (`\x1b\x1b[?2004l`) rescans the second ESC instead of skipping it.
      i = escAt + 1;
    }
  }

  return {
    reset(slotId, epoch = 1) {
      const sid = Number(slotId) || 1;
      slots.set(sid, blank(epoch));
    },
    feedRx(slotId, epoch, text) {
      if (!slotId || !text) return;
      const st = ensure(slotId, epoch);
      const input = (st.pendingEsc || "") + String(text);
      st.pendingEsc = "";
      scanCsi(st, input, { allowEnable: true, savePending: true });
    },
    /** Conservative preview scan on unfinished `link://tail`: concatenates any pending ESC fragment so split disable sequences revoke protection immediately without false-enabling. */
    peekTailDisable(slotId, epoch, text) {
      if (!slotId || !text) return;
      const st = slots.get(Number(slotId) || 1);
      if (!st || st.epoch !== (Number(epoch) || 1)) return;
      const combined = (st.pendingEsc || "") + String(text);
      scanCsi(st, combined, { allowEnable: false, savePending: false });
    },
    getModes(slotId, epoch) {
      const sid = Number(slotId) || 1;
      const ep = Number(epoch) || 1;
      const st = slots.get(sid);
      if (!st || st.epoch !== ep) {
        return { known: false, bracketedPaste: false, applicationCursor: false, cursorVisible: true };
      }
      return {
        known: st.known,
        bracketedPaste: st.known && st.bracketedPaste,
        applicationCursor: st.applicationCursor,
        cursorVisible: st.cursorVisible,
      };
    },
    removeSlot(slotId) {
      slots.delete(Number(slotId) || 1);
    },
  };
}
