/**
 * Modular Transfer page UX engine (lazy-loaded alongside transfer-tabs.js):
 * - Decoupled TX encoding / EOL / live byte-count & HEX/ASCII preview (SSCOM ergonomics)
 * - Frozen loop-send controller (slot + generation + payload + txMode + lineEnding locked on start;
 *   draft edits never silently alter in-flight loop without explicit Apply)
 * - Per-slot structured send history (reproducible mode/EOL/status; selecting fills preview only)
 * - Per-slot ASCII direct-terminal editor state (line/cursor/history isolated per slot, reset on reconnect)
 * - Windows Terminal-style multiline paste confirmation dialog (with slot-switch / reconnect auto-cancel)
 * - Explicit status capsules renderer (alerts always visible & one-click clearable; defaults collapse on narrow width)
 */

import { ASCII_HISTORY_KEY, createAsciiHistory, loadAsciiHistory, saveAsciiHistory } from "./ascii-history.js";

const EOL_LABELS = {
  none: "无",
  lf: "\\n",
  cr: "\\r",
  crlf: "\\r\\n",
};

const EOL_SUFFIX = {
  none: "",
  cr: "\r",
  lf: "\n",
  crlf: "\r\n",
};

export function eolLabel(le, en = (s) => s) {
  if (le === "none") return en("无");
  return EOL_LABELS[le] || "\\r\\n";
}

function hexNibble(ch) {
  const code = ch.charCodeAt(0);
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  return -1;
}

function normalizeLineEnding(le) {
  const key = String(le || "").trim().toUpperCase();
  if (!key || key === "NONE" || key === "无") return "none";
  if (key === "CR" || key === "\\R") return "cr";
  if (key === "LF" || key === "\\N") return "lf";
  if (key === "CRLF" || key === "\\R\\N") return "crlf";
  return null;
}

/**
 * Exact JS mirror of Rust `crates/kdock-core/src/lineending.rs::strip_trailing_newlines`.
 */
export function stripTrailingNewlines(text) {
  const s = String(text ?? "");
  let end = s.length;
  while (end > 0) {
    if (end >= 2 && s[end - 2] === "\r" && s[end - 1] === "\n") {
      end -= 2;
    } else if (s[end - 1] === "\n" || s[end - 1] === "\r") {
      end -= 1;
    } else {
      break;
    }
  }
  return s.slice(0, end);
}

/**
 * Exact JS mirror of Rust `crates/kdock-core/src/lineending.rs::LineEnding::apply_multiline`.
 */
export function applyLineEnding(text, lineEnding = "none") {
  const norm = normalizeLineEnding(lineEnding);
  if (!norm) return null;
  const body = stripTrailingNewlines(text);
  if (!body) return "";
  if (norm === "none") return body;
  const suffix = EOL_SUFFIX[norm];
  const lines = body.split("\n");
  let out = "";
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) out += suffix;
    const part = lines[i];
    out += part.endsWith("\r") ? part.slice(0, -1) : part;
  }
  out += suffix;
  return out;
}

/**
 * Exact JS mirror of Rust `crates/kdock-core/src/hex.rs::hex_to_bytes`:
 * - Token separators are whitespace and `,`; `_` is ignored inside tokens (`0x48_65` -> `[0x48, 0x65]`).
 * - Bare hex digits (without `0x`/`0X`) concatenate across separators (`"A B"` -> `[0xAB]`).
 * - Prefixed tokens (`0x`/`0X`) flush bare digits first, reject lone `"0x"`/`"0X"`, accept a single
 *   digit (`0x1` -> `0x01`), and reject odd digit counts >= 3 (`0x123`).
 * - Non-hex characters (including `-`, `:`, `;`, embedded `10x2`) are rejected as invalid.
 */
export function parseHexPayload(raw) {
  const s = String(raw ?? "");
  const out = [];
  const bare = [];

  const flushBare = () => {
    if (bare.length % 2 !== 0) {
      return { valid: false, bytes: [], invalidToken: `odd:${bare.length}`, errorCode: "odd-length", oddLength: bare.length };
    }
    for (let i = 0; i < bare.length; i += 2) {
      out.push((bare[i] << 4) | bare[i + 1]);
    }
    bare.length = 0;
    return null;
  };

  const tokens = s.split(/[\p{White_Space},]+/u);
  for (const token of tokens) {
    if (!token) continue;
    const isPrefixed = token.startsWith("0x") || token.startsWith("0X");
    if (isPrefixed) {
      const err = flushBare();
      if (err) return err;
      const xCh = token[1];
      const rest = token.slice(2);
      const digits = [];
      for (const ch of rest) {
        if (ch === "_") continue;
        const d = hexNibble(ch);
        if (d < 0) {
          return { valid: false, bytes: [], invalidToken: ch, errorCode: "invalid-char" };
        }
        digits.push(d);
      }
      if (!digits.length) {
        return { valid: false, bytes: [], invalidToken: xCh, errorCode: "invalid-char" };
      }
      if (digits.length === 1) {
        out.push(digits[0]);
      } else if (digits.length % 2 !== 0) {
        return { valid: false, bytes: [], invalidToken: `odd:${digits.length}`, errorCode: "odd-length", oddLength: digits.length };
      } else {
        for (let i = 0; i < digits.length; i += 2) {
          out.push((digits[i] << 4) | digits[i + 1]);
        }
      }
    } else {
      for (const ch of token) {
        if (ch === "_") continue;
        const d = hexNibble(ch);
        if (d < 0) {
          return { valid: false, bytes: [], invalidToken: ch, errorCode: "invalid-char" };
        }
        bare.push(d);
      }
    }
  }

  const tailErr = flushBare();
  if (tailErr) return tailErr;
  return { valid: true, bytes: out, invalidToken: "", errorCode: "" };
}

/**
 * Unified wire-byte encoder mirroring Rust `src-tauri/src/lib.rs::encode_payload`.
 * Shared by live preview (`#tx-meta`), form send (`doSend`), quick send (`sendPayload`),
 * and frozen loop send (`createTransferLoopController`).
 */
export function encodeTransferPayload({
  payload = "",
  txMode = "text",
  lineEnding = "crlf",
  raw = false,
} = {}) {
  const text = String(payload ?? "");
  if (raw) {
    const bytes = [...new TextEncoder().encode(text)];
    return {
      valid: true,
      bytes,
      hex: bytes.map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(" "),
      error: "",
      errorCode: "",
    };
  }
  if (txMode === "hex") {
    const parsed = parseHexPayload(text);
    if (!parsed.valid) {
      return {
        valid: false,
        bytes: [],
        hex: "",
        error: parsed.invalidToken,
        errorCode: parsed.errorCode || "invalid-hex",
        oddLength: parsed.oddLength || 0,
      };
    }
    return {
      valid: true,
      bytes: parsed.bytes,
      hex: parsed.bytes.map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(" "),
      error: "",
      errorCode: "",
    };
  }
  const applied = applyLineEnding(text, lineEnding);
  if (applied === null) {
    return { valid: false, bytes: [], hex: "", error: String(lineEnding), errorCode: "invalid-eol" };
  }
  const bytes = applied ? [...new TextEncoder().encode(applied)] : [];
  return {
    valid: true,
    bytes,
    hex: bytes.map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(" "),
    error: "",
    errorCode: "",
  };
}

/**
 * Compute live TX byte count and compact preview guaranteed equal to Rust wire bytes.
 */
export function computeTxPreview({
  payload = "",
  txMode = "text",
  lineEnding = "crlf",
  maxPreviewBytes = 12,
} = {}) {
  const encoded = encodeTransferPayload({ payload, txMode, lineEnding, raw: false });
  if (!encoded.valid) {
    return {
      valid: false,
      bytes: 0,
      hex: "",
      preview: "",
      error: encoded.error,
      errorCode: encoded.errorCode,
    };
  }
  if (txMode === "hex") {
    const ascii = encoded.bytes
      .slice(0, maxPreviewBytes)
      .map((b) => (b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : "."))
      .join("");
    const suffix = encoded.bytes.length > maxPreviewBytes ? "…" : "";
    return {
      valid: true,
      bytes: encoded.bytes.length,
      hex: encoded.hex,
      preview: ascii ? ascii + suffix : "",
      error: "",
      errorCode: "",
    };
  }
  const hex = encoded.bytes
    .slice(0, maxPreviewBytes)
    .map((b) => b.toString(16).padStart(2, "0").toUpperCase())
    .join(" ");
  const suffix = encoded.bytes.length > maxPreviewBytes ? " …" : "";
  return {
    valid: true,
    bytes: encoded.bytes.length,
    hex: encoded.hex,
    preview: hex ? hex + suffix : "",
    error: "",
    errorCode: "",
  };
}

export const LOOP_INTERVAL_MIN_MS = 1;
export const LOOP_INTERVAL_MAX_MS = 3_600_000;

/**
 * Strictly parses a cyclic-send interval in milliseconds.
 * Rejects empty text, negative numbers, 0, non-finite values, decimals,
 * out-of-range values, and garbage text so invalid input is NEVER silently
 * clamped to 1 ms (1000 Hz) or diverged from the displayed UI value.
 */
export function parseLoopIntervalMs(raw, { minMs = LOOP_INTERVAL_MIN_MS, maxMs = LOOP_INTERVAL_MAX_MS } = {}) {
  const errRange = `循环间隔必须为 ${minMs}–${maxMs} 的正整数（毫秒）`;
  if (raw === null || raw === undefined) {
    return { valid: false, ms: 0, error: errRange };
  }
  let value;
  if (typeof raw === "number") {
    value = raw;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || !/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
      return { valid: false, ms: 0, error: errRange };
    }
    value = Number(trimmed);
  } else {
    return { valid: false, ms: 0, error: errRange };
  }
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < minMs || value > maxMs) {
    return { valid: false, ms: 0, error: errRange };
  }
  return { valid: true, ms: value, error: "" };
}

export function buildTimedSendStep(spec) {
  const txMode = spec?.txMode === "hex" ? "hex" : "text";
  const lineEnding = txMode === "hex" ? "none" : (spec?.lineEnding || "crlf");
  const parsed = parseLoopIntervalMs(spec?.intervalMs);
  if (!parsed.valid) {
    throw new RangeError(parsed.error);
  }
  return {
    payload: String(spec?.payload ?? ""),
    mode: txMode,
    lineEnding,
    raw: false,
    intervalMs: parsed.ms,
  };
}

/**
 * Strict slot-binding lookup for Rust high-resolution timer (`timed_send_start`).
 * Fails closed on IPC errors, malformed payloads, disconnected/reconnecting slots, or empty connectionId.
 */
async function resolveStrictTimedBinding(invoke, slotId) {
  const sid = Number(slotId);
  if (!Number.isSafeInteger(sid) || sid < 1) {
    throw new Error("定时发送槽位无效");
  }
  const list = await invoke("main_slots_list");
  if (!Array.isArray(list)) {
    throw new Error("无法校验连接槽位状态，已拒绝启动定时发送");
  }
  const row = list.find((item) => Number(item?.id) === sid);
  if (!row || !row.connected || row.reconnecting) {
    throw new Error("当前槽位未连接或正在重连，无法启动定时发送");
  }
  const connectionId = typeof row.connectionId === "string" ? row.connectionId.trim() : "";
  if (!connectionId) {
    throw new Error("当前连接缺少有效标识，已拒绝启动定时发送");
  }
  return { slotId: sid, connectionId };
}

/**
 * Rust high-resolution timer bridge for non-SSH cyclic sends (`timed_send_start` / `timed_send_stop` / `timed_send_state`).
 * - Fails closed on binding lookup failures, slot disconnects, or malformed start responses.
 * - Downgrades to JS interval timing ONLY when `isOfflineEnv()` explicitly reports an offline non-Tauri environment.
 * - Verifies old runs have settled via `timed_send_state` before launching a replacement run.
 * - Propagates `timed_send_stop` failures so the controller retains the stop handle and blocks overlapping restarts.
 */
export function createNativeTimedSendBridge({
  invoke,
  resolveBinding = null,
  isOfflineEnv = () => typeof window !== "undefined" && !window.__TAURI_INTERNALS__,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  maxBusyRetries = 12,
} = {}) {
  async function waitIdle(slotId, prevRunId = "", isStillCurrent = () => true) {
    if (typeof invoke !== "function") return;
    for (let attempt = 0; attempt <= maxBusyRetries; attempt += 1) {
      if (!isStillCurrent()) return;
      const state = await invoke("timed_send_state", { slotId });
      if (!isStillCurrent()) return;
      if (!state || typeof state !== "object") return;
      const status = String(state.status || "");
      const active = status === "running" || status === "stopping";
      if (!active) return;
      if (prevRunId && state.runId && String(state.runId) !== String(prevRunId)) return;
      if (attempt >= maxBusyRetries) {
        throw new Error("上一轮定时发送尚未停稳，请重试");
      }
      await sleep(15);
    }
  }

  return {
    waitIdle,
    async start(spec, isStillCurrent = () => true) {
      if (isOfflineEnv()) return { fallbackJs: true };
      if (typeof invoke !== "function") {
        throw new Error("后端定时发送接口不可用");
      }
      if (!isStillCurrent()) return null;
      const binding = typeof resolveBinding === "function"
        ? await resolveBinding(spec.slotId)
        : await resolveStrictTimedBinding(invoke, spec.slotId);
      if (!isStillCurrent()) return null;
      if (!binding || !binding.connectionId) {
        throw new Error("当前槽位未连接或缺少连接标识，已拒绝启动定时发送");
      }
      if (spec.prevRunId) {
        await waitIdle(spec.slotId, spec.prevRunId, isStillCurrent);
        if (!isStillCurrent()) return null;
      }
      const step = buildTimedSendStep(spec);
      let attempt = 0;
      while (true) {
        if (!isStillCurrent()) return null;
        try {
          const snap = await invoke("timed_send_start", {
            slotId: spec.slotId,
            connectionId: binding.connectionId,
            steps: [step],
            repeat: 0,
          });
          if (!snap || typeof snap !== "object" || !snap.runId) {
            throw new Error("后端定时发送未返回有效任务句柄");
          }
          return {
            runId: String(snap.runId),
            connectionId: String(snap.connectionId || binding.connectionId),
            slotId: Number(snap.slotId) || spec.slotId,
          };
        } catch (err) {
          const msg = String(err || "");
          if (msg.includes("本槽位已有定时任务运行中") && attempt < maxBusyRetries && isStillCurrent()) {
            attempt += 1;
            await waitIdle(spec.slotId, spec.prevRunId || "", isStillCurrent);
            if (!isStillCurrent()) return null;
            await sleep(15);
            continue;
          }
          throw err;
        }
      }
    },
    async stop({ slotId, runId }) {
      if (typeof invoke !== "function" || !runId) return;
      await invoke("timed_send_stop", { slotId, runId });
      await waitIdle(slotId, runId, () => true);
    },
  };
}

/**
 * Frozen loop-send controller:
 * - Captures `(slotId, epoch, payload, txMode, lineEnding, intervalMs)` at loop start.
 * - Editing draft/encoding/EOL/interval never silently alters the active loop; instead marks
 *   `dirty = true` until the user explicitly calls `applyDraft(...)` or restarts the loop.
 * - Supports Rust high-resolution timer (`startNativeTimer` / `stopNativeTimer` / `handleNativeEvent`)
 *   for non-SSH connections (1..3600000 ms) with:
 *     - Early event caching by `runId` before start receipt, consuming ONLY matching `(runId, connectionId)`.
 *     - Retained stop handle on `stopNativeTimer` failure (blocks overlapping restarts and allows `retryStop()`).
 *     - Clean JS fallback ONLY when explicitly indicated (`{ fallbackJs: true }`) or on SSH transport.
 * - Stops immediately if source slot disconnects, reconnects (epoch changes), closes, or enters compare view.
 */
export function createTransferLoopController({
  send,
  isSlotSendable = () => true,
  isCompareActive = () => false,
  onStateChange = null,
  setTimer = (fn, ms) => setInterval(fn, ms),
  clearTimer = (id) => clearInterval(id),
  startNativeTimer = null,
  stopNativeTimer = null,
  isNativeTimerAllowed = () => true,
  onNativeError = null,
  onSshFallback = null,
} = {}) {
  let gen = 0;
  let timer = null;
  let busy = false;
  let spec = null;
  let dirty = false;
  let engine = "js";
  let nativeRunId = "";
  let nativeConnectionId = "";
  let nativePending = false;
  let lastStoppedRunId = "";
  let stoppingHandle = null;
  let nativeGate = Promise.resolve();
  let activeNativeOps = 0;
  const earlyEvents = new Map();
  let sent = 0;
  let txBytes = 0;
  let rxBytes = 0;
  let skippedIntervals = 0;
  let maxLatenessUs = 0;

  const isStillActive = (myGen, frozen) => (
    myGen === gen
    && !!spec
    && !isCompareActive()
    && isSlotSendable(frozen.slotId, frozen.epoch)
  );

  const snapshot = () => (spec
    ? {
        ...spec,
        active: true,
        dirty,
        engine,
        runId: nativeRunId,
        connectionId: nativeConnectionId,
        nativePending,
        stopFailed: stoppingHandle?.status === "stop-failed",
        stoppingHandle: stoppingHandle ? { ...stoppingHandle } : null,
        sent,
        txBytes,
        rxBytes,
        skippedIntervals,
        maxLatenessUs,
      }
    : {
        active: false,
        dirty: false,
        stopFailed: stoppingHandle?.status === "stop-failed",
        stoppingHandle: stoppingHandle ? { ...stoppingHandle } : null,
        error: stoppingHandle?.error || "",
      });
  const emit = () => onStateChange?.(snapshot());

  function minIntervalFor(slotId) {
    return startNativeTimer && isNativeTimerAllowed(slotId) !== false ? 1 : 10;
  }

  function trackNativeGate(promise) {
    activeNativeOps += 1;
    let decremented = false;
    const done = () => {
      if (!decremented) {
        decremented = true;
        activeNativeOps = Math.max(0, activeNativeOps - 1);
      }
    };
    const wrapped = Promise.resolve(promise).then(
      (v) => { done(); return v; },
      (e) => { done(); throw e; },
    );
    const settled = wrapped.then(() => {}, () => {});
    nativeGate = nativeGate.then(() => settled, () => settled);
    return wrapped;
  }

  function abortOnStopFailed(myGen) {
    if (myGen !== gen) return;
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    busy = false;
    spec = null;
    dirty = false;
    engine = "js";
    nativeRunId = "";
    nativeConnectionId = "";
    nativePending = false;
    earlyEvents.clear();
    onStateChange?.({
      active: false,
      dirty: false,
      reason: "stop-failed",
      stopFailed: true,
      stoppingHandle: stoppingHandle ? { ...stoppingHandle } : null,
      error: stoppingHandle?.error || "",
    });
  }

  function runNativeStop(handle, { track = true } = {}) {
    if (!handle?.runId || typeof stopNativeTimer !== "function") return Promise.resolve(true);
    handle.status = "stopping";
    handle.error = "";
    stoppingHandle = handle;
    const p = Promise.resolve()
      .then(() => stopNativeTimer({ slotId: handle.slotId, runId: handle.runId }))
      .then(() => {
        if (stoppingHandle && stoppingHandle.runId === handle.runId) {
          stoppingHandle = null;
          if (!spec) onStateChange?.({ active: false, dirty: false, reason: "stopped", stopFailed: false, stoppingHandle: null });
        }
        return true;
      })
      .catch((err) => {
        const msg = String(err || "停止定时发送失败");
        if (stoppingHandle && stoppingHandle.runId === handle.runId) {
          stoppingHandle.status = "stop-failed";
          stoppingHandle.error = msg;
        } else {
          stoppingHandle = { ...handle, status: "stop-failed", error: msg };
        }
        onNativeError?.(err);
        onStateChange?.({
          active: false,
          dirty: false,
          reason: "stop-failed",
          stopFailed: true,
          stoppingHandle: { ...stoppingHandle },
          error: msg,
        });
        return false;
      });
    return track ? trackNativeGate(p) : p;
  }

  function startJsInterval(myGen, frozen) {
    const jsMs = Math.max(10, frozen.intervalMs);
    timer = setTimer(async () => {
      if (myGen !== gen || busy || !spec) return;
      if (isCompareActive() || !isSlotSendable(spec.slotId, spec.epoch)) {
        stop("slot-invalid");
        return;
      }
      busy = true;
      try {
        const ok = await send(frozen);
        if (myGen === gen) {
          if (ok) {
            sent += 1;
            if (isCompareActive() || !isSlotSendable(frozen.slotId, frozen.epoch)) {
              stop("slot-invalid");
            } else {
              emit();
            }
          } else {
            stop("send-error");
          }
        }
      } catch (_) {
        if (myGen === gen) stop("send-error");
      } finally {
        if (myGen === gen) busy = false;
      }
    }, jsMs);
  }

  function applyNativeEvent(ev) {
    if (!spec || engine !== "native") return false;
    if (ev.connectionId) nativeConnectionId = String(ev.connectionId);
    if (Number.isFinite(Number(ev.sent))) sent = Number(ev.sent);
    if (Number.isFinite(Number(ev.txBytes))) txBytes = Number(ev.txBytes);
    if (Number.isFinite(Number(ev.rxBytes))) rxBytes = Number(ev.rxBytes);
    if (Number.isFinite(Number(ev.skippedIntervals))) skippedIntervals = Number(ev.skippedIntervals);
    if (Number.isFinite(Number(ev.maxLatenessUs))) maxLatenessUs = Number(ev.maxLatenessUs);
    const status = String(ev.status || "");
    if (status === "failed") {
      if (ev.error) onNativeError?.(ev.error);
      stop("failed", { skipNativeStop: true, error: ev.error ? String(ev.error) : "" });
      return true;
    }
    if (status === "stopped" || status === "completed") {
      stop(status, { skipNativeStop: true });
      return true;
    }
    emit();
    return true;
  }

  function stop(reason = "manual", { skipNativeStop = false, error = "" } = {}) {
    const wasActive = !!spec || timer !== null || !!nativeRunId;
    const prevSlot = spec?.slotId;
    const prevRunId = nativeRunId;
    const prevConnId = nativeConnectionId;
    gen += 1;
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    busy = false;
    spec = null;
    dirty = false;
    engine = "js";
    nativeRunId = "";
    nativeConnectionId = "";
    nativePending = false;
    earlyEvents.clear();
    sent = 0;
    txBytes = 0;
    rxBytes = 0;
    skippedIntervals = 0;
    maxLatenessUs = 0;
    if (prevRunId) {
      lastStoppedRunId = prevRunId;
      if (!skipNativeStop && typeof stopNativeTimer === "function") {
        void runNativeStop({ slotId: prevSlot, runId: prevRunId, connectionId: prevConnId, status: "stopping", error: "" });
      }
    }
    if (wasActive) {
      const ev = {
        active: false,
        dirty: false,
        reason,
        stopFailed: stoppingHandle?.status === "stop-failed",
        stoppingHandle: stoppingHandle ? { ...stoppingHandle } : null,
      };
      if (error) ev.error = error;
      onStateChange?.(ev);
    }
    return wasActive;
  }

  function retryStop() {
    if (!stoppingHandle) return { ok: false, reason: "idle" };
    return { ok: true, promise: runNativeStop(stoppingHandle) };
  }

  function start(next) {
    if (stoppingHandle && stoppingHandle.status === "stop-failed") {
      onNativeError?.(stoppingHandle.error || "上一轮定时发送停止失败，请先重试停止");
      return { ok: false, reason: "stop-failed", error: stoppingHandle.error };
    }
    const payload = String(next?.payload || "");
    if (isCompareActive()) return { ok: false, reason: "compare" };
    const slotId = Number(next.slotId) || 1;
    const epoch = next?.epoch == null ? 1 : (Number.isFinite(Number(next.epoch)) ? Number(next.epoch) : 0);
    if (!isSlotSendable(slotId, epoch)) return { ok: false, reason: "disconnected" };

    const txMode = next.txMode === "hex" ? "hex" : "text";
    const lineEnding = txMode === "hex" ? "none" : (next.lineEnding || "crlf");
    const encoded = encodeTransferPayload({ payload, txMode, lineEnding, raw: false });
    if (!encoded.valid) {
      return { ok: false, reason: "invalid-hex", error: encoded.error };
    }
    if (!encoded.bytes.length) {
      return { ok: false, reason: "empty" };
    }
    const parsedInterval = parseLoopIntervalMs(next?.intervalMs);
    if (!parsedInterval.valid) {
      return { ok: false, reason: "invalid-interval", error: parsedInterval.error };
    }
    const requestedMs = parsedInterval.ms;
    const nativeAllowed = Boolean(startNativeTimer) && isNativeTimerAllowed(slotId) !== false;
    const minMs = nativeAllowed ? 1 : 10;
    const intervalMs = Math.max(minMs, requestedMs);
    const prevRunIdBeforeRestart = nativeRunId || lastStoppedRunId || stoppingHandle?.runId || "";
    stop("restart");
    const myGen = ++gen;
    spec = Object.freeze({ slotId, epoch, payload, txMode, lineEnding, intervalMs });
    dirty = false;
    sent = 0;
    txBytes = 0;
    rxBytes = 0;
    skippedIntervals = 0;
    maxLatenessUs = 0;
    earlyEvents.clear();

    if (nativeAllowed) {
      engine = "native";
      nativePending = true;
      const frozen = spec;
      const priorGate = nativeGate;
      emit();
      const startPipeline = Promise.resolve(priorGate)
        .then(async () => {
          if (!isStillActive(myGen, frozen)) {
            if (myGen === gen && spec) stop("slot-invalid", { skipNativeStop: true });
            return;
          }
          if (stoppingHandle) {
            abortOnStopFailed(myGen);
            return;
          }
          const res = await startNativeTimer(
            { ...frozen, prevRunId: prevRunIdBeforeRestart },
            () => isStillActive(myGen, frozen),
          );
          if (!isStillActive(myGen, frozen)) {
            if (res?.runId && typeof stopNativeTimer === "function") {
              // Complete rollback stop inside the shared gate so later runs (native OR SSH JS) wait for it.
              await runNativeStop(
                {
                  slotId: frozen.slotId,
                  runId: String(res.runId),
                  connectionId: String(res.connectionId || ""),
                  status: "stopping",
                  error: "",
                },
                { track: false },
              );
            }
            if (myGen === gen && spec) {
              if (stoppingHandle) abortOnStopFailed(myGen);
              else stop("slot-invalid", { skipNativeStop: true });
            }
            return;
          }
          nativePending = false;
          if (res && res.fallbackJs === true) {
            engine = "js";
            earlyEvents.clear();
            startJsInterval(myGen, frozen);
            emit();
            return;
          }
          if (!res || !res.runId) {
            const errMsg = "后端定时发送未返回有效任务句柄";
            onNativeError?.(errMsg);
            stop("send-error", { skipNativeStop: true, error: errMsg });
            return;
          }
          nativeRunId = String(res.runId);
          nativeConnectionId = String(res.connectionId || "");
          lastStoppedRunId = "";
          const early = earlyEvents.get(nativeRunId) || null;
          earlyEvents.clear();
          if (
            early
            && Number(early.slotId) === frozen.slotId
            && (!early.connectionId || !nativeConnectionId || String(early.connectionId) === nativeConnectionId)
          ) {
            applyNativeEvent(early);
            return;
          }
          emit();
        })
        .catch((err) => {
          if (myGen !== gen) return;
          nativePending = false;
          earlyEvents.clear();
          onNativeError?.(err);
          stop("send-error", { skipNativeStop: true, error: String(err) });
        });
      trackNativeGate(startPipeline);
      return { ok: true, spec, engine: "native" };
    }

    engine = "js";
    const isSshFallback = Boolean(startNativeTimer && isNativeTimerAllowed(slotId) === false);
    if (activeNativeOps > 0 || stoppingHandle) {
      // Wait for any in-flight native start and its rollback stop before launching SSH/JS timer.
      const frozen = spec;
      const priorGate = nativeGate;
      emit();
      Promise.resolve(priorGate).then(() => {
        if (!isStillActive(myGen, frozen)) {
          if (myGen === gen && spec) stop("slot-invalid", { skipNativeStop: true });
          return;
        }
        if (stoppingHandle) {
          abortOnStopFailed(myGen);
          return;
        }
        if (isSshFallback) onSshFallback?.(requestedMs);
        startJsInterval(myGen, frozen);
        emit();
      });
      return { ok: true, spec, engine: "js" };
    }
    if (isSshFallback) {
      onSshFallback?.(requestedMs);
    }
    startJsInterval(myGen, spec);
    emit();
    return { ok: true, spec, engine: "js" };
  }

  function handleNativeEvent(ev) {
    if (!ev || typeof ev !== "object") return false;
    const evRunId = ev.runId != null ? String(ev.runId) : "";
    const status = String(ev.status || "");
    const terminal = status === "stopped" || status === "completed" || status === "failed";
    if (
      stoppingHandle
      && evRunId
      && evRunId === stoppingHandle.runId
      && Number(ev.slotId) === stoppingHandle.slotId
      && terminal
    ) {
      stoppingHandle = null;
      if (!spec) {
        onStateChange?.({ active: false, dirty: false, reason: status, stopFailed: false, stoppingHandle: null });
        return true;
      }
    }
    if (!spec || engine !== "native") return false;
    if (Number(ev.slotId) !== spec.slotId || !evRunId) return false;
    if (nativePending || !nativeRunId) {
      // Cache early events keyed by runId until start receipt reveals the true (runId, connectionId).
      if (earlyEvents.size >= 32) {
        const firstKey = earlyEvents.keys().next().value;
        if (firstKey !== undefined) earlyEvents.delete(firstKey);
      }
      earlyEvents.set(evRunId, ev);
      return false;
    }
    if (evRunId !== nativeRunId) return false;
    if (nativeConnectionId && ev.connectionId && String(ev.connectionId) !== nativeConnectionId) return false;
    return applyNativeEvent(ev);
  }

  function matchesSpec(draft) {
    if (!spec) return true;
    const txMode = draft?.txMode === "hex" ? "hex" : "text";
    const lineEnding = txMode === "hex" ? "none" : (draft?.lineEnding || "crlf");
    const parsedInterval = parseLoopIntervalMs(draft?.intervalMs);
    if (!parsedInterval.valid) return false;
    const minMs = minIntervalFor(spec.slotId);
    const intervalMs = Math.max(minMs, parsedInterval.ms);
    return (
      String(draft?.payload ?? "") === spec.payload &&
      txMode === spec.txMode &&
      lineEnding === spec.lineEnding &&
      intervalMs === spec.intervalMs
    );
  }

  function onDraftEdited(draft) {
    if (!spec) return false;
    const nextDirty = !matchesSpec(draft);
    if (nextDirty !== dirty) {
      dirty = nextDirty;
      emit();
    }
    return dirty;
  }

  function applyDraft(next) {
    if (!spec) return { ok: false, reason: "inactive" };
    return start({
      slotId: next?.slotId ?? spec.slotId,
      epoch: next?.epoch ?? spec.epoch,
      payload: next?.payload,
      txMode: next?.txMode,
      lineEnding: next?.lineEnding,
      intervalMs: next?.intervalMs,
    });
  }

  function handleSlotEvent(slotId, reason = "slot-changed") {
    if (!spec) return false;
    if (slotId == null || Number(slotId) === spec.slotId) {
      return stop(reason);
    }
    return false;
  }

  return {
    start,
    stop,
    retryStop,
    applyDraft,
    onDraftEdited,
    handleSlotEvent,
    handleNativeEvent,
    isActive: () => !!spec,
    isDirty: () => dirty,
    hasStopFailure: () => stoppingHandle?.status === "stop-failed",
    state: snapshot,
  };
}

/**
 * Normalize legacy string or structured send-history entry.
 */
export function normalizeHistoryEntry(raw) {
  if (typeof raw === "string") {
    return {
      payload: raw,
      mode: "text",
      lineEnding: "crlf",
      status: "ok",
      bytes: 0,
      ts: 0,
      source: "send",
    };
  }
  if (!raw || typeof raw !== "object") return null;
  const payload = String(raw.payload ?? "");
  if (!payload) return null;
  const mode = raw.mode === "hex" ? "hex" : "text";
  const lineEnding = mode === "hex" ? "none" : (raw.lineEnding || "crlf");
  const status = raw.status === "err" ? "err" : "ok";
  return {
    payload,
    mode,
    lineEnding,
    status,
    bytes: Number(raw.bytes) || 0,
    ts: Number(raw.ts) || 0,
    source: raw.source === "quick" || raw.source === "loop" ? raw.source : "send",
  };
}

export function formatHistoryLabel(entry, en = (s) => s) {
  const item = normalizeHistoryEntry(entry);
  if (!item) return "";
  const statusMark = item.status === "err" ? "✗ " : "";
  const modeTag = item.mode === "hex"
    ? "HEX"
    : `TXT${item.lineEnding && item.lineEnding !== "none" ? "·" + item.lineEnding.toUpperCase() : ""}`;
  const srcTag = item.source === "quick" ? `·${en("快捷")}` : item.source === "loop" ? `·${en("循环")}` : "";
  const compact = item.payload.replace(/\r?\n/g, "⏎");
  const body = compact.length > 48 ? compact.slice(0, 48) + "…" : compact;
  return `${statusMark}[${modeTag}${srcTag}] ${body}`;
}

/**
 * Per-slot structured send history (reproducible payload + mode + lineEnding + status).
 */
export function createSlotHistoryStore({ maxItems = 30 } = {}) {
  const map = new Map();

  function listOf(slotId) {
    const id = Number(slotId) || 1;
    let list = map.get(id);
    if (!list) {
      list = [];
      map.set(id, list);
    }
    return list;
  }

  return {
    get(slotId) {
      return listOf(slotId);
    },
    hydrate(slotId, items) {
      const id = Number(slotId) || 1;
      const clean = Array.isArray(items)
        ? items.map(normalizeHistoryEntry).filter(Boolean).slice(0, maxItems)
        : [];
      map.set(id, clean);
      return clean;
    },
    record(slotId, entry) {
      const item = normalizeHistoryEntry(entry);
      if (!item) return null;
      const list = listOf(slotId);
      const top = list[0];
      if (
        top &&
        top.payload === item.payload &&
        top.mode === item.mode &&
        top.lineEnding === item.lineEnding &&
        top.status === item.status
      ) {
        top.ts = item.ts || Date.now();
        top.bytes = item.bytes || top.bytes;
        return top;
      }
      list.unshift(item);
      if (list.length > maxItems) list.length = maxItems;
      return item;
    },
    removeSlot(slotId) {
      map.delete(Number(slotId) || 1);
    },
  };
}

/**
 * Per-slot ASCII direct-terminal editor state (asciiLine / cursor / lineKnown / commandHistory).
 * Persists each slot's command history under its own storage key (`kdock_ascii_history_slot_<id>`)
 * so slots never overwrite each other across restarts.
 */
export function createSlotAsciiController({ storage = null } = {}) {
  const states = new Map();
  const slotKey = (id) => `${ASCII_HISTORY_KEY}_slot_${id}`;

  function loadSlotSeed(id) {
    if (!storage) return [];
    const key = slotKey(id);
    try {
      const own = storage.getItem(key);
      if (own !== null) return loadAsciiHistory(storage, key);
      // One-time migration of legacy single-key history strictly for slot #1.
      if (id === 1 && storage.getItem(ASCII_HISTORY_KEY) !== null) {
        return loadAsciiHistory(storage, ASCII_HISTORY_KEY);
      }
    } catch (_) {
      return [];
    }
    return [];
  }

  function stateOf(slotId) {
    const id = Number(slotId) || 1;
    let st = states.get(id);
    if (!st) {
      st = {
        line: "",
        cursor: 0,
        lineKnown: true,
        history: createAsciiHistory(loadSlotSeed(id)),
      };
      states.set(id, st);
    }
    return st;
  }

  return {
    get(slotId) {
      return stateOf(slotId);
    },
    resetLine(slotId) {
      const st = stateOf(slotId);
      st.line = "";
      st.cursor = 0;
      st.lineKnown = true;
      st.history.reset();
    },
    persistHistory(slotId) {
      if (!storage) return;
      const id = Number(slotId) || 1;
      const st = stateOf(id);
      saveAsciiHistory(storage, st.history.entries, slotKey(id));
    },
    removeSlot(slotId) {
      const id = Number(slotId) || 1;
      states.delete(id);
      try {
        storage?.removeItem?.(slotKey(id));
      } catch (_) {}
    },
  };
}

/**
 * Windows Terminal-style multiline paste safety analyzer for terminal direct mode.
 */
export function analyzeTerminalPaste(rawText, { bracketedPaste = false, maxPreviewLines = 6 } = {}) {
  const raw = String(rawText || "");
  if (!raw) {
    return {
      needsConfirm: false,
      normalized: "",
      strippedTrailing: "",
      lineCount: 0,
      hasTrailingNewline: false,
      hasInternalNewline: false,
      previewLines: [],
      truncatedCount: 0,
    };
  }
  const normalized = raw.replace(/\r\n/g, "\r").replace(/\n/g, "\r");
  const hasAnyNewline = normalized.includes("\r");
  const hasTrailingNewline = /\r+$/.test(normalized);
  const strippedTrailing = normalized.replace(/\r+$/, "");
  const hasInternalNewline = strippedTrailing.includes("\r");
  const rawLines = normalized.split("\r");
  // If trailing \r exists, keep exact executed line count accurately.
  const displayLines = hasTrailingNewline ? rawLines.slice(0, -1) : rawLines;
  const lineCount = Math.max(1, displayLines.length);
  const previewLines = displayLines.slice(0, maxPreviewLines).map((l) => (l.length > 120 ? l.slice(0, 120) + "…" : l));
  const truncatedCount = Math.max(0, displayLines.length - previewLines.length);

  return {
    needsConfirm: !bracketedPaste && hasAnyNewline,
    normalized,
    strippedTrailing,
    lineCount,
    hasTrailingNewline,
    hasInternalNewline,
    previewLines,
    truncatedCount,
  };
}

/**
 * Show safe multiline paste confirmation modal for terminal direct mode.
 * Resolves to "strip" | "raw" | "cancel". Automatically cancels (0 bytes written)
 * if the slot switches, disconnects, reconnects, or exits terminal mode while open.
 */
export function confirmTerminalPaste({
  doc = document,
  en = (s) => s,
  targetLabel = "",
  analysis,
  onRegisterCancel = null,
}) {
  return new Promise((resolve) => {
    const existing = doc.getElementById("xfer-paste-modal");
    if (existing) existing.remove();

    let settled = false;
    const prevFocus = doc.activeElement;

    const mask = doc.createElement("div");
    mask.id = "xfer-paste-modal";
    mask.className = "kdmodal";
    mask.setAttribute("role", "dialog");
    mask.setAttribute("aria-modal", "true");

    const box = doc.createElement("div");
    box.className = "kdbox xfer-paste-box";

    const ttl = doc.createElement("div");
    ttl.className = "kdttl";
    ttl.textContent = en("确认向终端粘贴多行内容");
    box.appendChild(ttl);

    const summary = doc.createElement("div");
    summary.className = "xfer-paste-meta";
    const metaParts = [];
    if (targetLabel) metaParts.push(`${en("目标")}：${targetLabel}`);
    metaParts.push(`${en("行数")}：${analysis.lineCount}`);
    metaParts.push(analysis.hasTrailingNewline ? en("含末尾回车") : en("不含末尾回车"));
    summary.textContent = metaParts.join(" · ");
    box.appendChild(summary);

    const warn = doc.createElement("div");
    warn.className = "xfer-paste-warn";
    warn.textContent = analysis.hasInternalNewline
      ? en("当前远端未开启括号粘贴保护。即使去除末尾回车，中间行之间的换行仍可能逐行触发远端命令执行。")
      : en("当前远端未开启括号粘贴保护，末尾回车会立即提交并执行该命令。");
    box.appendChild(warn);

    const pre = doc.createElement("pre");
    pre.className = "xfer-paste-preview";
    const previewBody = analysis.previewLines.join("\n")
      + (analysis.hasTrailingNewline ? " ⏎" : "")
      + (analysis.truncatedCount > 0 ? `\n… (+${analysis.truncatedCount} ${en("行")})` : "");
    pre.textContent = previewBody;
    box.appendChild(pre);

    const acts = doc.createElement("div");
    acts.className = "kdacts";

    const cancelBtn = doc.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "btn small";
    cancelBtn.textContent = en("取消");
    cancelBtn.dataset.pasteAct = "cancel";

    const rawBtn = doc.createElement("button");
    rawBtn.type = "button";
    rawBtn.className = "btn small danger";
    rawBtn.textContent = en("原样粘贴");
    rawBtn.dataset.pasteAct = "raw";

    let stripBtn = null;
    if (analysis.hasTrailingNewline && analysis.strippedTrailing) {
      stripBtn = doc.createElement("button");
      stripBtn.type = "button";
      stripBtn.className = "btn small primary";
      stripBtn.textContent = en("去尾回车粘贴");
      stripBtn.dataset.pasteAct = "strip";
      acts.append(cancelBtn, rawBtn, stripBtn);
    } else {
      acts.append(cancelBtn, rawBtn);
    }
    box.appendChild(acts);
    mask.appendChild(box);

    const done = (choice) => {
      if (settled) return;
      settled = true;
      doc.removeEventListener("keydown", onKey, true);
      mask.remove();
      if (prevFocus && typeof prevFocus.focus === "function" && prevFocus.isConnected) {
        prevFocus.focus({ preventScroll: true });
      }
      resolve(choice);
    };

    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        done("cancel");
      }
    };

    cancelBtn.onclick = () => done("cancel");
    rawBtn.onclick = () => done("raw");
    if (stripBtn) stripBtn.onclick = () => done("strip");
    mask.onclick = (e) => { if (e.target === mask) done("cancel"); };
    doc.addEventListener("keydown", onKey, true);
    doc.body.appendChild(mask);
    onRegisterCancel?.(() => done("cancel"));
    cancelBtn.focus?.();
  });
}

/**
 * Render compact explicit status capsules in the Transfer toolbar.
 * Non-default / active filter/send states are highlighted (.is-alert) and always kept visible
 * even in narrow viewports so users never hit "hidden drawer false failures".
 */
export function renderTransferStatusPills(hostEl, state, handlers = {}, en = (s) => s) {
  if (!hostEl) return;
  const doc = hostEl.ownerDocument;
  hostEl.innerHTML = "";

  const addPill = ({ id, text, title, alert = false, kind = "", onClick }) => {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "xfer-pill" + (alert ? " is-alert" : " is-default") + (kind ? ` pill-${kind}` : "");
    btn.dataset.pill = id;
    btn.textContent = text;
    if (title) btn.title = title;
    if (onClick) btn.onclick = onClick;
    hostEl.appendChild(btn);
  };

  // 1. High-priority non-default / behavior-altering states (one-click cancelable)
  if (state.rxPaused) {
    const extra = state.pausedCount > 0 ? ` +${state.pausedCount}` : "";
    addPill({
      id: "pause",
      text: `${en("暂停显示")}${extra} ×`,
      title: en("暂停界面刷新，恢复后自动补看期间新数据；点击立即恢复"),
      alert: true,
      kind: "warn",
      onClick: () => handlers.onClearPause?.(),
    });
  }
  if (state.rxOnly) {
    addPill({
      id: "rx-only",
      text: `${en("仅 RX")} ×`,
      title: en("当前仅显示 RX 接收数据，点击恢复全部显示"),
      alert: true,
      kind: "warn",
      onClick: () => handlers.onClearRxOnly?.(),
    });
  }
  if (state.loop?.active) {
    const tag = state.loop.dirty ? ` (${en("待应用")})` : "";
    addPill({
      id: "loop",
      text: `${en("循环中")} ${state.loop.intervalMs}ms${tag} ×`,
      title: en("正在按锁定报文循环发送；点击立即停止"),
      alert: true,
      kind: "primary",
      onClick: () => handlers.onStopLoop?.(),
    });
  }
  if (state.encoding === "gbk") {
    addPill({
      id: "encoding",
      text: "GBK",
      title: en("当前解码编码为 GBK，点击切回 UTF-8"),
      alert: true,
      kind: "info",
      onClick: () => handlers.onResetEncoding?.(),
    });
  }

  // 2. Context/default state capsules (auto-collapsed on narrow widths to prioritize target/mode + alerts)
  if (!state.asciiMode) {
    if (state.txMode === "text") {
      addPill({
        id: "eol",
        text: `${en("行尾")} ${eolLabel(state.lineEnding, en)}`,
        title: en("当前发送行尾"),
        onClick: () => handlers.onOpenMore?.(),
      });
    }
    if (state.showTs || state.showDelta) {
      addPill({
        id: "ts",
        text: state.showDelta ? `${en("时间戳")}+Δt` : en("时间戳"),
        title: en("点击在「更多」中调整时间戳与帧间隔"),
        onClick: () => handlers.onOpenMore?.(),
      });
    }
    if (state.showCtrl) {
      addPill({
        id: "ctrl",
        text: en("空行/控制符"),
        title: en("已显示空行与控制符，点击取消"),
        alert: true,
        kind: "info",
        onClick: () => handlers.onClearCtrl?.(),
      });
    }
  } else {
    const termEolLbl = state.transportMode === "ssh" ? "\\r (SSH)" : eolLabel(state.termEol || "cr", en);
    addPill({
      id: "term-eol",
      text: `${en("回车")} ${termEolLbl}`,
      title: en("终端直连回车策略"),
      onClick: () => handlers.onOpenMore?.(),
    });
  }

  if (state.framingConfigurable) {
    const fLbl = state.framingMode === "line"
      ? en("按换行")
      : state.framingMode === "idle"
        ? `${en("按空闲")} ${state.framingGap}ms`
        : `${en("自动分帧")}`;
    addPill({
      id: "framing",
      text: fLbl,
      title: en("当前连接接收分帧方式"),
      alert: state.framingMode !== "auto",
      kind: state.framingMode !== "auto" ? "info" : "",
      onClick: () => handlers.onOpenMore?.(),
    });
  }
}
