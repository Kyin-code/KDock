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

const savedMode = readSaved("kdock_rx_framing");
const savedGap = Number(readSaved("kdock_rx_gap"));
let mode = MODES.includes(savedMode) ? savedMode : "auto";
let gap = GAPS.includes(savedGap) ? savedGap : 20;
let transportMode = "serial";
let syncedToBackend = false;

function controls() {
  return [document.getElementById("rx-framing"), document.getElementById("rx-gap")];
}

function handleChange() {
  const [framing, gapSelect] = controls();
  if (!framing || !gapSelect) return;
  mode = MODES.includes(framing.value) ? framing.value : "auto";
  const nextGap = Number(gapSelect.value);
  gap = GAPS.includes(nextGap) ? nextGap : 20;
  void rxFramingSync(transportMode, true);
}

export function rxFramingSync(nextTransport = transportMode, save = false, slotId = null) {
  transportMode = nextTransport || transportMode;
  const [framing, gapSelect] = controls();
  if (!framing || !gapSelect) return Promise.resolve();

  if (MODES.includes(framing.value) && save) mode = framing.value;
  if (GAPS.includes(Number(gapSelect.value)) && save) gap = Number(gapSelect.value);
  framing.value = mode;
  gapSelect.value = String(gap);
  const configurable = transportMode === "serial" || transportMode.startsWith("tcp_");
  framing.disabled = !configurable;
  gapSelect.disabled = !configurable || mode === "line";

  if (!framing.dataset.rxFramingBound) {
    framing.dataset.rxFramingBound = "1";
    framing.addEventListener("change", handleChange);
    gapSelect.addEventListener("change", handleChange);
  }

  const shouldPush = save || !syncedToBackend;
  if (!shouldPush) return Promise.resolve();
  if (save) {
    writeSaved("kdock_rx_framing", mode);
    writeSaved("kdock_rx_gap", String(gap));
  }
  syncedToBackend = true;
  const args = slotId ? { mode, gapMs: gap, slotId } : { mode, gapMs: gap };
  return invoke("set_rx_framing", args).catch(() => {
    syncedToBackend = false;
  });
}
