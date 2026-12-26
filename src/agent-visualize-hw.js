import { nextSvgScopePrefix } from "./agent-visualize-svg.js";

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

function addHatchDefs(svg, scope, strokeColor) {
  const defs = el("defs");
  const pat = el("pattern", {
    id: `${scope}hatch`,
    width: 7,
    height: 7,
    patternUnits: "userSpaceOnUse",
    patternTransform: "rotate(45)",
  });
  pat.appendChild(el("line", {
    x1: 0, y1: 0, x2: 0, y2: 7,
    stroke: strokeColor, "stroke-opacity": 0.28, "stroke-width": 2,
  }));
  defs.appendChild(pat);
  svg.appendChild(defs);
  return `url(#${scope}hatch)`;
}

function parseFieldRange(raw) {
  if (Number.isFinite(Number(raw.bit))) {
    const b = Math.round(Number(raw.bit));
    return [b, b];
  }
  if (Number.isFinite(Number(raw.msb)) && Number.isFinite(Number(raw.lsb))) {
    const a = Math.round(Number(raw.msb));
    const b = Math.round(Number(raw.lsb));
    return [Math.max(a, b), Math.min(a, b)];
  }
  if (Array.isArray(raw.range) && raw.range.length >= 2) {
    const a = Math.round(Number(raw.range[0]));
    const b = Math.round(Number(raw.range[1]));
    if (Number.isFinite(a) && Number.isFinite(b)) return [Math.max(a, b), Math.min(a, b)];
  }
  if (typeof raw.range === "string") {
    const m = /^\s*(\d+)\s*(?::|-|\.\.)\s*(\d+)\s*$/.exec(raw.range);
    if (m) {
      const a = Number(m[1]);
      const b = Number(m[2]);
      return [Math.max(a, b), Math.min(a, b)];
    }
    const s = /^\s*(\d+)\s*$/.exec(raw.range);
    if (s) {
      const b = Number(s[1]);
      return [b, b];
    }
  }
  return null;
}

export function buildBitfieldLayout(config, { paletteKey } = {}) {
  const rawFields = Array.isArray(config.fields) ? config.fields : [];
  if (!rawFields.length) throw new Error("visualize bitfield 缺少 fields");

  const hasExplicitRanges = rawFields.some((f) => f && parseFieldRange(f) !== null);
  const parsed = [];

  if (hasExplicitRanges) {
    let cursor = 0;
    for (let i = 0; i < rawFields.length; i++) {
      const f = rawFields[i] || {};
      const range = parseFieldRange(f);
      let msb, lsb;
      if (range) {
        [msb, lsb] = range;
        cursor = msb + 1;
      } else {
        const w = Math.max(1, Math.round(Number(f.bits ?? f.width ?? 1) || 1));
        lsb = cursor;
        msb = cursor + w - 1;
        cursor = msb + 1;
      }
      const name = String(f.name ?? f.label ?? "").trim();
      const reserved = Boolean(f.reserved) || !name || /^(rsvd|reserved|res|-)$/i.test(name);
      parsed.push({
        msb,
        lsb,
        width: msb - lsb + 1,
        name: name || "Reserved",
        reserved,
        access: String(f.access || f.attr || "").trim().toUpperCase(),
        reset: f.reset != null ? String(f.reset) : "",
        desc: String(f.desc || f.note || "").trim(),
        color: f.color || (reserved ? "--muted-foreground" : (paletteKey ? paletteKey(i) : "--primary")),
      });
    }
  } else {
    // Sequential packing (LSB-first by default, or MSB-first when order === "msb")
    const totalSequential = rawFields.reduce((s, f) => s + Math.max(1, Math.round(Number(f?.bits ?? f?.width ?? 1) || 1)), 0);
    const msbOrder = String(config.order || "").toLowerCase() === "msb";
    let cursor = msbOrder ? totalSequential - 1 : 0;
    for (let i = 0; i < rawFields.length; i++) {
      const f = rawFields[i] || {};
      const w = Math.max(1, Math.round(Number(f.bits ?? f.width ?? 1) || 1));
      const msb = msbOrder ? cursor : cursor + w - 1;
      const lsb = msbOrder ? cursor - w + 1 : cursor;
      cursor = msbOrder ? lsb - 1 : msb + 1;
      const name = String(f.name ?? f.label ?? "").trim();
      const reserved = Boolean(f.reserved) || !name || /^(rsvd|reserved|res|-)$/i.test(name);
      parsed.push({
        msb,
        lsb,
        width: w,
        name: name || "Reserved",
        reserved,
        access: String(f.access || f.attr || "").trim().toUpperCase(),
        reset: f.reset != null ? String(f.reset) : "",
        desc: String(f.desc || f.note || "").trim(),
        color: f.color || (reserved ? "--muted-foreground" : (paletteKey ? paletteKey(i) : "--primary")),
      });
    }
  }

  const maxBit = parsed.reduce((m, f) => Math.max(m, f.msb), 0);
  let totalBits = Number(config.bits ?? config.width);
  if (!Number.isFinite(totalBits) || totalBits <= 0) {
    if (maxBit < 8) totalBits = 8;
    else if (maxBit < 16) totalBits = 16;
    else if (maxBit < 32) totalBits = 32;
    else totalBits = 64;
  } else {
    totalBits = Math.max(maxBit + 1, Math.min(64, Math.round(totalBits)));
  }

  // Clamp and fill unmentioned bit gaps with Reserved segments
  const occupied = new Array(totalBits).fill(false);
  const clamped = [];
  for (const f of parsed) {
    const lsb = Math.max(0, Math.min(totalBits - 1, f.lsb));
    const msb = Math.max(lsb, Math.min(totalBits - 1, f.msb));
    for (let b = lsb; b <= msb; b++) occupied[b] = true;
    clamped.push({ ...f, msb, lsb, width: msb - lsb + 1 });
  }
  let gapStart = -1;
  for (let b = 0; b <= totalBits; b++) {
    if (b < totalBits && !occupied[b]) {
      if (gapStart < 0) gapStart = b;
    } else if (gapStart >= 0) {
      clamped.push({
        msb: b - 1,
        lsb: gapStart,
        width: b - gapStart,
        name: "Reserved",
        reserved: true,
        access: "",
        reset: "",
        desc: "",
        color: "--muted-foreground",
      });
      gapStart = -1;
    }
  }
  clamped.sort((a, b) => b.msb - a.msb);

  const rawPerRow = Number(config.bits_per_row ?? config.lanes);
  const bitsPerRow = Number.isFinite(rawPerRow) && rawPerRow >= 4
    ? Math.min(totalBits, Math.round(rawPerRow))
    : (totalBits > 16 ? 16 : totalBits);

  // Split into visual rows from highest bits to bit 0
  const rows = [];
  for (let hi = totalBits - 1; hi >= 0; hi -= bitsPerRow) {
    const lo = Math.max(0, hi - bitsPerRow + 1);
    const cells = [];
    for (const f of clamped) {
      if (f.lsb > hi || f.msb < lo) continue;
      const cellMsb = Math.min(f.msb, hi);
      const cellLsb = Math.max(f.lsb, lo);
      cells.push({
        ...f,
        cellMsb,
        cellLsb,
        cellWidth: cellMsb - cellLsb + 1,
        continuedLeft: f.msb > hi,
        continuedRight: f.lsb < lo,
      });
    }
    cells.sort((a, b) => b.cellMsb - a.cellMsb);
    rows.push({ hi, lo, width: hi - lo + 1, cells });
  }

  const descriptions = clamped
    .filter((f) => !f.reserved && f.desc)
    .map((f) => ({
      name: `${f.msb === f.lsb ? `[${f.msb}]` : `[${f.msb}:${f.lsb}]`} ${f.name}: ${f.desc}`,
      color: f.color,
    }));

  return { totalBits, bitsPerRow, rows, fields: clamped, descriptions };
}

export function drawBitfield(config, width, { color, paletteKey } = {}) {
  const layout = buildBitfieldLayout(config, { paletteKey });
  const { rows, bitsPerRow, descriptions } = layout;
  const padX = 16;
  width = Math.max(width, bitsPerRow * 22 + padX * 2);
  const usableW = width - padX * 2;
  const bitW = usableW / bitsPerRow;

  const hasSubMeta = layout.fields.some((f) => f.access || f.reset);
  const needsVertical = rows.some((row) =>
    row.cells.some((c) => !c.reserved && labelWidth(c.name) + 8 > c.cellWidth * bitW),
  );
  const boxH = needsVertical ? 64 : 42;
  const bitNumH = 16;
  const metaH = hasSubMeta ? 16 : 4;
  const rowGap = 18;
  const rowStride = bitNumH + boxH + metaH + rowGap;
  const totalH = Math.max(96, 12 + rows.length * rowStride - rowGap + 10);

  const scope = nextSvgScopePrefix();
  const svg = el("svg", {
    viewBox: `0 0 ${width} ${totalH}`,
    width,
    height: totalH,
    role: "img",
    "aria-label": config.title || "Register Bitfield",
    class: "agviz-svg-root agviz-bitfield",
  });
  svg.appendChild(el("title", {}, config.title || "Register Bitfield"));
  const hatchUrl = addHatchDefs(svg, scope, color("--muted-foreground"));

  rows.forEach((row, rIdx) => {
    const yTop = 10 + rIdx * rowStride;
    const rowW = row.width * bitW;
    const xStart = padX + (bitsPerRow - row.width) * bitW; // right-align short final row cleanly

    // Bit index numbers
    for (let b = row.hi; b >= row.lo; b--) {
      const col = row.hi - b;
      const bx = xStart + (col + 0.5) * bitW;
      svg.appendChild(el("text", {
        x: bx, y: yTop + 11, "text-anchor": "middle", class: "agviz-bf-bit",
      }, String(b)));
    }

    const boxY = yTop + bitNumH;
    // Draw field cells
    for (const cell of row.cells) {
      const colStart = row.hi - cell.cellMsb;
      const cx = xStart + colStart * bitW;
      const cw = cell.cellWidth * bitW;
      const stroke = color(cell.color);
      const rangeStr = cell.msb === cell.lsb ? `Bit ${cell.msb}` : `Bits [${cell.msb}:${cell.lsb}]`;
      const tipParts = [`${rangeStr} · ${cell.name}`];
      if (cell.access) tipParts.push(cell.access);
      if (cell.reset) tipParts.push(`Reset=${cell.reset}`);
      if (cell.desc) tipParts.push(cell.desc);
      const tip = tipParts.join(" · ");

      const rect = el("rect", {
        x: cx, y: boxY, width: cw, height: boxH,
        fill: cell.reserved ? hatchUrl : stroke,
        "fill-opacity": cell.reserved ? 1 : 0.14,
        stroke: cell.reserved ? color("--muted-foreground") : stroke,
        "stroke-opacity": cell.reserved ? 0.38 : 0.65,
        "stroke-width": 1.1,
        class: "agviz-mark",
        "data-viz-tip": tip,
      });
      rect.appendChild(el("title", {}, tip));
      svg.appendChild(rect);

      // Subtle internal bit divider ticks inside multi-bit fields
      if (cell.cellWidth > 1) {
        for (let k = 1; k < cell.cellWidth; k++) {
          const dx = cx + k * bitW;
          svg.appendChild(el("line", {
            x1: dx, x2: dx, y1: boxY, y2: boxY + 5,
            stroke: color("--muted-foreground"), "stroke-opacity": 0.35, "stroke-width": 0.8,
          }));
          svg.appendChild(el("line", {
            x1: dx, x2: dx, y1: boxY + boxH - 5, y2: boxY + boxH,
            stroke: color("--muted-foreground"), "stroke-opacity": 0.35, "stroke-width": 0.8,
          }));
        }
      }

      // Field label (auto-rotate vertically if narrow cell)
      const label = cell.reserved ? (cw >= 52 ? "Reserved" : (cw >= 24 ? "Res" : "")) : cell.name;
      if (label) {
        const midX = cx + cw / 2;
        const midY = boxY + boxH / 2;
        const fitsHoriz = labelWidth(label) + 8 <= cw;
        if (fitsHoriz) {
          svg.appendChild(el("text", {
            x: midX, y: midY + 4, "text-anchor": "middle",
            class: cell.reserved ? "agviz-bf-name is-res" : "agviz-bf-name",
          }, label));
        } else {
          const fontSize = Math.max(8, Math.min(10.5, cw * 0.56));
          const clipped = fitLabel(label, boxH - 8);
          svg.appendChild(el("text", {
            x: midX, y: midY, "text-anchor": "middle",
            transform: `rotate(-90 ${midX} ${midY}) translate(0 ${fontSize * 0.34})`,
            "font-size": fontSize,
            class: cell.reserved ? "agviz-bf-name is-res" : "agviz-bf-name",
          }, clipped));
        }
      }

      // Access + Reset strip beneath cell
      if (hasSubMeta && (cell.access || cell.reset)) {
        const sub = [cell.access, cell.reset ? `=${cell.reset}` : ""].filter(Boolean).join(" ");
        const shown = fitLabel(sub, cw - 4, 10);
        svg.appendChild(el("text", {
          x: cx + cw / 2, y: boxY + boxH + 12, "text-anchor": "middle",
          class: "agviz-bf-meta", "data-viz-tip": tip,
        }, shown));
      }
    }

    // Crisp outer row frame
    svg.appendChild(el("rect", {
      x: xStart, y: boxY, width: rowW, height: boxH,
      fill: "none", stroke: color("--muted-foreground"), "stroke-opacity": 0.55,
      "stroke-width": 1.2, rx: 3, "pointer-events": "none",
    }));
  });

  return { svg, legendItems: descriptions };
}

// ---------------------------------------------------------------------------
// Digital Timing / Bus Waveform Renderer (WaveDrom-compatible JSON)
// ---------------------------------------------------------------------------

const BUS_CHARS = new Set(["=", "2", "3", "4", "5", "6", "7", "8", "9"]);
const CLOCK_CHARS = new Set(["p", "P", "n", "N"]);
const DATA_COLOR_MAP = {
  "=": "--primary",
  "2": "--success",
  "3": "--warning",
  "4": "palette:4",
  "5": "palette:5",
  "6": "palette:6",
  "7": "--destructive",
  "8": "palette:7",
  "9": "palette:8",
};

export function parseWaveString(waveStr, data = []) {
  const raw = String(waveStr || "").replace(/\s+/g, "");
  const dataArr = Array.isArray(data)
    ? data
    : typeof data === "string"
      ? data.trim().split(/\s+/).filter(Boolean)
      : [];
  const cycles = [];
  let prev = "z";
  let dataIdx = 0;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "." || ch === "|") {
      const gap = ch === "|";
      if (CLOCK_CHARS.has(prev)) {
        cycles.push({ kind: "clock", ch: prev, start: true, gap });
      } else if (BUS_CHARS.has(prev) || prev === "x") {
        cycles.push({ kind: prev === "x" ? "x" : "bus", ch: prev, start: false, gap });
      } else {
        cycles.push({ kind: "level", ch: prev, start: false, gap });
      }
      continue;
    }

    if (CLOCK_CHARS.has(ch)) {
      prev = ch;
      cycles.push({ kind: "clock", ch, start: true, gap: false });
    } else if (BUS_CHARS.has(ch)) {
      prev = ch;
      const label = dataArr[dataIdx] != null ? String(dataArr[dataIdx]) : "";
      dataIdx += 1;
      cycles.push({ kind: "bus", ch, label, start: true, gap: false });
    } else if (ch === "x" || ch === "X") {
      prev = "x";
      cycles.push({ kind: "x", ch: "x", start: true, gap: false });
    } else if (ch === "z" || ch === "Z") {
      prev = "z";
      cycles.push({ kind: "level", ch: "z", start: true, gap: false });
    } else if (ch === "1" || ch === "h" || ch === "H") {
      prev = "1";
      cycles.push({ kind: "level", ch: "1", arrow: ch === "H" ? "up" : "", start: true, gap: false });
    } else if (ch === "0" || ch === "l" || ch === "L") {
      prev = "0";
      cycles.push({ kind: "level", ch: "0", arrow: ch === "L" ? "down" : "", start: true, gap: false });
    } else {
      prev = "z";
      cycles.push({ kind: "level", ch: "z", start: true, gap: false });
    }
  }
  return cycles;
}

export function buildTimingLayout(config) {
  const rawSignals = Array.isArray(config.signals) ? config.signals : [];
  if (!rawSignals.length) throw new Error("visualize timing 缺少 signals");
  let maxCycles = 0;
  const lanes = rawSignals.map((sig) => {
    if (!sig || (!sig.wave && !sig.name)) return { spacer: true };
    if (sig.group && !sig.wave) return { header: String(sig.group) };
    const cycles = parseWaveString(sig.wave, sig.data);
    if (cycles.length > maxCycles) maxCycles = cycles.length;
    return {
      spacer: false,
      name: String(sig.name || ""),
      color: sig.color || "",
      cycles,
    };
  });
  return { lanes, maxCycles: Math.max(1, maxCycles), edges: Array.isArray(config.edges) ? config.edges : [] };
}

function drawEdgeArrow(svg, x, yMid, dir, strokeColor) {
  const dy = dir === "up" ? -4.5 : 4.5;
  svg.appendChild(el("polygon", {
    points: `${x},${yMid + dy} ${x - 3.2},${yMid - dy * 0.4} ${x + 3.2},${yMid - dy * 0.4}`,
    fill: strokeColor,
  }));
}

function drawBreakMarker(svg, cx, yTop, yBot, strokeColor) {
  const mid = (yTop + yBot) / 2;
  const h = (yBot - yTop) / 2 + 2;
  for (const dx of [-2.2, 2.2]) {
    svg.appendChild(el("path", {
      d: `M${cx + dx - 1.5},${mid - h} Q${cx + dx + 2},${mid - h / 2} ${cx + dx},${mid} T${cx + dx + 1.5},${mid + h}`,
      fill: "none", stroke: strokeColor, "stroke-width": 1.2,
    }));
  }
}

export function drawTiming(config, width, { color } = {}) {
  const layout = buildTimingLayout(config);
  const { lanes, maxCycles, edges } = layout;
  const nameWidth = lanes.reduce((m, l) => Math.max(m, labelWidth(l.name || "", 12)), 0);
  const leftPad = Math.max(66, Math.min(166, nameWidth + 22));
  const ticks = Array.isArray(config.ticks) ? config.ticks : [];
  const timeUnit = String(config.time_unit || "");
  const tickText = i => String(ticks[i] ?? (i + timeUnit));
  const rightPad = 18;
  const topPad = 24;
  const rowH = 36;
  const waveH = 20;
  const spacerH = 14;
  const headerH = 20;

  const availW = Math.max(220, width - leftPad - rightPad);
  let tickWidth = 28;
  for (let i = 0; i < maxCycles; i++) {
    tickWidth = Math.max(tickWidth, Math.min(112, labelWidth(tickText(i), 11) + 8));
  }
  const cycleW = Math.max(tickWidth, Math.min(68, availW / maxCycles));
  const totalW = Math.max(width, Math.round(leftPad + maxCycles * cycleW + rightPad));

  let curY = topPad;
  const laneYs = lanes.map((lane) => {
    const y = curY;
    curY += lane.spacer ? spacerH : lane.header ? headerH : rowH;
    return y;
  });
  const totalH = Math.max(92, curY + (edges.length ? 22 : 12));

  const scope = nextSvgScopePrefix();
  const svg = el("svg", {
    viewBox: `0 0 ${totalW} ${totalH}`,
    width: totalW,
    height: totalH,
    role: "img",
    "aria-label": config.title || "Digital Timing Diagram",
    class: "agviz-svg-root agviz-timing",
  });
  svg.appendChild(el("title", {}, config.title || "Digital Timing Diagram"));
  const hatchUrl = addHatchDefs(svg, scope, color("--muted-foreground"));

  // Vertical cycle gridlines & tick header
  for (let c = 0; c <= maxCycles; c++) {
    const gx = leftPad + c * cycleW;
    svg.appendChild(el("line", {
      x1: gx, x2: gx, y1: topPad - 4, y2: curY - 4,
      class: "agviz-timing-grid",
    }));
    if (c < maxCycles) {
      const tickLabel = tickText(c);
      svg.appendChild(el("text", {
        x: gx + cycleW / 2, y: topPad - 9, "text-anchor": "middle", class: "agviz-bf-bit",
        "data-viz-tip": tickLabel,
      }, fitLabel(tickLabel, cycleW - 6, 11)));
    }
  }

  const levelY = (ch, yHigh, yLow, yMid) => (ch === "1" ? yHigh : ch === "0" ? yLow : yMid);

  lanes.forEach((lane, lIdx) => {
    const baseY = laneYs[lIdx];
    if (lane.spacer) return;
    if (lane.header) {
      svg.appendChild(el("text", {
        x: 10, y: baseY + 14, class: "agviz-timing-group", "data-viz-tip": lane.header,
      }, fitLabel(lane.header, totalW - 20)));
      return;
    }

    const yHigh = baseY + (rowH - waveH) / 2;
    const yLow = yHigh + waveH;
    const yMid = (yHigh + yLow) / 2;
    const slant = Math.min(5, cycleW * 0.14);

    // Signal label
    svg.appendChild(el("text", {
      x: leftPad - 10, y: yMid + 4, "text-anchor": "end", class: "agviz-timing-name", "data-viz-tip": lane.name,
    }, fitLabel(lane.name, leftPad - 18, 12)));

    const cycles = lane.cycles;
    const hasClock = cycles.some((c) => c.kind === "clock");
    const defaultLineColor = color(lane.color || (hasClock ? "--primary" : "--success"));
    const hiZColor = color("--muted-foreground");

    let i = 0;
    let prevEndY = null;
    while (i < cycles.length) {
      const cur = cycles[i];
      const x0 = leftPad + i * cycleW;

      if (cur.kind === "bus" || cur.kind === "x") {
        // Group consecutive continuations into one clean hexagonal bus segment
        let j = i + 1;
        while (j < cycles.length && !cycles[j].start && cycles[j].kind === cur.kind && cycles[j].ch === cur.ch) {
          j += 1;
        }
        const x1 = leftPad + j * cycleW;
        const fillColor = cur.kind === "x"
          ? color("--muted-foreground")
          : color(lane.color || DATA_COLOR_MAP[cur.ch] || "--primary");
        const pts = [
          `${x0},${yMid}`,
          `${x0 + slant},${yHigh}`,
          `${x1 - slant},${yHigh}`,
          `${x1},${yMid}`,
          `${x1 - slant},${yLow}`,
          `${x0 + slant},${yLow}`,
        ].join(" ");
        const tip = `${lane.name} [${i}${j - 1 > i ? `–${j - 1}` : ""}]: ${cur.kind === "x" ? "X (Unknown)" : (cur.label || "DATA")}`;
        const poly = el("polygon", {
          points: pts,
          fill: cur.kind === "x" ? hatchUrl : fillColor,
          "fill-opacity": cur.kind === "x" ? 1 : 0.17,
          stroke: fillColor,
          "stroke-opacity": cur.kind === "x" ? 0.55 : 0.85,
          "stroke-width": 1.35,
          class: "agviz-mark",
          "data-viz-tip": tip,
        });
        poly.appendChild(el("title", {}, tip));
        svg.appendChild(poly);

        if (cur.label) {
          const text = fitLabel(cur.label, x1 - x0 - slant * 2 - 3);
          svg.appendChild(el("text", {
            x: (x0 + x1) / 2, y: yMid + 3.5, "text-anchor": "middle", class: "agviz-timing-data",
          }, text));
        }
        for (let k = i; k < j; k++) {
          if (cycles[k].gap) drawBreakMarker(svg, leftPad + (k + 0.5) * cycleW, yHigh, yLow, fillColor);
        }
        prevEndY = yMid;
        i = j;
        continue;
      }

      if (cur.kind === "clock") {
        const half = cycleW / 2;
        const rising = cur.ch === "p" || cur.ch === "P";
        const firstY = rising ? yHigh : yLow;
        const secondY = rising ? yLow : yHigh;
        const startY = prevEndY ?? (rising ? yLow : yHigh);
        const d = [
          `M${x0},${startY}`,
          `L${x0},${firstY}`,
          `L${x0 + half},${firstY}`,
          `L${x0 + half},${secondY}`,
          `L${x0 + cycleW},${secondY}`,
        ].join(" ");
        svg.appendChild(el("path", {
          d, fill: "none", stroke: defaultLineColor, "stroke-width": 1.7,
          "stroke-linejoin": "miter", class: "agviz-timing-trace agviz-mark",
          "data-viz-tip": `${lane.name} [${i}]: ${rising ? "↑" : "↓"} ${cur.ch}`,
          "pointer-events": "bounding-box",
        }));
        if (cur.ch === "P") drawEdgeArrow(svg, x0, yMid, "up", defaultLineColor);
        if (cur.ch === "N") drawEdgeArrow(svg, x0, yMid, "down", defaultLineColor);
        if (cur.gap) drawBreakMarker(svg, x0 + half, yHigh, yLow, defaultLineColor);
        prevEndY = secondY;
        i += 1;
        continue;
      }

      // Logic level 0 / 1 / z
      const y = levelY(cur.ch, yHigh, yLow, yMid);
      const isZ = cur.ch === "z";
      const stroke = isZ ? hiZColor : defaultLineColor;
      const parts = [];
      if (prevEndY != null && Math.abs(prevEndY - y) > 0.5) {
        parts.push(`M${x0},${prevEndY}L${x0},${y}`);
      } else {
        parts.push(`M${x0},${y}`);
      }
      parts.push(`L${x0 + cycleW},${y}`);
      const tip = `${lane.name} [${i}]: ${isZ ? "Hi-Z" : cur.ch}`;
      const path = el("path", {
        d: parts.join(""),
        fill: "none", stroke, "stroke-width": isZ ? 1.4 : 1.7,
        "stroke-dasharray": isZ ? "4 3" : undefined,
        class: "agviz-timing-trace agviz-mark", "data-viz-tip": tip,
      });
      path.appendChild(el("title", {}, tip));
      svg.appendChild(path);
      if (cur.arrow) drawEdgeArrow(svg, x0, yMid, cur.arrow, stroke);
      if (cur.gap) drawBreakMarker(svg, x0 + cycleW / 2, yHigh, yLow, stroke);
      prevEndY = y;
      i += 1;
    }
  });

  // Optional timing relationship arrows between edges
  if (edges.length) {
    const edgeColor = color("--warning");
    const edgeLabels = [];
    for (const edge of edges) {
      if (!Array.isArray(edge?.from) || !Array.isArray(edge?.to)) continue;
      const [fSig, fCyc] = edge.from;
      const [tSig, tCyc] = edge.to;
      if (laneYs[fSig] == null || laneYs[tSig] == null) continue;
      if (![fCyc, tCyc].every(c => Number.isFinite(+c) && +c >= 0 && +c <= maxCycles)) continue;
      const x1 = leftPad + Number(fCyc) * cycleW;
      const y1 = laneYs[fSig] + rowH / 2;
      const x2 = leftPad + Number(tCyc) * cycleW;
      const y2 = laneYs[tSig] + rowH / 2;
      const midX = (x1 + x2) / 2;
      const tip = edge.label ? String(edge.label) : `${fSig}[${fCyc}] → ${tSig}[${tCyc}]`;
      svg.appendChild(el("path", {
        d: `M${x1},${y1} Q${midX},${Math.min(y1, y2) - 10} ${x2},${y2}`,
        fill: "none", stroke: edgeColor, "stroke-width": 1.2, "stroke-dasharray": "3 2", "data-viz-tip": tip,
      }));
      svg.appendChild(el("circle", { cx: x1, cy: y1, r: 2.3, fill: edgeColor }));
      svg.appendChild(el("circle", { cx: x2, cy: y2, r: 2.3, fill: edgeColor }));
      if (edge.label) {
        const label = fitLabel(tip, Math.min(148, totalW - 12));
        const labelX = Math.max(6 + labelWidth(label) / 2, Math.min(midX, totalW - 6 - labelWidth(label) / 2));
        const half = labelWidth(label) / 2 + 5;
        const y = Math.min(y1, y2) - 14;
        if (!label || edgeLabels.some(b => b.y === y && Math.abs(labelX - b.x) < half + b.half)) continue;
        edgeLabels.push({ x: labelX, half, y });
        svg.appendChild(el("text", {
          x: labelX, y, "text-anchor": "middle", "data-viz-tip": tip, class: "agviz-bf-bit",
        }, label));
      }
    }
  }

  return { svg, legendItems: null };
}
