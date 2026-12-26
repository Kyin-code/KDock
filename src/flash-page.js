/**
 * 烧录页（懒加载模块 src/flash-page.js）：
 * 仅在首次切换到「烧录」页时加载，移出首包预算（连同 ./flash-rom.js）。
 */
import {
  FLASH_ROM_TOOLS,
  flashToolUi,
  isFlashRomTool,
  isSerialRomTool,
  prepareRomFlash,
  romBootGuide,
} from "./flash-rom.js";
import { resolveUpgradeSlotBinding } from "./upgrade-binding.js";

if (typeof document !== "undefined" && document.head && !document.head.querySelector('link[data-kdock-style="flash-page"]')) {
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.setAttribute("data-kdock-style", "flash-page");
  link.href = new URL("./styles/flash-page.css", import.meta.url).href;
  document.head.appendChild(link);
}

const RAW_CFG_NOISE_RE = /^(?:if\s*\{|else\b|elseif\b|set\s+|source\s+\[|proc\s+|transport\s+|adapter\s+|reset_config\b|swj_newdap\b|jtag\s+newtap\b|target\s+create\b|flash\s+bank\b|init\b|\$_?[A-Za-z0-9_]+\s+|#\s*$)/i;
const RAW_CFG_SNIPPET_RE = /(?:\[\s*info\s+exists\b|\[\s*find\s+(?:target|board|interface)\/|\{\s*$|\$\{?_?CHIPNAME\}?)/i;

/**
 * Filters raw OpenOCD Tcl `.cfg` snippet noise (e.g. `if { [info exists CHIPNAME] } {`,
 * `source [find target/icepick.cfg]`) from device catalog card descriptions.
 */
export function cleanFlashDeviceDesc(rawDesc, item = null) {
  const s = String(rawDesc || "").replace(/\s+/g, " ").trim();
  if (s && !RAW_CFG_NOISE_RE.test(s) && !RAW_CFG_SNIPPET_RE.test(s)) {
    return s;
  }
  if (item?.src === "jlink") {
    return [item.vendor, item.core].filter(Boolean).join(" · ");
  }
  return "";
}

/**
 * Strict fail-closed query of serial ports occupied by active Transfer slots.
 * Never swallows errors or malformed responses into `[]` so ROM flashing cannot
 * proceed blindly over a busy serial port.
 */
export async function resolveOccupiedSerialPorts(invoke) {
  if (typeof invoke !== "function") {
    throw new Error("无法校验串口占用状态，已中止烧录");
  }
  const slots = await invoke("main_slots_list");
  if (!Array.isArray(slots)) {
    throw new Error("无法校验串口占用状态（槽位列表异常），已中止烧录");
  }
  return extractOccupiedSerialPorts(slots);
}

/**
 * Executes a ROM bootloader action with fail-closed pre-confirm occupied-port check,
 * confirmation using the frozen prepared snapshot, and post-confirm re-verification
 * on the frozen target port before invoking `flash_run`.
 */
export async function executeRomFlashAction({
  opts,
  getCurrentOpts = null,
  exe = "",
  esptoolAvailable = null,
  english = false,
  invoke,
  confirm,
  runFlash,
  en = (s) => s,
}) {
  const frozen = Object.freeze({ ...opts });
  const serialRom = isSerialRomTool(frozen.tool);
  const occupiedBefore = serialRom ? await resolveOccupiedSerialPorts(invoke) : [];
  const prepared = prepareRomFlash(frozen, {
    exe,
    esptoolAvailable,
    occupiedPorts: occupiedBefore,
    english,
  });
  const ok = await confirm(
    prepared.confirmation,
    en(frozen.action === "erase" ? "确认 ROM 擦除操作" : "确认 ROM 烧录操作"),
    frozen.action === "erase",
    en(frozen.action === "erase" ? "继续擦除" : "确认执行"),
  );
  if (!ok) return { ok: false, reason: "cancelled" };
  if (typeof getCurrentOpts === "function") {
    const latest = getCurrentOpts();
    if (
      latest
      && (
        latest.tool !== frozen.tool
        || (serialRom && String(latest.port || "").trim() !== String(frozen.port || "").trim())
        || (!serialRom && String(latest.dfuPort || "").trim() !== String(frozen.dfuPort || "").trim())
      )
    ) {
      throw new Error(en("烧录目标在确认期间已变更，已取消执行"));
    }
  }
  if (serialRom) {
    const occupiedAfter = await resolveOccupiedSerialPorts(invoke);
    prepareRomFlash(frozen, {
      exe,
      esptoolAvailable,
      occupiedPorts: occupiedAfter,
      english,
    });
  }
  await runFlash(prepared, frozen);
  return { ok: true, prepared };
}

export { resolveUpgradeSlotBinding };

/**
 * Extract active serial port names currently occupied by connected/reconnecting Transfer slots.
 */
export function extractOccupiedSerialPorts(slots) {
  if (!Array.isArray(slots)) return [];
  const ports = [];
  for (const slot of slots) {
    if (!slot || (!slot.connected && !slot.reconnecting)) continue;
    const mode = String(slot.mode || "").toLowerCase();
    const rawPort = String(slot.port || "").trim();
    if (rawPort && (!mode || mode === "serial")) {
      ports.push(rawPort);
      continue;
    }
    if (mode !== "serial") continue;
    const label = String(slot.label || "").trim();
    const head = label.split(/\s+@\s+/)[0]?.trim() || "";
    if (head) ports.push(head);
  }
  return [...new Set(ports)];
}

/**
 * Guards asynchronous UDP firmware flashing against slot switches or
 * same-slot reconnection/device changes across ensureListeners -> doOpen -> readFile.
 * Preserves numeric slotId keys so lookups against asciiRawQueue.generation(slotId)
 * never miss due to string/number Map key mismatch, and verifies strict epoch equality.
 */
export function createFlashUdpGuard({ getSlotId, getEpoch }) {
  const normalizeSlot = (raw) => {
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    if (typeof raw === "string" && raw.trim() !== "" && Number.isFinite(Number(raw))) return Number(raw);
    return raw;
  };
  const readSlot = () => normalizeSlot(typeof getSlotId === "function" ? getSlotId() : 1);
  const readEpoch = (slotId) => Number(typeof getEpoch === "function" ? getEpoch(slotId) : 0);
  return {
    begin(frozenOpts) {
      const slotId = readSlot();
      const preOpenEpoch = readEpoch(slotId);
      let postOpenEpoch = null;
      let connectionId = "";
      const opts = frozenOpts ? { ...frozenOpts } : {};
      return {
        slotId,
        preOpenEpoch,
        opts,
        get postOpenEpoch() { return postOpenEpoch; },
        get connectionId() { return connectionId; },
        isPreOpenValid() {
          return readSlot() === slotId && readEpoch(slotId) === preOpenEpoch;
        },
        confirmOpened(openedEpoch) {
          if (readSlot() !== slotId) return false;
          const expected = Number(openedEpoch);
          if (!Number.isFinite(expected) || !(expected > preOpenEpoch)) return false;
          if (readEpoch(slotId) !== expected) return false;
          postOpenEpoch = expected;
          return true;
        },
        confirmConnection(connId) {
          const clean = typeof connId === "string" ? connId.trim() : "";
          if (!clean || !this.isPostOpenValid()) return false;
          connectionId = clean;
          return true;
        },
        isPostOpenValid() {
          return postOpenEpoch !== null && readSlot() === slotId && readEpoch(slotId) === postOpenEpoch;
        },
      };
    },
  };
}

export const FLASH_TOOL_DETECT_KEYS = ["openocd", "jlink", "stm32cli", "pyocd", "esptool", "wchlink", "aurix"];
export const FLASH_TOOL_CFG_KEYS = [...FLASH_TOOL_DETECT_KEYS, "openocd_scripts", "extra"];

/**
 * Loads persisted `kdock_flash_tools` strictly accepting ONLY:
 * - `extra` (user extra CLI args), and
 * - tool paths explicitly marked manual (`manualFlags[k] === true`).
 * Legacy auto-cached tool paths (without explicit manual flag) are NEVER loaded into `manualCfg`,
 * so they cannot masquerade as manual overrides or survive an initial scan failure.
 */
export function loadFlashManualConfig(rawTools = {}, rawManualFlags = {}) {
  const srcTools = rawTools && typeof rawTools === "object" && !Array.isArray(rawTools) ? rawTools : {};
  const srcManual = rawManualFlags && typeof rawManualFlags === "object" && !Array.isArray(rawManualFlags) ? rawManualFlags : {};
  const manualCfg = {};
  const manualFlags = {};
  for (const k of FLASH_TOOL_CFG_KEYS) {
    const val = typeof srcTools[k] === "string" ? srcTools[k].trim() : "";
    if (k === "extra") {
      manualCfg.extra = val;
    } else if (srcManual[k] === true && val) {
      manualFlags[k] = true;
      manualCfg[k] = val;
    } else {
      manualCfg[k] = "";
    }
  }
  return { manualCfg, manualFlags };
}

/**
 * Reconciles `flash_tools` detection output with persisted tool paths while distinguishing
 * user-configured manual paths from auto-detected paths:
 * - Auto-detected paths whose tool is later uninstalled (`found: false` or empty `openocd.scripts`)
 *   are immediately cleared so stale dead paths never linger or block `python -m esptool` fallback.
 * - User-configured manual paths are preserved in the input so the user can see/edit them,
 *   while `esptoolAvailable` accurately reflects `Boolean(detected.esptool?.found)`.
 */
export function reconcileFlashToolDetection({
  manualCfg = null,
  currentCfg = {},
  manualFlags = {},
  detected = {},
} = {}) {
  const baseManual = manualCfg && typeof manualCfg === "object" ? manualCfg : currentCfg;
  const nextManualCfg = { ...baseManual };
  const nextAutoCfg = {};
  const nextManual = { ...manualFlags };
  const nextCfg = { ...baseManual };
  const results = [];

  for (const key of FLASH_TOOL_DETECT_KEYS) {
    const info = detected && typeof detected[key] === "object" && detected[key] ? detected[key] : {};
    const found = Boolean(info.found);
    const isManual = Boolean(nextManual[key]);
    if (isManual) {
      nextAutoCfg[key] = "";
      nextCfg[key] = typeof nextManualCfg[key] === "string" ? nextManualCfg[key].trim() : "";
    } else {
      // Auto-detected results stay strictly in autoCfg and NEVER pollute persisted manualCfg.
      nextManualCfg[key] = "";
      nextAutoCfg[key] = found && typeof info.exe === "string" ? info.exe.trim() : "";
      nextCfg[key] = nextAutoCfg[key];
    }
    results.push({ key, found, info });
  }

  const scripts = typeof detected?.openocd?.scripts === "string" ? detected.openocd.scripts.trim() : "";
  if (nextManual.openocd_scripts) {
    nextAutoCfg.openocd_scripts = "";
    nextCfg.openocd_scripts = typeof nextManualCfg.openocd_scripts === "string" ? nextManualCfg.openocd_scripts.trim() : "";
  } else {
    nextManualCfg.openocd_scripts = "";
    nextAutoCfg.openocd_scripts = scripts;
    nextCfg.openocd_scripts = scripts;
  }

  const esptoolAvailable = Boolean(detected?.esptool?.found);
  return {
    cfg: nextCfg,
    manualCfg: nextManualCfg,
    autoCfg: nextAutoCfg,
    manualFlags: nextManual,
    esptoolAvailable,
    scripts,
    results,
  };
}

export function createFlashPage({
  $,
  invoke,
  listen,
  readFile,
  dlgOpen,
  toast,
  notify,
  en,
  escapeHtml,
  agConfirm,
  logNoOn,
  logRowHtml,
  applyLogNoWidth,
  logPlainText,
  refreshPorts,
  switchMode,
  doOpen,
  pushSys,
  getCurrentSlotId = () => 1,
  getSlotEpoch = () => 0,
}) {
  const udpGuard = createFlashUdpGuard({ getSlotId: getCurrentSlotId, getEpoch: getSlotEpoch });
  let flLogNo = 0;
  let flEsptoolAvailable = null;
  let flLastRunMeta = null;
  let flActiveTab = "config";
  let flWorkbenchMounted = false;
  const isEnglish = () => typeof document !== "undefined" && document.documentElement?.dataset?.lang === "en";
  const pick = (zh, enText) => (isEnglish() ? enText : zh);

  const FL_TOOLS = {
    openocd: {
      exe: "openocd",
      mk: (o) => {
        const a = ["-f", `interface/${o.adapter}.cfg`, "-c", `adapter speed ${o.speed}`, "-f", `target/${o.target}.cfg`];
        const file = o.file ? o.file.replace(/\\/g, "/") : "";
        const addr = o.file && /\.bin$/i.test(o.file) && o.addr ? ` ${o.addr}` : "";
        if (o.action === "flash") a.push("-c", `program ${file}${addr} verify reset exit`);
        else if (o.action === "erase") a.push("-c", "reset halt", "-c", `flash erase_address ${o.addr} 0x200000`, "-c", "exit");
        else if (o.action === "verify") a.push("-c", `verify_image ${file}${addr}`, "-c", "exit");
        else a.push("-c", "reset run", "-c", "exit");
        return a;
      },
    },
    jlink: {
      exe: "C:/Program Files/SEGGER/JLink/JLink.exe",
      script: (o) => {
        const isBin = /\.bin$/i.test(o.file || "");
        const lines = [`device ${o.jlinkDev}`, `si ${o.iface.toUpperCase()}`, `speed ${o.speed}`, "connect"];
        const file = o.file;
        if (o.action === "flash") {
          lines.push(`loadfile ${file}${isBin ? " " + o.addr : ""}`);
          if (isBin) lines.push(`verifybin ${file}, ${o.addr}`);
        } else if (o.action === "erase") {
          lines.push("erase");
        } else if (o.action === "verify") {
          if (isBin) lines.push(`verifybin ${file}, ${o.addr}`);
          else lines.push(`// ${file} 是 hex/elf，LoadFile 会自带校验，无需单独 verify`);
        }
        lines.push(o.action === "reset" ? "r" : "r", "go", "qc");
        return lines.filter(Boolean).join("\n");
      },
    },
    stm32cli: {
      exe: "STM32_Programmer_CLI",
      mk: (o) => {
        const a = ["-c", `port=${o.iface.toUpperCase()} mode=UR`];
        const isBin = /\.bin$/i.test(o.file || "");
        if (o.action === "flash") {
          a.push("-w", o.file);
          if (isBin) a.push(String(o.addr || "0x08000000").trim());
          a.push("-v", "-rst");
        } else if (o.action === "erase") {
          a.push("-e", "all", "-rst");
        } else if (o.action === "verify") {
          a.push("-v", o.file);
          if (isBin) a.push(String(o.addr || "0x08000000").trim());
        } else if (o.action === "reset") {
          a.push("-rst");
        }
        return a;
      },
    },
    pyocd: {
      exe: "pyocd",
      mk: (o) => {
        const isBin = /\.bin$/i.test(o.file || "");
        const target = (o.jlinkDev || o.target || "").trim();
        if (!target) throw new Error("pyOCD 需要目标芯片型号（fl-target）");
        if (o.action === "erase") {
          const a = ["erase", "-c", "-t", target];
          if (o.probe) a.push("-u", o.probe);
          return a;
        }
        if (o.action === "reset") {
          const a = ["reset", "-t", target];
          if (o.probe) a.push("-u", o.probe);
          return a;
        }
        if (o.action !== "flash") throw new Error("pyOCD 只支持烧录 / 擦除 / 复位");
        const a = ["flash", "-t", target];
        if (o.probe) a.push("-u", o.probe);
        if (isBin) a.push("-a", o.addr || "0x08000000");
        a.push(o.file);
        return a;
      },
    },
    netudp: {
      exe: "UDP 服务通道",
      mk: () => [],
    },
    wchlink: {
      exe: "wlink.exe",
      mk: (o) => {
        const chip = /^CH[0-9A-Z]+$/i.test(o.rawTarget || "") ? ["--chip", String(o.rawTarget).toUpperCase()] : [];
        if (o.action === "erase") return [...chip, "erase"];
        if (o.action === "reset") return [...chip, "reset"];
        if (o.action !== "flash") throw new Error("wlink 只支持烧录 / 擦除 / 复位");
        const a = [...chip, "flash"];
        if (/\.bin$/i.test(o.file)) a.push("-a", o.addr || "0x08000000");
        a.push(o.file);
        return a;
      },
    },
    aurix: {
      exe: "AURIXFlasher.exe",
      mk: (o) => {
        const a = ["-hex", o.file];
        if (o.target) a.push("-device", o.target);
        return a;
      },
    },
  };
  Object.assign(FL_TOOLS, FLASH_ROM_TOOLS);

  const FL_CFG_KEYS = ["openocd", "openocd_scripts", "jlink", "stm32cli", "pyocd", "esptool", "wchlink", "aurix", "extra"];
  const FL_MANUAL_KEY = "kdock_flash_tools_manual";
  const FL_TOOL_INPUT_MAP = [
    ["openocd", "fl-tool-openocd"],
    ["openocd_scripts", "fl-tool-scripts"],
    ["jlink", "fl-tool-jlink"],
    ["stm32cli", "fl-tool-stm32"],
    ["pyocd", "fl-tool-pyocd"],
    ["esptool", "fl-tool-esptool"],
    ["wchlink", "fl-tool-wch"],
    ["aurix", "fl-tool-aurix"],
  ];
  let FL_MANUAL_CFG = {};
  let FL_AUTO_CFG = {};
  let FL_CFG = {};
  let FL_MANUAL = {};
  let flDetectGen = 0;
  let flDetecting = false;
  let flLastDetectData = null; // null | { kind: "ok", results, scripts, probes } | { kind: "err", message }
  let flPickGen = 0;

  function flRenderDetectState() {
    const el = $("fl-tool-state");
    if (!el) return;
    if (flDetecting) {
      el.textContent = pick("检测中…", "Detecting…");
      return;
    }
    if (!flLastDetectData) {
      el.textContent = "—";
      return;
    }
    if (flLastDetectData.kind === "err") {
      el.textContent = `${pick("检测失败: ", "Detection failed: ")}${flLastDetectData.message}`;
      return;
    }
    const seg = [];
    for (const { key, found, info } of flLastDetectData.results || []) {
      const from = info?.from === "manual"
        ? pick("手动", "manual")
        : info?.from === "path"
          ? "PATH"
          : pick("自动找到", "auto");
      seg.push(key + (found ? ` ✓ ${info?.version || ""} (${from})` : ` ✗ ${pick("没找到", "not found")}`));
    }
    seg.push(`scripts ${flLastDetectData.scripts ? "✓" : "✗"}`);
    for (const p of flLastDetectData.probes || []) seg.push(p);
    el.textContent = seg.join("  ·  ");
  }

  function flSyncEffectiveCfg() {
    const next = {};
    for (const k of FL_CFG_KEYS) {
      next[k] = k === "extra"
        ? (FL_MANUAL_CFG.extra || "")
        : (FL_MANUAL[k] ? (FL_MANUAL_CFG[k] || "") : (FL_AUTO_CFG[k] || ""));
    }
    FL_CFG = next;
  }
  function flManualSave() {
    try { localStorage.setItem(FL_MANUAL_KEY, JSON.stringify(FL_MANUAL)); } catch (_) {}
  }
  function flManualCfgSave() {
    const out = {};
    for (const k of FL_CFG_KEYS) {
      out[k] = k === "extra"
        ? String(FL_MANUAL_CFG.extra || "").trim()
        : (FL_MANUAL[k] ? String(FL_MANUAL_CFG[k] || "").trim() : "");
    }
    FL_MANUAL_CFG = out;
    flSyncEffectiveCfg();
    try { localStorage.setItem("kdock_flash_tools", JSON.stringify(FL_MANUAL_CFG)); } catch (_) {}
  }
  function flMarkManual(key, val) {
    const trimmed = String(val || "").trim();
    flDetectGen += 1;
    if (flDetecting) {
      flDetecting = false;
      flRenderDetectState();
    }
    if (trimmed) {
      FL_MANUAL[key] = true;
      FL_MANUAL_CFG[key] = trimmed;
      FL_AUTO_CFG[key] = "";
    } else {
      delete FL_MANUAL[key];
      FL_MANUAL_CFG[key] = "";
      FL_AUTO_CFG[key] = "";
    }
    flManualSave();
    flManualCfgSave();
  }
  function flCfgLoad() {
    let raw = {};
    try { raw = JSON.parse(localStorage.getItem("kdock_flash_tools") || "{}") || {}; } catch (_) { raw = {}; }
    let rawManual = {};
    try { rawManual = JSON.parse(localStorage.getItem(FL_MANUAL_KEY) || "{}") || {}; } catch (_) { rawManual = {}; }
    const loaded = loadFlashManualConfig(raw, rawManual);
    FL_MANUAL_CFG = loaded.manualCfg;
    FL_MANUAL = loaded.manualFlags;
    FL_AUTO_CFG = {};
    for (const [k, id] of FL_TOOL_INPUT_MAP) {
      $(id).value = FL_MANUAL_CFG[k];
    }
    $("fl-extra").value = FL_MANUAL_CFG.extra;
    flSyncEffectiveCfg();
  }
  function flCfgSave() {
    FL_MANUAL_CFG.extra = $("fl-extra").value.trim();
    for (const [k, id] of FL_TOOL_INPUT_MAP) {
      if (FL_MANUAL[k]) FL_MANUAL_CFG[k] = $(id).value.trim();
      else FL_MANUAL_CFG[k] = "";
    }
    flManualCfgSave();
  }

  async function flDetectTools(clearFirst) {
    const detectGen = ++flDetectGen;
    if (clearFirst) {
      for (const id of ["fl-tool-openocd", "fl-tool-scripts", "fl-tool-jlink", "fl-tool-stm32", "fl-tool-pyocd", "fl-tool-esptool", "fl-tool-wch", "fl-tool-aurix", "fl-extra"]) $(id).value = "";
      FL_MANUAL = {};
      FL_AUTO_CFG = {};
      FL_MANUAL_CFG = {};
      for (const k of FL_CFG_KEYS) FL_MANUAL_CFG[k] = "";
      flLastDetectData = null;
      flManualSave();
      flManualCfgSave();
    } else {
      FL_MANUAL_CFG.extra = $("fl-extra").value.trim();
    }
    const overridesSnap = { ...FL_MANUAL_CFG };
    flDetecting = true;
    flRenderDetectState();
    try {
      flBootSet(30, en("检测烧录器…"));
      const r = await invoke("flash_tools", { overrides: overridesSnap });
      if (detectGen !== flDetectGen) return;
      const reconciled = reconcileFlashToolDetection({
        manualCfg: FL_MANUAL_CFG,
        manualFlags: FL_MANUAL,
        detected: r || {},
      });
      FL_MANUAL_CFG = reconciled.manualCfg;
      FL_AUTO_CFG = reconciled.autoCfg;
      FL_CFG = reconciled.cfg;
      FL_MANUAL = reconciled.manualFlags;
      flEsptoolAvailable = reconciled.esptoolAvailable;
      for (const [key, id] of FL_TOOL_INPUT_MAP) {
        $(id).value = FL_CFG[key] || "";
      }
      const probes = [];
      flBootSet(40, en("枚举探针…"));
      try {
        const [ports, cmsis] = await Promise.all([
          invoke("list_ports").catch(() => []),
          invoke("cmsis_probe_detail").catch(() => null),
        ]);
        if (detectGen !== flDetectGen) return;
        const das = (ports || []).find((p) => /Infineon DAS JDS/i.test(`${p.friendly || ""} ${p.description || ""}`));
        probes.push(das ? `DAS ✓ ${das.port_name}` : "DAS ✗");
        const jlink = (ports || []).find((p) => /J-?Link/i.test(`${p.friendly || ""} ${p.description || ""}`));
        probes.push(jlink ? `J-Link probe ✓ ${jlink.port_name}` : "J-Link probe ✗");
        probes.push(cmsis ? `CMSIS-DAP ✓ ${cmsis}` : "CMSIS-DAP ✗");
      } catch (_) {
        if (detectGen !== flDetectGen) return;
        probes.push("DAS ✗");
      }
      flDetecting = false;
      flManualCfgSave();
      flManualSave();
      flLastDetectData = {
        kind: "ok",
        results: reconciled.results || [],
        scripts: Boolean(reconciled.scripts),
        probes,
      };
      flRenderDetectState();
      flashSync();
    } catch (e) {
      if (detectGen !== flDetectGen) return;
      flDetecting = false;
      flLastDetectData = { kind: "err", message: String(e) };
      flRenderDetectState();
    }
  }

  function flashOpts(action) {
    const tool = $("fl-tool").value;
    const isRom = isFlashRomTool(tool);
    const rawFile = $("fl-path").value;
    const rawRomBaud = $("fl-rom-baud") ? $("fl-rom-baud").value : "";
    const rawDfuPort = $("fl-rom-dfu-port") ? $("fl-rom-dfu-port").value : "";
    return {
      tool,
      adapter: $("fl-adapter") ? $("fl-adapter").value : "cmsis-dap",
      iface: ($("fl-swd-iface") ? $("fl-swd-iface").value : "swd"),
      speed: Number($("fl-speed").value) || 4000,
      target: $("fl-target").value.trim() || "stm32f4x",
      rawTarget: $("fl-target").value.trim(),
      jlinkDev: ($("fl-target").value.trim() || "STM32F407VG").toUpperCase(),
      file: isRom ? rawFile : rawFile.trim(),
      addr: $("fl-addr").value.trim(),
      action,
      netHost: $("fl-netudp-host") ? $("fl-netudp-host").value.trim() : "",
      netPort: $("fl-netudp-port") ? Number($("fl-netudp-port").value) || 6666 : 6666,
      netIface: $("fl-netudp-iface") ? $("fl-netudp-iface").value || null : null,
      probe: $("fl-probe") ? $("fl-probe").value.trim() : "",
      extra: $("fl-extra") ? $("fl-extra").value.trim() : "",
      port: $("fl-rom-port") ? $("fl-rom-port").value : "",
      baud: isRom ? rawRomBaud : (Number(rawRomBaud) || 460800),
      dfuPort: isRom ? rawDfuPort : (rawDfuPort.trim() || "USB1"),
      parity: $("fl-rom-parity") ? $("fl-rom-parity").value : "EVEN",
      resetAfter: false,
    };
  }

  function romToolExe(tool) {
    if (tool === "esprom") return flEsptoolAvailable === false ? "" : (FL_CFG.esptool || "");
    return FL_CFG.stm32cli || "";
  }

  let FL_DEVS = [];
  let FL_DEVS_SRC = "";
  let FL_JLINK_PATH = "";

  const flBadge = (x) => (x.src === "jlink" ? "J-Link"
    : en(x.group === "target" ? "openocd 芯片" : x.group === "board" ? "openocd 开发板" : "openocd 适配器"));

  async function flLoadDevs(quiet) {
    $("fl-dev-src").textContent = en("读取中…");
    flBootSet(50, "扫描 OpenOCD 器件库…");
    const out = [];
    const srcTxt = [];
    try {
      const list = await invoke("flash_scripts", { kind: "all", scriptsDir: FL_CFG.openocd_scripts || null });
      const GORD = { target: 0, board: 1, interface: 2 };
      list.sort((a, b) => ((GORD[a.group] == null ? 9 : GORD[a.group]) - (GORD[b.group] == null ? 9 : GORD[b.group]))
        || String(a.name).localeCompare(String(b.name)));
      for (const x of list) out.push({ ...x, src: "openocd" });
      const n = { target: 0, board: 0, interface: 0 };
      list.forEach((x) => { n[x.group] = (n[x.group] || 0) + 1; });
      srcTxt.push(`${en("openocd：芯片")} ${n.target} / ${en("开发板")} ${n.board} / ${en("适配器")} ${n.interface}`);
      const sel = $("fl-adapter");
      const cur = sel.value;
      sel.innerHTML = "";
      list.filter((x) => x.group === "interface").forEach((x) => {
        const o = document.createElement("option");
        o.value = x.name; o.textContent = x.name;
        sel.appendChild(o);
      });
      if (Array.from(sel.options).some((o) => o.value === cur)) sel.value = cur;
    } catch (e) {
      if (!quiet) { flashLog(`[openocd] 器件库读取失败: ${e}\n`); toast(String(e), true); }
    }
    flBootSet(68, "枚举 J-Link / CMSIS-DAP…");
    try {
      const r = await invoke("flash_jlink_devices", { path: null, exe: FL_CFG.jlink || null });
      const devs = (r && r.devices) || [];
      for (const d of devs) {
        const desc = [d.vendor, d.core, d.ram_addr ? `RAM ${d.ram_addr}/${d.ram_size}` : ""].filter(Boolean).join(" · ");
        out.push({ name: d.name, desc, group: "jlink", src: "jlink", vendor: d.vendor, core: d.core });
      }
      FL_JLINK_PATH = (r && r.path) || "";
      srcTxt.push(en("J-Link：") + devs.length + en("（") + en(String((r && r.source) || "库")) + en("）"));
      $("fl-dev-src").title = FL_JLINK_PATH ? `J-Link device DB: ${FL_JLINK_PATH}` : en("没找到 J-Link 器件库");
    } catch (_) {
      srcTxt.push(en("J-Link 器件库：没找到 JLinkDevices.xml"));
    }
    FL_DEVS = out;
    FL_DEVS_SRC = srcTxt.join("  |  ");
    flBootSet(88, "整理器件列表…");
    $("fl-dev-src").textContent = FL_DEVS_SRC;
    $("fl-dev-src").title = FL_DEVS_SRC;
    if (!quiet) flashLog(`${FL_DEVS_SRC}\n`);
    flRenderDevs();
  }

  function flRenderDevs() {
    const box = $("fl-dev-list");
    if (!box) return;
    const kw = ($("fl-dev-filter").value || "").trim().toLowerCase();
    const src = $("fl-src").value;
    box.innerHTML = "";
    if (!FL_DEVS.length) {
      box.innerHTML = '<p class="hint">' + en("还没有器件库，点右上角「↻ 刷新」。") + "</p>";
      return;
    }
    const frag = document.createDocumentFragment();
    let shown = 0;
    for (const x of FL_DEVS) {
      if (src === "jlink" ? x.src !== "jlink" : (src !== "all" && !(x.src === "openocd" && x.group === src))) continue;
      const cleanDesc = cleanFlashDeviceDesc(x.desc, x);
      if (kw && !(x.name.toLowerCase().includes(kw) || cleanDesc.toLowerCase().includes(kw) || (x.desc || "").toLowerCase().includes(kw))) continue;
      if (shown++ >= 600) break;
      const b = document.createElement("button");
      b.type = "button";
      b.className = "devitem";
      b.title = cleanDesc || x.name;
      const n = document.createElement("span"); n.className = "dn"; n.textContent = x.name;
      const d = document.createElement("span"); d.className = "dd"; d.textContent = cleanDesc;
      const g = document.createElement("span"); g.className = "badge" + (x.src === "jlink" ? " jlink" : " openocd"); g.textContent = flBadge(x);
      b.appendChild(n);
      if (cleanDesc) b.appendChild(d);
      b.appendChild(g);
      b.onclick = () => flPickDev(x);
      frag.appendChild(b);
    }
    box.appendChild(frag);
    if ($("fl-tab-dev-badge")) $("fl-tab-dev-badge").textContent = FL_DEVS.length ? String(FL_DEVS.length) : "";
    if (!shown) box.innerHTML = `<p class="hint">${pick("没匹配的型号（换个来源或关键字试试）。", "No matching devices. Try another source or keyword.")}</p>`;
  }

  async function flPickDev(x) {
    const pickGen = ++flPickGen;
    $("fl-dev-pick").textContent = x.src === "jlink" ? `J-Link · ${x.name}` : `${x.group} · ${x.name}`;
    if (x.src === "jlink") {
      $("fl-tool").value = "jlink";
      $("fl-target").value = x.name;
      flashSync();
      flSwitchTab("config");
      return toast(`J-Link 器件 = ${x.name}`);
    }
    if (x.group === "target") {
      $("fl-target").value = x.name;
      flashSync();
      flSwitchTab("config");
      return toast(`目标芯片 = ${x.name}`);
    }
    if (x.group === "interface") {
      $("fl-adapter").value = x.name;
      flashSync();
      flSwitchTab("config");
      return toast(`适配器 = ${x.name}`);
    }
    try {
      const txt = await invoke("flash_cfg_text", { path: x.path });
      if (pickGen !== flPickGen) return;
      const t = txt.match(/target\/([\w.\-]+)\.cfg/);
      const i = txt.match(/interface\/([\w.\-]+)\.cfg/);
      const got = [];
      if (t) { $("fl-target").value = t[1]; got.push(`芯片 ${t[1]}`); }
      if (i && Array.from($("fl-adapter").options).some((o) => o.value === i[1])) { $("fl-adapter").value = i[1]; got.push(`适配器 ${i[1]}`); }
      flashSync();
      flSwitchTab("config");
      toast(got.length ? `开发板 ${x.name}: 已选 ${got.join(" / ")}` : `开发板 ${x.name} 里没写 target/interface，芯片得手选`);
    } catch (e) {
      if (pickGen !== flPickGen) return;
      toast("读板级 cfg 失败: " + e);
    }
  }

  function flashSync() {
    $("fl-path").title = $("fl-path").value;
    $("flash-copy").disabled = !$("fl-path").value.trim();
    const o = flashOpts("flash");
    const t = FL_TOOLS[o.tool];
    const ui = flashToolUi(o.tool);
    for (const el of document.querySelectorAll(".fl-probe-only")) el.hidden = !ui.probe;
    if ($("fl-netudp-row")) $("fl-netudp-row").hidden = !ui.kdockOta;
    if ($("fl-rom-serial-row")) $("fl-rom-serial-row").hidden = !ui.serialRom;
    if ($("fl-rom-parity-row")) $("fl-rom-parity-row").hidden = o.tool !== "stm32uart";
    if ($("fl-rom-dfu-row")) $("fl-rom-dfu-row").hidden = !ui.dfu;
    if ($("fl-rom-dfu-note")) $("fl-rom-dfu-note").hidden = !ui.dfu;
    if ($("fl-rom-boot-guide")) {
      $("fl-rom-boot-guide").hidden = !ui.rom;
      $("fl-rom-boot-guide").textContent = ui.rom ? romBootGuide(o.tool, isEnglish()) : "";
    }
    if ($("fl-file-addr-row")) $("fl-file-addr-row").hidden = ui.kdockOta;
    if ($("fl-addr-label")) $("fl-addr-label").textContent = en(o.tool === "esprom" ? "Flash 偏移" : "地址");
    if ($("fl-rom-port")) $("fl-rom-port").disabled = !ui.serialRom;
    const hints = {
      stm32dfu: "STM32 系统 Bootloader · USB DFU：BOOT0=1 后复位/上电，使用 CubeProgrammer 的 USB1。",
      stm32uart: "STM32 系统 Bootloader · UART：BOOT0=1 后复位/上电，连接芯片指定的 USART。",
      esprom: "ESP32 / ESP8266 串口 ROM：拉低 GPIO0（BOOT）后复位；只烧 .bin，合并镜像通常从 0x0 开始。",
      netudp: "这是 KDock 自有 OTA（SVC1 + .fw），不是厂商出厂 ROM Bootloader。",
    };
    if ($("fl-route-hint")) $("fl-route-hint").textContent = en(hints[o.tool]
      || "调试探针直接通过 SWD/JTAG 写片上 Flash，不依赖设备里的 bootloader。");
    if ($("fl-fw-hint")) {
      $("fl-fw-hint").textContent = en(o.tool === "esprom"
        ? "ESP ROM 只接受 .bin；多镜像请先用 esptool merge_bin 合并，再填写合并后的起始偏移。"
        : ui.rom
          ? ".hex / .elf 自带地址；.bin 需要填写芯片 Flash 地址。此路径使用厂商出厂 ROM Bootloader。"
          : ".hex / .elf 自带地址；.bin 需填写起始地址。.fw 请在「固件升级」页使用。");
    }
    let preview = "";
    try {
      if (ui.kdockOta) preview = `KDock OTA · UDP ${o.netHost}:${o.netPort} · ${o.file || "<选择 .fw 固件>"}`;
      else if (ui.rom) {
        const prepared = prepareRomFlash(o, {
          exe: romToolExe(o.tool),
          esptoolAvailable: flEsptoolAvailable,
          occupiedPorts: [],
          english: isEnglish(),
        });
        preview = `${prepared.exe} ${prepared.args.join(" ")}`;
      }
      else if (o.tool === "jlink") preview = `${t.exe} -CommanderScript <临时脚本>\n脚本内容:\n${t.script(o)}`;
      else preview = `${t.exe} ${t.mk(o).join(" ")}`;
    } catch (e) {
      preview = `${en("配置未完成")}: ${e.message || e}`;
    }
    $("fl-cmd").textContent = preview;
    const pill = $("fl-armed-pill");
    if (pill) {
      const toolLabel = $("fl-tool")?.selectedOptions?.[0]?.textContent?.split("（")[0]?.trim() || o.tool;
      const targetPart = ui.probe ? o.target : (ui.serialRom ? (o.port || "COM?") : (ui.dfu ? o.dfuPort : o.netHost));
      const filePart = o.file ? o.file.replace(/^.*[\\/]/, "") : "";
      pill.textContent = [toolLabel, targetPart, filePart].filter(Boolean).join(" · ");
      pill.title = pill.textContent;
    }
  }

  function flashLog(text) {
    const el = $("fl-log");
    if (!el) return;
    el.classList.toggle("with-no", logNoOn());
    const lines = String(text == null ? "" : text).split("\n");
    while (lines.length && lines[0] === "" && !el.childElementCount) lines.shift();
    let html = "";
    for (const line of lines) html += line.trim() === "" ? logRowHtml(null, "") : logRowHtml(++flLogNo, escapeHtml(line));
    applyLogNoWidth(el, flLogNo);
    el.insertAdjacentHTML("beforeend", html);
    el.scrollTop = el.scrollHeight;
    if ($("fl-tab-log-badge")) $("fl-tab-log-badge").textContent = flLogNo > 0 ? String(flLogNo) : "";
  }

  function flSwitchTab(tabId) {
    if (!flWorkbenchMounted) return;
    const nextTab = tabId || "config";
    if (nextTab !== flActiveTab) flPickGen += 1;
    flActiveTab = nextTab;
    const work = document.querySelector('.workpane[data-work="flash"]');
    if (!work) return;
    for (const btn of work.querySelectorAll(".fl-tab")) {
      btn.setAttribute("aria-selected", String(btn.dataset.flTab === flActiveTab));
    }
    for (const panel of work.querySelectorAll(".fl-tabpanel")) {
      panel.hidden = panel.dataset.flPanel !== flActiveTab;
    }
  }

  function flSyncTabLabels() {
    if (!flWorkbenchMounted) return;
    const labels = {
      config: pick("烧录配置", "Flash Config"),
      devices: pick("器件库", "Device Catalog"),
      log: pick("烧录日志", "Flash Log"),
    };
    const work = document.querySelector('.workpane[data-work="flash"]');
    if (!work) return;
    for (const btn of work.querySelectorAll(".fl-tab")) {
      const sp = btn.querySelector(".fl-tab-label");
      if (sp && labels[btn.dataset.flTab]) sp.textContent = labels[btn.dataset.flTab];
    }
    if ($("fl-dev-goto")) $("fl-dev-goto").textContent = pick("选择器件…", "Browse Catalog…");
    const expandBtn = work.querySelector('[data-expand="flash"]');
    if (expandBtn) expandBtn.textContent = pick("完整配置", "Full config");
    flRenderDetectState();
  }

  function mountFlashWorkbench() {
    if (typeof document === "undefined" || typeof document.querySelector !== "function") return;
    const work = document.querySelector('.workpane[data-work="flash"]');
    const param = document.querySelector('.parampane[data-param="flash"]');
    if (!work || !param || work.dataset.v5FlashMounted === "1") return;
    work.dataset.v5FlashMounted = "1";
    flWorkbenchMounted = true;

    const mk = (tag, cls, text) => {
      const n = document.createElement(tag);
      if (cls) n.className = cls;
      if (text != null) n.textContent = text;
      return n;
    };

    const tabbar = mk("div", "fl-tabbar");
    tabbar.id = "fl-tabbar";
    tabbar.setAttribute("role", "tablist");
    for (const [id, zh, enText, badgeId] of [
      ["config", "烧录配置", "Flash Config", ""],
      ["devices", "器件库", "Device Catalog", "fl-tab-dev-badge"],
      ["log", "烧录日志", "Flash Log", "fl-tab-log-badge"],
    ]) {
      const b = mk("button", "fl-tab");
      b.type = "button";
      b.setAttribute("role", "tab");
      b.dataset.flTab = id;
      b.setAttribute("aria-selected", String(id === "config"));
      b.appendChild(mk("span", "fl-tab-label", pick(zh, enText)));
      if (badgeId) {
        const badge = mk("span", "fl-tab-badge", "");
        badge.id = badgeId;
        b.appendChild(badge);
      }
      b.onclick = () => flSwitchTab(id);
      tabbar.appendChild(b);
    }
    const pill = mk("span", "fl-armed-pill", "");
    pill.id = "fl-armed-pill";
    tabbar.appendChild(pill);
    const rawExpandBtn = param.querySelector('[data-expand="flash"]');
    const toolsBox = $("fl-tools-box");
    if (rawExpandBtn) {
      // Clone to cleanly clear main.js legacy onclick that assumed closest('.parampane')
      const expandBtn = rawExpandBtn.cloneNode(true);
      rawExpandBtn.remove();
      const syncExpandAria = () => {
        expandBtn.setAttribute("aria-expanded", String(Boolean(toolsBox?.open)));
      };
      expandBtn.onclick = () => {
        flSwitchTab("config");
        if (toolsBox) {
          toolsBox.open = !toolsBox.open;
          syncExpandAria();
        }
      };
      if (toolsBox) toolsBox.addEventListener("toggle", syncExpandAria);
      syncExpandAria();
      tabbar.appendChild(expandBtn);
    }

    // Panel 1: Flash Config (re-homing all controls from the removed right sidebar into clean 2-col cards)
    const pCfg = mk("section", "fl-tabpanel");
    pCfg.id = "fl-panel-config";
    pCfg.dataset.flPanel = "config";
    const grid = mk("div", "fl-cfg-grid");
    const progCard = mk("div", "fl-card");
    const fwCard = mk("div", "fl-card");
    const footer = mk("div", "fl-cfg-footer");

    const cmdDetails = $("fl-cmd")?.closest("details.adv");
    const probeDetails = param.querySelector("details.adv.fl-probe-only");
    const moveInto = (parent, el) => { if (el) parent.appendChild(el); };

    const cardTitles = [...param.querySelectorAll(":scope > .cardtitle")];
    moveInto(progCard, cardTitles[0]);
    moveInto(progCard, $("fl-tool")?.closest(".field"));
    moveInto(progCard, $("fl-route-hint"));
    moveInto(progCard, $("fl-netudp-row"));
    moveInto(progCard, $("fl-rom-serial-row"));
    moveInto(progCard, $("fl-rom-dfu-row"));
    moveInto(progCard, $("fl-rom-dfu-note"));
    moveInto(progCard, $("fl-rom-boot-guide"));
    moveInto(progCard, $("fl-target")?.closest(".field"));
    moveInto(progCard, $("fl-dev-goto")?.closest(".field"));
    moveInto(progCard, probeDetails);

    moveInto(fwCard, cardTitles[1]);
    moveInto(fwCard, $("fl-fw")?.closest(".field"));
    moveInto(fwCard, $("fl-path")?.closest(".field"));
    moveInto(fwCard, $("fl-fw-hint"));
    moveInto(fwCard, $("fl-file-addr-row"));
    const actionsBar = mk("div", "fl-actions-bar");
    moveInto(actionsBar, $("fl-do"));
    moveInto(actionsBar, $("fl-verify"));
    moveInto(actionsBar, $("fl-reset"));
    moveInto(actionsBar, $("fl-erase"));
    actionsBar.setAttribute("role", "group");
    actionsBar.setAttribute("aria-label", $("fl-do")?.textContent || "Flash");

    grid.append(progCard, fwCard);
    moveInto(footer, toolsBox);
    moveInto(footer, cmdDetails);
    if (cmdDetails) cmdDetails.open = true;
    pCfg.append(grid, actionsBar, footer);

    // Panel 2: Device Catalog (streamlined single-row toolbar + clean card grid)
    const pDev = mk("section", "fl-tabpanel");
    pDev.id = "fl-panel-devices";
    pDev.dataset.flPanel = "devices";
    pDev.hidden = true;
    const origBar = $("fl-dev-filter")?.closest(".trow");
    const devBar = mk("div", "fl-dev-toolbar");
    moveInto(devBar, $("fl-dev-filter"));
    moveInto(devBar, $("fl-src"));
    moveInto(devBar, $("fl-dev-src"));
    moveInto(devBar, $("fl-dev-reload"));
    if (origBar) origBar.remove();
    pDev.append(devBar);
    moveInto(pDev, $("fl-dev-list"));

    // Panel 3: Flash Log (full-height terminal view)
    const pLog = mk("section", "fl-tabpanel");
    pLog.id = "fl-panel-log";
    pLog.dataset.flPanel = "log";
    pLog.hidden = true;
    moveInto(pLog, $("fl-logbox"));

    const bootBar = $("fl-boot");
    work.prepend(tabbar);
    if (bootBar) tabbar.after(bootBar);
    work.append(pCfg, pDev, pLog);
    flSyncTabLabels();
    flSwitchTab("config");
  }

  function flBootShow(text) {
    const box = $("fl-boot");
    if (!box) return;
    box.hidden = false;
    $("fl-boot-text").textContent = en(text);
    $("fl-boot-bar").style.width = "5%";
    if ($("fl-boot-pct")) $("fl-boot-pct").textContent = "5%";
  }
  function flBootSet(pct, text) {
    const p = Math.max(0, Math.min(100, Math.round(pct)));
    if ($("fl-boot-bar")) $("fl-boot-bar").style.width = `${p}%`;
    if ($("fl-boot-pct")) $("fl-boot-pct").textContent = `${p}%`;
    if ($("fl-boot-text") && text) $("fl-boot-text").textContent = en(text);
  }
  function flBootHide() {
    const box = $("fl-boot");
    if (box) box.hidden = true;
  }
  const flYield = () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));

  const listenerUnlistens = new Map();
  let listenersReady = false;
  let listenerPromise = null;
  const listenerSpecs = [
    ["flash://log", (ev) => {
      const s = String(ev.payload || "");
      flashLog(s);
    }],
    ["flash://done", (ev) => {
      const lw = logPlainText("fl-log");
      if (lw.includes("No J-Link device found") || lw.includes("LIBUSB_ERROR_NOT_SUPPORTED")) {
        const hint = "[烧录] 提示：这个 openocd 是 libusb 版，认不到用 SEGGER 驱动的 J-Link；用 J-Link 探头时请把「工具」切成 J-Link Commander（openocd 适合 CMSIS-DAP / ST-Link 探头）";
        flashLog(`${hint}\n`);
        void notify({ level: "warn", title: en("烧录"), message: hint, duration: 7000, dedupeKey: "flash-jlink-hint" });
      }
      const code = ev.payload;
      const okk = code === 0;
      flashLog(`\n===== 结束，退出码 ${code} =====\n`);
      if (okk && flLastRunMeta && (flLastRunMeta.tool === "stm32dfu" || flLastRunMeta.tool === "stm32uart")
          && (flLastRunMeta.action === "flash" || flLastRunMeta.action === "erase")) {
        flashLog(`${en("提示：ROM 操作已完成。请将 BOOT0 恢复正常启动并手动复位设备。")}\n`);
      }
      flLastRunMeta = null;
      $("fl-log").classList.toggle("err", !okk);
      const doneMsg = okk ? en("烧录器正常结束") : `${en("烧录")} · exit ${code}`;
      toast(doneMsg, !okk, true);
      void notify({ level: okk ? "success" : "error", title: en("烧录"), message: doneMsg, duration: okk ? 3200 : 6500, dedupeKey: "flash-done" });
    }],
  ];

  async function ensureListeners() {
    if (listenersReady) return true;
    if (!listenerPromise) {
      listenerPromise = (async () => {
        const added = [];
        try {
          for (const [evName, handler] of listenerSpecs) {
            if (listenerUnlistens.has(evName)) continue;
            const un = await listen(evName, handler);
            listenerUnlistens.set(evName, un);
            added.push(evName);
          }
          listenersReady = true;
          return true;
        } catch (err) {
          for (const evName of added) {
            const un = listenerUnlistens.get(evName);
            listenerUnlistens.delete(evName);
            try { if (typeof un === "function") await un(); } catch (_) {}
          }
          listenerPromise = null;
          throw err;
        }
      })();
    }
    return listenerPromise;
  }

  async function flashAction(action) {
    // Freeze options and target slot/epoch immediately on click so async awaits
    // cannot silently redirect a UDP upgrade to another slot or replacement device.
    const o = flashOpts(action);
    const udpAttempt = o.tool === "netudp" ? udpGuard.begin(o) : null;
    try { await ensureListeners(); } catch (e) { toast(String(e), true); return; }
    const t = FL_TOOLS[o.tool];
    if (isSerialRomTool(o.tool) && !o.port) return toast("先选择串口");
    if (o.tool === "esprom" && ["flash", "verify"].includes(action)) {
      if (!o.file) return toast("先选择固件文件");
      if (!/\.bin$/i.test(o.file)) return toast("ESP ROM 烧录只接受 .bin；多镜像请先合并");
    }
    if (o.tool === "netudp") {
      const frozen = udpAttempt.opts;
      if (action !== "flash") return toast("UDP 网络设备只支持烧录");
      if (!frozen.file) return toast("先选 .fw 固件");
      if (!/\.fw$/i.test(frozen.file)) return toast("UDP 网络设备烧录只接受 .fw 包");
      if (!frozen.netHost) return toast("填目标 IP");
      const abortChanged = (step) => {
        const msg = en("UDP 烧录已取消：当前连接标签或设备状态已变更");
        flashLog(`[取消] ${msg} (${step})\n`);
        toast(msg, true);
      };
      if (!udpAttempt.isPreOpenValid()) { abortChanged("listeners"); return; }
      try {
        $("mode").value = "udp";
        switchMode("udp");
        $("udp-local-port").value = "0";
        $("udp-remote-host").value = frozen.netHost;
        $("udp-remote-port").value = String(frozen.netPort);
        if ($("udp-iface") && frozen.netIface) $("udp-iface").value = frozen.netIface;
        if (!udpAttempt.isPreOpenValid()) { abortChanged("pre-open"); return; }
        const openedEpoch = await doOpen();
        if (!openedEpoch) return;
        if (!udpAttempt.confirmOpened(openedEpoch)) { abortChanged("post-open"); return; }
        const binding = await resolveUpgradeSlotBinding(invoke, udpAttempt.slotId);
        if (!binding || !udpAttempt.confirmConnection(binding.connectionId)) {
          abortChanged("connection-id");
          return;
        }
        const buf = await readFile(frozen.file);
        if (!udpAttempt.isPostOpenValid()) { abortChanged("post-read"); return; }
        const latest = await resolveUpgradeSlotBinding(invoke, udpAttempt.slotId);
        if (!latest || latest.connectionId !== udpAttempt.connectionId || !udpAttempt.isPostOpenValid()) {
          abortChanged("connection-changed");
          return;
        }
        const name = frozen.file.replace(/^.*[\\/]/, "");
        pushSys(`[烧录] UDP 服务通道 ${frozen.netHost}:${frozen.netPort}，发送 ${name}`);
        await invoke("start_upgrade", {
          source: "local",
          url: "",
          name,
          data: Array.from(buf),
          slotId: udpAttempt.slotId,
          connectionId: udpAttempt.connectionId,
        });
      } catch (e) {
        flashLog(`启动失败: ${e}\n`);
        toast(String(e), true);
      }
      return;
    }
    if (isFlashRomTool(o.tool)) {
      try {
        await executeRomFlashAction({
          opts: o,
          getCurrentOpts: () => flashOpts(action),
          exe: romToolExe(o.tool),
          esptoolAvailable: flEsptoolAvailable,
          english: isEnglish(),
          invoke,
          confirm: agConfirm,
          en,
          runFlash: async (prepared, frozen) => {
            flSwitchTab("log");
            flashLog(`\n===== ${frozen.action} (${frozen.tool}) =====\n`);
            $("fl-log").classList.remove("err");
            flLastRunMeta = { tool: frozen.tool, action: frozen.action };
            flashLog(`> ${prepared.exe} ${prepared.args.join(" ")}\n`);
            await invoke("flash_run", { exe: prepared.exe, args: [...prepared.args] });
          },
        });
      } catch (e) {
        flLastRunMeta = null;
        flashLog(`启动失败: ${e}\n`);
        toast(String(e), true);
      }
      return;
    }
    if ((action === "flash" || action === "verify") && !o.file) return toast("先选固件文件");
    flSwitchTab("log");
    flashLog(`\n===== ${action} =====\n`);
    $("fl-log").classList.remove("err");
    try {
      let args = t.mk ? t.mk(o) : [];
      if (o.tool === "jlink") {
        const path0 = await invoke("write_temp_file", { name: "kdock.jlink", content: t.script(o) });
        args = ["-CommanderScript", path0, "-ExitOnError", "1"];
      }
      const exe = o.tool === "openocd" ? (FL_CFG.openocd || t.exe)
        : o.tool === "jlink" ? (FL_CFG.jlink || t.exe)
        : o.tool === "pyocd" ? (FL_CFG.pyocd || t.exe)
        : o.tool === "esprom" ? (FL_CFG.esptool || t.exe)
        : o.tool === "wchlink" ? (FL_CFG.wchlink || t.exe)
        : o.tool === "aurix" ? (FL_CFG.aurix || t.exe)
        : (FL_CFG.stm32cli || t.exe);
      if (o.tool === "openocd" && FL_CFG.openocd_scripts) args = ["-s", FL_CFG.openocd_scripts, ...args];
      if (o.extra) args = [...args, ...o.extra.split(/\s+/).filter(Boolean)];
      flLastRunMeta = { tool: o.tool, action };
      flashLog(`> ${exe} ${args.join(" ")}\n`);
      await invoke("flash_run", { exe, args });
    } catch (e) {
      flLastRunMeta = null;
      flashLog(`启动失败: ${e}\n`);
      toast(String(e));
    }
  }

  let flashBootstrapped = false;
  function flashBootstrap() {
    if (flashBootstrapped) return;
    flashBootstrapped = true;
    (async () => {
      flBootShow("准备烧录工具…");
      await flYield();
      flBootSet(18, en("检测烧录器…"));
      await flDetectTools(false);
      await flYield();
      flBootSet(48, "扫描 openocd 器件库…");
      await flYield();
      await flLoadDevs(true);
      flLoadPyocdTargets();
      flBootSet(92, "整理器件列表…");
      await flYield();
      flBootSet(100, en("器件库就绪"));
      await new Promise((r) => setTimeout(r, 250));
      flBootHide();
    })().catch((e) => {
      flBootSet(100, "加载失败: " + e);
      flashLog(`器件库加载失败: ${e}\n`);
      toast(String(e), true);
      setTimeout(flBootHide, 1200);
    });
  }

  let flPyocdLoaded = false;
  async function flLoadPyocdTargets() {
    if (flPyocdLoaded) return;
    flPyocdLoaded = true;
    try {
      const list = await invoke("pyocd_targets", { exe: FL_CFG.pyocd || null });
      const dl = $("fl-pyocd-targets");
      if (!dl || !Array.isArray(list) || !list.length) return;
      const frag = document.createDocumentFragment();
      for (const t of list) {
        const o = document.createElement("option");
        o.value = t.name;
        o.label = t.vendor || "pyOCD";
        frag.appendChild(o);
      }
      dl.appendChild(frag);
    } catch (_) { flPyocdLoaded = false; }
  }

  // Bind DOM once on creation
  $("flash-copy").onclick = async () => {
    try { await navigator.clipboard.writeText($("fl-path").value); toast(en("已复制路径"), false); }
    catch (e) { toast(String(e), true); }
  };
  const on = () => { flPickGen += 1; flashSync(); };
  ["fl-tool", "fl-adapter", "fl-swd-iface", "fl-speed", "fl-target", "fl-probe", "fl-path", "fl-addr", "fl-extra", "fl-rom-port", "fl-rom-baud", "fl-rom-dfu-port", "fl-rom-parity", "fl-netudp-host", "fl-netudp-port", "fl-netudp-iface"].forEach((id) => {
    const el = $(id);
    if (el) { el.onchange = on; el.oninput = on; }
  });
  if ($("fl-tool")) $("fl-tool").onchange = () => {
    flPickGen += 1;
    const tool = $("fl-tool").value;
    const addr = $("fl-addr").value.trim();
    if (tool === "esprom" && (!addr || addr === "0x08000000")) $("fl-addr").value = "0x0";
    else if (tool !== "esprom" && addr === "0x0") $("fl-addr").value = "0x08000000";
    const baud = Number($("fl-rom-baud").value) || 0;
    if (tool === "esprom" && (!baud || baud === 115200)) $("fl-rom-baud").value = "460800";
    else if (tool === "stm32uart" && (!baud || baud === 460800)) $("fl-rom-baud").value = "115200";
    if (isFlashRomTool(tool)) $("fl-dev-pick").textContent = en("ROM Bootloader");
    flashSync();
  };
  if ($("fl-rom-refresh")) $("fl-rom-refresh").onclick = refreshPorts;
  $("fl-fw").onclick = async () => {
    try {
      const p = await dlgOpen({
        title: "选择固件（.hex / .elf / .bin / .fw）",
        multiple: false,
        directory: false,
        filters: [{ name: "固件", extensions: ["hex", "elf", "bin", "fw"] }, { name: "所有文件", extensions: ["*"] }],
      });
      if (!p) return;
      const path0 = typeof p === "string" ? p : p.path;
      $("fl-path").value = path0;
      if (/\.bin$/i.test(path0) && !$("fl-addr").value) {
        $("fl-addr").value = $("fl-tool").value === "esprom" ? "0x0" : "0x08000000";
      }
      invoke("file_size", { path: path0 }).then((n) => {
        const kb = (n / 1024).toFixed(1);
        const isBin = /\.bin$/i.test(path0);
        toast(`已选 ${path0.replace(/^.*[\\/]/, "")}（${kb} KB）${isBin ? " · bin 需要地址 " + $("fl-addr").value : " · 自带地址"}`, false);
      }).catch(() => {
        toast("已选 " + path0, false);
      });
      flashSync();
    } catch (e) { toast("选文件失败: " + e); }
  };
  $("fl-do").onclick = () => flashAction("flash");
  $("fl-erase").onclick = async () => {
    if (!isFlashRomTool($("fl-tool").value)) {
      if (!(await agConfirm(en("确定擦除芯片闪存？此操作不可撤销。"), en("擦除芯片"), true, en("擦除")))) return;
    }
    flashAction("erase");
  };
  $("fl-verify").onclick = () => flashAction("verify");
  $("fl-reset").onclick = () => flashAction("reset");
  $("fl-path").oninput = () => {
    const p = $("fl-path").value.trim();
    if (/\.bin$/i.test(p) && !$("fl-addr").value) {
      $("fl-addr").value = $("fl-tool").value === "esprom" ? "0x0" : "0x08000000";
    }
    flashSync();
  };
  $("fl-dev-filter").oninput = flRenderDevs;
  $("fl-src").onchange = flRenderDevs;
  $("fl-dev-reload").onclick = async () => {
    flBootShow("刷新器件库…");
    try { await flLoadDevs(false); }
    finally { flBootHide(); }
  };
  $("fl-log-clear").onclick = () => {
    $("fl-log").innerHTML = "";
    flLogNo = 0;
    if ($("fl-tab-log-badge")) $("fl-tab-log-badge").textContent = "";
  };
  $("fl-dev-goto").onclick = () => {
    flSwitchTab("devices");
    $("fl-dev-filter")?.focus();
    $("fl-dev-filter")?.select();
  };
  const browseTool = (btnId, inputId, cfgKey, dir) => {
    $(btnId).onclick = async () => {
      try {
        const p = await dlgOpen({
          title: dir ? "选择目录" : "选择可执行文件",
          multiple: false,
          directory: !!dir,
          filters: dir ? undefined : [{ name: "可执行文件", extensions: ["exe"] }, { name: "所有文件", extensions: ["*"] }],
        });
        if (!p) return;
        const path0 = typeof p === "string" ? p : p.path;
        $(inputId).value = path0;
        flMarkManual(cfgKey, path0);
        flCfgSave();
        await flDetectTools(false);
      } catch (e) { toast(String(e)); }
    };
  };
  browseTool("fl-browse-openocd", "fl-tool-openocd", "openocd", false);
  browseTool("fl-browse-scripts", "fl-tool-scripts", "openocd_scripts", true);
  browseTool("fl-browse-jlink", "fl-tool-jlink", "jlink", false);
  browseTool("fl-browse-stm32", "fl-tool-stm32", "stm32cli", false);
  browseTool("fl-browse-pyocd", "fl-tool-pyocd", "pyocd", false);
  browseTool("fl-browse-esptool", "fl-tool-esptool", "esptool", false);
  browseTool("fl-browse-wch", "fl-tool-wch", "wchlink", false);
  browseTool("fl-browse-aurix", "fl-tool-aurix", "aurix", false);
  for (const [cfgKey, id] of FL_TOOL_INPUT_MAP) {
    $(id).oninput = () => {
      flMarkManual(cfgKey, $(id).value);
      flCfgSave();
    };
  }
  if ($("fl-extra")) $("fl-extra").oninput = () => { flCfgSave(); flashSync(); };
  $("fl-tool-detect").onclick = () => flDetectTools(false);
  $("fl-tool-clear").onclick = () => flDetectTools(true);
  mountFlashWorkbench();
  flCfgLoad();
  flashSync();
  if (typeof MutationObserver !== "undefined" && typeof document !== "undefined" && document.documentElement) {
    const flRootObs = new MutationObserver(() => {
      if (document.documentElement.dataset.tab && document.documentElement.dataset.tab !== "flash") {
        flPickGen += 1;
      }
      flSyncTabLabels();
      flashSync();
    });
    flRootObs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-lang", "data-tab"] });
  }

  return {
    onShow() {
      flPickGen += 1;
      void ensureListeners().catch(() => {});
      flSyncTabLabels();
      flashSync();
      flashBootstrap();
    },
    sync: flashSync,
    switchTab: flSwitchTab,
    pickDevice: flPickDev,
    ensureListeners,
  };
}
