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

/**
 * Frozen loop-send controller:
 * - Captures `(slotId, epoch, payload, txMode, lineEnding, intervalMs)` at loop start.
 * - Editing draft/encoding/EOL/interval never silently alters the active loop; instead marks
 *   `dirty = true` until the user explicitly calls `applyDraft(...)` or restarts the loop.
 * - Stops immediately if source slot disconnects, reconnects (epoch changes), closes, or enters compare view.
 */
export function createTransferLoopController({
  send,
  isSlotSendable = () => true,
  isCompareActive = () => false,
  onStateChange = null,
  setTimer = (fn, ms) => setInterval(fn, ms),
  clearTimer = (id) => clearInterval(id),
} = {}) {
  let gen = 0;
  let timer = null;
  let busy = false;
  let spec = null;
  let dirty = false;

  const snapshot = () => (spec ? { ...spec, active: true, dirty } : { active: false, dirty: false });
  const emit = () => onStateChange?.(snapshot());

  function stop(reason = "manual") {
    const wasActive = !!spec || timer !== null;
    gen += 1;
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    busy = false;
    spec = null;
    dirty = false;
    if (wasActive) onStateChange?.({ active: false, dirty: false, reason });
    return wasActive;
  }

  function start(next) {
    stop("restart");
    const payload = String(next?.payload || "");
    if (isCompareActive()) return { ok: false, reason: "compare" };
    const slotId = Number(next.slotId) || 1;
    const epoch = Number(next.epoch) || 1;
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
    const intervalMs = Math.max(10, Math.round(Number(next.intervalMs) || 1000));
    const myGen = ++gen;
    spec = Object.freeze({ slotId, epoch, payload, txMode, lineEnding, intervalMs });
    dirty = false;

    timer = setTimer(async () => {
      if (myGen !== gen || busy || !spec) return;
      if (isCompareActive() || !isSlotSendable(spec.slotId, spec.epoch)) {
        stop("slot-invalid");
        return;
      }
      const frozen = spec;
      busy = true;
      try {
        const ok = await send(frozen);
        if (myGen === gen && (!ok || isCompareActive() || !isSlotSendable(frozen.slotId, frozen.epoch))) {
          stop(ok ? "slot-invalid" : "send-error");
        }
      } catch (_) {
        if (myGen === gen) stop("send-error");
      } finally {
        if (myGen === gen) busy = false;
      }
    }, intervalMs);

    emit();
    return { ok: true, spec };
  }

  function matchesSpec(draft) {
    if (!spec) return true;
    const txMode = draft?.txMode === "hex" ? "hex" : "text";
    const lineEnding = txMode === "hex" ? "none" : (draft?.lineEnding || "crlf");
    const intervalMs = Math.max(10, Math.round(Number(draft?.intervalMs) || 1000));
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
    applyDraft,
    onDraftEdited,
    handleSlotEvent,
    isActive: () => !!spec,
    isDirty: () => dirty,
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
