// Estimate a conservative text box before the SVG is mounted. Keep the same
// geometry for interactive display, standalone export and headless rendering.
function glyphWidth(char) {
  if (/[\u0300-\u036f\ufe0e\ufe0f]/u.test(char)) return 0;
  if (/^[\x20-\x7e]$/.test(char)) return /[MW@%&]/.test(char) ? 1 : 0.68;
  return 1.08;
}

export function labelWidth(text, size = 11) {
  let units = 0;
  for (const char of String(text)) units += glyphWidth(char);
  return Math.ceil(units * size);
}

export function fitLabel(text, width, size = 11) {
  const raw = String(text);
  if (labelWidth(raw, size) <= width) return raw;
  let remaining = width - labelWidth("…", size);
  if (remaining < 0) return "";
  let value = "";
  for (const char of raw) {
    remaining -= glyphWidth(char) * size;
    if (remaining < 0) break;
    value += char;
  }
  return value + "…";
}

// Keep the first and last ticks whenever both fit. Interior ticks never
// occupy a neighbouring label's box, including at the viewBox boundaries.
export function layoutTicks(items, left, right) {
  const budget = Math.max(0, Math.min(148, (right - left) / (items.length > 1 ? 2.4 : 1)));
  const ticks = items.map(({ x, label }) => {
    const text = fitLabel(label, budget);
    const half = labelWidth(text) / 2;
    const center = Math.max(left + half, Math.min(right - half, x));
    return { x: center, start: center - half, end: center + half, text, label };
  }).filter(tick => tick.text);
  if (ticks.length < 2) return ticks;
  const last = ticks.pop();
  const visible = [];
  for (const tick of ticks) {
    if (tick.end + 8 > last.start || tick.start < (visible.at(-1)?.end ?? -Infinity) + 8) continue;
    visible.push(tick);
  }
  return [...visible, last];
}

// Sort only once per series. Keep the original point index for unsorted X data.
export function indexSamples(coords) {
  return coords.map(([x, y], index) => ({ x, y, index }))
    .filter(p => Number.isFinite(p.x) && Number.isFinite(p.y))
    .sort((a, b) => a.x - b.x);
}

export function nearestSample(samples, x, y) {
  let lo = 0;
  let hi = samples.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (samples[mid].x < x) lo = mid + 1;
    else hi = mid;
  }
  let best = null;
  let distance = Infinity;
  for (const step of [1, -1]) {
    for (let i = step > 0 ? lo : lo - 1; samples[i]; i += step) {
      const point = samples[i];
      if (Math.abs(point.x - x) > distance) break;
      const d = Math.hypot(point.x - x, point.y - y);
      if (d < distance) {
        best = point;
        distance = d;
      }
    }
  }
  return best;
}
