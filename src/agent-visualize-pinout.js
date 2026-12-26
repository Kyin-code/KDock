import { setExportLegend } from "./agent-visualize-svg.js";
import { fitLabel, labelWidth } from "./agent-visualize-layout.js";

const SVG_NS = "http://www.w3.org/2000/svg";

const el = (name, attrs = {}, text = "") => {
  const node = document.createElementNS(SVG_NS, name);
  for (const [key, value] of Object.entries(attrs)) {
    if (value != null) node.setAttribute(key, String(value));
  }
  if (text) node.textContent = text;
  return node;
};

const QFP_PRESETS = {
  32: { body: [7, 7], leadSpan: 9, pitch: 0.8, leadW: 0.37, leadL: 0.6 },
  44: { body: [10, 10], leadSpan: 12, pitch: 0.8, leadW: 0.37, leadL: 0.6 },
  48: { body: [7, 7], leadSpan: 9, pitch: 0.5, leadW: 0.22, leadL: 0.6 },
  64: { body: [10, 10], leadSpan: 12, pitch: 0.5, leadW: 0.22, leadL: 0.6 },
  80: { body: [12, 12], leadSpan: 14, pitch: 0.5, leadW: 0.22, leadL: 0.6 },
  100: { body: [14, 14], leadSpan: 16, pitch: 0.5, leadW: 0.22, leadL: 0.6 },
  128: { body: [14, 14], leadSpan: 16, pitch: 0.4, leadW: 0.18, leadL: 0.6 },
  144: { body: [20, 20], leadSpan: 22, pitch: 0.5, leadW: 0.22, leadL: 0.6 },
  176: { body: [24, 24], leadSpan: 26, pitch: 0.5, leadW: 0.22, leadL: 0.6 },
};

const QFN_PRESETS = {
  16: { body: [3, 3], pitch: 0.5, leadW: 0.25, leadL: 0.4, ep: [1.7, 1.7] },
  20: { body: [4, 4], pitch: 0.5, leadW: 0.25, leadL: 0.4, ep: [2.5, 2.5] },
  24: { body: [4, 4], pitch: 0.5, leadW: 0.25, leadL: 0.4, ep: [2.6, 2.6] },
  28: { body: [4, 4], pitch: 0.4, leadW: 0.2, leadL: 0.4, ep: [2.6, 2.6] },
  32: { body: [5, 5], pitch: 0.5, leadW: 0.25, leadL: 0.4, ep: [3.45, 3.45] },
  40: { body: [6, 6], pitch: 0.5, leadW: 0.25, leadL: 0.4, ep: [4.4, 4.4] },
  48: { body: [7, 7], pitch: 0.5, leadW: 0.25, leadL: 0.4, ep: [5.15, 5.15] },
  56: { body: [8, 8], pitch: 0.5, leadW: 0.25, leadL: 0.4, ep: [6.2, 6.2] },
  64: { body: [9, 9], pitch: 0.5, leadW: 0.25, leadL: 0.4, ep: [7.15, 7.15] },
};

const BGA_LETTERS = "ABCDEFGHJKLMNPRTUVWY";

export const PIN_GROUPS = {
  power: { zh: "电源", en: "Power", color: "--destructive" },
  gnd: { zh: "地 / GND", en: "Ground", color: "--muted-foreground" },
  reset: { zh: "复位 / 启动", en: "Reset / Boot", color: "--warning" },
  clock: { zh: "时钟 / 晶振", en: "Clock / OSC", color: "palette:5" },
  comm: { zh: "通信 / 调试", en: "Comm / Debug", color: "--success" },
  adc: { zh: "模拟 / ADC", en: "Analog / ADC", color: "palette:4" },
  gpio: { zh: "GPIO / IO", en: "GPIO / IO", color: "--primary" },
  nc: { zh: "未连接 (NC)", en: "No Connect", color: "--muted-foreground" },
};

export function bgaRowLabel(index) {
  const n = BGA_LETTERS.length;
  if (index < n) return BGA_LETTERS[index];
  return BGA_LETTERS[Math.floor(index / n) - 1] + BGA_LETTERS[index % n];
}

export function classifyPinGroup(name) {
  const s = String(name || "").trim().toUpperCase();
  if (!s) return "";
  if (/^(NC|DNC|RSVD|RESERVED)$/.test(s)) return "nc";
  if (/^(V?GND|A?D?P?VSS|VSSA|VREF-|AGND|DGND|PGND|EP|PAD|SGND|COM)/.test(s)) return "gnd";
  if (/^(VDD|VCC|VBAT|VDDA|VREF\+?|VBUS|VIN|AVDD|DVDD|PVDD|3V3|3\.3V|5V|1V8|VCAP|PWR)/.test(s)) return "power";
  if (/^(N?RST|RESET|BOOT\d*|EN|CHIP_PU|WAKE|WKUP|NMI|POR)/.test(s)) return "reset";
  if (/^(OSC|HSE|LSE|XTAL|CLK|MCO|RTC|XIN|XOUT|XI|XO|CK)/.test(s)) return "clock";
  if (/^(ADC|DAC|AIN|AOUT|OPAMP|COMP|TEMP|AREF|AN\d)/.test(s)) return "adc";
  if (/(SWD|SWCLK|SWDIO|JTAG|JTMS|JTCK|JTDI|JTDO|NJTRST|UART|USART|TXD?|RXD?|SPI|MOSI|MISO|SCK|NSS|I2C|SDA|SCL|CAN|USB|DM|DP|D\+|D-|ETH|SDIO|I2S|PWM)/.test(s)) {
    return "comm";
  }
  if (/^(P[A-K]\d|GPIO|IO\d|P\d|D\d|A\d)/.test(s)) return "gpio";
  return "gpio";
}

function isNoExposedPad(val) {
  if (val === false || val === 0) return true;
  if (typeof val === "string") {
    const s = val.trim().toLowerCase();
    return s === "" || s === "none";
  }
  if (Array.isArray(val) && val.length === 2 && val[0] === 0 && val[1] === 0) return true;
  return false;
}

function parsePair(val, fallback) {
  if (Array.isArray(val) && val.length >= 2) {
    const a = Number(val[0]);
    const b = Number(val[1]);
    if (Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0) return [a, b];
  }
  if (Number.isFinite(Number(val)) && Number(val) > 0) {
    const v = Number(val);
    return [v, v];
  }
  return fallback;
}

export function resolvePackageSpec(config) {
  const pkgRaw = String(config.package || config.pkg || "").trim();
  const upper = pkgRaw.toUpperCase();
  const label = /^((?:LF|TF|UF|F)?BGA|WLCSP|CSP|(?:V|W|U|H|HV)?QFN|UFQFPN|MLF|DFN|WSON|USON|P?DIP|TSSOP|SSOP|MSOP|TSOP|SOIC|SOP|[TLPM]?QFP)[ -]?(\d+)?$/.exec(upper);
  if (!label) throw Error("Unsupported package / 不支持的封装 " + pkgRaw);
  if ((config.view && config.view !== "top") || (config.pin1 && config.pin1 !== "top-left") ||
      (config.direction && config.direction !== "ccw")) {
    throw Error("Top view, upper-left Pin 1, CCW only / 仅支持顶视图、左上角 Pin 1、逆时针编号");
  }
  for (const k of ["pitch_mm","lead_span_mm","lead_width_mm","lead_length_mm","ball_mm","body_mm","ep_mm"]) {
    if (config[k]==null || (k==="ep_mm" && isNoExposedPad(config[k]))) continue;
    const values = Array.isArray(config[k]) ? config[k] : [config[k]];
    if ((Array.isArray(config[k]) && (!["ep_mm","body_mm"].includes(k) || values.length!==2)) ||
        values.some(v=>typeof v!=="number" || v<0.001 || v>500)) throw Error("Invalid dimension / 无效尺寸 " + k);
  }
  let family = "qfp";
  let familyLabel = "LQFP";
  if (/\b(BGA|LFBGA|TFBGA|UFBGA|FBGA|WLCSP|CSP)\b|BGA|WLCSP/.test(upper)) {
    family = "bga";
    familyLabel = upper.includes("WLCSP") ? "WLCSP" : "BGA";
  } else if (/QFN|VQFN|WQFN|UFQFPN|HVQFN|MLF/.test(upper)) {
    family = "qfn";
    familyLabel = "QFN";
  } else if (/DFN|WSON|USON/.test(upper)) {
    family = "dfn";
    familyLabel = "DFN";
  } else if (/DIP|PDIP|CDIP/.test(upper)) {
    family = "dip";
    familyLabel = "DIP";
  } else if (/TSSOP|SSOP|MSOP|TSOP|SOIC|SOP/.test(upper)) {
    family = "soic";
    familyLabel = /TSSOP/.test(upper) ? "TSSOP" : /SSOP/.test(upper) ? "SSOP" : /MSOP/.test(upper) ? "MSOP" : "SOIC";
  } else if (/TQFP|LQFP|PQFP|MQFP|QFP/.test(upper)) {
    family = "qfp";
    familyLabel = /TQFP/.test(upper) ? "TQFP" : "LQFP";
  }

  familyLabel = label[1];
  const counts = [label[2], config.pin_count, config.pins_count, config.count].filter(v=>v!=null).map(Number);
  const pinCount = counts[0];
  if (!Number.isInteger(pinCount) || pinCount<4 || pinCount>256 || counts.some(v=>v!==pinCount)) {
    throw Error("Invalid/conflicting pin count / 引脚数须明确且一致 (4–256) " + pkgRaw);
  }
  const isQuad = family === "qfp" || family === "qfn";
  if (family !== "bga" && pinCount % (isQuad?4:2)) throw Error("Unequal sides unsupported / 无法等分引脚 " + pkgRaw);
  let body;
  let leadSpan;
  let pitch;
  let leadW;
  let leadL;
  let ep = null;
  let rows = Number(config.rows) || 0;
  let cols = Number(config.cols) || 0;

  if (family === "bga") {
    if (!rows || !cols) {
      const side = Math.max(2, Math.ceil(Math.sqrt(pinCount)));
      rows = rows || side;
      cols = cols || Math.ceil(pinCount / rows);
    }
    if (![rows,cols].every(v=>Number.isInteger(v)&&v>0) || rows*cols!==pinCount) throw Error("BGA rows × cols ≠ pin count / 球阵列与脚数不符");
    pitch = Number(config.pitch_mm) > 0 ? Number(config.pitch_mm) : (rows >= 10 ? 0.5 : 0.8);
    body = parsePair(config.body_mm, [
      Number(((cols - 1) * pitch + 2 * pitch).toFixed(2)),
      Number(((rows - 1) * pitch + 2 * pitch).toFixed(2)),
    ]);
    leadSpan = Math.max(body[0], body[1]);
    leadW = Number(config.ball_mm) > 0 ? Number(config.ball_mm) : Number((pitch * 0.52).toFixed(2));
    leadL = leadW;
  } else if (family === "qfp") {
    const preset = QFP_PRESETS[pinCount];
    const perSide = pinCount / 4;
    pitch = Number(config.pitch_mm) > 0 ? Number(config.pitch_mm) : (preset?.pitch ?? (perSide <= 11 ? 0.8 : 0.5));
    const fallbackBody = Number((((perSide - 1) * pitch) + 2.0).toFixed(2));
    body = parsePair(config.body_mm, preset ? [...preset.body] : [fallbackBody, fallbackBody]);
    leadSpan = Number(config.lead_span_mm) > 0
      ? Number(config.lead_span_mm)
      : (preset?.leadSpan ?? Number((Math.max(body[0], body[1]) + 2.0).toFixed(2)));
    leadW = Number(config.lead_width_mm) > 0 ? Number(config.lead_width_mm) : (preset?.leadW ?? (pitch >= 0.8 ? 0.37 : 0.22));
    leadL = Number(config.lead_length_mm) > 0
      ? Number(config.lead_length_mm)
      : (preset?.leadL ?? Math.max(0.4, Number(((leadSpan - body[0]) / 2).toFixed(2))));
    if (config.ep_mm != null && !isNoExposedPad(config.ep_mm)) {
      ep = parsePair(config.ep_mm, null);
    }
  } else if (family === "qfn") {
    const preset = QFN_PRESETS[pinCount];
    const perSide = pinCount / 4;
    pitch = Number(config.pitch_mm) > 0 ? Number(config.pitch_mm) : (preset?.pitch ?? 0.5);
    const fallbackBody = Number((((perSide - 1) * pitch) + 1.5).toFixed(2));
    body = parsePair(config.body_mm, preset ? [...preset.body] : [fallbackBody, fallbackBody]);
    leadSpan = Number(config.lead_span_mm) > 0 ? Number(config.lead_span_mm) : Math.max(body[0], body[1]);
    leadW = Number(config.lead_width_mm) > 0 ? Number(config.lead_width_mm) : (preset?.leadW ?? 0.25);
    leadL = Number(config.lead_length_mm) > 0 ? Number(config.lead_length_mm) : (preset?.leadL ?? 0.4);
    ep = isNoExposedPad(config.ep_mm)
      ? null
      : parsePair(config.ep_mm, preset?.ep ? [...preset.ep] : [Number((body[0] * 0.62).toFixed(2)), Number((body[1] * 0.62).toFixed(2))]);
  } else {
    // Dual-sided: DIP / SOIC / TSSOP / DFN
    const perSide = pinCount / 2;
    const isNarrowTssop = /TSSOP|SSOP|MSOP/.test(upper);
    pitch = Number(config.pitch_mm) > 0
      ? Number(config.pitch_mm)
      : (family === "dip" ? 2.54 : family === "dfn" ? 0.5 : isNarrowTssop ? 0.65 : 1.27);
    const defaultBodyW = family === "dip" ? (pinCount >= 24 ? 13.8 : 6.4) : family === "dfn" ? 3.0 : (isNarrowTssop ? 4.4 : pinCount >= 20 ? 7.5 : 3.9);
    const defaultBodyH = Number(((perSide - 1) * pitch + Math.max(1.2, pitch * 0.9)).toFixed(2));
    body = parsePair(config.body_mm, [defaultBodyW, defaultBodyH]);
    const defaultSpan = family === "dip"
      ? (pinCount >= 24 ? 15.24 : 7.62)
      : family === "dfn"
        ? body[0]
        : (isNarrowTssop ? 6.4 : pinCount >= 20 ? 10.3 : 6.0);
    leadSpan = Number(config.lead_span_mm) > 0 ? Number(config.lead_span_mm) : defaultSpan;
    leadW = Number(config.lead_width_mm) > 0 ? Number(config.lead_width_mm) : (family === "dip" ? 0.65 : isNarrowTssop ? 0.25 : family === "dfn" ? 0.25 : 0.42);
    leadL = Number(config.lead_length_mm) > 0 ? Number(config.lead_length_mm) : (family === "dip" ? 1.1 : family === "dfn" ? 0.4 : 0.7);
    if (family === "dfn" && !isNoExposedPad(config.ep_mm)) {
      ep = parsePair(config.ep_mm, [Number((body[0] * 0.52).toFixed(2)), Number((body[1] * 0.72).toFixed(2))]);
    }
  }

  if ((family !== "bga" && leadW>pitch) || leadSpan < body[0] || (ep && (ep[0]>body[0] || ep[1]>body[1]))) throw Error("Inconsistent dimensions / 尺寸冲突");
  return {
    raw: pkgRaw,
    family,
    familyLabel,
    displayName: `${familyLabel}-${pinCount}`,
    pinCount,
    bodyW: body[0],
    bodyH: body[1],
    leadSpan,
    pitch,
    leadW,
    leadL,
    ep,
    rows,
    cols,
    landPattern: Boolean(config.land_pattern),
    pin1Corner: String(config.pin1 || "top-left").toLowerCase(),
    direction: String(config.direction || "ccw").toLowerCase(),
    chipLabel: String(config.chip_label || pkgRaw || `${familyLabel}-${pinCount}`),
    chipSublabel: String(config.chip_sublabel || `${body[0]}×${body[1]} mm`),
  };
}

function normalizePinMap(rawPins) {
  const map = new Map();
  if (!rawPins) return map;
  const put=(key,value)=>{
    if(map.has(key)) throw Error("Duplicate pin / 重复引脚 " + key);
    map.set(key,value);
  };
  if (Array.isArray(rawPins)) {
    rawPins.forEach((entry, idx) => {
      if (entry == null) return;
      if (typeof entry === "string") {
        put(String(idx + 1), { name: entry.trim(), group: "", color: "", desc: "" });
      } else if (typeof entry === "object") {
        const key = String(entry.pin ?? entry.ball ?? entry.id ?? (idx + 1)).trim().toUpperCase();
        put(key, {
          name: String(entry.name || entry.label || "").trim(),
          group: String(entry.group || "").trim().toLowerCase(),
          color: String(entry.color || "").trim(),
          highlight: typeof entry.highlight === "boolean" ? entry.highlight : undefined,
          desc: String(entry.desc || entry.note || "").trim(),
        });
      }
    });
  } else if (typeof rawPins === "object") {
    for (const [k, entry] of Object.entries(rawPins)) {
      const key = String(k).trim().toUpperCase();
      if (typeof entry === "string") {
        put(key, { name: entry.trim(), group: "", color: "", desc: "" });
      } else if (entry && typeof entry === "object") {
        put(key, {
          name: String(entry.name || entry.label || "").trim(),
          group: String(entry.group || "").trim().toLowerCase(),
          color: String(entry.color || "").trim(),
          highlight: typeof entry.highlight === "boolean" ? entry.highlight : undefined,
          desc: String(entry.desc || entry.note || "").trim(),
        });
      }
    }
  }
  return map;
}

export function buildPinoutLayout(config, { isEnglish = false } = {}) {
  const spec = resolvePackageSpec(config);
  const pinMap = normalizePinMap(config.pins);
  const hasNamedPins = [...pinMap.values()].some((p) => p.name);
  const keyOf = value => String(value).trim().toUpperCase();
  const keySet = values => new Set(Array.isArray(values) ? values.map(keyOf) : []);
  const highlighted = keySet(config.highlight);
  const customGroups = (Array.isArray(config.groups) ? config.groups : []).map(group => ({
    ...group, members: keySet(group?.pins),
  }));
  const annotated = hasNamedPins || customGroups.length || highlighted.size ||
    [...pinMap.values()].some(p => p.group || p.highlight || p.color);
  const accents = ["palette:4", "--success", "palette:6", "--warning", "palette:7"];
  const customColors = new Map();
  const accentFor = key => {
    if (!customColors.has(key)) customColors.set(key, accents[customColors.size % accents.length]);
    return customColors.get(key);
  };
  const pins = [];
  const usedGroups = new Map();

  const resolvePinMeta = (pinKey, pinNum, sideIndex) => {
    const info = pinMap.get(String(pinKey).toUpperCase()) || pinMap.get(String(pinNum)) || null;
    const name = info?.name || "";
    const desc = info?.desc || "";

    const selected = highlighted.has(keyOf(pinKey)) || highlighted.has(String(pinNum));
    const highlight = info?.highlight ?? (selected || config.highlight === true ? true : undefined);
    for (let gi = 0; gi < customGroups.length; gi++) {
      const g = customGroups[gi];
      const range = Array.isArray(g.range) && g.range.length === 2 &&
        pinNum >= g.range[0] && pinNum <= g.range[1];
      const member = g.members.has(keyOf(pinKey)) || g.members.has(String(pinNum));
      const matches = info?.group && [g.id, g.name].some(v => v && keyOf(v) === keyOf(info.group));
      if (!range && !member && !matches) continue;
      const group = "custom:" + gi;
      const color = g.color || accentFor(group);
      usedGroups.set(group, { name: String(g.name || g.id || ("Group " + (gi + 1))), color });
      return { name, desc, group, color: info?.color || color, highlight: highlight ?? (g.highlight !== false) };
    }
    if (annotated || highlight) {
      const group = info?.group || classifyPinGroup(name) || (highlight ? "highlight" : "unnamed");
      const preset = Object.hasOwn(PIN_GROUPS, group) ? PIN_GROUPS[group] : null;
      const unnamed = group === "unnamed";
      const color = info?.color || preset?.color || (unnamed ? "--muted-foreground" : accentFor(group));
      const groupName = unnamed ? (isEnglish ? "Unassigned" : "未定义") :
        preset ? (isEnglish ? preset.en : preset.zh) : group.toUpperCase();
      usedGroups.set(group, { name: groupName, color });
      return { name, desc, group, color, highlight: highlight ?? (!preset && !unnamed) };
    }

    // Default side-based grouping when showing generic mechanical package
    const sideColors = ["--primary", "--success", "--warning", "--destructive"];
    const perSide = spec.family === "qfp" || spec.family === "qfn"
      ? spec.pinCount / 4
      : spec.family === "bga"
        ? spec.cols
        : spec.pinCount / 2;
    const sIdx = Math.max(0, Math.min(3, sideIndex));
    const gColor = info?.color || sideColors[sIdx];
    if (spec.family === "qfp" || spec.family === "qfn") {
      const start = sIdx * perSide + 1;
      const end = (sIdx + 1) * perSide;
      const sideLabels = isEnglish
        ? [`Pin ${start}–${end} Left ↓`, `Pin ${start}–${end} Bottom →`, `Pin ${start}–${end} Right ↑`, `Pin ${start}–${end} Top ←`]
        : [`Pin ${start}–${end} 左边 ↓`, `Pin ${start}–${end} 底边 →`, `Pin ${start}–${end} 右边 ↑`, `Pin ${start}–${end} 顶边 ←`];
      usedGroups.set(`side:${sIdx}`, { name: sideLabels[sIdx], color: gColor });
    } else if (spec.family !== "bga") {
      const start = sIdx * perSide + 1;
      const end = (sIdx + 1) * perSide;
      const sideLabels = isEnglish
        ? [`Pin ${start}–${end} Left ↓`, `Pin ${start}–${end} Right ↑`]
        : [`Pin ${start}–${end} 左侧 ↓`, `Pin ${start}–${end} 右侧 ↑`];
      usedGroups.set(`side:${sIdx}`, { name: sideLabels[sIdx], color: gColor });
    }
    return { name, desc, group: `side:${sIdx}`, color: gColor };
  };

  if (spec.family === "qfp" || spec.family === "qfn") {
    const perSide = spec.pinCount / 4;
    const halfSpan = ((perSide - 1) * spec.pitch) / 2;
    const halfW = spec.bodyW / 2;
    const halfH = spec.bodyH / 2;
    const outerX = spec.family === "qfn" ? halfW : spec.leadSpan / 2;
    const outerY = spec.family === "qfn" ? halfH : spec.leadSpan / 2;

    for (let i = 0; i < perSide; i++) {
      const n = i + 1;
      const y = -halfSpan + i * spec.pitch; // top-to-bottom in SVG (+y down)
      const meta = resolvePinMeta(String(n), n, 0);
      pins.push({
        num: n, key: String(n), side: "left",
        xMm: -outerX, yMm: y, bodyEdgeMm: -halfW, ...meta,
      });
    }
    for (let i = 0; i < perSide; i++) {
      const n = perSide + i + 1;
      const x = -halfSpan + i * spec.pitch; // left-to-right
      const meta = resolvePinMeta(String(n), n, 1);
      pins.push({
        num: n, key: String(n), side: "bottom",
        xMm: x, yMm: outerY, bodyEdgeMm: halfH, ...meta,
      });
    }
    for (let i = 0; i < perSide; i++) {
      const n = perSide * 2 + i + 1;
      const y = halfSpan - i * spec.pitch; // bottom-to-top
      const meta = resolvePinMeta(String(n), n, 2);
      pins.push({
        num: n, key: String(n), side: "right",
        xMm: outerX, yMm: y, bodyEdgeMm: halfW, ...meta,
      });
    }
    for (let i = 0; i < perSide; i++) {
      const n = perSide * 3 + i + 1;
      const x = halfSpan - i * spec.pitch; // right-to-left
      const meta = resolvePinMeta(String(n), n, 3);
      pins.push({
        num: n, key: String(n), side: "top",
        xMm: x, yMm: -outerY, bodyEdgeMm: -halfH, ...meta,
      });
    }
  } else if (spec.family === "bga") {
    const halfX = ((spec.cols - 1) * spec.pitch) / 2;
    const halfY = ((spec.rows - 1) * spec.pitch) / 2;
    let num = 1;
    for (let r = 0; r < spec.rows; r++) {
      const rowL = bgaRowLabel(r);
      for (let c = 0; c < spec.cols; c++) {
        const key = `${rowL}${c + 1}`;
        const meta = resolvePinMeta(key, num, 0);
        pins.push({
          num, key, row: r, col: c, side: "grid",
          xMm: -halfX + c * spec.pitch,
          yMm: -halfY + r * spec.pitch,
          ...meta,
        });
        num += 1;
      }
    }
  } else {
    // Dual-sided (DIP / SOIC / TSSOP / DFN)
    const perSide = spec.pinCount / 2;
    const halfSpanY = ((perSide - 1) * spec.pitch) / 2;
    const halfW = spec.bodyW / 2;
    const outerX = spec.family === "dfn" ? halfW : spec.leadSpan / 2;
    for (let i = 0; i < perSide; i++) {
      const n = i + 1;
      const y = -halfSpanY + i * spec.pitch;
      const meta = resolvePinMeta(String(n), n, 0);
      pins.push({
        num: n, key: String(n), side: "left",
        xMm: -outerX, yMm: y, bodyEdgeMm: -halfW, ...meta,
      });
    }
    for (let i = 0; i < perSide; i++) {
      const n = perSide + i + 1;
      const y = halfSpanY - i * spec.pitch;
      const meta = resolvePinMeta(String(n), n, 1);
      pins.push({
        num: n, key: String(n), side: "right",
        xMm: outerX, yMm: y, bodyEdgeMm: halfW, ...meta,
      });
    }
  }

  const assigned=new Set();
  for (const key of pinMap.keys()) {
    const pin=pins.find(p=>p.key===key || String(p.num)===key);
    if(!pin || assigned.has(pin.num)) throw Error("Invalid or duplicate pin / 无效或重复引脚 " + key);
    assigned.add(pin.num);
  }
  spec.missing=pins.filter(p=>!p.name).length;
  return {
    spec,
    pins,
    hasNamedPins,
    legendItems: [...usedGroups.values()],
  };
}

function drawDimLine(svg, x1, y1, x2, y2, label, { vertical = false, offset = 0 } = {}) {
  const g = el("g", { class: "agviz-dim" });
  const tick = 4;
  g.appendChild(el("line", { x1, y1, x2, y2, class: "agviz-dim-line" }));
  if (vertical) {
    g.appendChild(el("line", { x1: x1 - tick, y1, x2: x1 + tick, y2: y1, class: "agviz-dim-line" }));
    g.appendChild(el("line", { x1: x2 - tick, y1: y2, x2: x2 + tick, y2, class: "agviz-dim-line" }));
    const tx = x1 + (offset || 11);
    const ty = (y1 + y2) / 2;
    g.appendChild(el("text", {
      x: tx, y: ty, "text-anchor": "middle",
      transform: `rotate(90 ${tx} ${ty})`, class: "agviz-dim-text",
    }, label));
  } else {
    g.appendChild(el("line", { x1, y1: y1 - tick, x2: x1, y2: y1 + tick, class: "agviz-dim-line" }));
    g.appendChild(el("line", { x1: x2, y1: y2 - tick, x2: x2, y2: y2 + tick, class: "agviz-dim-line" }));
    g.appendChild(el("text", {
      x: (x1 + x2) / 2, y: y1 + (offset || -6), "text-anchor": "middle", class: "agviz-dim-text",
    }, label));
  }
  svg.appendChild(g);
}

export function drawPinout(config, { color, isEnglish = false } = {}) {
  const layout = buildPinoutLayout(config, { isEnglish });
  const { spec, pins, hasNamedPins, legendItems } = layout;

  if (spec.family === "bga") {
    return drawBga(config, layout, { color, isEnglish });
  }

  const isQuad = spec.family === "qfp" || spec.family === "qfn";
  const isLeadless = spec.family === "qfn" || spec.family === "dfn";
  const outerSpanX = Math.max(spec.bodyW, spec.leadSpan);
  const outerSpanY = isQuad ? Math.max(spec.bodyH, spec.leadSpan) : spec.bodyH;

  // Choose uniform 1:1 pxPerMm so dense pitches remain clearly legible without pin overlap.
  const minPitchPx = spec.pinCount >= 128 ? 13 : 15;
  const targetByPitch = minPitchPx / Math.max(0.25, spec.pitch);
  const targetByBody = 320 / Math.max(outerSpanX, outerSpanY);
  const pxPerMm = Math.max(targetByPitch, Math.min(48, targetByBody));

  const pitchPx = spec.pitch * pxPerMm;
  const fontSize = Math.max(7.4, Math.min(11, pitchPx * 0.72));
  const maxNameWidth = pins.reduce((m, p) => Math.max(m, labelWidth(p.name || "", fontSize)), 0);
  const pinNumW = spec.pinCount >= 100 ? fontSize * 2.1 : fontSize * 1.6;
  const pinNameW = hasNamedPins ? Math.min(144, maxNameWidth + 8) : 0;
  const landExtraMm = spec.landPattern ? 0.55 : 0;
  const courtyardExtraMm = spec.landPattern ? 0.28 : 0;
  const landExtraPx = landExtraMm * pxPerMm;
  const courtyardExtraPx = courtyardExtraMm * pxPerMm;
  const labelRing = pinNumW + pinNameW + landExtraPx + courtyardExtraPx +
    (pins.some(pin => pin.highlight) ? 24 : 16);

  const padLeft = labelRing + 26;
  const padRight = labelRing + 38;
  const padTop = isQuad ? (labelRing + 34) : 44;
  const padBottom = isQuad ? (labelRing + 38) : 46;

  const drawW = outerSpanX * pxPerMm;
  const drawH = outerSpanY * pxPerMm;
  const viewW = Math.round(drawW + padLeft + padRight);
  const viewH = Math.round(drawH + padTop + padBottom);
  const cx = padLeft + drawW / 2;
  const cy = padTop + drawH / 2;

  const svg = el("svg", {
    viewBox: `0 0 ${viewW} ${viewH}`,
    role: "img",
    "aria-label": config.title || spec.displayName,
    class: "agviz-svg-root agviz-pinout",
  });
  svg.appendChild(el("title", {}, config.title || spec.displayName));

  const bodyWpx = spec.bodyW * pxPerMm;
  const bodyHpx = spec.bodyH * pxPerMm;
  const bx = cx - bodyWpx / 2;
  const by = cy - bodyHpx / 2;

  // Optional PCB Land Pattern & Courtyard
  if (spec.landPattern) {
    const cyPad = (outerSpanX / 2 + landExtraMm + courtyardExtraMm) * pxPerMm;
    const cyPadY = (outerSpanY / 2 + (isQuad ? landExtraMm + courtyardExtraMm : courtyardExtraMm)) * pxPerMm;
    svg.appendChild(el("rect", {
      x: cx - cyPad, y: cy - cyPadY, width: cyPad * 2, height: cyPadY * 2,
      rx: 4, fill: "none", stroke: color("--success"), "stroke-opacity": 0.45,
      "stroke-width": 1, "stroke-dasharray": "4 3",
    }));
  }

  // Draw leads/pads first (underneath body edge for clean shoulder overlap)
  const leadGroup = el("g", { class: "agviz-leads" });
  const labelGroup = el("g", { class: "agviz-pin-labels" });
  const leadWpx = Math.max(2.6, Math.min(pitchPx * 0.64, spec.leadW * pxPerMm));
  const pin1Color = color("palette:5");

  for (const pin of pins) {
    const strokeColor = color(pin.color);
    const tipParts = [`Pin ${pin.num}`];
    if (pin.name) tipParts.push(pin.name);
    if (pin.desc) tipParts.push(pin.desc);
    tipParts.push(`X=${+pin.xMm.toFixed(3)} mm, Y=${+pin.yMm.toFixed(3)} mm`);
    const tip = tipParts.join(" · ");

    let lx = 0, ly = 0, lw = 0, lh = 0;
    let padRect = null;
    const px = cx + pin.xMm * pxPerMm;
    const py = cy + pin.yMm * pxPerMm;
    const edgePx = isLeadless
      ? (pin.side === "left" || pin.side === "right" ? px : py)
      : (pin.side === "left" || pin.side === "right" ? cx + pin.bodyEdgeMm * pxPerMm : cy + pin.bodyEdgeMm * pxPerMm);
    const leadLenPx = isLeadless
      ? Math.max(5, spec.leadL * pxPerMm)
      : Math.max(5, Math.abs((pin.side === "left" || pin.side === "right" ? px : py) - edgePx));

    if (pin.side === "left") {
      lx = isLeadless ? bx + 1 : bx - leadLenPx;
      ly = py - leadWpx / 2;
      lw = leadLenPx;
      lh = leadWpx;
      if (spec.landPattern) {
        const pW = leadLenPx + landExtraPx + 3;
        const pH = leadWpx + 2.2;
        padRect = { x: lx - landExtraPx, y: py - pH / 2, width: pW, height: pH };
      }
    } else if (pin.side === "right") {
      lx = isLeadless ? bx + bodyWpx - leadLenPx - 1 : bx + bodyWpx;
      ly = py - leadWpx / 2;
      lw = leadLenPx;
      lh = leadWpx;
      if (spec.landPattern) {
        const pW = leadLenPx + landExtraPx + 3;
        const pH = leadWpx + 2.2;
        padRect = { x: lx - 3, y: py - pH / 2, width: pW, height: pH };
      }
    } else if (pin.side === "bottom") {
      lx = px - leadWpx / 2;
      ly = isLeadless ? by + bodyHpx - leadLenPx - 1 : by + bodyHpx;
      lw = leadWpx;
      lh = leadLenPx;
      if (spec.landPattern) {
        const pW = leadWpx + 2.2;
        const pH = leadLenPx + landExtraPx + 3;
        padRect = { x: px - pW / 2, y: ly - 3, width: pW, height: pH };
      }
    } else {
      lx = px - leadWpx / 2;
      ly = isLeadless ? by + 1 : by - leadLenPx;
      lw = leadWpx;
      lh = leadLenPx;
      if (spec.landPattern) {
        const pW = leadWpx + 2.2;
        const pH = leadLenPx + landExtraPx + 3;
        padRect = { x: px - pW / 2, y: ly - landExtraPx, width: pW, height: pH };
      }
    }

    if (padRect) {
      leadGroup.appendChild(el("rect", {
        ...padRect, rx: 1,
        fill: color("--success"), "fill-opacity": 0.24,
        stroke: color("--success"), "stroke-opacity": 0.6, "stroke-width": 0.7,
      }));
    }

    const active = pin.highlight;
    if (active) {
      leadGroup.appendChild(el("rect", {
        x: lx, y: ly, width: lw, height: lh, rx: 1, fill: "none",
        class: "agviz-pin-outline", stroke: color("--foreground"), "stroke-width": 3,
        "vector-effect": "non-scaling-stroke", "pointer-events": "none",
      }));
    }
    const lead = el("rect", {
      x: lx, y: ly, width: lw, height: lh,
      rx: isLeadless ? Math.min(2, leadWpx / 2) : 0.9,
      fill: strokeColor, "fill-opacity": active ? 1 : pin.group === "unnamed" ? 0.38 : pin.group === "nc" ? 0.35 : 0.88,
      stroke: pin.num === 1 ? pin1Color : active ? color("--background") : strokeColor,
      "stroke-width": pin.num === 1 ? 1.4 : active ? 1 : 0.6,
      "vector-effect": "non-scaling-stroke",
      class: "agviz-mark agviz-pin-lead",
      "data-viz-tip": tip,
    });
    lead.appendChild(el("title", {}, tip));
    leadGroup.appendChild(lead);

    // Pin number + optional pin name
    const name = fitLabel(pin.name || "", pinNameW, fontSize);
    const labelClass = "agviz-pin-txt" + (pin.num === 1 ? " is-pin1" : "") + (active ? " is-highlight" : "");
    if (active) {
      const horizontal = pin.side === "left" || pin.side === "right";
      const tx = horizontal ? (pin.side === "left" ? lx - 2 : lx + lw + 2) : px;
      const ty = horizontal ? py : (pin.side === "top" ? ly - 2 : ly + lh + 2);
      const angle = { left: 0, right: 180, top: 90, bottom: -90 }[pin.side];
      labelGroup.appendChild(el("path", {
        d: "M0 0 L-6 -4 V4 Z", transform: `translate(${tx} ${ty}) rotate(${angle})`,
        class: "agviz-pin-flag", fill: color("--foreground"), "pointer-events": "none",
      }));
    }
    const labelText = name ? `${pin.num} ${name}` : String(pin.num);
    const numFirstLeft = name ? `${name} ${pin.num}` : String(pin.num);
    const appendPinLabel = text => {
      if (active && pin.num !== 1) {
        text.setAttribute("style", "fill:color-mix(in srgb, " + strokeColor + " 35%, " + color("--foreground") + ")");
      }
      labelGroup.appendChild(text);
    };
    const gapOut = (spec.landPattern ? landExtraPx + courtyardExtraPx + 6 : 5) + (active ? 6 : 0);

    if (pin.side === "left") {
      const tx = (isLeadless ? bx : bx - leadLenPx) - gapOut;
      const t = el("text", {
        x: tx, y: py + fontSize * 0.34, "text-anchor": "end",
        "font-size": fontSize, class: labelClass,
        "data-viz-tip": tip,
      }, numFirstLeft);
      appendPinLabel(t);
    } else if (pin.side === "right") {
      const tx = (isLeadless ? bx + bodyWpx : bx + bodyWpx + leadLenPx) + gapOut;
      const t = el("text", {
        x: tx, y: py + fontSize * 0.34, "text-anchor": "start",
        "font-size": fontSize, class: labelClass, "data-viz-tip": tip,
      }, labelText);
      appendPinLabel(t);
    } else if (pin.side === "bottom") {
      const ty = (isLeadless ? by + bodyHpx : by + bodyHpx + leadLenPx) + gapOut;
      const t = el("text", {
        x: px, y: ty, "text-anchor": "end",
        transform: `rotate(-90 ${px} ${ty}) translate(0 ${fontSize * 0.34})`,
        "font-size": fontSize, class: labelClass, "data-viz-tip": tip,
      }, labelText);
      appendPinLabel(t);
    } else {
      const ty = (isLeadless ? by : by - leadLenPx) - gapOut;
      const t = el("text", {
        x: px, y: ty, "text-anchor": "start",
        transform: `rotate(-90 ${px} ${ty}) translate(0 ${fontSize * 0.34})`,
        "font-size": fontSize, class: labelClass, "data-viz-tip": tip,
      }, labelText);
      appendPinLabel(t);
    }
  }

  // Body outline (chamfered top-left for QFP/QFN, semicircular top notch for DIP/SOIC)
  const bodyGroup = el("g", { class: "agviz-ic-body" });
  if (isQuad) {
    const ch = Math.max(6, Math.min(18, Math.min(bodyWpx, bodyHpx) * 0.06));
    const d = [
      `M${bx + ch},${by}`,
      `L${bx + bodyWpx},${by}`,
      `L${bx + bodyWpx},${by + bodyHpx}`,
      `L${bx},${by + bodyHpx}`,
      `L${bx},${by + ch}`,
      "Z",
    ].join(" ");
    bodyGroup.appendChild(el("path", { d, class: "agviz-ic-shell" }));
    // Inner mold bevel line
    const inset = Math.max(4, Math.min(9, Math.min(bodyWpx, bodyHpx) * 0.032));
    bodyGroup.appendChild(el("rect", {
      x: bx + inset, y: by + inset,
      width: bodyWpx - inset * 2, height: bodyHpx - inset * 2,
      rx: 2, class: "agviz-ic-inner",
    }));
  } else {
    const nr = Math.max(6, Math.min(14, bodyWpx * 0.16));
    const d = [
      `M${bx},${by}`,
      `L${cx - nr},${by}`,
      `A${nr},${nr} 0 0 0 ${cx + nr},${by}`,
      `L${bx + bodyWpx},${by}`,
      `L${bx + bodyWpx},${by + bodyHpx}`,
      `L${bx},${by + bodyHpx}`,
      "Z",
    ].join(" ");
    bodyGroup.appendChild(el("path", { d, class: "agviz-ic-shell" }));
  }

  // Optional Exposed Thermal Pad (QFN / DFN)
  if (spec.ep) {
    const epW = Math.min(bodyWpx * 0.82, spec.ep[0] * pxPerMm);
    const epH = Math.min(bodyHpx * 0.82, spec.ep[1] * pxPerMm);
    const epEl = el("rect", {
      x: cx - epW / 2, y: cy - epH / 2, width: epW, height: epH,
      rx: 2, class: "agviz-ic-ep agviz-mark",
      "data-viz-tip": `EP (${spec.ep[0]}×${spec.ep[1]} mm)`,
    });
    epEl.appendChild(el("title", {}, `Exposed Pad ${spec.ep[0]}×${spec.ep[1]} mm`));
    bodyGroup.appendChild(epEl);
  }

  // Pin 1 dimple inside top-left corner + subtle highlight ring
  const p1Offset = Math.max(12, Math.min(24, Math.min(bodyWpx, bodyHpx) * 0.085));
  const p1r = Math.max(3.5, Math.min(6.5, Math.min(bodyWpx, bodyHpx) * 0.022));
  const pin1Dot = el("circle", {
    cx: bx + p1Offset, cy: by + p1Offset, r: p1r,
    fill: pin1Color, class: "agviz-mark",
    "data-viz-tip": isEnglish ? "Pin 1 Orientation Marker" : "Pin 1 方向标记",
  });
  pin1Dot.appendChild(el("title", {}, isEnglish ? "Pin 1 Orientation Marker" : "Pin 1 方向标记"));
  bodyGroup.appendChild(pin1Dot);

  // Center package typography
  const titleSize = Math.max(11, Math.min(18, Math.min(bodyWpx, bodyHpx) * 0.068));
  const chipInfo = `${spec.chipSublabel} · e=${spec.pitch}mm`;
  const typeWidth = Math.max(16, bodyWpx - 2 * (isLeadless ? spec.leadL * pxPerMm : 0) - 18);
  bodyGroup.appendChild(el("text", {
    x: cx, y: cy - (spec.ep ? 0 : 4), "text-anchor": "middle",
    "font-size": titleSize, class: "agviz-ic-title", "data-viz-tip": spec.chipLabel,
  }, fitLabel(spec.chipLabel, typeWidth, titleSize)));
  bodyGroup.appendChild(el("text", {
    x: cx, y: cy + titleSize * 1.05, "text-anchor": "middle",
    "font-size": Math.max(9.5, titleSize * 0.68), class: "agviz-ic-sub", "data-viz-tip": chipInfo,
  }, fitLabel(chipInfo, typeWidth, Math.max(10, titleSize * 0.68))));

  // Put body on top of leads for QFP/DIP/SOIC, leads on top of body for leadless QFN/DFN
  if (isLeadless) {
    svg.append(bodyGroup, leadGroup, labelGroup);
  } else {
    svg.append(leadGroup, bodyGroup, labelGroup);
  }

  // Engineering Dimension Callouts (outside label ring)
  const topDimY = 16;
  drawDimLine(svg, cx - drawW / 2, topDimY, cx + drawW / 2, topDimY,
    `${isLeadless ? (isEnglish ? "Body" : "本体") : (isEnglish ? "Span" : "跨距")} ${outerSpanX} mm`,
    { offset: -5 });

  const rightDimX = viewW - 22;
  drawDimLine(svg, rightDimX, by, rightDimX, by + bodyHpx,
    `${isEnglish ? "Body" : "本体"} ${spec.bodyH} mm`,
    { vertical: true, offset: 11 });

  const warning = (isEnglish ? "Diagram · Unnamed pins " : "示意图 · 未标注引脚 ") + spec.missing;
  svg.appendChild(el("text", {x:cx,y:viewH-22,"text-anchor":"middle",class:"agviz-dim-text"},warning));
  svg.appendChild(el("desc", {}, String(config.source || warning)));
  const footText = `${spec.displayName} · ${spec.bodyW}×${spec.bodyH} mm · Pitch ${spec.pitch} mm${!isLeadless ? ` · Lead Span ${spec.leadSpan} mm` : ""}${spec.ep ? ` · EP ${spec.ep[0]}×${spec.ep[1]} mm` : ""}${spec.landPattern ? (isEnglish ? " · Land Pattern" : " · 含焊盘") : ""}`;
  svg.appendChild(el("text", {
    x: cx, y: viewH - 8, "text-anchor": "middle", class: "agviz-dim-text", "data-viz-tip": footText,
  }, fitLabel(footText, viewW - 22, 10)));

  const finalLegend = [...legendItems, { name: isEnglish ? "Pin 1 Marker" : "Pin 1 标记", color: "palette:5" }];
  setExportLegend(svg, finalLegend, color);
  return { svg, legendItems: finalLegend };
}

function drawBga(config, layout, { color, isEnglish = false }) {
  const { spec, pins, legendItems } = layout;
  const step = Math.max(20, Math.min(34, 380 / Math.max(spec.rows, spec.cols)));
  const ballR = step * 0.34;
  const gridW = (spec.cols - 1) * step;
  const gridH = (spec.rows - 1) * step;
  const bodyMargin = step * 0.85;
  const bodyW = gridW + bodyMargin * 2;
  const bodyH = gridH + bodyMargin * 2;
  const padL = 42;
  const padT = 44;
  const padR = 36;
  const padB = 50;
  const viewW = Math.round(bodyW + padL + padR);
  const viewH = Math.round(bodyH + padT + padB);
  const bx = padL;
  const by = padT;
  const startX = bx + bodyMargin;
  const startY = by + bodyMargin;

  const svg = el("svg", {
    viewBox: `0 0 ${viewW} ${viewH}`,
    role: "img",
    "aria-label": config.title || spec.displayName,
    class: "agviz-svg-root agviz-pinout",
  });
  svg.appendChild(el("title", {}, config.title || spec.displayName));

  const warning=(isEnglish ? "Diagram · Unnamed pins " : "示意图 · 未标注引脚 ") + spec.missing;
  svg.appendChild(el("desc", {}, String(config.source || warning)));
  svg.appendChild(el("text", {x:viewW/2,y:viewH-24,"text-anchor":"middle",class:"agviz-dim-text"},warning));
  const ch = Math.max(10, step * 0.5);
  const d = `M${bx + ch},${by} L${bx + bodyW},${by} L${bx + bodyW},${by + bodyH} L${bx},${by + bodyH} L${bx},${by + ch} Z`;
  svg.appendChild(el("path", { d, class: "agviz-ic-shell" }));

  // Column numbers (top)
  for (let c = 0; c < spec.cols; c++) {
    svg.appendChild(el("text", {
      x: startX + c * step, y: by - 8, "text-anchor": "middle", class: "agviz-pin-txt",
    }, String(c + 1)));
  }
  // Row letters (left)
  for (let r = 0; r < spec.rows; r++) {
    svg.appendChild(el("text", {
      x: bx - 10, y: startY + r * step + 3.5, "text-anchor": "end", class: "agviz-pin-txt",
    }, bgaRowLabel(r)));
  }

  // A1 marker triangle
  svg.appendChild(el("polygon", {
    points: `${bx + 2},${by + 2} ${bx + ch - 1},${by + 2} ${bx + 2},${by + ch - 1}`,
    fill: color("palette:5"),
  }));

  const showInner = Math.max(spec.rows, spec.cols) <= 10;
  for (const pin of pins) {
    const px = startX + pin.col * step;
    const py = startY + pin.row * step;
    const fill = color(pin.color);
    const tip = pin.name ? `${pin.key} · ${pin.name}${pin.desc ? ` · ${pin.desc}` : ""}` : pin.key;
    if (pin.highlight) svg.appendChild(el("circle", {
      cx: px, cy: py, r: ballR + 2, fill: "none", stroke: color("--foreground"),
      class: "agviz-pin-outline", "stroke-width": 1.5, "vector-effect": "non-scaling-stroke",
    }));
    const circle = el("circle", {
      cx: px, cy: py, r: ballR,
      fill, "fill-opacity": pin.group === "unnamed" || pin.group === "nc" ? 0.22 : 0.85,
      stroke: pin.key === "A1" ? color("palette:5") : fill,
      "stroke-width": pin.key === "A1" ? 1.8 : 0.8,
      class: "agviz-mark", "data-viz-tip": tip,
    });
    circle.appendChild(el("title", {}, tip));
    svg.appendChild(circle);
    if (showInner) {
      const fontSize = Math.max(8, ballR * 0.75);
      const lbl = labelWidth(pin.name || "", fontSize) <= ballR * 2 - 1 && pin.name ? pin.name : pin.key;
      svg.appendChild(el("text", {
        x: px, y: py + 2.8, "text-anchor": "middle",
        "font-size": fontSize, style: pin.group === "nc" ? "fill:currentColor" : undefined,
        class: "agviz-bga-lbl",
      }, lbl));
    }
  }

  const caption = `${spec.displayName} (${spec.rows}×${spec.cols}) · ${spec.bodyW}×${spec.bodyH} mm · Pitch ${spec.pitch} mm · ${isEnglish ? "Top View" : "俯视图"}`;
  svg.appendChild(el("text", {
    x: bx + bodyW / 2, y: viewH - 10, "text-anchor": "middle", class: "agviz-dim-text", "data-viz-tip": caption,
  }, fitLabel(caption, viewW - 18, 10)));

  const finalLegend = [...legendItems, { name: isEnglish ? "A1 Orientation" : "A1 方向标记", color: "palette:5" }];
  setExportLegend(svg, finalLegend, color);
  return { svg, legendItems: finalLegend };
}
