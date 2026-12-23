// 用可用矩形放置帮助卡。小视口允许卡片内部滚动，不盖住采集区或正在输入的字段。
export function helpCardRect(label, card, avoid, unit, vw, vh) {
  const edge = 8 * unit, gap = 10 * unit;
  let areas = [[edge, edge, vw - edge, vh - edge]];
  const blocks = [
    { left: label.left - gap, right: label.right + gap, top: label.top - gap, bottom: label.bottom + gap },
    ...avoid,
  ];
  for (const { left, top, right, bottom } of blocks) {
    const next = [];
    for (const [x, y, r, b] of areas) {
      if (x >= right || y >= bottom || r <= left || b <= top) {
        next.push([x, y, r, b]);
        continue;
      }
      if (left > x) next.push([x, y, left, b]);
      if (right < r) next.push([right, y, r, b]);
      if (bottom < b) next.push([x, bottom, r, b]);
      if (top > y) next.push([x, y, r, top]);
    }
    areas = next;
  }
  let best, score = 0;
  for (const [x, y, r, b] of areas) {
    const width = Math.min(card.width, r - x), height = Math.min(card.height, b - y);
    if (width * height <= score) continue;
    score = width * height;
    const left = Math.max(x, Math.min(label.left, r - width));
    const top = Math.max(y, Math.min(label.top - 6 * unit, b - height));
    best = { left, top, width, height };
  }
  return best;
}

export function placeHelpCard(label, card, root, unit) {
  const r = label.getBoundingClientRect();
  card.style.maxWidth = card.style.maxHeight = "";
  const host = root.getBoundingClientRect();
  const avoid = [];
  for (const [state, surface] of [
    [null, "kb-host"],
    ["#sc-wave-auto:checked", "sc-plot-wrap"],
    ["#la-dev-start:disabled", "la-canvas"],
    ["#cap-stop:enabled", "cap-view"],
    ["#ch-live-dot.live, #ch-live-dot.demo", "chart-box"],
  ]) {
    if (state && !document.querySelector(state)) continue;
    const el = document.getElementById(surface);
    if (el?.getClientRects().length) avoid.push(el.getBoundingClientRect());
  }
  const editor = document.activeElement;
  if (editor?.matches("input, textarea, [contenteditable=true]")) avoid.push(editor.getBoundingClientRect());
  const rect = helpCardRect(r, card.getBoundingClientRect(), avoid, unit, innerWidth, innerHeight);
  if (!rect) return false;
  card.style.left = (rect.left - host.left) / unit + "px";
  card.style.top = (rect.top - host.top) / unit + "px";
  card.style.maxWidth = rect.width / unit + "px";
  card.style.maxHeight = rect.height / unit + "px";
  return true;
}
