import { invoke } from "@tauri-apps/api/core";

const MODES = ["auto", "line", "idle"];
const GAPS = [4, 20, 50];

function readSaved(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeSaved(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {}
}

function normalizeMode(v, fallback = "auto") {
  return MODES.includes(v) ? v : fallback;
}

function normalizeGap(v, fallback = 20) {
  const n = Number(v);
  return GAPS.includes(n) ? n : fallback;
}

const defaultMode = normalizeMode(readSaved("kdock_rx_framing"), "auto");
const defaultGap = normalizeGap(readSaved("kdock_rx_gap"), 20);

const slotStates = new Map();
let activeSlotId = 1;
let activeTransport = "serial";
let changeListener = null;

function stateOf(slotId) {
  const id = Number(slotId) || 1;
  let st = slotStates.get(id);
  if (!st) {
    st = { mode: defaultMode, gap: defaultGap, synced: false };
    slotStates.set(id, st);
  }
  return st;
}

function controls() {
  if (typeof document === "undefined") return [null, null];
  return [document.getElementById("rx-framing"), document.getElementById("rx-gap")];
}

function handleChange() {
  const [framing, gapSelect] = controls();
  if (!framing || !gapSelect) return;
  const st = stateOf(activeSlotId);
  st.mode = normalizeMode(framing.value, st.mode);
  st.gap = normalizeGap(gapSelect.value, st.gap);
  void rxFramingSync(activeTransport, true, activeSlotId);
  changeListener?.(activeSlotId, { mode: st.mode, gap: st.gap });
}

export function getSlotFraming(slotId = activeSlotId) {
  const st = stateOf(slotId);
  return { mode: st.mode, gap: st.gap };
}

export function setSlotFraming(slotId, nextMode, nextGap, { push = false, transport = activeTransport } = {}) {
  const id = Number(slotId) || 1;
  const st = stateOf(id);
  const prevMode = st.mode;
  const prevGap = st.gap;
  if (nextMode != null) st.mode = normalizeMode(nextMode, st.mode);
  if (nextGap != null) st.gap = normalizeGap(nextGap, st.gap);
  if (st.mode !== prevMode || st.gap !== prevGap) st.synced = false;
  if (id === activeSlotId) {
    const [framing, gapSelect] = controls();
    if (framing) framing.value = st.mode;
    if (gapSelect) gapSelect.value = String(st.gap);
    if (framing && gapSelect) {
      const configurable = transport === "serial" || transport.startsWith("tcp_");
      framing.disabled = !configurable;
      gapSelect.disabled = !configurable || st.mode === "line";
    }
  }
  if (push) return rxFramingSync(transport, true, id);
  return Promise.resolve();
}

export function clearSlotFraming(slotId) {
  const id = Number(slotId);
  if (Number.isFinite(id)) slotStates.delete(id);
}

export function onRxFramingChanged(fn) {
  changeListener = typeof fn === "function" ? fn : null;
}

export function rxFramingSync(nextTransport = activeTransport, save = false, slotId = null) {
  const id = Number(slotId) || activeSlotId || 1;
  activeSlotId = id;
  activeTransport = nextTransport || activeTransport;
  const st = stateOf(id);
  const [framing, gapSelect] = controls();

  if (framing && gapSelect) {
    if (save) {
      if (MODES.includes(framing.value)) st.mode = framing.value;
      if (GAPS.includes(Number(gapSelect.value))) st.gap = Number(gapSelect.value);
    }
    framing.value = st.mode;
    gapSelect.value = String(st.gap);
    const configurable = activeTransport === "serial" || activeTransport.startsWith("tcp_");
    framing.disabled = !configurable;
    gapSelect.disabled = !configurable || st.mode === "line";

    if (!framing.dataset.rxFramingBound) {
      framing.dataset.rxFramingBound = "1";
      framing.addEventListener("change", handleChange);
      gapSelect.addEventListener("change", handleChange);
    }
  }

  const shouldPush = save || !st.synced;
  if (!shouldPush) return Promise.resolve();
  if (save) {
    writeSaved("kdock_rx_framing", st.mode);
    writeSaved("kdock_rx_gap", String(st.gap));
  }
  st.synced = true;
  const args = { mode: st.mode, gapMs: st.gap, slotId: id };
  return invoke("set_rx_framing", args).catch(() => {
    st.synced = false;
  });
}
